/**
 * 渲染层播放会话状态（§4.3 / §4.7 / PC-601~604）：
 * - 主进程是状态的唯一权威（`evt:player-state`），这里只做展示与手势转发；
 * - `<video>` 由 PlayerLayer 命令式创建，full/mini 只换容器不重建；
 * - 未缓冲 seek 先停帧（pause 不回报）、到目标后再恢复播放；
 * - Tier B 流内时间轴从 0 开始，用 `sourceOffset` 映射回绝对位置；
 * - 媒体键走 Media Session，Tier C 由主进程转发给 mpv。
 */
import { create } from 'zustand'
import type {
  PlayerReportKind,
  PlayerSession,
  PlayerState,
  PlayerViewMode,
  SubtitleCue
} from '@shared/player'
import { formatDuration } from '@shared/format'
import type { IconName } from '../lib/icons'
import { api, errorText, unwrap } from '../lib/api'
import { useApp } from './app-store'

export interface PlayerFeedback {
  key: number
  icon?: IconName
  text: string
  hint?: string
}

/** 已提示过的缺失字体（一次运行内每种字体只提示一次，§14.21） */
const warnedFonts = new Set<string>()

/** 记忆上次使用的播放形态（full / mini），跨关闭与重启生效 */
function rememberMode(mode: PlayerViewMode): void {
  const app = useApp.getState()
  if (app.settings['player.lastMode'] !== mode) {
    void app.setSetting('player.lastMode', mode)
  }
}

/** 将音量/静音同步到当前媒体：<video> 与 Tier C mpv 操作方式不同 */
function applyVolumeToMedia(volume: number, muted: boolean): void {
  const video = videoElement
  if (video) {
    video.volume = volume
    video.muted = muted
  }
  if (usePlayer.getState().session?.engine === 'mpv') {
    void api.player.setVolume(muted ? 0 : volume).catch(() => undefined)
  }
}

/** 音量/静音写回设置（高频拖动直接落盘，按两位小数归一避免浮点尾数） */
function persistVolumeSettings(volume: number, muted: boolean): void {
  const app = useApp.getState()
  if (app.settings['player.volume'] !== volume) {
    void app.setSetting('player.volume', volume)
  }
  if (app.settings['player.muted'] !== muted) {
    void app.setSetting('player.muted', muted)
  }
}

let volumeHydrated = false

/** 设置加载完成后回填音量/静音（仅启动时执行一次，避免与设置广播互相回写） */
function hydrateVolumeFromSettings(): void {
  if (volumeHydrated) return
  const app = useApp.getState()
  if (!app.ready) return
  volumeHydrated = true
  const raw = Number(app.settings['player.volume'])
  const volume = Number.isFinite(raw) ? clamp01(raw) : 1
  const muted = app.settings['player.muted'] === true
  usePlayer.setState({ volume, muted })
  applyVolumeToMedia(volume, muted)
}

/**
 * ASS/SSA 声明的字体在本机是否存在：桌面端不跑 libass，缺字体只会回落系统字体，
 * 因此只提示一次、不中断播放。
 */
function warnMissingSubtitleFonts(fonts: string[]): void {
  for (const family of fonts) {
    if (warnedFonts.has(family)) continue
    let available = true
    try {
      available = document.fonts.check(`16px "${family.replace(/"/g, '')}"`)
    } catch {
      // 字体族名非法时不做提示
      available = true
    }
    if (available) continue
    warnedFonts.add(family)
    useApp.getState().toast(`字幕字体「${family}」未安装，已用系统字体显示`, 'info')
  }
}

export interface OpenPlayerOptions {
  startAt?: number
  audioTrack?: number
  audioOnly?: boolean
  forceTier?: 'A' | 'B' | 'C'
}

interface PlayerUiState {
  session: PlayerSession | null
  status: PlayerState | null
  mode: PlayerViewMode
  floating: boolean
  fullscreen: boolean
  busy: boolean
  error: { message: string; detail?: string } | null
  time: number
  bufferedEnd: number
  duration: number
  volume: number
  muted: boolean
  rate: number
  desiredPlay: boolean
  pendingResume: boolean
  seekPending: boolean
  /** 长按方向键累积 seek 时的预览时间（停键合并下发前不真正加载） */
  seekPreview: number | null
  locked: boolean
  lockHint: boolean
  chromeVisible: boolean
  feedback: PlayerFeedback | null
  subtitleTrackId: string | null
  subtitleCues: SubtitleCue[]
  subtitleVisible: boolean
  subtitleDelay: number
  nextDismissed: boolean
  adoptSession(session: PlayerSession): void
  open(connId: string, path: string, options?: OpenPlayerOptions): Promise<void>
  close(): Promise<void>
  togglePlay(): void
  play(): void
  pause(): void
  seekTo(target: number, hint?: string): Promise<void>
  /** `repeat` 为 true 表示键盘自动重复：累积到停键后合并下发，避免逐次重启加载 */
  seekBy(delta: number, repeat?: boolean): void
  setRate(rate: number): void
  adjustRate(delta: number): void
  setVolume(volume: number): void
  adjustVolume(delta: number): void
  toggleMute(): void
  setMode(mode: PlayerViewMode): void
  toggleFloat(): Promise<void>
  toggleLock(): void
  showLockHint(): void
  setFullscreenState(fullscreen: boolean): void
  toggleFullscreen(): void
  selectSubtitle(trackId: string | null): Promise<void>
  cycleSubtitle(): void
  cycleAudio(): Promise<void>
  setAudioTrack(index: number): Promise<void>
  toggleAudioOnly(): Promise<void>
  next(): Promise<void>
  dismissNext(): void
  screenshot(): Promise<void>
  showFeedback(icon: IconName | undefined, text: string, hint?: string): void
  pokeChrome(): void
  toggleChrome(): void
  report(kind: PlayerReportKind, extra?: Partial<PlayerState>): void
  videoTime(currentTime: number, bufferedEnd: number): void
  /** 探测未拿到时长（启发式降级）时，用 `<video>` 元数据回填真实时长 */
  videoMetadata(duration: number): void
  videoPlay(): void
  videoPause(): void
  videoWaiting(): void
  videoSeeked(): void
  videoEnded(): void
  videoError(message: string): void
  /** 起播前 / 运行中确认当前层无法解码 → 自动降级 */
  videoUnsupported(message: string): Promise<void>
}

