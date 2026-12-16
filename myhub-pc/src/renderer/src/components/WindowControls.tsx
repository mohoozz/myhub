import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { Icon } from '../lib/icons'
import { usePlayer } from '../store/player-store'
import { useApp } from '../store/app-store'

/**
 * Windows / Linux 自绘窗口按钮（最小化 / 最大化 / 关闭）。
 *
 * 原生 titleBarOverlay 由系统单独合成：主进程一改颜色就立即重绘，而播放页要等渲染层
 * 下一帧才变黑，于是进入播放时右上角会闪一下黑块（或退出时闪白条）。自绘后按钮和页面
 * 在同一次绘制里，切换整窗黑页时不会出现两套配色错帧。macOS 保留原生交通灯，不渲染。
 */
export function WindowControls(): JSX.Element | null {
  const isMac = api.platform.isMac
  const [maximized, setMaximized] = useState(false)
  const fullscreen = usePlayer((state) => state.fullscreen)
  // 播放器整窗显示时隐藏右上角窗口按钮（退出播放由播放器自己的顶栏负责）
  const playerFull = usePlayer(
    (state) => state.session !== null && !state.floating && state.mode === 'full'
  )
  // 阅读器（文本 / 小说 / 漫画 / 网页 / 图片）铺满整窗，由阅读器自己的顶栏提供返回/关闭
  const viewer = useApp((state) => state.viewer !== null)
  // 整窗播放页（全屏页 / 悬浮小窗）使用深色按钮；mini 播放条时页面仍是亮色
  const dark = usePlayer(
    (state) => state.session !== null && (state.floating || state.mode === 'full')
  )

  useEffect(() => {
    if (isMac) return
    let alive = true
    void api.app.windowState().then((outcome) => {
      if (alive && outcome.ok) setMaximized(outcome.data.maximized)
    })
    return api.on('evt:window-state', ({ maximized: value }) => setMaximized(value))
  }, [isMac])

  if (isMac || fullscreen || playerFull || viewer) return null

  return (
    <div className={dark ? 'win-controls dark' : 'win-controls'}>
      <button
        type="button"
        className="win-btn"
        title="最小化"
        aria-label="最小化"
        onClick={() => void api.app.minimizeWindow()}
      >
        <Icon name="minus" size={13} />
      </button>
      <button
        type="button"
        className="win-btn"
        title={maximized ? '还原' : '最大化'}
        aria-label={maximized ? '还原' : '最大化'}
        onClick={() => void api.app.toggleMaximizeWindow()}
      >
        <Icon name={maximized ? 'win-restore' : 'win-max'} size={12} />
      </button>
      <button
        type="button"
        className="win-btn close"
        title="关闭"
        aria-label="关闭"
        onClick={() => void api.app.closeWindow()}
      >
        <Icon name="x" size={14} />
      </button>
    </div>
  )
}
