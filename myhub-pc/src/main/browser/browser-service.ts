/**
 * 内置浏览器内核（PC-401 ~ PC-404）。
 *
 * 关键决策：
 * - 每个标签一个原生 `WebContentsView`，常驻保活；切标签只显隐不销毁/不重载。
 * - 起始页是「可回退的虚拟第一页」：`url === ''` 时不建视图，渲染层绘制起始页；
 *   从起始页导航后 `startEntry = true`，后退按钮始终能回到起始页，且不关闭标签。
 * - 会话只恢复 `{url,title}` 与顺序，**不创建 webContents、不 loadURL**；
 *   仅当浏览器页可见且标签激活时才补建视图。
 * - 会话落盘、历史写入、弹窗策略、右键菜单全部在主进程完成，不依赖渲染层定时器。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  BrowserWindow,
  Menu,
  Notification,
  WebContentsView,
  app,
  clipboard,
  ipcMain,
  session,
  shell,
  type DownloadItem,
  type Input,
  type MenuItemConstructorOptions,
  type Session,
  type WebContents
} from 'electron'
import {
  BROWSER_START_URL,
  isHttpUrl,
  urlParts,
  type BrowserCapture,
  type BrowserCommand,
  type BrowserDownload,
  type BrowserFindState,
  type BrowserLayout,
  type BrowserPageError,
  type BrowserState,
  type BrowserTab
} from '@shared/browser'
import type { SettingsKey } from '@shared/settings'
import { settings } from '../settings/store'
import { logger } from '../utils/logger'
import { broadcast } from '../ipc/events'
import { getDownloadsDir } from '../app/paths'
import { browserData } from '../services/browser-data-service'
import { cacheFavicon, storedFavicon } from './favicon-cache'

const PERSIST_PARTITION = 'persist:myhub-browser'
const MAX_CAPTURE_WIDTH = 400
const ZOOM_MIN = 0.4
const ZOOM_MAX = 3
const SCROLL_CHANNEL = 'myhub:browser-scroll'
/** 允许交给系统处理的非 http(s) 协议（其余如 javascript:/file: 一律丢弃） */
const EXTERNAL_SCHEME = /^(mailto|tel):/i
/**
 * 暗色主题下的网页滚动条：系统原生滚动条是浅色的，与夜间模式不协调。
 * 仅通过媒体查询在暗色下生效，浅色模式保持网页原样；`prefers-color-scheme` 跟随
 * `nativeTheme.themeSource`，切换主题时无需重新注入。
 */
const DARK_SCROLLBAR_CSS = `
@media (prefers-color-scheme: dark) {
  *::-webkit-scrollbar { width: 9px !important; height: 9px !important; }
  *::-webkit-scrollbar-track { background: transparent !important; }
  *::-webkit-scrollbar-thumb { background: #45454c !important; border-radius: 5px !important; }
  *::-webkit-scrollbar-thumb:hover { background: #6b6b74 !important; }
  *::-webkit-scrollbar-corner { background: transparent !important; }
}
`

interface TabRecord {
  id: string
  url: string
  title: string
  favicon: string | null
  incognito: boolean
  view: WebContentsView | null
  session: Session | null
  loading: boolean
  progress: number
  error: BrowserPageError | null
  discarded: boolean
  /** 从虚拟起始页进入过真实网页：后退可用 */
  startEntry: boolean
  /** 当前展示虚拟起始页，但视图仍保活（从第一页后退） */
  suspended: boolean
  capturing: boolean
  lastActiveAt: number
  historyId: number | null
}

interface DownloadRecord {
  task: BrowserDownload
  item: DownloadItem
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function hostTitle(url: string): string {
  const parts = urlParts(url)
  return parts.host || url
}

function sanitizeRect(rect: BrowserLayout): BrowserLayout {
  return {
    x: Math.round(Number(rect?.x) || 0),
    y: Math.round(Number(rect?.y) || 0),
    width: Math.max(0, Math.round(Number(rect?.width) || 0)),
    height: Math.max(0, Math.round(Number(rect?.height) || 0))
  }
}

export class BrowserService {
  private getWindow: () => BrowserWindow | null = () => null
  private window: BrowserWindow | null = null
  private tabs = new Map<string, TabRecord>()
  private order: string[] = []
  private activeId: string | null = null
  private closedStack: Array<{ url: string; title: string }> = []

  private rect: BrowserLayout = { x: 0, y: 0, width: 0, height: 0 }
  private pageVisible = false
  private overlay = false
  private mediaPaused = false

  private initialized = false
  private persistSessionRef: Session | null = null
  private boundSessions = new WeakSet<Session>()

  private emitTimer: NodeJS.Timeout | null = null
  private findState: BrowserFindState = { matches: 0, activeMatch: 0, text: '' }

  private downloadOrder: string[] = []
  private downloadMap = new Map<string, DownloadRecord>()

  bindWindow(getWindow: () => BrowserWindow | null): void {
    this.getWindow = getWindow
    const win = getWindow()
    if (!win) return
    this.window = win
    win.on('blur', () => this.pauseAllMedia())
    win.on('minimize', () => this.pauseAllMedia())
    win.on('focus', () => this.resumeActiveAudio())
    win.on('restore', () => this.resumeActiveAudio())
    win.on('closed', () => {
      if (this.window === win) this.window = null
    })
  }

