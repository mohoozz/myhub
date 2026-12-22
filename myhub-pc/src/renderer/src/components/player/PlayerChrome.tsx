/**
 * 播放器控制层（§4.3 / PC-701 / PC-703）：
 * 顶栏（退出 / 标题 / 引擎 / 悬浮）+ 底栏（进度、播放、倍速、字幕、音轨、锁定、mini、全屏）
 * + 中央反馈胶囊 / 起播菊花 / 中央播放键 / 界面锁定 / 错误面板 / 下一个提示。
 * 只读 store，不持有播放元素（元素由 PlayerLayer 命令式管理）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { SubtitleCue } from '@shared/player'
import { formatDuration } from '@shared/format'
import { api } from '../../lib/api'
import { Icon, type IconName } from '../../lib/icons'
import { usePlayer } from '../../store/player-store'
import { useApp } from '../../store/app-store'

interface PButtonProps {
  icon: IconName
  label: string
  onClick: () => void
  active?: boolean
  big?: boolean
  disabled?: boolean
}

function PButton({ icon, label, onClick, active, big, disabled }: PButtonProps): JSX.Element {
  return (
    <button
      type="button"
      className={['pbtn', big ? 'big' : '', active ? 'on' : '', disabled ? 'off' : '']
        .filter(Boolean)
        .join(' ')}
      title={label}
      aria-label={label}
      onClick={(event) => {
        event.stopPropagation()
        if (!disabled) onClick()
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <Icon name={icon} size={big ? 20 : 16} />
    </button>
  )
}

function TButton({
  children,
  onClick,
  active
}: {
  children: ReactNode
  onClick: () => void
  active?: boolean
}): JSX.Element {
  return (
    <button
      type="button"
      className={active ? 'pbtn txt on' : 'pbtn txt'}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      {children}
    </button>
  )
}

function engineLabel(engine: string, tier: string): string {
  if (engine === 'mpv') return `兼容层 · MPV · Tier ${tier}`
  if (engine === 'remux') return `重封装 · ffmpeg · Tier ${tier}`
  return `直连 · HTML5 · Tier ${tier}`
}

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3]
const DELAY_STEP = 0.5

export function PlayerChrome({ overlay = false }: { overlay?: boolean } = {}): JSX.Element | null {
  const session = usePlayer((state) => state.session)
  const status = usePlayer((state) => state.status)
  const time = usePlayer((state) => state.time)
  const seekPreview = usePlayer((state) => state.seekPreview)
  const bufferedEnd = usePlayer((state) => state.bufferedEnd)
  const duration = usePlayer((state) => state.duration)
  const rate = usePlayer((state) => state.rate)
  const muted = usePlayer((state) => state.muted)
  const volume = usePlayer((state) => state.volume)
  const chromeVisible = usePlayer((state) => state.chromeVisible)
  const locked = usePlayer((state) => state.locked)
  const lockHint = usePlayer((state) => state.lockHint)
  const feedback = usePlayer((state) => state.feedback)
  const nextDismissed = usePlayer((state) => state.nextDismissed)
  const subtitleTrackId = usePlayer((state) => state.subtitleTrackId)
  const subtitleCues = usePlayer((state) => state.subtitleCues)
  const subtitleVisible = usePlayer((state) => state.subtitleVisible)
  const subtitleDelay = usePlayer((state) => state.subtitleDelay)
  const error = usePlayer((state) => state.error)
  const busy = usePlayer((state) => state.busy)
  const fullscreen = usePlayer((state) => state.fullscreen)
  const settings = useApp((state) => state.settings)
  const toast = useApp((state) => state.toast)
  const isMac = api.platform.isMac
  const [menu, setMenu] = useState<'speed' | 'audio' | 'subtitle' | null>(null)
  const [dragTime, setDragTime] = useState<number | null>(null)
  /** 指针悬停在进度条上时预览的时间（秒） */
  const [hoverTime, setHoverTime] = useState<number | null>(null)
  const trackRef = useRef<HTMLDivElement>(null)
  const dragTimer = useRef<number | null>(null)
  const draggingRef = useRef(false)
  /** 最近一次真正下发的 seek 目标：点按（未拖动）时避免 pointerdown/pointerup 连发两次 */
  const issuedRef = useRef<number | null>(null)

  const durationSafe = duration > 0 ? duration : (session?.duration ?? 0)
  const seekTarget = status?.seekTarget ?? null
  const displayTime =
    dragTime ?? (seekPreview !== null ? seekPreview : seekTarget !== null ? seekTarget : time)
  const percent = durationSafe > 0 ? Math.max(0, Math.min(1, displayTime / durationSafe)) : 0
  const bufferedPercent =
    durationSafe > 0 ? Math.max(percent, Math.min(1, bufferedEnd / durationSafe)) : 0

  const isMpv = session?.engine === 'mpv'
  const playing = status?.phase === 'playing'
  const buffering = status?.phase === 'buffering' || status?.phase === 'starting'
  const ended = status?.phase === 'ended' || status?.ended === true

  useEffect(() => {
    setMenu(null)
  }, [session?.id])

  useEffect(() => {
    if (!chromeVisible) setMenu(null)
  }, [chromeVisible])

  useEffect(
    () => () => {
      if (dragTimer.current !== null) window.clearTimeout(dragTimer.current)
    },
    []
  )

  const seekFromEvent = useCallback(
    (clientX: number): number => {
      const rail = trackRef.current
      if (!rail || durationSafe <= 0) return 0
      const rect = rail.getBoundingClientRect()
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
      return ratio * durationSafe
    },
    [durationSafe]
  )

  const commitSeek = (target: number): void => {
    issuedRef.current = target
    void usePlayer.getState().seekTo(target)
  }

  const startDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (durationSafe <= 0) return
    event.stopPropagation()
    event.preventDefault()
    draggingRef.current = true
    event.currentTarget.setPointerCapture(event.pointerId)
    const target = seekFromEvent(event.clientX)
    setDragTime(target)
    // 点击进度条立即跳转（不等待 pointerup）
    commitSeek(target)
  }

  const moveDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    // 悬停预览与拖动共用同一次指针移动：没按下时只更新时间气泡
    if (durationSafe > 0) setHoverTime(seekFromEvent(event.clientX))
    if (!draggingRef.current) return
    event.stopPropagation()
    const target = seekFromEvent(event.clientX)
    setDragTime(target)
    // 连续拖动 200ms 防抖合并（Tier B 每次 seek 都要重启 ffmpeg）
    if (dragTimer.current !== null) window.clearTimeout(dragTimer.current)
    dragTimer.current = window.setTimeout(() => {
      dragTimer.current = null
      commitSeek(target)
    }, 200)
  }

  const endDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!draggingRef.current) return
    event.stopPropagation()
    draggingRef.current = false
    if (dragTimer.current !== null) {
      window.clearTimeout(dragTimer.current)
      dragTimer.current = null
    }
    const target = seekFromEvent(event.clientX)
    setDragTime(null)
    const issued = issuedRef.current
    issuedRef.current = null
    // 未拖动 / 落点与已下发位置一致时不再重发：重复 seek 会重置主进程的 seek 吸附，
    // 并与随后的 click 事件抢时序（表现为起播卡在菊花）
    if (issued === null || Math.abs(issued - target) > 0.5) commitSeek(target)
  }

  if (!session) return null

  const downloadForSystemPlayer = async (): Promise<void> => {
    const result = await api.files.download(session.connId, [session.path])
    if (result.ok) {
      toast(`已下载 ${result.data.targets.length} 个文件，可用系统播放器打开`)
    } else {
      toast(result.error.message, 'error')
    }
  }

  return (
    <>
      <div
        className={[
          'p-top',
          chromeVisible && !locked ? '' : 'hidden',
          // 主窗口（非全屏）要给右上角自绘窗口按钮留避让；透明控制窗没有这些按钮
          !overlay && !fullscreen ? (isMac ? 'mac' : 'win') : ''
        ]
          .filter(Boolean)
          .join(' ')}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <PButton icon="x" label="退出播放" onClick={() => void usePlayer.getState().close()} />
        <span className="ttl" title={session.name}>
          {session.title || session.name}
        </span>
        <span className="engine-tag">{engineLabel(session.engine, session.tier)}</span>
        <PButton
          icon="external"
          label="悬浮小窗"
          onClick={() => void usePlayer.getState().toggleFloat()}
        />
        {session.mediaType === 'video' ? (
          <PButton
            icon="music"
            label={session.audioOnly ? '恢复画面' : '纯音频模式'}
            active={session.audioOnly}
            onClick={() => void usePlayer.getState().toggleAudioOnly()}
          />
        ) : null}
      </div>

      {session.mediaType === 'audio' && session.coverUrl ? (
        <div className="p-audio-art" aria-hidden="true">
          <img src={session.coverUrl} alt="" draggable={false} />
        </div>
      ) : null}

      {locked && lockHint ? (
        <button
          type="button"
          className="center-lock"
          aria-label="解锁界面"
          onClick={(event) => {
            event.stopPropagation()
            usePlayer.getState().toggleLock()
          }}
        >
          <Icon name="lock" size={22} />
        </button>
      ) : null}

      <CenterArea buffering={buffering} playing={playing} busy={busy} isMpv={isMpv} ended={ended} />

      {feedback ? (
        <div className="center-cap" key={feedback.key}>
          {feedback.icon ? <Icon name={feedback.icon} size={17} /> : null}
          <span>{feedback.text}</span>
          {feedback.hint ? <span className="cap-hint">{feedback.hint}</span> : null}
        </div>
      ) : null}

      {session.next && !nextDismissed && status?.phase === 'ended' ? (
        <div className="nexttip" onClick={(event) => event.stopPropagation()}>
          <span>下一个：{session.next.name}</span>
          <button type="button" className="go" onClick={() => void usePlayer.getState().next()}>
            <Icon name="play" size={12} />
            播放
          </button>
          <button
            type="button"
            className="pbtn"
            aria-label="取消推荐"
            onClick={() => usePlayer.getState().dismissNext()}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      ) : null}

      {error ? (
        <div className="p-error" onClick={(event) => event.stopPropagation()}>
          <div className="p-error-title">
            <Icon name="alert" size={18} />
            播放失败
          </div>
          <div className="p-error-msg">{error.message}</div>
          <div className="p-error-tier">{engineLabel(session.engine, session.tier)}</div>
          {error.detail ? <pre className="p-error-detail">{error.detail}</pre> : null}
          <div className="p-error-actions">
            <button
              type="button"
              className="btn gh sm"
              onClick={() => void downloadForSystemPlayer()}
            >
              下载后用系统播放器打开
            </button>
            <button
              type="button"
              className="btn gh sm"
              onClick={() => void usePlayer.getState().close()}
            >
              关闭
            </button>
          </div>
        </div>
      ) : null}

      <div className="sub" style={{ fontSize: settings['player.subtitleFontSize'] }}>
        <SubtitleLine
          cues={subtitleCues}
          visible={subtitleVisible}
          time={displayTime}
          delay={subtitleDelay}
        />
      </div>

      <div
        className={chromeVisible && !locked ? 'p-bottom' : 'p-bottom hidden'}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
      >
        <div
          className="p-track"
          ref={trackRef}
          onPointerDown={startDrag}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onPointerLeave={() => setHoverTime(null)}
          // pointerdown 的 stopPropagation 挡不住随后的 click：点进度条会冒泡到
          // 播放画布的 onClick → togglePlay，把 seek 期间的暂停报成用户暂停，菊花常驻
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <div className="rail" />
          <div className="buf" style={{ width: `${bufferedPercent * 100}%` }} />
          <div className="played" style={{ width: `${percent * 100}%` }} />
          <div className="knob" style={{ left: `calc(${percent * 100}% - 6px)` }} />
          {/* 目标标记只在拖动中才有意义：非拖动时 displayTime 就是 seekTarget，
              滑块本身已经落在目标上，再画一条竖线只会和滑块重叠成污点 */}
          {dragTime !== null && seekTarget !== null && durationSafe > 0 ? (
            <div className="seek-target" style={{ left: `${(seekTarget / durationSafe) * 100}%` }}>
              <i />
            </div>
          ) : null}
          {hoverTime !== null && durationSafe > 0 ? (
            <div
              className="p-tip"
              style={{ left: `${Math.max(0, Math.min(1, hoverTime / durationSafe)) * 100}%` }}
            >
              {formatDuration(hoverTime)}
            </div>
          ) : null}
        </div>
        <div className="p-ctrls">
          <PButton
            icon="rewind"
            label={`快退 ${settings['player.seekStepSeconds']} 秒`}
            onClick={() => usePlayer.getState().seekBy(-settings['player.seekStepSeconds'])}
          />
          <PButton
            icon={playing ? 'pause' : 'play'}
            label={ended ? '重播' : playing ? '暂停' : '播放'}
            big
            onClick={() => usePlayer.getState().togglePlay()}
          />
          <PButton
            icon="forward"
            label={`快进 ${settings['player.seekStepSeconds']} 秒`}
            onClick={() => usePlayer.getState().seekBy(settings['player.seekStepSeconds'])}
          />
          <span className="time">
            {formatDuration(displayTime)} / {formatDuration(durationSafe)}
          </span>
          <span className="grow" />
          <div className="p-volume">
            <PButton
              icon={muted || volume === 0 ? 'volume-x' : 'volume'}
              label={muted ? '取消静音' : '静音'}
              onClick={() => usePlayer.getState().toggleMute()}
            />
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={muted ? 0 : volume}
              aria-label="音量"
              onClick={(event) => event.stopPropagation()}
              onChange={(event) => usePlayer.getState().setVolume(Number(event.target.value))}
            />
          </div>
          <div className="p-menu-host">
            <TButton
              active={menu === 'speed'}
              onClick={() => setMenu(menu === 'speed' ? null : 'speed')}
            >
              {rate}×
            </TButton>
            {menu === 'speed' ? (
              <div className="player-menu" onClick={(event) => event.stopPropagation()}>
                {SPEEDS.map((speed) => (
                  <button
                    type="button"
                    key={speed}
                    className={Math.abs(speed - rate) < 0.001 ? 'mi on' : 'mi'}
                    onClick={() => {
                      usePlayer.getState().setRate(speed)
                      setMenu(null)
                    }}
                  >
                    {speed}×
                    {Math.abs(speed - rate) < 0.001 ? <Icon name="check" size={13} /> : null}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          <div className="p-menu-host">
            <PButton
              icon="subtitle"
              label="字幕"
              active={Boolean(subtitleTrackId)}
              onClick={() => setMenu(menu === 'subtitle' ? null : 'subtitle')}
            />
            {menu === 'subtitle' ? (
              <div className="player-menu wide" onClick={(event) => event.stopPropagation()}>
                <div className="mh">字幕轨</div>
                <button
                  type="button"
                  className={subtitleTrackId ? 'mi' : 'mi on'}
                  onClick={() => {
                    void usePlayer.getState().selectSubtitle(null)
                    setMenu(null)
                  }}
                >
                  关闭字幕
                  {!subtitleTrackId ? <Icon name="check" size={13} /> : null}
                </button>
                {session.subtitleTracks.map((track) => (
                  <button
                    type="button"
                    key={track.id}
                    className={track.id === subtitleTrackId ? 'mi on' : 'mi'}
                    onClick={() => {
                      void usePlayer.getState().selectSubtitle(track.id)
                      setMenu(null)
                    }}
                  >
                    {track.label}
                    {track.id === subtitleTrackId ? <Icon name="check" size={13} /> : null}
                  </button>
                ))}
                {session.subtitleTracks.length === 0 ? (
                  <div className="me">没有可用字幕</div>
                ) : null}
                <div className="mh">字幕延迟</div>
                <div className="m-delay">
                  <button
                    type="button"
                    className="btn gh sm"
                    onClick={() => adjustSubtitleDelay(-DELAY_STEP)}
                  >
                    −0.5s
                  </button>
                  <span>{subtitleDelay.toFixed(1)}s</span>
                  <button
                    type="button"
                    className="btn gh sm"
                    onClick={() => adjustSubtitleDelay(DELAY_STEP)}
                  >
                    +0.5s
                  </button>
                </div>
                <div className="mh">拖拽字幕文件到窗口可加载</div>
              </div>
            ) : null}
          </div>
          <div className="p-menu-host">
            <PButton
              icon="music"
              label="音轨"
              disabled={session.audioTracks.length <= 1}
              onClick={() => setMenu(menu === 'audio' ? null : 'audio')}
            />
            {menu === 'audio' ? (
              <div className="player-menu wide" onClick={(event) => event.stopPropagation()}>
                <div className="mh">音轨</div>
                {session.audioTracks.map((track) => (
                  <button
                    type="button"
                    key={track.index}
                    className={track.index === session.audioTrack ? 'mi on' : 'mi'}
                    onClick={() => {
                      void usePlayer.getState().setAudioTrack(track.index)
                      setMenu(null)
                    }}
                  >
                    {track.label}
                    {track.index === session.audioTrack ? <Icon name="check" size={13} /> : null}
                  </button>
                ))}
                {session.audioTracks.length === 0 ? <div className="me">没有音轨</div> : null}
              </div>
            ) : null}
          </div>
          <PButton
            icon={locked ? 'lock' : 'unlock'}
            label={locked ? '解锁界面' : '锁定界面'}
            active={locked}
            onClick={() => usePlayer.getState().toggleLock()}
          />
          <PButton
            icon="pip"
            label="进入 mini"
            onClick={() => usePlayer.getState().setMode('mini')}
          />
          <PButton
            icon="maximize"
            label={fullscreen ? '退出全屏' : '全屏'}
            onClick={() => usePlayer.getState().toggleFullscreen()}
          />
        </div>
      </div>
    </>
  )
}

function adjustSubtitleDelay(delta: number): void {
  usePlayer.setState((state) => ({
    subtitleDelay: Math.round((state.subtitleDelay + delta) * 10) / 10
  }))
}

function CenterArea({
  buffering,
  playing,
  busy,
  isMpv,
  ended
}: {
  buffering: boolean
  playing: boolean
  busy: boolean
  isMpv: boolean
  ended: boolean
}): JSX.Element | null {
  if (buffering || busy) {
    return (
      <div
        className="center-spin"
        role="status"
        aria-label="正在缓冲"
        onClick={(event) => event.stopPropagation()}
      >
        <i />
      </div>
    )
  }
  if (playing || isMpv) return null
  return (
    <button
      type="button"
      className="center-play"
      aria-label={ended ? '重播' : '播放'}
      title={ended ? '重播' : '播放'}
      onClick={(event) => {
        event.stopPropagation()
        usePlayer.getState().togglePlay()
      }}
    >
      <Icon name="play" size={28} />
    </button>
  )
}

function SubtitleLine({
  cues,
  visible,
  time,
  delay
}: {
  cues: SubtitleCue[]
  visible: boolean
  time: number
  delay: number
}): JSX.Element | null {
  const text = useMemo(() => {
    if (!visible || cues.length === 0) return ''
    const at = time + delay
    const lines: string[] = []
    for (const cue of cues) {
      if (at < cue.start) break
      if (at > cue.end) continue
      lines.push(cue.text)
    }
    return lines.slice(-2).join('\n')
  }, [cues, visible, time, delay])
  if (!text) return null
  return (
    <span className="sub-text">
      {text.split('\n').map((line, index) => (
        <span key={index}>{line}</span>
      ))}
    </span>
  )
}
