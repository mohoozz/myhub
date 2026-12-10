/**
 * 内置浏览器页面的专用 preload（PC-401）。
 * 原生 `WebContentsView` 的滚动不会经过主窗口渲染层，这里只做一件事：
 * 把页面滚动（滚轮 / 键盘 / 滚动条）节流上报主进程，用于工具栏「收起为胶囊」状态机。
 * 不向页面暴露任何 Node 能力。
 */
/// <reference lib="dom" />
import { ipcRenderer } from 'electron'

const MIN_INTERVAL_MS = 90
let lastReportAt = 0

function report(dy: number): void {
  const now = Date.now()
  if (now - lastReportAt < MIN_INTERVAL_MS) return
  lastReportAt = now
  try {
    ipcRenderer.send('myhub:browser-scroll', dy)
  } catch {
    // 视图销毁过程中发送失败可忽略
  }
}

window.addEventListener(
  'wheel',
  (event) => {
    if (event.deltaY !== 0) report(event.deltaY)
  },
  { passive: true, capture: true }
)

window.addEventListener(
  'scroll',
  () => {
    report(1)
  },
  { passive: true, capture: true }
)
