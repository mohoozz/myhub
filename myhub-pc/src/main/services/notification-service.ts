/**
 * 桌面通知（PC-604）：下载完成 / 离线缓存完成（动态更新接入后同源）。
 * - `notifications.enabled` 关闭后静默；
 * - 平台不支持（`Notification.isSupported()`）时无操作；
 * - 点击通知聚焦主窗口并跳转对应页面（路由事件复用 `evt:navigate`）。
 */
import { Notification } from 'electron'
import { settings } from '../settings/store'
import { broadcast } from '../ipc/events'
import { getMainWindow } from '../window/main-window'
import { logger } from '../utils/logger'

export interface DesktopNotification {
  title: string
  body: string
  /** 点击后跳转的导航页（默认设置页） */
  page?: string
  /** 设置页内的分区 */
  section?: string
}

export function notify(options: DesktopNotification): void {
  if (!settings.get('notifications.enabled')) return
  try {
    if (!Notification.isSupported()) return
    const notification = new Notification({
      title: options.title,
      body: options.body,
      silent: false
    })
    notification.on('click', () => {
      const win = getMainWindow()
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore()
        if (!win.isVisible()) win.show()
        win.focus()
      }
      broadcast('evt:navigate', {
        page: options.page ?? 'settings',
        payload: { section: options.section ?? 'downloads' }
      })
    })
    notification.show()
  } catch (error) {
    logger.warn(
      'app',
      `桌面通知发送失败：${error instanceof Error ? error.message : String(error)}`
    )
  }
}