let videoElement: HTMLVideoElement | null = null
/** Tier B 流内 0 对应的绝对秒数（-ss 预卷后时间轴归零） */
let sourceOffset = 0
/** 长按方向键合并窗口：自动重复期间只更新预览，停键超过该时长后下发一次 seek */
const SEEK_REPEAT_COALESCE_MS = 200
let feedbackSeed = 0
let feedbackTimer: number | null = null
let lockHintTimer: number | null = null
let repeatSeekTimer: number | null = null
let repeatSeek: { sessionId: string; target: number; origin: number } | null = null
let lastKeySeek: { sessionId: string; target: number; origin: number } | null = null
let lastTimeReportAt = 0
let lastProgressAt = 0
let preparedSessionId: string | null = null
let listenersBound = false
/** 本模块注册的事件监听注销函数（热更新卸载时清理，避免旧 store 的监听继续处理事件） */
let bridgeDisposers: Array<() => void> = []
let pendingOpen = 0
/** 已尝试过降级的层（`sessionId:tier`），防止 A→B→A 反复重开 */
let fallbackTriedKey: string | null = null
let fallbackPending = false

const TIME_REPORT_MS = 1000
const PROGRESS_SAVE_MS = 10_000
/** seek 落地判定容差：`<video>` 时间与此前目标相差在此范围内才解除预览保持 */
const SEEK_SETTLE_TOLERANCE = 0.5
const REMUX_PREROLL = 2
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3]

function cancelRepeatSeek(): void {
  if (repeatSeekTimer !== null) {
    window.clearTimeout(repeatSeekTimer)
    repeatSeekTimer = null
  }
  repeatSeek = null
  lastKeySeek = null
}

export function setVideoElement(element: HTMLVideoElement | null): void {
  videoElement = element
}

export function getVideoElement(): HTMLVideoElement | null {
  return videoElement
}

/** 删除或移动文件后调用：若 mini 播放器正在播放被移除的媒体（或其所在目录），停止并关闭播放 */
export function handleRemovedMedia(connId: string, paths: readonly string[]): void {
  const state = usePlayer.getState()
  const session = state.session
  if (!session || session.connId !== connId || state.mode !== 'mini') return
  const removed = paths.some((rawPath) => {
    const clean = rawPath.replace(/\/+$/, '')
    if (!clean) return false
    return session.path === clean || session.path.startsWith(`${clean}/`)
  })
  if (removed) void state.close()
}

/** Tier A 直连：流时间轴即绝对时间 */
export function resetSourceOffset(): void {
  sourceOffset = 0
}

/** 从 remux URL 的 `start=` 推导时间轴偏移（对应 ffmpeg `-ss start-2`） */
export function offsetFromRemuxUrl(url: string): number {
  try {
    const start = Number(new URL(url).searchParams.get('start') ?? '0')
    if (!Number.isFinite(start) || start <= 0) return 0
    return Math.max(0, start - REMUX_PREROLL)
  } catch {
    return 0
  }
}

export function setSourceOffset(offset: number): void {
  sourceOffset = Math.max(0, Number.isFinite(offset) ? offset : 0)
}

function absoluteTime(): number {
  const video = videoElement
  if (!video) return 0
  return Math.max(0, sourceOffset + video.currentTime)
}

function bufferedEndOf(video: HTMLVideoElement): number {
  const ranges = video.buffered
  if (ranges.length === 0) return 0
  return sourceOffset + ranges.end(Math.max(0, ranges.length - 1))
}

function clampRate(rate: number): number {
  if (!Number.isFinite(rate)) return 1
  return Math.max(0.25, Math.min(4, rate))
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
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

function syncMediaSession(session: PlayerSession): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
  navigator.mediaSession.metadata = new MediaMetadata({
    title: session.title || session.name,
    artist: session.author ?? 'MyHub',
    album: 'MyHub',
    artwork: session.coverUrl ? [{ src: session.coverUrl }] : []
  })
}

function syncPositionState(time: number, duration: number, rate: number): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return
  if (!(duration > 0) || !Number.isFinite(time)) return
  try {
    navigator.mediaSession.setPositionState({
      duration,
      playbackRate: clampRate(rate),
      position: Math.max(0, Math.min(duration, time))
    })
  } catch {
    // duration / position 暂不合法时忽略
  }
}

