import { app, BrowserWindow, nativeTheme, screen, shell } from 'electron'
import { join } from 'node:path'
import type { WindowBounds } from '@shared/types'
import { APP_NAME } from '@shared/constants'
import { settings } from '../settings/store'
import { logger } from '../utils/logger'
import { broadcast } from '../ipc/events'
import { isQuitting } from '../app/quit-state'
import { buildApplicationMenu } from './menu'
import { closeLoadingWindow } from './loading-window'
import { closePlayerOverlay } from './player-overlay'
import { htmlPreviews } from '../html-preview/service'

const DEFAULT_WIDTH = 1180
const DEFAULT_HEIGHT = 760
const MIN_WIDTH = 760
const MIN_HEIGHT = 520

let mainWindow: BrowserWindow | null = null
let boundsTimer: NodeJS.Timeout | null = null
let floating = false
let preFloatBounds: WindowBounds | null = null

export function isFloating(): boolean {
  return floating
}

const FLOAT_WIDTH = 420
const FLOAT_HEIGHT = 280

/** 主窗口自身变形为置顶悬浮小窗（PC-603）：同一浏览器窗口，播放元素不重建 */
export function enterFloatMode(): void {
  const win = mainWindow
  if (!win || win.isDestroyed() || floating) return
  const current = win.getBounds()
  preFloatBounds = {
    x: current.x,
    y: current.y,
    width: current.width,
    height: current.height
  }
  const saved = settings.get('window.miniBounds')
  const area = screen.getDisplayMatching(current).workArea
  const bounds: WindowBounds = saved
    ? {
        x: Math.min(Math.max(saved.x ?? area.x, area.x), area.x + area.width - saved.width),
        y: Math.min(Math.max(saved.y ?? area.y, area.y), area.y + area.height - saved.height),
        width: saved.width,
        height: saved.height
      }
    : {
        x: area.x + area.width - FLOAT_WIDTH - 24,
        y: area.y + area.height - FLOAT_HEIGHT - 24,
        width: FLOAT_WIDTH,
        height: FLOAT_HEIGHT
      }
  floating = true
  win.setMinimumSize(320, 180)
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setBounds(bounds)
  broadcast('evt:player-float', { floating: true })
}

export function exitFloatMode(): void {
  const win = mainWindow
  if (!win || win.isDestroyed() || !floating) return
  floating = false
  win.setAlwaysOnTop(false)
  win.setMinimumSize(MIN_WIDTH, MIN_HEIGHT)
  if (preFloatBounds) {
    win.setBounds(preFloatBounds)
    preFloatBounds = null
  }
  broadcast('evt:player-float', { floating: false })
}

export function toggleFloatMode(): void {
  if (floating) exitFloatMode()
  else enterFloatMode()
}

export function getMainWindow(): BrowserWindow | null {
  return mainWindow
}

/** 任务栏图标可见性：开启「不在任务栏显示」时仅保留托盘入口 */
export function applyTaskbarVisibility(): void {
  const win = mainWindow
  if (!win || win.isDestroyed()) return
  win.setSkipTaskbar(settings.get('window.hideFromTaskbar'))
}

/** 隐藏主窗口到托盘（统一处理最小化/关闭到托盘） */
export function hideToTray(reason: string): void {
  const win = mainWindow
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.hide()
  logger.info('app', reason)
}

function safeBounds(): WindowBounds {
  const saved = settings.get('window.bounds')
  if (saved) {
    const visible = screen.getAllDisplays().some((display) => {
      const area = display.workArea
      const x = saved.x ?? area.x
      const y = saved.y ?? area.y
      return (
        x < area.x + area.width - 80 &&
        y < area.y + area.height - 80 &&
        x + saved.width > area.x + 20 &&
        y + saved.height > area.y + 20
      )
    })
    if (visible) return saved
  }
  const area = screen.getPrimaryDisplay().workArea
  return {
    width: Math.min(DEFAULT_WIDTH, area.width - 80),
    height: Math.min(DEFAULT_HEIGHT, area.height - 80)
  }
}

