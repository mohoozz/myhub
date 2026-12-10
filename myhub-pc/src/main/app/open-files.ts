/**
 * 文件关联待打开队列（PC-607）：
 * 启动早期的 `open-file` / 命令行参数先入队，等渲染层初始化完成后再取走；
 * 运行期第二实例传来的文件则直接广播，避免多一次往返。
 */
import { broadcast } from '../ipc/events'
import { getMainWindow } from '../window/main-window'

const pending: string[] = []

export function queueOpenFiles(files: string[]): void {
  if (files.length === 0) return
  const win = getMainWindow()
  if (win && !win.isDestroyed() && !win.webContents.isLoading()) {
    broadcast('evt:open-files', { files })
    return
  }
  pending.push(...files)
}

/** 渲染层就绪后取走启动期积压的文件（取走即清空，避免重复打开） */
export function takeOpenFiles(): string[] {
  return pending.splice(0, pending.length)
}