  init(): void {
    if (this.initialized) return
    // 必须先置位：`state()` 会懒调用 `init()`，重复执行会把会话标签反复追加进列表
    this.initialized = true
    this.refreshPersistSession()
    this.registerScrollChannel()
    this.restoreSession()
    browserData.seedShortcuts()
    settings.onChange((key: SettingsKey) => {
      if (key === 'browser.userAgent') this.applyUserAgent()
    })
    this.applyUserAgent()
    // 证书校验：保留 Electron 默认的拒绝策略（不调用 preventDefault），
    // 失败会触发 did-fail-load，由渲染层展示证书错误页并提供重试。
    app.on('certificate-error', (_event, _wc, url, error) => {
      logger.warn('browser', `证书校验未通过（${error}）${url}`)
    })
    logger.info('browser', `浏览器内核就绪（${this.order.length} 个标签，懒恢复）`)
  }

  private registerScrollChannel(): void {
    ipcMain.removeAllListeners(SCROLL_CHANNEL)
    ipcMain.on(SCROLL_CHANNEL, (event, dy: unknown) => {
      const id = this.tabIdOf(event.sender)
      if (!id || id !== this.activeId) return
      if (typeof dy !== 'number' || !Number.isFinite(dy) || dy === 0) return
      broadcast('evt:browser-scroll', { id, dy })
    })
  }

  private tabIdOf(wc: WebContents): string | null {
    for (const [id, tab] of this.tabs) {
      if (tab.view && !tab.view.webContents.isDestroyed() && tab.view.webContents.id === wc.id) {
        return id
      }
    }
    return null
  }

  private refreshPersistSession(): Session {
    this.persistSessionRef = session.fromPartition(PERSIST_PARTITION)
    this.setupSession(this.persistSessionRef)
    return this.persistSessionRef
  }

  private setupSession(ses: Session): void {
    if (this.boundSessions.has(ses)) return
    this.boundSessions.add(ses)
    try {
      ses.setUserAgent(this.userAgent())
    } catch {
      // UA 设置失败不阻塞浏览
    }
    // 默认拒绝摄像头/麦克风/通知等权限，仅放行全屏与剪贴板写入，避免网页静默提权
    try {
      ses.setPermissionRequestHandler((_wc, permission, callback) => {
        callback(permission === 'fullscreen' || permission === 'clipboard-sanitized-write')
      })
    } catch {
      // 某些平台不支持权限处理器时忽略
    }
    ses.on('will-download', (_event, item) => this.handleDownload(item))
  }

  private applyUserAgent(): void {
    const ua = this.userAgent()
    const sessions: Session[] = []
    if (this.persistSessionRef) sessions.push(this.persistSessionRef)
    for (const tab of this.tabs.values()) {
      if (tab.session) sessions.push(tab.session)
    }
    for (const ses of sessions) {
      try {
        ses.setUserAgent(ua)
      } catch {
        // 忽略
      }
    }
    // 已加载页面重新导航后生效；提示由设置页负责
  }

