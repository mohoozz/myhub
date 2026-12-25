import { create } from 'zustand'
import type {
  ConnectionTestState,
  ConnectionView,
  FavoriteItem,
  ReadingProgressItem,
  TransferState
} from '@shared/types'
import type { DownloadQueueSnapshot } from '@shared/downloads'
import type { UpdateCheckResult } from '@shared/ipc'
import type { SettingsKey, SettingsSnapshot } from '@shared/settings'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { api, errorText } from '../lib/api'
import { baseName } from '../lib/paths'

export type PageId = 'reading' | 'favorites' | 'feed' | 'browse' | 'browser' | 'settings'

const PAGE_IDS: readonly PageId[] = [
  'reading',
  'favorites',
  'feed',
  'browse',
  'browser',
  'settings'
]

function isPageId(value: string): value is PageId {
  return (PAGE_IDS as readonly string[]).includes(value)
}

export interface ToastItem {
  id: number
  text: string
  kind: 'info' | 'error'
  action?: { label: string; run: () => void }
}

/** 「定位到原路径」请求：token 递增保证同一文件可重复触发（PC-109） */
export interface LocateTarget {
  connId: string
  path: string
  token: number
}

/** 全屏查看器（纯文本 / 图片 / 小说阅读器 / 漫画阅读器 / 网页预览） */
export interface ViewerTarget {
  kind: 'text' | 'image' | 'novel' | 'comic' | 'html'
  connId: string
  path: string
  /** 图片左右切换的同目录图片列表 */
  list?: string[]
  index?: number
}

/** 「正在打开」提示：文件打开到真正出画面之间给用户反馈 */
export interface OpeningTarget {
  connId: string
  path: string
  name: string
  kind: 'text' | 'image' | 'novel' | 'comic' | 'html' | 'media'
}

interface AppState {
  ready: boolean
  page: PageId
  previousPage: PageId
  settings: SettingsSnapshot
  connections: ConnectionView[]
  favorites: FavoriteItem[]
  reading: ReadingProgressItem[]
  transfers: TransferState[]
  /** 离线下载队列（PC-606） */
  downloads: DownloadQueueSnapshot
  downloadsOpen: boolean
  /** 自动更新状态（关于页 / 托盘共用） */
  updateStatus: UpdateCheckResult | null
  /** 当前显示器像素比：封面按 dpr 解码，跨屏拖动不糊 */
  dpr: number
  dark: boolean
  /** 应用锁：启动 / 最小化 / 锁屏后进入，验证通过才解除 */
  locked: boolean
  sidebarOpen: boolean
  resetToken: number
  settingsSection: string | null
  cheatSheetOpen: boolean
  locate: LocateTarget | null
  viewer: ViewerTarget | null
  opening: OpeningTarget | null
  toasts: ToastItem[]
  init(): Promise<void>
  navigate(page: PageId): void
  setSidebarOpen(open: boolean): void
  setLocked(locked: boolean): void
  setSetting<K extends SettingsKey>(key: K, value: SettingsSnapshot[K]): Promise<void>
  refreshConnections(): Promise<void>
  refreshFavorites(): Promise<void>
  refreshReading(): Promise<void>
  applyTestState(id: string, state: ConnectionTestState): void
  consumeSection(): string | null
  setCheatSheetOpen(open: boolean): void
  setDownloadsOpen(open: boolean): void
  applyDownloads(snapshot: DownloadQueueSnapshot): void
  refreshDownloads(): Promise<void>
  applyDpr(dpr: number): void
  requestLocate(connId: string, path: string): void
  clearLocate(): void
  openViewer(target: ViewerTarget): void
  closeViewer(): void
  beginOpening(target: OpeningTarget): void
  finishOpening(): void
  toast(text: string, kind?: 'info' | 'error', action?: ToastItem['action']): void
  dismissToast(id: number): void
}

let toastSeed = 0

function applyTheme(dark: boolean): void {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
}

/**
 * 首屏主题：主进程创建窗口前已按保存的偏好设置 nativeTheme.themeSource，
 * 因此 prefers-color-scheme 即最终主题；在首次渲染前同步写入，避免先白后黑。
 */
