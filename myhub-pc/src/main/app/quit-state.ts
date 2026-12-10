/**
 * 退出状态单例：`before-quit` 与「关闭到托盘」共用。
 * 单独成文件避免 lifecycle ↔ main-window 的循环依赖。
 */
let quitting = false

export function markQuitting(): void {
  quitting = true
}

export function isQuitting(): boolean {
  return quitting
}