  private userAgent(): string {
    const mode = settings.get('browser.userAgent')
    const chrome = process.versions.chrome
    if (mode === 'mobile') {
      return `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Mobile Safari/537.36`
    }
    if (mode === 'desktop') {
      const platform =
        process.platform === 'darwin'
          ? 'Macintosh; Intel Mac OS X 10_15_7'
          : process.platform === 'win32'
            ? 'Windows NT 10.0; Win64; x64'
            : 'X11; Linux x86_64'
      return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Safari/537.36`
    }
    return app.userAgentFallback
  }

  // ============ 标签状态 ============

  private makeRecord(input: {
    url?: string
    title?: string
    incognito?: boolean
    startEntry?: boolean
    favicon?: string | null
  }): TabRecord {
    return {
      id: randomUUID(),
      url: input.url ?? '',
      title: input.title ?? (input.url ? hostTitle(input.url) : '新标签页'),
      favicon: input.favicon ?? null,
      incognito: input.incognito === true,
      view: null,
      session: null,
      loading: false,
      progress: 0,
      error: null,
      discarded: false,
      startEntry: input.startEntry ?? Boolean(input.url),
      suspended: false,
      capturing: false,
      lastActiveAt: Date.now(),
      historyId: null
    }
  }

  private activeTab(): TabRecord | null {
    return this.activeId ? (this.tabs.get(this.activeId) ?? null) : null
  }

  private tabById(id?: string): TabRecord | null {
    if (id) return this.tabs.get(id) ?? null
    return this.activeTab()
  }

  private restoreSession(): void {
    const raw = settings.get('browser.session.tabs')
    const active = settings.get('browser.session.activeTabID')
    const restored: Array<{ id: string; url: string; title: string; favicon: string | null }> = []
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item !== 'object') continue
        const record = item as Record<string, unknown>
        if (typeof record.url !== 'string' || typeof record.title !== 'string') continue
        const id = typeof record.id === 'string' && record.id ? record.id : randomUUID()
        if (restored.some((entry) => entry.id === id)) continue
        restored.push({
          id,
          url: record.url,
          title: record.title || (record.url ? hostTitle(record.url) : '新标签页'),
          favicon: storedFavicon(typeof record.favicon === 'string' ? record.favicon : null)
        })
      }
    }

    if (restored.length === 0) {
      this.addStartTab(false)
      return
    }

    for (const item of restored) {
      const tab = this.makeRecord({
        url: item.url,
        title: item.title,
        favicon: item.favicon,
        startEntry: Boolean(item.url)
      })
      tab.id = item.id
      this.tabs.set(tab.id, tab)
      this.order.push(tab.id)
    }
    this.activeId =
      typeof active === 'string' && this.tabs.has(active) ? active : (this.order[0] ?? null)
  }

  private addStartTab(activate: boolean): TabRecord {
    const tab = this.makeRecord({})
    this.tabs.set(tab.id, tab)
    this.order.push(tab.id)
    if (activate || !this.activeId) this.activeId = tab.id
    return tab
  }

  state(): BrowserState {
    if (!this.initialized) this.init()
    const tabs = this.order
      .map((id) => this.tabs.get(id))
      .filter((tab): tab is TabRecord => Boolean(tab))
      .map((tab) => this.tabView(tab))
    const active = this.activeTab()
    return {
      tabs,
      activeId: this.activeId,
      closedCount: this.closedStack.length,
      bookmarked: active ? browserData.isBookmarked(active.url) : false
    }
  }

  private tabView(tab: TabRecord): BrowserTab {
    const nav = tab.view?.webContents.navigationHistory
    const canBack = tab.suspended
      ? false
      : tab.url === ''
        ? false
        : Boolean(nav?.canGoBack()) || tab.startEntry
    const canForward = tab.suspended ? true : tab.url === '' ? false : Boolean(nav?.canGoForward())
    return {
      id: tab.id,
      url: tab.url,
      title: tab.title || (tab.url ? hostTitle(tab.url) : '新标签页'),
      favicon: tab.favicon,
      incognito: tab.incognito,
      loading: tab.loading,
      progress: clamp(tab.progress, 0, 1),
      canGoBack: canBack,
      canGoForward: canForward,
      discarded: tab.discarded,
      lazy: tab.view === null,
      suspended: tab.suspended,
      error: tab.error
    }
  }

  emit(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer)
      this.emitTimer = null
    }
    broadcast('evt:browser-state', this.state())
  }

  private emitSoon(delay = 80): void {
    if (this.emitTimer) return
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null
      broadcast('evt:browser-state', this.state())
    }, delay)
    this.emitTimer.unref?.()
  }

  // ============ 标签操作 ============

  newTab(options: { url?: string; incognito?: boolean; foreground?: boolean } = {}): BrowserState {
    const url = (options.url ?? '').trim()
    if (url && !isHttpUrl(url)) throw new Error('仅支持 http/https 地址')
    this.enforceTabLimit()
    const tab = this.makeRecord({
      ...(url ? { url, startEntry: true } : {}),
      incognito: options.incognito === true
    })
    this.tabs.set(tab.id, tab)
    this.order.push(tab.id)
    const foreground = options.foreground !== false
    if (foreground || !this.activeId) {
      this.activeId = tab.id
      tab.lastActiveAt = Date.now()
      if (url) void this.loadTab(tab, url)
    }
    this.persistSession()
    this.applyLayout()
    this.emit()
    return this.state()
  }

  closeTab(id: string): BrowserState {
    const tab = this.tabs.get(id)
    if (!tab) return this.state()
    const index = this.order.indexOf(id)
    this.destroyTab(tab)
    this.tabs.delete(id)
    this.order = this.order.filter((item) => item !== id)

    if (!tab.incognito && tab.url && isHttpUrl(tab.url)) {
      this.closedStack.push({ url: tab.url, title: tab.title })
      if (this.closedStack.length > 25) this.closedStack.shift()
    }

    if (this.activeId === id) {
      const nextId = this.order[index] ?? this.order[index - 1] ?? null
      this.activeId = nextId
    }
    if (this.order.length === 0) this.addStartTab(true)

    this.persistSession()
    this.applyLayout()
    this.emit()
    return this.state()
  }

  activateTab(id: string): BrowserState {
    const tab = this.tabs.get(id)
    if (!tab) return this.state()
    const previous = this.activeTab()
    if (previous && previous.id !== id) this.pauseTab(previous)
    this.activeId = id
    tab.lastActiveAt = Date.now()
    this.findState = { matches: 0, activeMatch: 0, text: '' }
    this.persistSession()
    this.applyLayout()
    this.emit()
    return this.state()
  }

  reorderTabs(ids: string[]): BrowserState {
    const valid = ids.filter((id) => this.tabs.has(id))
    if (valid.length !== this.order.length || new Set(valid).size !== this.order.length) {
      return this.state()
    }
    this.order = valid
    this.persistSession()
    this.emit()
    return this.state()
  }

  reopenClosedTab(): BrowserState {
    const last = this.closedStack.pop()
    if (!last) return this.state()
    return this.newTab({ url: last.url, foreground: true })
  }

  private enforceTabLimit(): void {
    const limit = Math.max(1, settings.get('browser.maxTabs'))
    while (this.order.length >= limit) {
      const candidates = this.order
        .map((id) => this.tabs.get(id))
        .filter((tab): tab is TabRecord => Boolean(tab))
        .filter((tab) => tab.id !== this.activeId && !tab.incognito)
        .sort((a, b) => a.lastActiveAt - b.lastActiveAt)
      const victim = candidates[0]
      if (!victim) return
      if (victim.view) {
        this.destroyTab(victim)
        victim.discarded = true
        victim.loading = false
        victim.progress = 0
      } else {
        // 已经没有可丢弃的视图，退回删除最久未用的后台标签
        this.tabs.delete(victim.id)
        this.order = this.order.filter((id) => id !== victim.id)
      }
      logger.info('browser', `标签数量达到上限，已丢弃后台标签：${victim.title}`)
    }
  }

  // ============ 视图生命周期 ============

  private ensureView(tab: TabRecord): WebContentsView | null {
    if (tab.view && !tab.view.webContents.isDestroyed()) return tab.view
    const win = this.window ?? this.getWindow()
    if (!win || win.isDestroyed()) return null
    // 窗口重建后旧视图已随窗口销毁，先摘掉再挂新视图
    if (tab.view) {
      try {
        win.contentView.removeChildView(tab.view)
      } catch {
        // 已随窗口销毁
      }
      tab.view = null
    }
    const ses = tab.incognito ? this.incognitoSession(tab) : this.refreshPersistSession()
    this.setupSession(ses)
    const view = new WebContentsView({
      webPreferences: {
        preload: join(__dirname, '../preload/browser.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        spellcheck: false,
        autoplayPolicy: 'user-gesture-required',
        session: ses
      }
    })
    view.setBackgroundColor('#ffffff')
    win.contentView.addChildView(view)
    view.setVisible(false)
    tab.view = view
    tab.discarded = false
    this.wireView(tab, view.webContents)
    return view
  }

  private incognitoSession(tab: TabRecord): Session {
    if (tab.session) return tab.session
    const ses = session.fromPartition(`incognito-${tab.id}`, { cache: false })
    tab.session = ses
    this.setupSession(ses)
    return ses
  }

  private destroyTab(tab: TabRecord): void {
    const view = tab.view
    tab.view = null
    tab.loading = false
    tab.progress = 0
    if (view) {
      try {
        const win = this.window ?? this.getWindow()
        win?.contentView.removeChildView(view)
      } catch {
        // 窗口销毁过程中移除失败可忽略
      }
      try {
        view.webContents.close()
      } catch {
        // 已销毁
      }
    }
    if (tab.incognito && tab.session) {
      const ses = tab.session
      tab.session = null
      void ses.clearStorageData().catch(() => undefined)
      void ses.clearCache().catch(() => undefined)
    }
  }

  /** 加载地址：懒建视图 → 虚拟起始页重置历史 → loadURL */
  private async loadTab(tab: TabRecord, url: string): Promise<void> {
    const target = url.trim()
    if (!target) return
    if (!isHttpUrl(target)) throw new Error('仅支持 http/https 地址')

    const fromStart = tab.view === null || tab.suspended || tab.url === ''
    const view = this.ensureView(tab)
    tab.url = target
    tab.title = hostTitle(target)
    tab.error = null
    tab.suspended = false
    tab.startEntry = true
    tab.loading = true
    tab.progress = 0.05
    if (!view) {
      this.emit()
      return
    }
    if (fromStart) {
      try {
        view.webContents.navigationHistory.clear()
      } catch {
        // 尚无历史时忽略
      }
    }
    // 错误页重试 / 起始页首导航：清掉错误后必须重新显示原生视图
    this.applyLayout()
    this.emit()
    try {
      await view.webContents.loadURL(target)
    } catch (error) {
      logger.warn(
        'browser',
        `页面加载失败 ${target}：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  private wireView(tab: TabRecord, wc: WebContents): void {
    // 每次新文档就绪后注入暗色滚动条样式（insertCSS 不跨导航保留）
    wc.on('dom-ready', () => {
      if (wc.isDestroyed()) return
      void wc.insertCSS(DARK_SCROLLBAR_CSS).catch(() => undefined)
    })

    wc.setWindowOpenHandler(({ url }) => {
      if (isHttpUrl(url)) {
        this.newTab({
          url,
          foreground: settings.get('browser.openNewTabInForeground')
        })
      } else if (EXTERNAL_SCHEME.test(url)) {
        // 只放行 mailto/tel，javascript:/file: 一律丢弃，避免绕过导航策略
        void shell.openExternal(url)
      }
      return { action: 'deny' }
    })

    wc.on('will-navigate', (event, url) => {
      if (isHttpUrl(url)) return
      event.preventDefault()
      if (EXTERNAL_SCHEME.test(url)) void shell.openExternal(url)
    })

    wc.on('did-start-loading', () => {
      tab.loading = true
      tab.progress = 0.05
      tab.error = null
      this.emitSoon()
    })

    wc.on('did-stop-loading', () => {
      tab.loading = false
      tab.progress = 1
      this.emit()
    })

    wc.on('did-start-navigation', (_event, url, _isInPlace, isMainFrame) => {
      if (!isMainFrame) return
      tab.loading = true
      tab.progress = Math.max(tab.progress, 0.08)
      if (isHttpUrl(url)) tab.url = url
      this.emitSoon()
    })

    const onNavigated = (url: string): void => {
      if (!url || url === 'about:blank') return
      tab.suspended = false
      tab.error = null
      if (tab.url !== url) {
        tab.url = url
        tab.title = hostTitle(url)
        tab.error = null
        tab.startEntry = true
        this.recordHistory(tab, url)
      }
      this.persistSession()
      this.emitSoon()
    }
    wc.on('did-navigate', (_event, url) => onNavigated(url))
    wc.on('did-navigate-in-page', (_event, url, isMainFrame) => {
      if (isMainFrame) onNavigated(url)
    })

    wc.on('page-title-updated', (_event, title) => {
      const next = title.trim() || (tab.url ? hostTitle(tab.url) : '新标签页')
      if (next === tab.title) return
      tab.title = next
      if (tab.historyId !== null) {
        browserData.updateHistoryMeta(tab.historyId, next, tab.favicon)
      }
      this.persistSession()
      this.emitSoon()
    })

    wc.on('page-favicon-updated', (_event, favicons) => {
      const raw = favicons.find((item) => item) ?? null
      if (!raw) return
      // 远端图标在渲染层会被 CSP 拦成破图：主进程抓取后换成本地 app:// 地址；
      // 无痕标签只做 data: 内联，不落盘。
      const tabId = tab.id
      const persist = !tab.incognito
      void cacheFavicon(raw, { persist }).then((favicon) => {
        if (!favicon) return
        if (this.tabs.get(tabId) !== tab) return
        tab.favicon = favicon
        if (tab.historyId !== null) browserData.updateHistoryMeta(tab.historyId, tab.title, favicon)
        this.persistSession()
        this.emitSoon()
      })
    })

    wc.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (!isMainFrame) return
      // -3 = ERR_ABORTED（用户跳转/停止），不算错误页
      if (code === -3) return
      tab.loading = false
      tab.progress = 0
      tab.error = {
        code,
        description: description || '加载失败',
        url: url || tab.url,
        certificate: /CERT|SSL|TLS/i.test(description) || (code <= -200 && code > -300)
      }
      logger.warn('browser', `页面加载失败（${code}）${description} ${url}`)
      this.applyLayout()
      this.emit()
    })

    wc.on('render-process-gone', (_event, details) => {
      tab.loading = false
      tab.progress = 0
      tab.error = {
        code: details.exitCode,
        description: `页面进程已退出（${details.reason}）`,
        url: tab.url,
        certificate: false
      }
      this.applyLayout()
      this.emit()
    })

    wc.on('context-menu', (event, params) => {
      if (!params.linkURL) return
      event.preventDefault()
      this.showLinkMenu(params.linkURL)
    })

    wc.on('found-in-page', (_event, result) => {
      this.findState = {
        matches: result.matches,
        activeMatch: result.activeMatchOrdinal,
        text: this.findState.text
      }
      broadcast('evt:browser-find', this.findState)
    })

    wc.on('before-input-event', (event, input) => this.handleInput(tab, event, input))
  }