function resolveInitialDark(): boolean {
  const attr = document.documentElement.dataset.theme
  if (attr === 'dark') return true
  if (attr === 'light') return false
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

const initialDark = resolveInitialDark()
applyTheme(initialDark)

export const useApp = create<AppState>((set, get) => ({
  ready: false,
  page: 'reading',
  previousPage: 'reading',
  settings: { ...DEFAULT_SETTINGS },
  connections: [],
  favorites: [],
  reading: [],
  transfers: [],
  downloads: { tasks: [], activeId: null },
  downloadsOpen: false,
  updateStatus: null,
  dpr: window.devicePixelRatio || 1,
  dark: initialDark,
  locked: false,
  sidebarOpen: false,
  resetToken: 0,
  settingsSection: null,
  cheatSheetOpen: false,
  locate: null,
  viewer: null,
  opening: null,
  toasts: [],

  async init() {
    // 三路并行且互不牵连：任一查询失败只提示该路错误，其余照常渲染，
    // 避免单个 IPC 失败把列表整体清空成「还没有连接源」。
    const [settingsResult, connectionsResult, favoritesResult, readingResult] =
      await Promise.allSettled([
        api.settings.getAll().then(unwrapSettings),
        api.connections.list().then(unwrapConnections),
        api.favorites.list().then(unwrapFavorites),
        api.progress.list().then(unwrapReading)
      ])

    const failures: unknown[] = []
    if (settingsResult.status === 'fulfilled') {
      set({ settings: settingsResult.value })
      // 启用应用锁时先进入锁定态，避免启动瞬间露出内容
      try {
        const security = await api.security.status()
        if (security.ok && security.data.appLockEnabled && security.data.hasPin) {
          set({ locked: true })
        }
      } catch {
        // 安全状态查询失败不阻塞启动，后续手动上锁仍可用
      }
    } else failures.push(settingsResult.reason)
    if (connectionsResult.status === 'fulfilled') set({ connections: connectionsResult.value })
    else failures.push(connectionsResult.reason)
    if (favoritesResult.status === 'fulfilled') set({ favorites: favoritesResult.value })
    else failures.push(favoritesResult.reason)
    if (readingResult.status === 'fulfilled') set({ reading: readingResult.value })
    else failures.push(readingResult.reason)
    set({ ready: true })
    for (const failure of failures) get().toast(errorText(failure), 'error')

    const dark = await resolveDark(get().settings['app.themeMode'])
    set({ dark })
    applyTheme(dark)

    api.on('evt:theme-changed', ({ dark }) => {
      set({ dark })
      applyTheme(dark)
    })

    api.on('evt:settings-changed', ({ key, value }) => {
      set((state) => ({ settings: { ...state.settings, [key]: value } }))
    })

    api.on('evt:app-lock', ({ locked }) => set({ locked }))

    api.on('evt:connections-changed', (connections) => set({ connections }))

    api.on('evt:favorites-changed', (favorites) => set({ favorites }))

    // 进度上报 / 记录删除 / 文件改名移动 → 防抖重取「正在阅读」
    api.on('evt:progress-changed', () => scheduleReadingRefresh())

    api.on('evt:transfer', (state) =>
      set((current) => {
        const rest = current.transfers.filter((item) => item.id !== state.id)
        const next = [...rest, state].slice(-4)
        return { transfers: next }
      })
    )

    api.on('evt:connection-test', ({ id, state }) => get().applyTestState(id, state))

    // 离线下载队列：主进程按 350ms 节流广播整份快照，这里直接覆盖
    api.on('evt:downloads', (snapshot) => get().applyDownloads(snapshot))

    api.on('evt:update-status', (status) => set({ updateStatus: status }))

    // 跨屏拖动 / 系统缩放变化：只同步像素比，封面按新 dpr 重新解码
    api.on('evt:display-changed', ({ scaleFactor }) => get().applyDpr(scaleFactor))
    watchDpr()

    void get().refreshDownloads()

    api.on('evt:navigate', ({ page, payload }) => {
      // 播放器/音乐等全屏路由在对应里程碑接入前不落到导航页，避免出现无内容的白屏
      if (!isPageId(page)) return
      const section =
        payload && typeof payload === 'object' && 'section' in payload
          ? String((payload as { section?: unknown }).section ?? '')
          : null
      set({ settingsSection: section })
      get().navigate(page)
    })

    api.on('evt:log', () => {
      // 日志已在设置页按需读取，这里保持订阅以确认通道可用
    })
  },

  navigate(page) {
    const current = get().page
    if (current === page) {
      set((state) => ({ resetToken: state.resetToken + 1, sidebarOpen: false }))
      return
    }
    set({
      page,
      sidebarOpen: false,
      previousPage: current
    })
  },

  setSidebarOpen(open) {
    set({ sidebarOpen: open })
  },

  setLocked(locked) {
    set({ locked })
  },

  async setSetting(key, value) {
    const previous = get().settings[key]
    set((state) => ({ settings: { ...state.settings, [key]: value } }))
    try {
      const outcome = await api.settings.set(key, value)
      if (!outcome.ok) throw new Error(outcome.error.message)
      if (key === 'app.themeMode') {
        const dark = await resolveDark(value as SettingsSnapshot['app.themeMode'])
        set({ dark })
        applyTheme(dark)
      }
    } catch (error) {
      set((state) => ({ settings: { ...state.settings, [key]: previous } }))
      get().toast(errorText(error), 'error')
    }
  },

  async refreshConnections() {
    try {
      const list = unwrapConnections(await api.connections.list())
      set({ connections: list })
    } catch (error) {
      get().toast(errorText(error), 'error')
    }
  },

  applyTestState(id, state) {
    set((current) => ({
      connections: current.connections.map((connection) =>
        connection.id === id ? { ...connection, testState: state } : connection
      )
    }))
  },

  async refreshFavorites() {
    try {
      set({ favorites: unwrapFavorites(await api.favorites.list()) })
    } catch (error) {
      get().toast(errorText(error), 'error')
    }
  },

  async refreshReading() {
    // 进度上报很频繁：合并并发，失败不清空已有列表
    if (readingRefreshing) {
      readingRefreshAgain = true
      return
    }
    readingRefreshing = true
    try {
      set({ reading: unwrapReading(await api.progress.list()) })
    } catch (error) {
      get().toast(errorText(error), 'error')
    } finally {
      readingRefreshing = false
      if (readingRefreshAgain) {
        readingRefreshAgain = false
        void get().refreshReading()
      }
    }
  },

  requestLocate(connId, path) {
    set((current) => ({
      locate: { connId, path, token: (current.locate?.token ?? 0) + 1 }
    }))
  },

  clearLocate() {
    set({ locate: null })
  },

  openViewer(target) {
    // 打开即可给反馈：内容真正到位后由查看器调用 finishOpening()
    set({
      viewer: target,
      opening: {
        connId: target.connId,
        path: target.path,
        name: baseName(target.path),
        kind: target.kind
      }
    })
  },

  closeViewer() {
    set({ viewer: null, opening: null })
  },

  beginOpening(target) {
    set({ opening: target })
  },

  finishOpening() {
    if (get().opening) set({ opening: null })
  },

  consumeSection() {
    const section = get().settingsSection
    if (section !== null) set({ settingsSection: null })
    return section
  },

  setCheatSheetOpen(open) {
    set({ cheatSheetOpen: open })
  },

  setDownloadsOpen(open) {
    set({ downloadsOpen: open })
    // 打开面板时重新拉取一次：主进程会顺带检测已完成任务的本地文件是否还在
    if (open) void get().refreshDownloads()
  },

  applyDownloads(snapshot) {
    set({ downloads: snapshot })
  },

  async refreshDownloads() {
    try {
      const outcome = await api.downloads.list()
      if (!outcome.ok) throw new Error(outcome.error.message)
      set({ downloads: outcome.data })
    } catch {
      // 队列查询失败不打扰用户：托盘与设置页仍可重新拉取
    }
  },

  applyDpr(dpr) {
    const next = dpr > 0 ? dpr : 1
    if (Math.abs(get().dpr - next) < 0.01) return
    set({ dpr: next })
  },

  toast(text, kind = 'info', action) {
    const id = ++toastSeed
    set((state) => ({
      toasts: [...state.toasts.slice(-3), { id, text, kind, ...(action ? { action } : {}) }]
    }))
    const timeout = action ? 5000 : kind === 'error' ? 5000 : 2800
    window.setTimeout(() => get().dismissToast(id), timeout)
  },

  dismissToast(id) {
    set((state) => ({ toasts: state.toasts.filter((item) => item.id !== id) }))
  }
}))

async function resolveDark(mode: 'system' | 'light' | 'dark'): Promise<boolean> {
  if (mode === 'dark') return true
  if (mode === 'light') return false
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

function unwrapSettings(
  outcome: Awaited<ReturnType<typeof api.settings.getAll>>
): SettingsSnapshot {
  if (outcome.ok) return outcome.data
  throw new Error(outcome.error.message)
}

function unwrapConnections(
  outcome: Awaited<ReturnType<typeof api.connections.list>>
): ConnectionView[] {
  if (outcome.ok) return outcome.data
  throw new Error(outcome.error.message)
}

function unwrapFavorites(outcome: Awaited<ReturnType<typeof api.favorites.list>>): FavoriteItem[] {
  if (outcome.ok) return outcome.data
  throw new Error(outcome.error.message)
}

function unwrapReading(
  outcome: Awaited<ReturnType<typeof api.progress.list>>
): ReadingProgressItem[] {
  if (outcome.ok) return outcome.data
  throw new Error(outcome.error.message)
}

/** 进度上报高频触发：合并到一次重取，避免播放中反复打 IPC */
let readingRefreshTimer: number | null = null
let readingRefreshing = false
let readingRefreshAgain = false

let dprWatching = false

/** 监听像素比变化：系统缩放 / 窗口拖到另一块屏（媒体查询随 dpr 变化需重新注册） */
function watchDpr(): void {
  if (dprWatching) return
  dprWatching = true
  const update = (): void => useApp.getState().applyDpr(window.devicePixelRatio || 1)
  window.addEventListener('resize', update)
  const watch = (): void => {
    const query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
    const onChange = (): void => {
      query.removeEventListener('change', onChange)
      update()
      watch()
    }
    query.addEventListener('change', onChange)
  }
  watch()
}

function scheduleReadingRefresh(): void {
  if (readingRefreshTimer !== null) return
  readingRefreshTimer = window.setTimeout(() => {
    readingRefreshTimer = null
    void useApp.getState().refreshReading()
  }, 260)
}
