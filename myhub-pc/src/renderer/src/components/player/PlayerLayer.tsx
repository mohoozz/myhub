/**
 * 播放器宿主（§4.3 / §4.4 / PC-603）：
 * - `<video>` 由本组件命令式创建一次，full / mini / 悬浮窗之间只移动容器，
 *   切换不重建、currentTime 连续、readyState 不回落；
 * - Tier B 走回环 fMP4 流（时间轴归零，用 sourceOffset 映射回绝对位置）；
 * - 鼠标移动立即显示控制层（不防抖），3s 自动隐藏；
 * - 键盘映射走全局快捷键表（player 上下文）。
 */
import { useEffect, useRef, useState } from 'react'
import { probeMime } from '@shared/codec'
import { Icon } from '../../lib/icons'
import { api } from '../../lib/api'
import {
  getVideoElement,
  initPlayerBridge,
  offsetFromRemuxUrl,
  resetSourceOffset,
  setSourceOffset,
  setVideoElement,
  usePlayer
} from '../../store/player-store'
import { useApp } from '../../store/app-store'
import { PlayerChrome } from './PlayerChrome'
import { usePlayerShortcuts } from './use-player-shortcuts'

const SUBTITLE_EXTS = ['srt', 'ass', 'ssa', 'vtt']

function bufferedEndOf(video: HTMLVideoElement): number {
  const ranges = video.buffered
  if (ranges.length === 0) return 0
  return ranges.end(Math.max(0, ranges.length - 1))
}

async function loadSource(video: HTMLVideoElement, url: string): Promise<void> {
  await new Promise<void>((resolve) => {
    const done = (): void => {
      video.removeEventListener('loadedmetadata', done)
      resolve()
    }
    video.addEventListener('loadedmetadata', done, { once: true })
    video.src = url
    video.load()
  })
}

/** 起播前能力预判：`canPlayType` + `MediaSource.isTypeSupported` 任一通过即放行 */
function mimeSupported(video: HTMLVideoElement, mime: string): boolean {
  if (video.canPlayType(mime)) return true
  try {
    return typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported(mime)
  } catch {
    return false
  }
}

