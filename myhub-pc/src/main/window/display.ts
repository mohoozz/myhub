/**
 * 多显示器 / HiDPI（PC-607）：跨屏拖动与缩放变化时广播当前显示器信息。
 * Electron 已按 `devicePixelRatio` 自动缩放窗口内容；渲染层据此按 dpr 请求更清晰的封面、
 * 并让播放器/阅读器重新测量布局（封面 size 与 CSS 尺寸解耦）。
 */
import { screen } from 'electron'
import type { Display } from 'electron'
import { broadcast } from '../ipc/events'
import { logger } from '../utils/logger'

let bound = false

function publish(display: Display, reason: string): void {
  broadcast('evt:display-changed', {
    displayId: display.id,
    scaleFactor: display.scaleFactor,
    width: display.size.width,
    height: display.size.height
  })
  logger.debug(
    'app',
    `显示器变化（${reason}）：#${display.id} ${display.size.width}x${display.size.height} @${display.scaleFactor}x`
  )
}

export function watchDisplays(): void {
  if (bound) return
  bound = true
  screen.on('display-metrics-changed', (_event, display, changedMetrics) => {
    publish(display, `metrics:${changedMetrics.join(',')}`)
  })
  screen.on('display-added', (_event, display) => publish(display, 'added'))
  screen.on('display-removed', (_event, display) => publish(display, 'removed'))
}