/** 字体按族名注册到渲染层，参与字幕族名匹配与字形覆盖兜底（PC-710） */
async function registerSubtitleFonts(): Promise<void> {
  try {
    const { url, fonts } = unwrap(await api.player.fonts())
    for (const file of fonts) {
      const family = file.replace(/\.[^.]+$/, '')
      try {
        const face = new FontFace(family, `url("${url}/${encodeURIComponent(file)}")`)
        await face.load()
        document.fonts.add(face)
      } catch {
        // 单个字体不可用时继续，不阻塞播放
      }
    }
  } catch {
    // 字体目录不可用时静默降级为系统字体
  }
}

export const usePlayer = create<PlayerUiState>((set, get) => {
  const report = (kind: PlayerReportKind, extra: Partial<PlayerState> = {}): void => {
    const session = get().session
    if (!session) return
    void api.player
      .report({
        sessionId: session.id,
        kind,
        engine: session.engine,
        ...(extra.currentTime === undefined ? {} : { currentTime: extra.currentTime }),
        ...(extra.duration === undefined ? {} : { duration: extra.duration }),
        ...(extra.bufferedEnd === undefined ? {} : { bufferedEnd: extra.bufferedEnd }),
        ...(extra.rate === undefined ? {} : { rate: extra.rate }),
        ...(extra.error?.message ? { message: extra.error.message } : {})
      })
      .catch(() => undefined)
  }

  const saveProgress = (finished?: boolean, at?: number): void => {
    const { session, time, duration } = get()
    if (!session) return
    const currentTime = at === undefined ? time : at
    const knownDuration = duration > 0
    // 时长未知（探测降级）时也要落盘当前时间：否则关闭后进度仍为旧值/0，重播无法续接
    if (!knownDuration && currentTime <= 0 && finished !== true) return
    void api.player
      .progress({
        currentTime,
        duration: knownDuration ? duration : 0,
        percent: knownDuration ? clamp01(currentTime / duration) : 0,
        finished: finished ?? (knownDuration && currentTime >= duration - 1)
      })
      .catch(() => undefined)
  }

  const applySessionExtras = (session: PlayerSession): void => {
    if (preparedSessionId === session.id) return
    preparedSessionId = session.id
    const video = videoElement
    if (session.engine === 'mpv') {
      void api.player.setVolume(get().muted ? 0 : get().volume).catch(() => undefined)
      void api.player.setSpeed(get().rate).catch(() => undefined)
    } else if (video) {
      video.playbackRate = get().rate
      video.volume = get().volume
      video.muted = get().muted
    }
    syncMediaSession(session)
    void registerSubtitleFonts()
    if (session.warning) useApp.getState().toast(session.warning)
    const auto =
      session.subtitleTracks.find((track) => track.kind === 'external') ??
      session.subtitleTracks.find((track) => track.isDefault) ??
      null
    if (auto) void get().selectSubtitle(auto.id)
    else set({ subtitleTrackId: null, subtitleCues: [], subtitleVisible: false })
  }

  const resetPlayer = (): void => {
    if (feedbackTimer !== null) window.clearTimeout(feedbackTimer)
    if (lockHintTimer !== null) window.clearTimeout(lockHintTimer)
    feedbackTimer = null
    lockHintTimer = null
    cancelRepeatSeek()
    preparedSessionId = null
    lastTimeReportAt = 0
    lastProgressAt = 0
    sourceOffset = 0
    fallbackTriedKey = null
    fallbackPending = false
    set({
      session: null,
      status: null,
      busy: false,
      error: null,
      time: 0,
      bufferedEnd: 0,
      duration: 0,
      desiredPlay: false,
      pendingResume: false,
      seekPending: false,
      seekPreview: null,
      locked: false,
      lockHint: false,
      chromeVisible: true,
      feedback: null,
      subtitleTrackId: null,
      subtitleCues: [],
      subtitleVisible: false,
      nextDismissed: false,
      fullscreen: false,
      mode: 'full'
    })
  }

  const switchSession = async (task: () => Promise<unknown>): Promise<void> => {
    pendingOpen += 1
    set({ busy: true })
    try {
      await task()
    } catch (error) {
      set({ busy: false })
      useApp.getState().toast(errorText(error), 'error')
    } finally {
      pendingOpen = Math.max(0, pendingOpen - 1)
    }
  }

  return {
    session: null,
    status: null,
    mode: 'full',
    floating: false,
    fullscreen: false,
    busy: false,
    error: null,
    time: 0,
    bufferedEnd: 0,
    duration: 0,
    volume: 1,
    muted: false,
    rate: 1,
    desiredPlay: false,
    pendingResume: false,
    seekPending: false,
    seekPreview: null,
    locked: false,
    lockHint: false,
    chromeVisible: true,
    feedback: null,
    subtitleTrackId: null,
    subtitleCues: [],
    subtitleVisible: true,
    subtitleDelay: 0,
    nextDismissed: false,

    adoptSession(session) {
      const previous = get().session
      const same = previous?.id === session.id
      // 形态（full / mini / 悬浮窗）由当前 UI 决定，换会话不改：mini 播放时点另一首
      // 仍然回到 mini 播放条，只有原本没有会话（open() 里置 full）才从全屏开始。
      // mpv 例外：它自己开原生窗口，mini / 悬浮窗承载不了，必须回到全屏控制层
      const mustFull =
        !same && session.engine === 'mpv' && (get().mode !== 'full' || get().floating)
      if (mustFull && get().floating) void api.player.exitFloat().catch(() => undefined)
      if (!same) cancelRepeatSeek()
      set({
        session,
        busy: false,
        error: null,
        ...(mustFull ? { mode: 'full' as const, floating: false } : {}),
        ...(same
          ? {}
          : {
              time: session.startAt,
              bufferedEnd: 0,
              seekPending: false,
              pendingResume: false,
              seekPreview: null,
              nextDismissed: false,
              desiredPlay: true
            })
      })
      if (!same) {
        set({ duration: session.duration })
        applySessionExtras(session)
      }
    },

    async open(connId, path, options = {}) {
      // 从浏览页点同一文件：切回全屏而不是重开会话；已播完则从头重播
      const current = get().session
      if (
        current &&
        current.connId === connId &&
        current.path === path &&
        options.startAt === undefined &&
        options.forceTier === undefined
      ) {
        const ended =
          get().status?.ended === true || (get().duration > 0 && get().time >= get().duration - 1)
        if (!ended) {
          if (get().floating) {
            try {
              await api.player.exitFloat()
            } catch {
              // 已不在悬浮态时忽略
            }
          }
          set({ floating: false, mode: 'full', chromeVisible: true, locked: false })
          rememberMode('full')
          if (useApp.getState().settings['player.startFullscreen']) {
            set({ fullscreen: true })
            void api.player.setFullscreen(true).catch(() => set({ fullscreen: false }))
          }
          return
        }
      }
      pendingOpen += 1
      fallbackTriedKey = null
      // 已有会话（mini 播放条 / 悬浮窗）时保持当前形态：主进程打开新文件会先关掉旧会话，
      // 这里既不提前切 full、也不在 adoptSession 时补切，旧播放层就不会被撑成整窗
      const appSettings = useApp.getState().settings
      const preferredSpeed = appSettings['player.defaultSpeed']
      const preferredMode: PlayerViewMode =
        appSettings['player.lastMode'] === 'mini' ? 'mini' : 'full'
      set({
        busy: true,
        error: null,
        ...(current === null ? { mode: preferredMode } : {}),
        locked: false,
        chromeVisible: true,
        nextDismissed: false,
        rate: clampRate(preferredSpeed > 0 ? preferredSpeed : 1)
      })
      try {
        const session = unwrap(
          await api.player.open({
            connId,
            path,
            ...(options.startAt === undefined ? {} : { startAt: options.startAt }),
            ...(options.audioTrack === undefined ? {} : { audioTrack: options.audioTrack }),
            ...(options.audioOnly === undefined ? {} : { audioOnly: options.audioOnly }),
            ...(options.forceTier === undefined ? {} : { forceTier: options.forceTier })
          })
        )
        get().adoptSession(session)
        // mini / 悬浮窗里换片不进全屏，否则播放条会被全屏窗口套住
        if (
          useApp.getState().settings['player.startFullscreen'] &&
          get().mode === 'full' &&
          !get().floating
        ) {
          set({ fullscreen: true })
          void api.player.setFullscreen(true).catch(() => set({ fullscreen: false }))
        }
      } catch (error) {
        set({ busy: false, session: null, status: null, error: { message: errorText(error) } })
      } finally {
        pendingOpen = Math.max(0, pendingOpen - 1)
      }
    },

    async close() {
      const state = get()
      const floating = state.floating
      const wasFullscreen = state.fullscreen
      if (state.session) {
        const ended = state.status?.phase === 'ended' || state.status?.ended === true
        if (ended) {
          // 结束时主进程 status 才是权威位置：渲染层 time 可能尚未跟进（甚至为 0），
          // 直接用它会把手动/自动关闭的已完成进度覆盖成 0
          const endedAt = state.status?.currentTime ?? 0
          saveProgress(true, endedAt > 0 ? endedAt : state.time)
        } else {
          saveProgress()
        }
      }
      resetPlayer()
      if (wasFullscreen) void api.player.setFullscreen(false).catch(() => undefined)
      try {
        if (floating) await api.player.exitFloat()
        await api.player.close()
      } catch {
        // 会话已终止时忽略
      }
    },

    togglePlay() {
      const { session, status } = get()
      if (!session) return
      if (session.engine === 'mpv') {
        const ended = status?.ended === true || status?.phase === 'ended'
        const playing = status?.phase === 'playing' || status?.phase === 'buffering'
        void api.player.setPaused(ended ? false : playing).catch(() => undefined)
        return
      }
      const video = videoElement
      if (!video) return
      if (status?.ended === true || video.ended) {
        // 播完再播从头：归零 + 复位进度，主进程收到 playing 解除结束锁定
        video.currentTime = 0
        set({ time: 0, seekPending: false })
        report('seeking', { currentTime: 0 })
        void api.player
          .progress({ currentTime: 0, duration: get().duration, percent: 0, finished: false })
          .catch(() => undefined)
      }
      if (video.paused) get().play()
      else get().pause()
    },

    play() {
      const session = get().session
      if (!session) return
      set({ desiredPlay: true })
      if (session.engine === 'mpv') {
        void api.player.setPaused(false).catch(() => undefined)
        return
      }
      const video = videoElement
      if (!video) return
      void video.play().catch((error: unknown) => get().videoError(errorText(error)))
    },

    pause() {
      const session = get().session
      if (!session) return
      if (session.engine === 'mpv') {
        void api.player.setPaused(true).catch(() => undefined)
        return
      }
      videoElement?.pause()
    },

    async seekTo(target, hint) {
      const { session } = get()
      if (!session) return
      if (session.engine === 'mpv') {
        set({ time: target, seekPreview: null })
        try {
          unwrap(await api.player.seek(target))
        } catch (error) {
          get().videoError(errorText(error))
        }
        get().showFeedback('forward', formatDuration(target), hint)
        return
      }
      const video = videoElement
      if (!video) {
        set({ seekPreview: null })
        return
      }
      const duration = get().duration || session.duration
      const clamped = Math.max(0, duration > 0 ? Math.min(duration - 0.2, target) : target)
      const bufferedEnd = Math.max(get().bufferedEnd, bufferedEndOf(video))
      const needsPause = clamped > bufferedEnd + 0.25
      const wasPlaying = !video.paused
      set({ time: clamped, seekPending: true, seekPreview: clamped })
      if (needsPause && wasPlaying) {
        // 未缓冲 seek 先停帧：此帧 pause() 不回报，避免菊花消失 / 进度回弹
        set({ pendingResume: true })
        video.pause()
      }
      try {
        const outcome = unwrap(await api.player.seek(clamped))
        if (outcome.tier === 'B' && outcome.remuxUrl) {
          setSourceOffset(offsetFromRemuxUrl(outcome.remuxUrl))
          await loadSource(video, outcome.remuxUrl)
          video.currentTime = Math.max(0, clamped - sourceOffset)
          set({
            time: clamped,
            seekPending: false,
            pendingResume: false,
            ...(repeatSeek === null && repeatSeekTimer === null ? { seekPreview: null } : {})
          })
          report('seeked', { currentTime: clamped })
          if (get().desiredPlay || wasPlaying) void video.play().catch(() => undefined)
        } else if (outcome.tier === 'A') {
          video.currentTime = clamped
        }
      } catch (error) {
        set({ seekPending: false, pendingResume: false, seekPreview: null })
        get().videoError(errorText(error))
      }
      get().showFeedback('forward', formatDuration(clamped), hint)
    },

    seekBy(delta, repeat = false) {
      const { session, time, duration, seekPreview } = get()
      if (!session) return
      const clampTarget = (value: number): number =>
        Math.max(0, duration > 0 ? Math.min(duration, value) : value)
      const hintOf = (origin: number, target: number): string => {
        const total = target - origin
        return `${total > 0 ? '+' : ''}${Math.round(total)}s`
      }
      if (!repeat) {
        // 首次按下：立即跳转；若上一轮长按还在合并窗口内，直接接着它的目标继续
        if (repeatSeekTimer !== null) {
          window.clearTimeout(repeatSeekTimer)
          repeatSeekTimer = null
        }
        const queued = repeatSeek?.sessionId === session.id ? repeatSeek : null
        repeatSeek = null
        const base = queued ? queued.target : time
        const origin = queued ? queued.origin : base
        const target = clampTarget(base + delta)
        lastKeySeek = { sessionId: session.id, target, origin }
        void get().seekTo(target, hintOf(origin, target))
        return
      }
      // 自动重复：只累积目标并更新预览，停键后合并下发一次 seek，
      // 避免 Tier B 每次重复都重启 ffmpeg / Tier C 堆积精确 seek 命令
      const queued = repeatSeek?.sessionId === session.id ? repeatSeek : null
      const last = lastKeySeek?.sessionId === session.id ? lastKeySeek : null
      const base = queued ? queued.target : last ? last.target : (seekPreview ?? time)
      const origin = queued ? queued.origin : last ? last.origin : base
      const target = clampTarget(base + delta)
      const hint = hintOf(origin, target)
      repeatSeek = { sessionId: session.id, target, origin }
      set({ seekPreview: target })
      get().showFeedback('forward', formatDuration(target), hint)
      if (repeatSeekTimer !== null) window.clearTimeout(repeatSeekTimer)
      repeatSeekTimer = window.setTimeout(() => {
        repeatSeekTimer = null
        const pendingSeek = repeatSeek
        repeatSeek = null
        if (!pendingSeek) return
        const current = get()
        if (current.session?.id !== pendingSeek.sessionId) {
          set({ seekPreview: null })
          return
        }
        lastKeySeek = pendingSeek
        void current.seekTo(pendingSeek.target, hintOf(pendingSeek.origin, pendingSeek.target))
      }, SEEK_REPEAT_COALESCE_MS)
    },

    setRate(rate) {
      const next = clampRate(rate)
      set({ rate: next })
      const video = videoElement
      if (video) video.playbackRate = next
      report('time', { currentTime: get().time, rate: next })
      if (get().session?.engine === 'mpv') {
        void api.player.setSpeed(next).catch(() => undefined)
      }
      get().showFeedback(undefined, `${next}×`, '倍速')
    },

    adjustRate(delta) {
      const current = get().rate
      const idx = RATES.findIndex((item) => Math.abs(item - current) < 0.001)
      const base = idx < 0 ? 2 : idx
      const nextIdx = Math.max(0, Math.min(RATES.length - 1, base + (delta > 0 ? 1 : -1)))
      get().setRate(RATES[nextIdx] as number)
    },

    setVolume(volume) {
      const next = Math.round(clamp01(volume) * 100) / 100
      const muted = next > 0 ? false : get().muted
      set({ volume: next, muted })
      applyVolumeToMedia(next, muted)
      persistVolumeSettings(next, muted)
      get().showFeedback(next === 0 ? 'volume-x' : 'volume', `${Math.round(next * 100)}%`, '音量')
    },

    adjustVolume(delta) {
      get().setVolume(get().volume + delta)
    },

    toggleMute() {
      const muted = !get().muted
      set({ muted })
      applyVolumeToMedia(get().volume, muted)
      persistVolumeSettings(get().volume, muted)
      get().showFeedback(muted ? 'volume-x' : 'volume', muted ? '静音' : '取消静音')
    },

    setMode(mode) {
      if (mode !== 'full' && get().session?.engine === 'mpv') {
        useApp.getState().toast('兼容层（mpv）播放暂不支持 mini 模式')
        return
      }
      const wasFullscreen = get().fullscreen
      set({ mode, chromeVisible: true, ...(mode === 'full' ? {} : { fullscreen: false }) })
      if (mode !== 'full' && wasFullscreen) {
        void api.player.setFullscreen(false).catch(() => undefined)
      }
      rememberMode(mode)
    },

    async toggleFloat() {
      if (get().session?.engine === 'mpv') {
        useApp.getState().toast('兼容层（mpv）播放暂不支持悬浮小窗')
        return
      }
      const floating = get().floating
      try {
        if (floating) {
          await api.player.exitFloat()
          set({ floating: false, mode: 'full' })
        } else {
          if (get().fullscreen) {
            set({ fullscreen: false })
            void api.player.setFullscreen(false).catch(() => undefined)
          }
          await api.player.enterFloat()
          set({ floating: true, mode: 'mini' })
        }
      } catch (error) {
        useApp.getState().toast(errorText(error), 'error')
      }
    },

    toggleLock() {
      const locked = !get().locked
      set({ locked, chromeVisible: !locked, lockHint: locked })
      if (lockHintTimer !== null) window.clearTimeout(lockHintTimer)
      lockHintTimer = null
      if (locked) {
        lockHintTimer = window.setTimeout(() => {
          lockHintTimer = null
          set({ lockHint: false })
        }, 1800)
      }
      get().showFeedback(locked ? 'lock' : 'unlock', locked ? '已锁定' : '已解锁')
    },

    showLockHint() {
      if (!get().locked) return
      set({ lockHint: true })
      if (lockHintTimer !== null) window.clearTimeout(lockHintTimer)
      lockHintTimer = window.setTimeout(() => {
        lockHintTimer = null
        set({ lockHint: false })
      }, 1800)
    },

    setFullscreenState(fullscreen) {
      const previous = get().fullscreen
      if (fullscreen) {
        if (previous === fullscreen) return
        set({ fullscreen: true })
        void api.player.setFullscreen(true).catch(() => set({ fullscreen: false }))
        return
      }
      set({ fullscreen: false })
      if (previous) void api.player.setFullscreen(false).catch(() => undefined)
      if (get().session && useApp.getState().settings['player.exitFullscreenToMini']) {
        get().setMode('mini')
      }
    },

    toggleFullscreen() {
      if (get().fullscreen) {
        get().setFullscreenState(false)
        return
      }
      get().setFullscreenState(true)
    },

    async selectSubtitle(trackId) {
      if (!trackId) {
        set({ subtitleTrackId: null, subtitleCues: [], subtitleVisible: false })
        return
      }
      set({ subtitleTrackId: trackId, subtitleVisible: true })
      try {
        const payload = unwrap(await api.player.readSubtitle(trackId))
        if (get().subtitleTrackId === trackId) {
          set({
            subtitleCues: payload.cues,
            subtitleDelay: useApp.getState().settings['player.subtitleDelay']
          })
          warnMissingSubtitleFonts(payload.fonts)
        }
      } catch (error) {
        useApp.getState().toast(`字幕加载失败：${errorText(error)}`, 'error')
        set({ subtitleTrackId: null, subtitleCues: [] })
      }
    },

    cycleSubtitle() {
      const { session, subtitleTrackId, subtitleVisible } = get()
      if (!session) return
      if (subtitleTrackId && subtitleVisible) {
        set({ subtitleVisible: false })
        get().showFeedback('subtitle', '字幕关闭')
        return
      }
      if (subtitleTrackId) {
        set({ subtitleVisible: true })
        get().showFeedback('subtitle', '字幕开启')
        return
      }
      const first = session.subtitleTracks[0]
      if (!first) {
        get().showFeedback('subtitle', '无可用字幕')
        return
      }
      void get().selectSubtitle(first.id)
      get().showFeedback('subtitle', first.label)
    },

    async cycleAudio() {
      const { session } = get()
      if (!session || session.audioTracks.length <= 1) return
      await get().setAudioTrack((session.audioTrack + 1) % session.audioTracks.length)
    },

    async setAudioTrack(index) {
      const { session } = get()
      if (!session) return
      await switchSession(() => api.player.setAudioTrack(index))
    },

    async toggleAudioOnly() {
      const { session } = get()
      if (!session || session.mediaType === 'audio') return
      await switchSession(() => api.player.setAudioOnly(!session.audioOnly))
    },

    async next() {
      const { session } = get()
      if (!session?.next) return
      saveProgress()
      await switchSession(async () => {
        const nextSession = unwrap(await api.player.next())
        preparedSessionId = null
        get().adoptSession(nextSession)
      })
    },

    dismissNext() {
      set({ nextDismissed: true })
    },

    async screenshot() {
      const video = videoElement
      const session = get().session
      if (!session) return
      const stem = session.name.replace(/\.[^.]+$/, '')
      const name = `${stem}-${Math.round(get().time)}s.png`
      if (session.engine === 'mpv') {
        try {
          const result = unwrap(await api.player.screenshot(name))
          if (result.path) get().showFeedback(undefined, '已保存截图')
        } catch (error) {
          useApp.getState().toast(errorText(error), 'error')
        }
        return
      }
      if (!video || !video.videoWidth || !video.videoHeight) return
      try {
        const canvas = document.createElement('canvas')
        canvas.width = video.videoWidth
        canvas.height = video.videoHeight
        const context = canvas.getContext('2d')
        if (!context) return
        context.drawImage(video, 0, 0, canvas.width, canvas.height)
        const dataUrl = canvas.toDataURL('image/png')
        unwrap(await api.files.saveImage(dataUrl, name))
        get().showFeedback(undefined, '已保存截图')
      } catch (error) {
        useApp.getState().toast(errorText(error), 'error')
      }
    },

    showFeedback(icon, text, hint) {
      if (feedbackTimer !== null) window.clearTimeout(feedbackTimer)
      set({
        feedback: {
          key: ++feedbackSeed,
          ...(icon ? { icon } : {}),
          text,
          ...(hint ? { hint } : {})
        }
      })
      feedbackTimer = window.setTimeout(() => {
        feedbackTimer = null
        set({ feedback: null })
      }, 800)
    },

    pokeChrome() {
      if (!get().chromeVisible) set({ chromeVisible: true })
    },

    toggleChrome() {
      const state = get()
      if (state.locked) {
        state.showLockHint()
        return
      }
      set({ chromeVisible: !state.chromeVisible })
    },

    report,

    videoTime(currentTime, bufferedEnd) {
      const state = get()
      const { session } = state
      if (!session) return
      const time = Math.max(0, sourceOffset + currentTime)
      const buffered = Math.max(0, sourceOffset + bufferedEnd)
      const duration = state.duration || session.duration
      // seek 未落地前（Tier A 等待 seeked / Tier B 重新 loadSource），`<video>` 仍停在旧位置
      // 或时间轴归零；此时回写 `time` 会把进度条从 seek 目标拉回旧播放位置（长按方向键回弹）
      if (state.seekPending && state.seekPreview !== null) {
        if (Math.abs(time - state.seekPreview) > SEEK_SETTLE_TOLERANCE) {
          set({ bufferedEnd: buffered, duration })
          if (state.pendingResume && !videoElement?.paused) {
            set({ seekPending: false, pendingResume: false })
          }
          return
        }
        set({ time, bufferedEnd: buffered, duration, seekPending: false, seekPreview: null })
      } else {
        set({ time, bufferedEnd: buffered, duration })
      }
      const now = Date.now()
      if (now - lastTimeReportAt >= TIME_REPORT_MS) {
        lastTimeReportAt = now
        report('time', { currentTime: time, bufferedEnd: buffered, duration })
      }
      if (now - lastProgressAt >= PROGRESS_SAVE_MS) {
        lastProgressAt = now
        saveProgress()
      }
      syncPositionState(time, duration, get().rate)
      if (get().pendingResume && get().seekPending && !videoElement?.paused) {
        set({ seekPending: false, pendingResume: false })
      }
    },

    videoMetadata(duration) {
      const { session } = get()
      if (!session || !Number.isFinite(duration) || duration <= 0) return
      if (get().duration > 0) return
      set({ duration })
      const time = absoluteTime()
      report('time', { currentTime: time, duration })
      syncPositionState(time, duration, get().rate)
    },

    videoPlay() {
      set({ desiredPlay: true })
      report('playing', { currentTime: absoluteTime() })
    },

    videoPause() {
      if (get().busy) return
      if (get().seekPending && get().pendingResume) return
      set({ desiredPlay: false })
      report('pause', { currentTime: absoluteTime() })
      saveProgress()
    },

    videoWaiting() {
      report('buffering', { currentTime: absoluteTime() })
    },

    videoSeeked() {
      const { pendingResume, desiredPlay, seekPending } = get()
      const coalescing = repeatSeek !== null || repeatSeekTimer !== null
      set({
        seekPending: false,
        // 长按合并窗口内可能已有更新的预览目标，不能被上一次 seek 的 seeked 清掉
        ...(seekPending && !coalescing ? { seekPreview: null } : {})
      })
      report('seeked', { currentTime: absoluteTime() })
      if (pendingResume && desiredPlay) {
        set({ pendingResume: false })
        void videoElement?.play().catch(() => undefined)
      }
    },

    videoEnded() {
      saveProgress(true)
      set({ desiredPlay: false, chromeVisible: true, nextDismissed: false })
      report('ended', { currentTime: get().duration })
    },

    videoError(message) {
      const session = get().session
      const mediaError = videoElement?.error
      // 真实解码/网络错误才降级；play() 被拒（缺少手势）等不重开会话
      if (session && session.engine !== 'mpv' && mediaError) {
        if (mediaError.code === 2) {
          // MEDIA_ERR_NETWORK：先让主进程探活回环代理、换端口重试一次，再降级
          void (async () => {
            try {
              const next = unwrap(await api.player.retrySource())
              if (next) {
                preparedSessionId = null
                get().adoptSession(next)
                return
              }
            } catch {
              // 探活失败继续走降级
            }
            await get().videoUnsupported(message || '媒体读取失败')
          })()
          return
        }
        void get().videoUnsupported(message)
        return
      }
      report('error', message ? { error: { message } } : {})
      set({
        error: { message },
        busy: false,
        chromeVisible: true,
        seekPending: false,
        seekPreview: null
      })
    },

    async videoUnsupported(message) {
      const { session } = get()
      if (!session || session.engine === 'mpv') {
        report('error', { error: { message } })
        set({ error: { message }, busy: false, chromeVisible: true })
        return
      }
      const key = `${session.id}:${session.tier}`
      if (fallbackPending || fallbackTriedKey === key) {
        report('error', { error: { message } })
        set({ error: { message }, busy: false, chromeVisible: true })
        return
      }
      fallbackPending = true
      fallbackTriedKey = key
      set({ busy: true, chromeVisible: true })
      const at = get().time
      try {
        const next = unwrap(await api.player.fallback(session.tier, at))
        preparedSessionId = null
        get().adoptSession(next)
        if (next.warning) useApp.getState().toast(next.warning)
        if (next.tier === session.tier) {
          const detail = `${message}（没有可用的兼容层）`
          report('error', { error: { message: detail } })
          set({ error: { message: detail }, busy: false, chromeVisible: true })
        }
      } catch (error) {
        const detail = `${message}；${errorText(error)}`
        report('error', { error: { message: detail } })
        set({ error: { message: detail }, busy: false, chromeVisible: true })
      } finally {
        fallbackPending = false
      }
    }
  }
})