export function PlayerLayer(): JSX.Element | null {
  const session = usePlayer((state) => state.session)
  const mode = usePlayer((state) => state.mode)
  const floating = usePlayer((state) => state.floating)
  const fullscreen = usePlayer((state) => state.fullscreen)
  const time = usePlayer((state) => state.time)
  const duration = usePlayer((state) => state.duration)
  const muted = usePlayer((state) => state.muted)
  const volume = usePlayer((state) => state.volume)
  const playing = usePlayer((state) => state.status?.phase === 'playing')
  const settings = useApp((state) => state.settings)

  const rootRef = useRef<HTMLDivElement>(null)
  const fullSlotRef = useRef<HTMLDivElement>(null)
  const miniSlotRef = useRef<HTMLDivElement>(null)
  const floatSlotRef = useRef<HTMLDivElement>(null)
  const fastRef = useRef(false)
  const [volumeDragging, setVolumeDragging] = useState(false)
  const [volumeWheelTip, setVolumeWheelTip] = useState(false)
  const [volumeHovered, setVolumeHovered] = useState(false)
  const wheelTipTimer = useRef<number | null>(null)
  const lastVolumeRef = useRef(volume)

  useEffect(
    () => () => {
      if (wheelTipTimer.current !== null) window.clearTimeout(wheelTipTimer.current)
    },
    []
  )

  // 音量变化（滚轮 / 快捷键 / 原生滑块）时在 mini 播放条上短暂显示百分比气泡；
  // 拖动滑块的场景由 volumeDragging 控制，不在这里重复触发
  useEffect(() => {
    if (lastVolumeRef.current === volume) return
    lastVolumeRef.current = volume
    if (mode !== 'mini' || floating || volumeDragging) return
    setVolumeWheelTip(true)
    if (wheelTipTimer.current !== null) window.clearTimeout(wheelTipTimer.current)
    wheelTipTimer.current = window.setTimeout(() => {
      wheelTipTimer.current = null
      setVolumeWheelTip(false)
    }, 1200)
  }, [volume, mode, floating, volumeDragging])

  useEffect(() => {
    initPlayerBridge()
  }, [])

  useEffect(() => {
    if (!volumeDragging) return
    const stop = (): void => setVolumeDragging(false)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
    window.addEventListener('blur', stop)
    return () => {
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
      window.removeEventListener('blur', stop)
    }
  }, [volumeDragging])

  // 同一个 <video> 元素：命令式创建，避免 React 重挂载导致流中断
  useEffect(() => {
    const video = document.createElement('video')
    video.className = 'player-video'
    video.playsInline = true
    video.preload = 'auto'
    video.setAttribute('disablepictureinpicture', '')
    const state = (): ReturnType<typeof usePlayer.getState> => usePlayer.getState()
    const onTime = (): void => state().videoTime(video.currentTime, bufferedEndOf(video))
    const onPlay = (): void => usePlayer.setState({ desiredPlay: true })
    const onPlaying = (): void => state().videoPlay()
    const onPause = (): void => state().videoPause()
    const onWaiting = (): void => state().videoWaiting()
    const onEnded = (): void => state().videoEnded()
    const onSeeked = (): void => state().videoSeeked()
    const onError = (): void => {
      // 主动清空 src 时也会触发 error，只有真实媒体错误才上报
      if (!video.error) return
      state().videoError(video.error.message || '媒体解码或网络读取失败')
    }
    video.addEventListener('timeupdate', onTime)
    video.addEventListener('progress', onTime)
    video.addEventListener('play', onPlay)
    video.addEventListener('playing', onPlaying)
    video.addEventListener('pause', onPause)
    video.addEventListener('waiting', onWaiting)
    video.addEventListener('stalled', onWaiting)
    video.addEventListener('ended', onEnded)
    video.addEventListener('seeked', onSeeked)
    video.addEventListener('error', onError)
    setVideoElement(video)
    return () => {
      video.removeEventListener('timeupdate', onTime)
      video.removeEventListener('progress', onTime)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('playing', onPlaying)
      video.removeEventListener('pause', onPause)
      video.removeEventListener('waiting', onWaiting)
      video.removeEventListener('stalled', onWaiting)
      video.removeEventListener('ended', onEnded)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('error', onError)
      video.pause()
      video.removeAttribute('src')
      video.load()
      setVideoElement(null)
    }
  }, [])

  // 容器切换：仅移动节点，不重建播放元素
  useEffect(() => {
    const video = getVideoElement()
    const target = floating
      ? floatSlotRef.current
      : mode === 'mini'
        ? miniSlotRef.current
        : fullSlotRef.current
    if (!video || !target) return
    if (video.parentElement !== target) target.appendChild(video)
  }, [mode, floating, session])

  // 会话来源：Tier A 直连 / Tier B 重封装流 / Tier C 交给 mpv
  useEffect(() => {
    const video = getVideoElement()
    if (!video) return
    if (!session) {
      video.pause()
      video.removeAttribute('src')
      video.dataset.sourceKey = ''
      video.load()
      resetSourceOffset()
      return
    }
    if (session.engine === 'mpv') {
      video.pause()
      video.removeAttribute('src')
      video.dataset.sourceKey = ''
      video.load()
      resetSourceOffset()
      return
    }
    const url = session.tier === 'B' ? session.remuxUrl : session.sourceUrl
    if (!url) return
    // 起播前预判：Tier B 用 codec 级 MIME，Tier A 只看容器 MIME；失败交给主进程降级
    const probeCheck = session.tier === 'B' ? probeMime('video/mp4', session.probe) : session.mime
    if (!mimeSupported(video, probeCheck)) {
      void usePlayer.getState().videoUnsupported('当前解码层不支持该媒体的编码，正在尝试兼容播放')
      return
    }
    const key = `${session.id}|${url}`
    if (video.dataset.sourceKey === key) return
    video.dataset.sourceKey = key
    const offset = session.tier === 'B' ? offsetFromRemuxUrl(url) : 0
    if (session.tier === 'B') setSourceOffset(offset)
    else resetSourceOffset()
    void (async (): Promise<void> => {
      await loadSource(video, url)
      if (video.dataset.sourceKey !== key) return
      const local = session.tier === 'B' ? Math.max(0, session.startAt - offset) : session.startAt
      const limit = Number.isFinite(video.duration) ? video.duration - 0.3 : local
      if (local > 0.5 && local < limit) video.currentTime = local
      if (usePlayer.getState().desiredPlay) {
        void video.play().catch(() => undefined)
      }
    })()
  }, [session?.id, session?.tier, session?.remuxUrl, session?.sourceUrl, session?.engine, session])

  // 全屏（元素级，Esc 由 Chromium 原生退出并同步回 store）；Tier C 由主窗口全屏，控制窗跟随
  useEffect(() => {
    if (session?.engine === 'mpv') return
    const element = rootRef.current
    if (!element) return
    if (fullscreen && document.fullscreenElement !== element) {
      void element.requestFullscreen().catch(() => usePlayer.getState().setFullscreenState(false))
      return
    }
    if (!fullscreen && document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined)
    }
  }, [fullscreen, session?.engine])

  useEffect(() => {
    const onChange = (): void => {
      usePlayer.getState().setFullscreenState(document.fullscreenElement !== null)
    }
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  // 滚轮音量：必须非 passive 才能阻止页面滚动。
  // 根节点只在有会话时渲染，首次挂载时 rootRef 还是空的，所以依赖会话存在性重新绑定，
  // 否则监听永远挂不上（表现为「滚轮没反应」）。
  const hasSession = session !== null
  useEffect(() => {
    const element = rootRef.current
    if (!element) return
    const onWheel = (event: WheelEvent): void => {
      const state = usePlayer.getState()
      if (!state.session || state.locked) return
      event.preventDefault()
      // 单次滚动一格 = 5%（跟随设置里的音量步长，默认 0.05）
      const step = useApp.getState().settings['player.volumeStep'] || 0.05
      state.adjustVolume(event.deltaY < 0 ? step : -step)
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [hasSession])

  const beginFast = (): void => {
    const video = getVideoElement()
    if (!video || fastRef.current) return
    if (usePlayer.getState().session?.engine === 'mpv') return
    fastRef.current = true
    video.playbackRate = 2
    usePlayer.getState().showFeedback('forward', '2×', '快进')
  }

  const endFast = (): void => {
    const video = getVideoElement()
    if (!video || !fastRef.current) return
    fastRef.current = false
    video.playbackRate = usePlayer.getState().rate
  }

  const onSurfaceClick = (): void => {
    const state = usePlayer.getState()
    if (state.locked) {
      state.showLockHint()
      return
    }
    state.togglePlay()
  }

  usePlayerShortcuts(Boolean(session))

  const onDrop = (event: React.DragEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const files = Array.from(event.dataTransfer.files).filter((file) =>
      SUBTITLE_EXTS.includes(file.name.split('.').pop()?.toLowerCase() ?? '')
    )
    if (files.length === 0) return
    void (async (): Promise<void> => {
      for (const file of files) {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer())
          const outcome = await api.player.loadSubtitleBytes(file.name, bytes)
          if (outcome.ok) {
            await usePlayer.getState().selectSubtitle(outcome.data.id)
            useApp.getState().toast(`已加载字幕：${file.name}`)
          } else {
            useApp.getState().toast(outcome.error.message, 'error')
          }
        } catch (error) {
          useApp.getState().toast(error instanceof Error ? error.message : String(error), 'error')
        }
      }
    })()
  }

  if (!session) return null

  const brightness = settings['reader.brightness'] < 0 ? 0.5 : settings['reader.brightness']
  const dim = Math.round((1 - brightness) * 60)
  const percent = duration > 0 ? Math.max(0, Math.min(1, time / duration)) : 0

  return (
    <div
      ref={rootRef}
      className={[
        'player-layer',
        floating ? 'float' : mode,
        session.mediaType === 'audio' ? 'audio' : 'video'
      ].join(' ')}
      onDrop={onDrop}
      onDragOver={(event) => event.preventDefault()}
    >
      {floating ? (
        <div
          className="player-float"
          onMouseMove={() => usePlayer.getState().pokeChrome()}
          onClick={onSurfaceClick}
          onDoubleClick={() => void usePlayer.getState().toggleFloat()}
          onContextMenu={(event) => {
            event.preventDefault()
            void usePlayer.getState().toggleFloat()
          }}
        >
          <div className="player-stage" ref={floatSlotRef} />
          <div className="float-bar">
            <button
              type="button"
              className="pbtn"
              aria-label={playing ? '暂停' : '播放'}
              onClick={(event) => {
                event.stopPropagation()
                usePlayer.getState().togglePlay()
              }}
            >
              <Icon name={playing ? 'pause' : 'play'} size={16} />
            </button>
            <span className="float-title">{session.title || session.name}</span>
            <button
              type="button"
              className="pbtn"
              aria-label="回到主窗口"
              onClick={(event) => {
                event.stopPropagation()
                void usePlayer.getState().toggleFloat()
              }}
            >
              <Icon name="maximize" size={15} />
            </button>
            <button
              type="button"
              className="pbtn"
              aria-label="关闭播放"
              onClick={(event) => {
                event.stopPropagation()
                void usePlayer.getState().close()
              }}
            >
              <Icon name="x" size={15} />
            </button>
          </div>
          <div className="float-progress" aria-hidden="true">
            <i style={{ width: `${percent * 100}%` }} />
          </div>
        </div>
      ) : mode === 'mini' ? (
        <div
          className="player-mini"
          role="region"
          aria-label="mini 播放条"
          onClick={() => usePlayer.getState().setMode('full')}
        >
          <div
            className={session.mediaType === 'audio' ? 'mini-stage audio' : 'mini-stage'}
            ref={miniSlotRef}
          >
            {/* 预览框只承载画面本身：视频是同一个 <video> 的实时画面，
                音频只铺封面图；不再叠任何占位图标/按钮（无封面时留不透明底色） */}
            {session.mediaType === 'audio' && session.coverUrl ? (
              <img className="mini-cover" src={session.coverUrl} alt="" draggable={false} />
            ) : null}
          </div>
          <div className="mini-meta">
            <div className="mini-title">{session.title || session.name}</div>
            <div className="mini-sub">
              {session.mediaType === 'audio' ? '音频' : '正在播放'} · {Math.round(percent * 100)}%
            </div>
          </div>
          <div className="mini-actions">
            <div
              className="mini-volume"
              onMouseEnter={() => setVolumeHovered(true)}
              onMouseLeave={() => setVolumeHovered(false)}
            >
              <button
                type="button"
                className="pbtn"
                aria-label={muted ? '取消静音' : '静音'}
                title={muted ? '取消静音' : '静音'}
                onClick={(event) => {
                  event.stopPropagation()
                  usePlayer.getState().toggleMute()
                }}
              >
                <Icon name={muted || volume === 0 ? 'volume-x' : 'volume'} size={16} />
              </button>
              <div className="mini-volume-slider">
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={muted ? 0 : volume}
                  aria-label="音量"
                  onClick={(event) => event.stopPropagation()}
                  onPointerDown={(event) => {
                    event.stopPropagation()
                    setVolumeDragging(true)
                  }}
                  onChange={(event) => usePlayer.getState().setVolume(Number(event.target.value))}
                />
                {volumeDragging || volumeWheelTip || volumeHovered ? (
                  <span className="mini-volume-tip">{Math.round((muted ? 0 : volume) * 100)}%</span>
                ) : null}
              </div>
            </div>
            <button
              type="button"
              className="pbtn"
              aria-label={playing ? '暂停' : '播放'}
              onClick={(event) => {
                event.stopPropagation()
                usePlayer.getState().togglePlay()
              }}
            >
              <Icon name={playing ? 'pause' : 'play'} size={16} />
            </button>
            <button
              type="button"
              className="pbtn"
              aria-label="展开播放器"
              onClick={(event) => {
                event.stopPropagation()
                usePlayer.getState().setMode('full')
              }}
            >
              <Icon name="maximize" size={15} />
            </button>
            <button
              type="button"
              className="pbtn"
              aria-label="关闭播放"
              onClick={(event) => {
                event.stopPropagation()
                void usePlayer.getState().close()
              }}
            >
              <Icon name="x" size={15} />
            </button>
          </div>
          <div className="mini-progress" aria-hidden="true">
            <i style={{ width: `${percent * 100}%` }} />
          </div>
        </div>
      ) : (
        <div
          className="player-full"
          onMouseMove={() => usePlayer.getState().pokeChrome()}
          onClick={onSurfaceClick}
          onDoubleClick={() => {
            if (!usePlayer.getState().locked) usePlayer.getState().toggleFullscreen()
          }}
          onContextMenu={(event) => {
            event.preventDefault()
            beginFast()
          }}
          onMouseDown={(event) => {
            if (event.button === 2) beginFast()
          }}
          onMouseUp={(event) => {
            if (event.button === 2) endFast()
          }}
          onMouseLeave={() => endFast()}
        >
          <div className="player-stage" ref={fullSlotRef} />
          {session.engine === 'mpv' ? (
            <div className="mpv-placeholder">
              <Icon name="film" size={38} />
              <span>兼容层（mpv）窗口正在播放，本窗口仅承载控制层</span>
            </div>
          ) : null}
          <div className="player-dim" style={{ opacity: dim / 100 }} aria-hidden="true" />
          <PlayerChrome />
        </div>
      )}
    </div>
  )
}
