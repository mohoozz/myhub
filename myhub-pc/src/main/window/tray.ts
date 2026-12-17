/**
 * 系统托盘（PC-601）：图标 + 菜单（显示/隐藏、播放控制、设置、退出）。
 * 左键点击托盘图标始终显示并聚焦主窗口；关闭窗口是否进托盘由 `window.closeToTray` 决定。
 */
import { app, Menu, nativeImage, Tray } from 'electron'
import { join } from 'node:path'
import { settings } from '../settings/store'
import { broadcast } from '../ipc/events'
import { logger } from '../utils/logger'
import { markQuitting } from '../app/quit-state'
import { focusMainWindow, getMainWindow } from './main-window'

let tray: Tray | null = null

function iconPath(): string {
  const name = process.platform === 'win32' ? 'icon.ico' : 'icon.png'
  return app.isPackaged
    ? join(process.resourcesPath, 'resources', name)
    : join(app.getAppPath(), 'build', name)
}

function toggleWindow(): void {
  const win = getMainWindow()
  if (!win || win.isDestroyed()) return
  if (win.isVisible() && !win.isMinimized()) {
    win.hide()
  } else {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
  refreshTray()
}

/** 左键点击托盘图标：始终显示并聚焦主窗口（即使当前被其他应用遮挡） */
function showMainWindow(): void {
  const win = getMainWindow()
  if (!win || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.moveTop()
  win.focus()
  refreshTray()
}

function buildMenu(): Menu {
  const win = getMainWindow()
  const visible = Boolean(win && !win.isDestroyed() && win.isVisible() && !win.isMinimized())
  return Menu.buildFromTemplate([
    {
      label: visible ? '隐藏主窗口' : '显示主窗口',
      click: () => toggleWindow()
    },
    { type: 'separator' },
    {
      label: '播放 / 暂停',
      click: () => broadcast('evt:command', { command: 'player-toggle' })
    },
    {
      label: '下一个',
      click: () => broadcast('evt:command', { command: 'player-next' })
    },
    {
      label: '下载队列…',
      click: () => {
        const window = getMainWindow()
        if (window && !window.isDestroyed()) {
          if (window.isMinimized()) window.restore()
          window.show()
        }
        focusMainWindow()
        broadcast('evt:navigate', { page: 'settings', payload: { section: 'downloads' } })
      }
    },
    { type: 'separator' },
    {
      label: `桌面通知：${settings.get('notifications.enabled') ? '已开启' : '已关闭'}`,
      click: () => {
        settings.set('notifications.enabled', !settings.get('notifications.enabled'))
        refreshTray()
      }
    },
    {
      label: '设置…',
      click: () => {
        const window = getMainWindow()
        if (window && !window.isDestroyed()) {
          if (window.isMinimized()) window.restore()
          window.show()
        }
        focusMainWindow()
        broadcast('evt:navigate', { page: 'settings' })
      }
    },
    { type: 'separator' },
    {
      label: `退出 ${app.getName()}`,
      click: () => {
        markQuitting()
        app.quit()
      }
    }
  ])
}

export function refreshTray(): void {
  if (!tray || tray.isDestroyed()) return
  tray.setContextMenu(buildMenu())
}

export function createTray(): void {
  if (tray && !tray.isDestroyed()) return
  try {
    const image = nativeImage.createFromPath(iconPath())
    if (image.isEmpty()) {
      logger.warn('app', `托盘图标不可用：${iconPath()}`)
      return
    }
    tray = new Tray(process.platform === 'darwin' ? image.resize({ width: 18, height: 18 }) : image)
    tray.setToolTip(app.getName())
    tray.setContextMenu(buildMenu())
    tray.on('click', () => showMainWindow())
    tray.on('right-click', () => refreshTray())
    logger.info('app', '系统托盘已就绪')
  } catch (error) {
    logger.warn(
      'app',
      `系统托盘创建失败：${error instanceof Error ? error.message : String(error)}`
    )
  }
}

export function destroyTray(): void {
  if (tray && !tray.isDestroyed()) tray.destroy()
  tray = null
}
