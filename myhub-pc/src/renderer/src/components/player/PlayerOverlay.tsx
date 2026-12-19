/**
 * Tier C 透明控制窗（§4.3 / PC-201）：
 * mpv 原生窗口无法被 DOM 覆盖，控制层在独立透明窗里渲染，位置与主窗口内容区重合。
 * - 默认整窗鼠标穿透，只有悬停在控件上时才接管鼠标（`player:overlayInteractive`）；
 * - 只镜像播放状态与下发命令，不持有 `<video>`；
 * - 主窗口进入 mini / 悬浮时隐藏，避免遮挡。
 */
import { useEffect, useRef } from 'react'
import { api } from '../../lib/api'
import { initPlayerBridge, usePlayer } from '../../store/player-store'
import { useApp } from '../../store/app-store'
import { PlayerChrome } from './PlayerChrome'
import { useChromeAutoHide } from './use-chrome-auto-hide'
import { usePlayerShortcuts } from './use-player-shortcuts'

const INTERACTIVE_SELECTOR =
  '.p-top, .p-bottom, .player-menu, .center-play, .center-lock, .p-error, .nexttip, .pbtn, .p-track'

export function PlayerOverlay(): JSX.Element | null {
  const session = usePlayer((state) => state.session)
  const floating = usePlayer((state) => state.floating)
  const settings = useApp((state) => state.settings)
  const interactiveRef = useRef(false)
  const draggingRef = useRef(false)

  useEffect(() => {
    document.documentElement.classList.add('player-overlay')
    void useApp.getState().init()
    initPlayerBridge({ mediaSession: false })
    const onUp = (): void => {
      draggingRef.current = false
    }
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mouseup', onUp)
      document.documentElement.classList.remove('player-overlay')
      void api.player.overlayInteractive(false).catch(() => undefined)
    }
  }, [])

  const justify = (value: boolean): void => {
    if (interactiveRef.current === value) return
    interactiveRef.current = value
    void api.player.overlayInteractive(value).catch(() => undefined)
  }

  const chromeAutoHide = useChromeAutoHide()

  // 穿透状态下依然会收到转发的 mousemove：据此判断是否该接管鼠标
  const onMouseMove = (event: React.MouseEvent<HTMLDivElement>): void => {
    chromeAutoHide.onMouseMove(event)
    if (draggingRef.current) return
    const element = document.elementFromPoint(event.clientX, event.clientY)
    justify(Boolean(element?.closest(INTERACTIVE_SELECTOR)))
  }

  const onMouseDown = (event: React.MouseEvent<HTMLDivElement>): void => {
    const element = document.elementFromPoint(event.clientX, event.clientY)
    if (element?.closest('.p-track')) {
      draggingRef.current = true
      justify(true)
    }
  }

  usePlayerShortcuts(Boolean(session))

  useEffect(() => {
    if (!floating) return
    if (!interactiveRef.current) return
    interactiveRef.current = false
    void api.player.overlayInteractive(false).catch(() => undefined)
  }, [floating])

  if (!session || session.engine !== 'mpv') return null

  const brightness = settings['reader.brightness'] < 0 ? 0.5 : settings['reader.brightness']
  const dim = Math.round((1 - brightness) * 60)

  return (
    <div
      className="player-layer full overlay"
      onMouseMove={onMouseMove}
      onMouseLeave={chromeAutoHide.onMouseLeave}
      onMouseDown={onMouseDown}
      onMouseUp={() => {
        draggingRef.current = false
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      <div className="player-full">
        <div className="player-dim" style={{ opacity: dim / 100 }} aria-hidden="true" />
        <PlayerChrome overlay />
      </div>
    </div>
  )
}