function persistBounds(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  if (floating) {
    settings.set('window.miniBounds', win.getBounds())
    settings.scheduleFlush(400)
    return
  }
  const maximized = win.isMaximized()
  const bounds = maximized ? settings.get('window.bounds') : win.getBounds()
  const payload: { 'window.bounds'?: WindowBounds; 'window.maximized': boolean } = {
    'window.maximized': maximized
  }
  if (bounds) {
    payload['window.bounds'] = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height
    }
  }
  settings.setMany(payload)
  settings.scheduleFlush(400)
}

function schedulePersist(win: BrowserWindow): void {
  if (boundsTimer) clearTimeout(boundsTimer)
  boundsTimer = setTimeout(() => {
    boundsTimer = null
    persistBounds(win)
  }, 400)
  boundsTimer.unref?.()
}

/** 主题：三态（system/light/dark）与背景色同步，防窗口白闪 */
export function applyTheme(mode: 'system' | 'light' | 'dark'): void {
  nativeTheme.themeSource = mode
  const dark = nativeTheme.shouldUseDarkColors
  mainWindow?.setBackgroundColor(dark ? '#000000' : '#FFFFFF')
  broadcast('evt:theme-changed', { dark })
}

export function createMainWindow(): BrowserWindow {
  const bounds = safeBounds()
  const dark = nativeTheme.shouldUseDarkColors
  const isMac = process.platform === 'darwin'

  const win = new BrowserWindow({
    ...bounds,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    skipTaskbar: settings.get('window.hideFromTaskbar'),
    title: APP_NAME,
    // 开发态窗口/任务栏图标（打包后由 electron-builder 写入 exe，无需此参数）
    // Windows 用多尺寸 .ico，让系统按槽位挑合适的位图，避免小尺寸被拉伸发糊
    ...(app.isPackaged
      ? {}
      : {
          icon: join(
            app.getAppPath(),
            'build',
            process.platform === 'win32' ? 'icon.ico' : 'icon.png'
          )
        }),
    backgroundColor: dark ? '#000000' : '#FFFFFF',
    ...(isMac
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 14, y: 12 } }
      : {
          // Windows / Linux 不使用原生 Window Controls Overlay：右上角最小化/最大化/关闭
          // 由渲染层自绘（WindowControls），才能和整窗黑色播放页在同一帧切换，
          // 避免原生覆盖层先变黑、页面下一帧才变黑造成的闪烁
          titleBarStyle: 'hidden' as const
        }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false
    }
  })

  win.once('ready-to-show', () => {
    if (settings.get('window.maximized')) win.maximize()
    win.show()
    closeLoadingWindow()
  })

  win.on('resize', () => schedulePersist(win))
  win.on('move', () => schedulePersist(win))
  win.on('maximize', () => {
    schedulePersist(win)
    broadcast('evt:window-state', { maximized: true })
  })
  win.on('unmaximize', () => {
    schedulePersist(win)
    broadcast('evt:window-state', { maximized: false })
  })
  win.on('close', (event) => {
    // 关闭到托盘（PC-601）：真正退出（托盘「退出」/ 应用退出）时放行
    if (
      (settings.get('window.closeToTray') || settings.get('window.hideFromTaskbar')) &&
      !isQuitting()
    ) {
      event.preventDefault()
      hideToTray('窗口已隐藏到系统托盘')
      return
    }
    if (boundsTimer) {
      clearTimeout(boundsTimer)
      boundsTimer = null
    }
    persistBounds(win)
  })

  win.on('enter-full-screen', () => broadcast('evt:player-fullscreen', { fullscreen: true }))
  win.on('leave-full-screen', () => broadcast('evt:player-fullscreen', { fullscreen: false }))

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null
    floating = false
    // 主窗口关闭时一并销毁 Tier C 控制窗，避免留下无宿主的置顶透明窗
    closePlayerOverlay()
  })

  // 「最小化自动进迷你悬浮窗」：运行期修改立即生效（每次事件读取设置）
  win.on('minimize', () => {
    // 应用锁开启「最小化上锁」时先上锁，返回窗口需重新验证
    if (settings.get('security.appLockEnabled') && settings.get('security.lockOnMinimize')) {
      broadcast('evt:app-lock', { locked: true })
    }
    // 仅托盘模式：最小化即隐藏到托盘
    if (settings.get('window.hideFromTaskbar')) {
      setTimeout(() => {
        if (win.isDestroyed()) return
        hideToTray('窗口最小化后已隐藏到系统托盘')
      }, 0)
      return
    }
    if (!settings.get('player.autoFloatOnMinimize')) return
    if (settings.get('security.lockOnMinimize')) return
    if (floating) return
    setTimeout(() => {
      if (win.isDestroyed() || !win.isMinimized()) return
      win.restore()
      enterFloatMode()
    }, 0)
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  // 渲染层只允许停留在自身页面；外链一律交给系统浏览器（安全基线 §13.2）
  win.webContents.on('will-navigate', (event, url) => {
    const current = win.webContents.getURL()
    if (url !== current) {
      try {
        const from = new URL(current)
        const to = new URL(url)
        // 同源导航（dev server / 同一 file 页面）放行，其余拦截
        const sameOrigin =
          from.origin === 'null'
            ? from.protocol === to.protocol && from.pathname === to.pathname
            : from.origin === to.origin
        if (!sameOrigin) throw new Error('cross-origin')
      } catch {
        event.preventDefault()
        if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
      }
    }
  })

  // 主窗不需要任何网页权限（摄像头 / 麦克风 / 地理位置 / 通知等一律拒绝）
  win.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false)
  )
  win.webContents.session.setPermissionCheckHandler(() => false)

  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && rendererUrl) {
    void win.loadURL(rendererUrl)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  win.webContents.on('render-process-gone', (_event, details) => {
    logger.error('lifecycle', `渲染进程异常退出：${details.reason}（exitCode=${details.exitCode}）`)
  })

  win.webContents.on('did-fail-load', (_event, code, description, url) => {
    logger.error('lifecycle', `页面加载失败 ${code} ${description} ${url}`)
  })

  // 鼠标侧键（Windows 的 back / forward）→ 浏览页返回上一级
  win.on('app-command', (_event, command) => {
    if (command === 'browser-backward') broadcast('evt:command', { command: 'browse-back' })
  })

  // Ctrl+W / Alt+F4 不直接关窗，转交业务层决策（浏览器标签关闭 / mini、播放器拦截）
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const key = input.key.toLowerCase()
    const primary = isMac ? input.meta : input.control
    // 网页预览的 iframe 拿到焦点后按键不会冒泡到父页面：在主进程统一接 Esc 关闭
    if (
      key === 'escape' &&
      !input.control &&
      !input.meta &&
      !input.alt &&
      !input.shift &&
      htmlPreviews.isActive()
    ) {
      event.preventDefault()
      broadcast('evt:command', { command: 'html-close' })
      return
    }
    if (primary && key === 'w') {
      event.preventDefault()
      broadcast('evt:command', { command: 'close-tab' })
      return
    }
    if (!isMac && input.alt && key === 'f4') {
      event.preventDefault()
      broadcast('evt:command', { command: 'window-close' })
    }
  })

  buildApplicationMenu(win)
  mainWindow = win
  applyTaskbarVisibility()
  nativeTheme.on('updated', () => {
    const nowDark = nativeTheme.shouldUseDarkColors
    mainWindow?.setBackgroundColor(nowDark ? '#000000' : '#FFFFFF')
    broadcast('evt:theme-changed', { dark: nowDark })
  })

  return win
}

export function focusMainWindow(): void {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (!mainWindow.isVisible()) mainWindow.show()
  mainWindow.focus()
}
