/**
 * Tier C 透明控制窗（§4.3 / PC-201）：
 * mpv 原生窗口会盖住主窗口 DOM，控制层因此改由独立透明窗承载。
 * - 透明、无边框、置顶，位置与主窗口内容区完全重合；
 * - 默认 `setIgnoreMouseEvents(true, { forward: true })` 全窗穿透，
 *   渲染层悬停到控件上时再关闭穿透，避免挡住 mpv 画面上的点击；
 * - 仅 Tier C 会话存在期间显示，主窗口最小化/退出播放即隐藏。
 */
import { app, BrowserWindow } from 'electron'
import { join } from 'node:path'
import { logger } from '../utils/logger'

let overlay: BrowserWindow | null = null
let owner: BrowserWindow | null = null
let wanted = false
let interactive = false

function rendererUrl(): { url?: string; file?: string } {
  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && devUrl) return { url: `${devUrl}#overlay` }
  return { file: join(__dirname, '../renderer/index.html') }
}

function create(): BrowserWindow {
  const window = new BrowserWindow({
    width: 800,
    height: 600,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false
    }
  })
  window.setAlwaysOnTop(true, 'screen-saver')
  window.setIgnoreMouseEvents(true, { forward: true })
  const target = rendererUrl()
  if (target.url) void window.loadURL(target.url)
  else if (target.file) void window.loadFile(target.file, { hash: 'overlay' })
  window.on('closed', () => {
    if (overlay === window) overlay = null
  })
  window.webContents.on('did-fail-load', (_event, code, description) => {
    logger.warn('player', `Tier C 控制窗加载失败 ${code} ${description}`)
  })
  return window
}

function syncBounds(): void {
  if (!overlay || !owner || owner.isDestroyed() || overlay.isDestroyed()) return
  overlay.setBounds(owner.getContentBounds())
}

function ensureOverlay(): BrowserWindow {
  if (overlay && !overlay.isDestroyed()) return overlay
  overlay = create()
  return overlay
}

function applyInteractive(): void {
  if (!overlay || overlay.isDestroyed()) return
  overlay.setIgnoreMouseEvents(!interactive, { forward: true })
}

/** 进入 Tier C：创建并显示控制窗（需传入主窗口用于几何跟随） */
export function showPlayerOverlay(mainWindow: BrowserWindow | null): void {
  wanted = true
  owner = mainWindow
  if (!mainWindow || mainWindow.isDestroyed()) return
  const window = ensureOverlay()
  syncBounds()
  window.setAlwaysOnTop(true, 'screen-saver')
  if (!mainWindow.isMinimized()) {
    window.showInactive()
    window.moveTop()
  }
}

/** 退出 Tier C / 关闭播放：隐藏并重置穿透状态 */
export function hidePlayerOverlay(): void {
  wanted = false
  interactive = false
  if (overlay && !overlay.isDestroyed()) {
    overlay.hide()
    applyInteractive()
  }
}

export function setOverlayInteractive(value: boolean): void {
  interactive = value
  applyInteractive()
}

export function closePlayerOverlay(): void {
  wanted = false
  interactive = false
  owner = null
  if (overlay && !overlay.isDestroyed()) overlay.destroy()
  overlay = null
}

/** 主窗口几何/状态变化时同步（由 player-service 在 Tier C 期间挂载） */
type OverlayFollowEvent =
  | 'move'
  | 'resize'
  | 'maximize'
  | 'unmaximize'
  | 'enter-full-screen'
  | 'leave-full-screen'
  | 'restore'

interface FollowableWindow {
  on(event: OverlayFollowEvent, listener: () => void): unknown
  off(event: OverlayFollowEvent, listener: () => void): unknown
}

export const OVERLAY_FOLLOW_EVENTS: readonly OverlayFollowEvent[] = [
  'move',
  'resize',
  'maximize',
  'unmaximize',
  'enter-full-screen',
  'leave-full-screen',
  'restore'
]

export function attachOverlayFollow(mainWindow: BrowserWindow): () => void {
  const followable = mainWindow as unknown as FollowableWindow
  const follow = (): void => {
    if (!overlay || overlay.isDestroyed()) return
    syncBounds()
    if (wanted && !mainWindow.isMinimized()) overlay.moveTop()
  }
  for (const event of OVERLAY_FOLLOW_EVENTS) followable.on(event, follow)
  const onMinimize = (): void => {
    if (overlay && !overlay.isDestroyed()) overlay.hide()
  }
  const onRestore = (): void => {
    if (!wanted || !overlay || overlay.isDestroyed()) return
    syncBounds()
    overlay.showInactive()
    overlay.moveTop()
  }
  const onFocus = (): void => {
    if (!wanted || !overlay || overlay.isDestroyed()) return
    overlay.setAlwaysOnTop(true, 'screen-saver')
    if (!overlay.isVisible() && !mainWindow.isMinimized()) overlay.showInactive()
    overlay.moveTop()
  }
  const onBlur = (): void => {
    if (!overlay || overlay.isDestroyed()) return
    setTimeout(() => {
      if (!overlay || overlay.isDestroyed()) return
      if (mainWindow.isFocused() || overlay.isFocused()) return
      // 应用失焦时降低层级，避免透明窗盖住其他程序
      overlay.setAlwaysOnTop(false)
    }, 250)
  }
  mainWindow.on('minimize', onMinimize)
  mainWindow.on('restore', onRestore)
  mainWindow.on('focus', onFocus)
  mainWindow.on('blur', onBlur)
  const onOverlayFocus = (): void => {
    if (!overlay || overlay.isDestroyed()) return
    overlay.setAlwaysOnTop(true, 'screen-saver')
    overlay.moveTop()
  }
  const onOverlayBlur = (): void => {
    if (!overlay || overlay.isDestroyed()) return
    if (!mainWindow.isFocused()) overlay.setAlwaysOnTop(false)
  }
  overlay?.on('focus', onOverlayFocus)
  overlay?.on('blur', onOverlayBlur)
  return () => {
    for (const event of OVERLAY_FOLLOW_EVENTS) followable.off(event, follow)
    mainWindow.off('minimize', onMinimize)
    mainWindow.off('restore', onRestore)
    mainWindow.off('focus', onFocus)
    mainWindow.off('blur', onBlur)
    overlay?.off('focus', onOverlayFocus)
    overlay?.off('blur', onOverlayBlur)
  }
}