  private recordHistory(tab: TabRecord, url: string): void {
    if (tab.incognito || !isHttpUrl(url)) {
      tab.historyId = null
      return
    }
    try {
      tab.historyId = browserData.recordHistory({
        title: tab.title || hostTitle(url),
        url,
        favicon: tab.favicon
      })
    } catch (error) {
      tab.historyId = null
      logger.warn(
        'browser',
        `历史记录写入失败：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  // ============ 导航 ============

  navigate(url: string, id?: string): void {
    const tab = this.tabById(id)
    if (!tab) return
    const target = url.trim()
    if (!target) return
    if (!isHttpUrl(target)) throw new Error('仅支持 http/https 地址')
    if (tab.url === '' || tab.suspended) tab.startEntry = true
    void this.loadTab(tab, target).catch((error: unknown) => {
      logger.warn('browser', error instanceof Error ? error.message : String(error))
    })
  }

  back(id?: string): void {
    const tab = this.tabById(id)
    if (!tab) return
    if (tab.suspended) return
    const nav = tab.view?.webContents.navigationHistory
    if (nav?.canGoBack()) {
      nav.goBack()
      return
    }
    if (tab.startEntry && tab.url !== '') {
      tab.suspended = true
      tab.error = null
      tab.loading = false
      this.pauseTab(tab)
      this.applyLayout()
      this.emit()
    }
  }

  forward(id?: string): void {
    const tab = this.tabById(id)
    if (!tab) return
    if (tab.suspended) {
      tab.suspended = false
      this.applyLayout()
      this.emit()
      return
    }
    const nav = tab.view?.webContents.navigationHistory
    if (nav?.canGoForward()) nav.goForward()
  }

  reload(id?: string, bypassCache?: boolean): void {
    const tab = this.tabById(id)
    if (!tab || tab.url === '') return
    if (!tab.view) {
      void this.loadTab(tab, tab.url)
      return
    }
    tab.error = null
    if (bypassCache) tab.view.webContents.reloadIgnoringCache()
    else tab.view.webContents.reload()
    this.applyLayout()
  }

  stop(id?: string): void {
    const tab = this.tabById(id)
    tab?.view?.webContents.stop()
  }

  // ============ 布局与显隐 ============

  setLayout(rect: BrowserLayout, pageVisible: boolean, overlay: boolean): void {
    this.rect = sanitizeRect(rect)
    this.pageVisible = pageVisible === true
    this.overlay = overlay === true
    if (!this.pageVisible) this.pauseAllMedia()
    this.applyLayout()
    if (this.pageVisible && !this.overlay) this.maybeCreateActiveView()
  }

  private maybeCreateActiveView(): void {
    const tab = this.activeTab()
    if (!tab || tab.url === '' || tab.error) return
    if (tab.view) return
    if (!this.pageVisible || this.overlay) return
    if (this.rect.width <= 0 || this.rect.height <= 0) return
    const view = this.ensureView(tab)
    if (!view) return
    view.setBounds(this.rect)
    this.loadIfBlank(tab)
  }

  private loadIfBlank(tab: TabRecord): void {
    if (!tab.view || tab.url === '') return
    const current = tab.view.webContents.getURL()
    if (current) return
    void tab.view.webContents.loadURL(tab.url).catch(() => undefined)
  }

  applyLayout(): void {
    const active = this.activeTab()
    const visible =
      this.pageVisible &&
      !this.overlay &&
      Boolean(active) &&
      active!.url !== '' &&
      !active!.suspended &&
      !active!.error

    if (!visible) {
      for (const tab of this.tabs.values()) this.hideView(tab.view)
      // 浮层遮挡（面板 / 地址栏编辑）不打断播放；只有整页离开才暂停媒体
      if (!this.pageVisible) this.pauseAllMedia()
      return
    }

    const tab = active!
    if (!tab.view && this.rect.width > 0 && this.rect.height > 0) {
      this.ensureView(tab)
      this.loadIfBlank(tab)
    }
    for (const other of this.tabs.values()) {
      if (other.id !== tab.id) this.hideView(other.view)
    }
    if (!tab.view) return
    try {
      if (tab.view.webContents.isDestroyed()) return
      tab.view.setBounds(this.rect)
      tab.view.setVisible(true)
    } catch {
      return
    }
    // 只有窗口在前台时才解除静音，避免失焦期间被布局回调偷偷放声
    if (this.window && this.window.isFocused() && tab.view.webContents.isAudioMuted()) {
      tab.view.webContents.setAudioMuted(false)
      this.mediaPaused = false
    }
  }

  private hideView(view: WebContentsView | null): void {
    if (!view) return
    try {
      if (!view.webContents.isDestroyed()) view.setVisible(false)
    } catch {
      // 窗口/视图已销毁
    }
  }

  private pauseAllMedia(): void {
    if (this.mediaPaused) return
    this.mediaPaused = true
    for (const tab of this.tabs.values()) this.pauseTab(tab)
  }

  private pauseTab(tab: TabRecord): void {
    const wc = tab.view?.webContents
    if (!wc || wc.isDestroyed()) return
    try {
      wc.setAudioMuted(true)
      void wc
        .executeJavaScript(
          '(() => { document.querySelectorAll("video,audio").forEach((el) => { try { el.pause() } catch (e) {} }) })()',
          false
        )
        .catch(() => undefined)
    } catch {
      // 页面已销毁
    }
  }

  private resumeActiveAudio(): void {
    this.mediaPaused = false
    const wc = this.activeTab()?.view?.webContents
    if (!wc || wc.isDestroyed()) return
    wc.setAudioMuted(false)
  }

  // ============ 地址栏编辑快照 / 缩略图 ============

  async beginAddressEdit(): Promise<BrowserCapture | null> {
    const tab = this.activeTab()
    let capture: BrowserCapture | null = null
    if (tab) capture = await this.captureTab(tab, Math.max(this.rect.width, 640))
    this.overlay = true
    this.applyLayout()
    return capture
  }

  endAddressEdit(): void {
    this.overlay = false
    this.applyLayout()
  }

  async capture(ids: string[]): Promise<Record<string, BrowserCapture | null>> {
    const result: Record<string, BrowserCapture | null> = {}
    let count = 0
    for (const id of ids) {
      if (count >= 12) break
      const tab = this.tabs.get(id)
      if (!tab) {
        result[id] = null
        continue
      }
      if (tab.incognito || tab.url === '' || !tab.view || tab.error || tab.suspended) {
        result[id] = null
        continue
      }
      count += 1
      result[id] = await this.captureTab(tab, MAX_CAPTURE_WIDTH)
    }
    return result
  }

  private async captureTab(tab: TabRecord, maxWidth: number): Promise<BrowserCapture | null> {
    const view = tab.view
    if (!view || tab.incognito || tab.url === '' || tab.suspended) return null
    const wc = view.webContents
    if (wc.isDestroyed()) return null
    if (tab.capturing) return null
    const urlAtStart = tab.url
    tab.capturing = true
    try {
      const bounds = view.getBounds()
      const width = Math.max(1, Math.round(bounds.width || this.rect.width))
      const height = Math.max(1, Math.round(bounds.height || this.rect.height))
      const image = await wc.capturePage({ x: 0, y: 0, width, height })
      if (tab.url !== urlAtStart) return null
      if (image.isEmpty()) return null
      const size = image.getSize()
      const targetWidth = Math.min(maxWidth, Math.max(1, size.width))
      const resized =
        targetWidth < size.width ? image.resize({ width: targetWidth, quality: 'good' }) : image
      const buffer = resized.toJPEG(72)
      if (buffer.length === 0) return null
      const finalSize = resized.getSize()
      return {
        dataUrl: `data:image/jpeg;base64,${buffer.toString('base64')}`,
        width: finalSize.width,
        height: finalSize.height
      }
    } catch (error) {
      logger.warn(
        'browser',
        `页面快照失败：${error instanceof Error ? error.message : String(error)}`
      )
      return null
    } finally {
      tab.capturing = false
    }
  }

  // ============ 页内查找 / 缩放 ============

  find(text: string, forward?: boolean, findNext?: boolean): void {
    const wc = this.activeTab()?.view?.webContents
    const query = text.trim()
    if (!wc || wc.isDestroyed()) return
    if (!query) {
      this.stopFind()
      return
    }
    this.findState = { matches: this.findState.matches, activeMatch: 0, text: query }
    wc.findInPage(query, {
      forward: forward !== false,
      findNext: findNext === true,
      matchCase: false
    })
  }

  stopFind(): void {
    const wc = this.activeTab()?.view?.webContents
    if (wc && !wc.isDestroyed()) wc.stopFindInPage('clearSelection')
    this.findState = { matches: 0, activeMatch: 0, text: '' }
    broadcast('evt:browser-find', this.findState)
  }

  zoom(action: 'in' | 'out' | 'reset'): { factor: number } {
    const wc = this.activeTab()?.view?.webContents
    if (!wc || wc.isDestroyed()) return { factor: 1 }
    const current = wc.getZoomFactor()
    const next =
      action === 'reset'
        ? 1
        : clamp(action === 'in' ? current * 1.1 : current / 1.1, ZOOM_MIN, ZOOM_MAX)
    wc.setZoomFactor(next)
    return { factor: Number(next.toFixed(2)) }
  }

  openExternal(url?: string): void {
    const target = (url ?? this.activeTab()?.url ?? '').trim()
    if (!isHttpUrl(target)) return
    void shell.openExternal(target)
  }

  // ============ 快捷键（网页内焦点） ============

  private handleInput(tab: TabRecord, event: Electron.Event, input: Input): void {
    if (input.type !== 'keyDown') return
    const isMac = process.platform === 'darwin'
    const primary = isMac ? input.meta : input.control
    const key = input.key.toLowerCase()

    if (primary && key === 't') {
      event.preventDefault()
      if (input.shift) this.reopenClosedTab()
      else this.newTab({ foreground: true })
      return
    }
    if (primary && key === 'w') {
      event.preventDefault()
      this.closeTab(tab.id)
      return
    }
    if (primary && key === 'l') {
      event.preventDefault()
      this.command('focus-address')
      return
    }
    if (primary && key === 'f') {
      event.preventDefault()
      this.command('find')
      return
    }
    if (primary && key === 'r') {
      event.preventDefault()
      this.reload(tab.id, input.shift)
      return
    }
    if (primary && key === 'tab') {
      event.preventDefault()
      this.cycleTab(input.shift ? -1 : 1)
      return
    }
    if (primary && (input.key === '=' || input.key === '+')) {
      event.preventDefault()
      this.zoom('in')
      return
    }
    if (primary && input.key === '-') {
      event.preventDefault()
      this.zoom('out')
      return
    }
    if (primary && input.key === '0') {
      event.preventDefault()
      this.zoom('reset')
      return
    }
    if (key === 'f5') {
      event.preventDefault()
      this.reload(tab.id, input.shift)
      return
    }
    if (input.alt && key === 'arrowleft') {
      event.preventDefault()
      this.back(tab.id)
      return
    }
    if (input.alt && key === 'arrowright') {
      event.preventDefault()
      this.forward(tab.id)
      return
    }
    if (key === 'escape' && tab.loading) {
      event.preventDefault()
      this.stop(tab.id)
    }
  }

  cycleTab(direction: 1 | -1): void {
    if (this.order.length === 0) return
    const index = this.activeId ? this.order.indexOf(this.activeId) : -1
    const next = (index + direction + this.order.length) % this.order.length
    const id = this.order[next]
    if (id) this.activateTab(id)
  }

  private command(command: BrowserCommand): void {
    broadcast('evt:browser-command', { command })
  }

  // ============ 原生菜单 ============

  private showLinkMenu(linkURL: string): void {
    const win = this.window ?? this.getWindow()
    if (!win) return
    const template: MenuItemConstructorOptions[] = [
      {
        label: '打开',
        click: () => {
          const tab = this.activeTab()
          if (tab) this.navigate(linkURL, tab.id)
        }
      },
      {
        label: '在新标签页中打开',
        click: () =>
          this.newTab({
            url: linkURL,
            foreground: settings.get('browser.openNewTabInForeground')
          })
      },
      { type: 'separator' },
      { label: '复制链接', click: () => clipboard.writeText(linkURL) },
      {
        label: '保存链接',
        click: () => {
          const wc = this.activeTab()?.view?.webContents
          if (wc && !wc.isDestroyed()) wc.downloadURL(linkURL)
        }
      }
    ]
    Menu.buildFromTemplate(template).popup({ window: win })
  }

  showMenu(x: number, y: number): void {
    const win = this.window ?? this.getWindow()
    if (!win) return
    const tab = this.activeTab()
    const template: MenuItemConstructorOptions[] = [
      {
        label: '新建标签页',
        accelerator: 'CmdOrCtrl+T',
        click: () => this.newTab({ foreground: true })
      },
      { label: '新建无痕标签页', click: () => this.newTab({ incognito: true, foreground: true }) },
      { label: '标签页总览', click: () => this.command('show-grid') },
      { type: 'separator' },
      {
        label: '后退',
        accelerator: 'Alt+Left',
        enabled: Boolean(tab?.suspended === false && (tab?.startEntry || this.canGoBack(tab))),
        click: () => this.back()
      },
      {
        label: '前进',
        enabled: Boolean(tab && (tab.suspended || this.canGoForward(tab))),
        click: () => this.forward()
      },
      {
        label: tab?.loading ? '停止' : '刷新',
        accelerator: 'F5',
        enabled: Boolean(tab && tab.url !== ''),
        click: () => (tab?.loading ? this.stop() : this.reload())
      },
      { label: '页内查找', accelerator: 'CmdOrCtrl+F', click: () => this.command('find') },
      {
        label: '缩放',
        submenu: [
          { label: '放大', click: () => this.zoom('in') },
          { label: '缩小', click: () => this.zoom('out') },
          { label: '实际大小', click: () => this.zoom('reset') }
        ]
      },
      { type: 'separator' },
      { label: '历史记录', click: () => this.command('show-history') },
      { label: '书签', click: () => this.command('show-bookmarks') },
      { label: '下载', click: () => this.command('downloads') },
      { type: 'separator' },
      {
        label: '在系统浏览器中打开',
        enabled: Boolean(tab?.url),
        click: () => this.openExternal()
      },
      { label: '浏览器设置', click: () => this.command('settings') }
    ]
    Menu.buildFromTemplate(template).popup({
      window: win,
      x: Math.max(0, Math.round(x)),
      y: Math.max(0, Math.round(y))
    })
  }

  private canGoBack(tab: TabRecord | null): boolean {
    if (!tab) return false
    if (tab.suspended) return false
    if (tab.url === '') return false
    return Boolean(tab.view?.webContents.navigationHistory.canGoBack()) || tab.startEntry
  }

  private canGoForward(tab: TabRecord | null): boolean {
    if (!tab) return false
    if (tab.suspended) return true
    if (tab.url === '') return false
    return Boolean(tab.view?.webContents.navigationHistory.canGoForward())
  }

  // ============ 下载接管 ============

  private handleDownload(item: DownloadItem): void {
    const folder = getDownloadsDir()
    try {
      mkdirSync(folder, { recursive: true })
    } catch {
      // 目录已存在或无权限时交给 Electron 报错
    }
    const filename = basename(item.getFilename() || 'download')
    const savePath = this.uniquePath(join(folder, filename))
    try {
      item.setSavePath(savePath)
    } catch {
      // 已由默认策略接管
    }
    const id = randomUUID()
    const task: BrowserDownload = {
      id,
      filename,
      url: item.getURL(),
      savePath,
      received: 0,
      total: item.getTotalBytes(),
      state: 'progressing',
      startedAt: Date.now()
    }
    this.downloadMap.set(id, { task, item })
    this.downloadOrder.push(id)
    this.emitDownloads()
    let lastBroadcast = 0

    item.on('updated', (_event, state) => {
      task.received = item.getReceivedBytes()
      task.total = item.getTotalBytes()
      if (state === 'interrupted') task.state = 'interrupted'
      const now = Date.now()
      if (now - lastBroadcast < 200) return
      lastBroadcast = now
      this.emitDownloads()
    })

    item.on('done', (_event, state) => {
      task.received = item.getReceivedBytes()
      task.total = item.getTotalBytes()
      task.state =
        state === 'completed' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'interrupted'
      const target = item.getSavePath() || savePath
      task.savePath = target
      this.emitDownloads()
      if (task.state === 'completed') {
        try {
          if (Notification.isSupported()) {
            new Notification({ title: '下载完成', body: task.filename }).show()
          }
        } catch {
          // 通知不可用时静默
        }
      }
    })
  }

  private uniquePath(file: string): string {
    // 同名文件追加 (1)/(2)…，不覆盖用户已有文件
    if (!existsSync(file)) return file
    const dot = file.lastIndexOf('.')
    const stem = dot > 0 ? file.slice(0, dot) : file
    const ext = dot > 0 ? file.slice(dot) : ''
    for (let index = 1; index < 1000; index += 1) {
      const candidate = `${stem} (${index})${ext}`
      if (!existsSync(candidate)) return candidate
    }
    return `${stem}-${Date.now()}${ext}`
  }

  downloads(): BrowserDownload[] {
    return this.downloadOrder
      .map((id) => this.downloadMap.get(id)?.task)
      .filter((task): task is BrowserDownload => Boolean(task))
      .map((task) => ({ ...task }))
  }

  private emitDownloads(): void {
    broadcast('evt:browser-downloads', this.downloads())
  }

  downloadAction(id: string, action: 'cancel' | 'open' | 'reveal' | 'remove'): BrowserDownload[] {
    const record = this.downloadMap.get(id)
    if (!record) return this.downloads()
    if (action === 'cancel') {
      try {
        record.item.cancel()
      } catch {
        // 已结束
      }
    } else if (action === 'open') {
      void shell.openPath(record.task.savePath)
    } else if (action === 'reveal') {
      shell.showItemInFolder(record.task.savePath)
    } else if (action === 'remove') {
      this.downloadMap.delete(id)
      this.downloadOrder = this.downloadOrder.filter((item) => item !== id)
      this.emitDownloads()
    }
    return this.downloads()
  }

  // ============ 数据清理 / 会话持久化 ============

  async clearData(kind: 'cache' | 'cookies' | 'history' | 'all'): Promise<void> {
    const sessions: Session[] = []
    if (this.persistSessionRef) sessions.push(this.persistSessionRef)
    for (const tab of this.tabs.values()) if (tab.session) sessions.push(tab.session)
    for (const ses of sessions) {
      try {
        if (kind === 'cache' || kind === 'all') await ses.clearCache()
        if (kind === 'cookies' || kind === 'all') {
          await ses.clearStorageData({
            storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage']
          })
        }
      } catch (error) {
        logger.warn(
          'browser',
          `清理浏览数据失败：${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
    if (kind === 'history' || kind === 'all') browserData.clearHistory()
    this.emit()
  }

  persistSession(): void {
    const tabs = this.order
      .map((id) => this.tabs.get(id))
      .filter((tab): tab is TabRecord => Boolean(tab))
      .filter((tab) => !tab.incognito)
      .map((tab) => ({ id: tab.id, url: tab.url, title: tab.title, favicon: tab.favicon }))
    const active = this.activeTab()
    settings.setMany({
      'browser.session.tabs': tabs,
      'browser.session.activeTabID': active && !active.incognito ? active.id : (tabs[0]?.id ?? null)
    })
  }

  flushSession(): void {
    if (!this.initialized) return
    this.persistSession()
  }

  /** 地址栏展示用：当前标签 URL（系统浏览器打开等场景） */
  activeUrl(): string {
    return this.activeTab()?.url ?? BROWSER_START_URL
  }
}

export const browsers = new BrowserService()
