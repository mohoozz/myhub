import { BrowserWindow } from 'electron'
import { eventChannel, type IpcEventChannel, type IpcEventOf } from '@shared/ipc'

/** 向所有存活窗口广播事件（渲染层通过 preload 白名单订阅） */
export function broadcast<C extends IpcEventChannel>(channel: C, payload: IpcEventOf<C>): void {
  const name = eventChannel(channel)
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    try {
      win.webContents.send(name, payload)
    } catch {
      // 窗口正在销毁时发送失败可忽略
    }
  }
}