// 应用设置异步加载完成（ready=true）后回填音量/静音；仅监听启动这一次状态切换
useApp.subscribe((state, previous) => {
  if (state.ready && !previous.ready) hydrateVolumeFromSettings()
})
if (useApp.getState().ready) hydrateVolumeFromSettings()

/** 事件桥：只注册一次（由 App / Tier C 控制窗在挂载时调用） */
export function initPlayerBridge(options: { mediaSession?: boolean } = {}): void {
  if (listenersBound) return
  listenersBound = true

  const offSession = api.on('evt:player-session', (session) => {
    if (!session) {
      if (pendingOpen > 0 || usePlayer.getState().busy) return
      if (usePlayer.getState().session) {
        usePlayer.setState({ session: null, status: null, desiredPlay: false })
      }
      return
    }
    usePlayer.getState().adoptSession(session)
  })

  const offState = api.on('evt:player-state', (status) => {
    const state = usePlayer.getState()
    if (state.session && status.sessionId && status.sessionId !== state.session.id) return
    usePlayer.setState({ status })
    if (status.duration > 0 && status.duration !== state.duration) {
      usePlayer.setState({ duration: status.duration })
    }
    if (status.phase === 'playing') {
      if (state.session?.engine === 'mpv') {
        usePlayer.setState({ time: status.currentTime })
        syncPositionState(status.currentTime, status.duration, status.rate)
      } else if (state.pendingResume && state.desiredPlay && videoElement?.paused) {
        usePlayer.setState({ pendingResume: false, seekPending: false })
        void videoElement.play().catch(() => undefined)
      }
    }
    if (status.phase === 'ended') {
      usePlayer.setState({ chromeVisible: true, nextDismissed: false })
      // 设置开启时播完直接退出播放界面（HTML5 与 mpv 共用同一状态事件）
      if (state.session && useApp.getState().settings['player.closeOnEnded']) {
        void state.close()
      }
    }
    if (status.phase === 'error' && status.error) {
      usePlayer.setState({ error: status.error, chromeVisible: true })
    }
  })

  const offFloat = api.on('evt:player-float', ({ floating }) => {
    usePlayer.setState({ floating, mode: floating ? 'mini' : 'full' })
  })

  const offFullscreen = api.on('evt:player-fullscreen', ({ fullscreen }) => {
    const previous = usePlayer.getState().fullscreen
    usePlayer.setState({ fullscreen })
    if (previous && !fullscreen) {
      const state = usePlayer.getState()
      if (state.session && useApp.getState().settings['player.exitFullscreenToMini']) {
        state.setMode('mini')
      }
    }
  })

  bridgeDisposers = [offSession, offState, offFloat, offFullscreen]

  if (
    options.mediaSession !== false &&
    typeof navigator !== 'undefined' &&
    'mediaSession' in navigator
  ) {
    const media = navigator.mediaSession
    const safe = (action: MediaSessionAction, handler: MediaSessionActionHandler): void => {
      try {
        media.setActionHandler(action, handler)
      } catch {
        // 平台不支持该动作
      }
    }
    safe('play', () => usePlayer.getState().play())
    safe('pause', () => usePlayer.getState().pause())
    safe('nexttrack', () => void usePlayer.getState().next())
    safe('previoustrack', () => void usePlayer.getState().seekTo(0))
    safe('seekbackward', (details) => usePlayer.getState().seekBy(-(details.seekOffset ?? 10)))
    safe('seekforward', (details) => usePlayer.getState().seekBy(details.seekOffset ?? 10))
    safe('stop', () => void usePlayer.getState().close())
    safe('seekto', (details) => {
      if (details.seekTime !== undefined) void usePlayer.getState().seekTo(details.seekTime)
    })
  }
}

// 开发态热更新会重新执行本模块：注销旧模块的事件监听，避免旧 store（其 time 停在初始值）
// 继续响应 ended 等事件，与当前 store 重复处理并在自动关闭时写回错误进度
const hot = (import.meta as ImportMeta & { hot?: { dispose(callback: () => void): void } }).hot
if (hot) {
  hot.dispose(() => {
    for (const dispose of bridgeDisposers) dispose()
    bridgeDisposers = []
    listenersBound = false
  })
}
