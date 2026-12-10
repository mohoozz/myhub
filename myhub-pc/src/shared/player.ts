/**
 * 播放内核共享契约（§4.3 / PC-201 ~ PC-204、PC-602、PC-603、PC-709）。
 * 只含纯类型与纯函数，main / preload / renderer 均可安全引入。
 */

export type PlayerTier = 'A' | 'B' | 'C'
export type PlayerEngineKind = 'html5' | 'remux' | 'mpv'

/** PlayerService 状态机（idle→probing→starting→playing→paused→ended→error，另含 buffering） */
export type PlayerPhase =
  'idle' | 'probing' | 'starting' | 'playing' | 'paused' | 'buffering' | 'ended' | 'error'

export type ProbeSource = 'ffprobe' | 'heuristic'

export interface ProbeStream {
  index: number
  type: 'video' | 'audio' | 'subtitle' | 'attachment' | 'data'
  codec: string
  profile?: string
  level?: number
  width?: number
  height?: number
  pixelFormat?: string
  sampleRate?: number
  channels?: number
  channelLayout?: string
  language?: string
  title?: string
  isDefault: boolean
  isAttachedPic: boolean
  /** MSE 用 codec 字符串（视频 avc1.* / 音频 mp4a.*），无法构造时省略 */
  codecString?: string
  bitrate?: number
  frameRate?: number
}

export interface MediaProbe {
  container: string
  formatName?: string
  /** 秒；未知为 0 */
  duration: number
  size: number
  bitrate?: number
  /** `${size}:${modTime}`，缓存键的一部分 */
  fingerprint: string
  video: ProbeStream[]
  audio: ProbeStream[]
  subtitles: ProbeStream[]
  source: ProbeSource
  createdAt: number
}

export interface PlayerSubtitleTrack {
  id: string
  label: string
  language?: string
  kind: 'embedded' | 'external'
  format: 'srt' | 'ass' | 'ssa' | 'vtt'
  /** 内嵌轨序号（ffprobe 的绝对 stream index） */
  streamIndex?: number
  /** 外挂字幕虚拟路径 */
  path?: string
  isDefault: boolean
  /** 提取 / 加载完成后由主进程写入的 `app://` URL */
  url?: string
}

/** 字幕读取结果（§14.21）：cue 列表 + 字幕声明的字体族（供渲染层检测缺字体） */
export interface SubtitleReadResult {
  cues: SubtitleCue[]
  /** ASS/SSA 的 Style Fontname 与 `\fn` 覆盖；其他格式为空数组 */
  fonts: string[]
}

export interface PlayerAudioTrack {
  index: number
  label: string
  language?: string
  codec: string
  channels?: number
  isDefault: boolean
}

export interface PlayerNextItem {
  connId: string
  path: string
  name: string
}

export interface PlayerSession {
  id: string
  connId: string
  path: string
  name: string
  mediaType: 'video' | 'audio'
  tier: PlayerTier
  engine: PlayerEngineKind
  /** Tier A 直连回环 URL（带 Range/206） */
  sourceUrl: string | null
  /** Tier B fMP4 回环流 URL（`?start=` 对齐历史进度） */
  remuxUrl: string | null
  mime: string
  duration: number
  size: number
  fingerprint: string
  /** 起播位置（秒） */
  startAt: number
  title: string
  author?: string
  coverUrl?: string
  probe: MediaProbe
  audioTracks: PlayerAudioTrack[]
  subtitleTracks: PlayerSubtitleTrack[]
  /** 当前选中的内嵌音频轨 */
  audioTrack: number
  audioOnly: boolean
  /** 层选择说明 / 降级原因 */
  warning?: string
  next: PlayerNextItem | null
}

/** 渲染层 → 主进程的播放状态回报（主进程统一归一后广播） */
export type PlayerReportKind =
  | 'ready'
  | 'playing'
  | 'pause'
  | 'waiting'
  | 'buffering'
  | 'ended'
  | 'time'
  | 'seeking'
  | 'seeked'
  | 'error'

export interface PlayerReport {
  sessionId: string
  kind: PlayerReportKind
  currentTime?: number
  duration?: number
  bufferedEnd?: number
  rate?: number
  message?: string
  engine?: PlayerEngineKind
}

/** 主进程统一上报出口（状态事件） */
export interface PlayerState {
  sessionId: string | null
  phase: PlayerPhase
  engine: PlayerEngineKind | null
  tier: PlayerTier | null
  /** 归一后的播放位置（秒） */
  currentTime: number
  duration: number
  bufferedEnd: number
  rate: number
  /** seek 吸附中的目标位置；未吸附为 null */
  seekTarget: number | null
  ended: boolean
  error?: { message: string; detail?: string }
  warning?: string
}

export type PlayerSubtitleAction =
  { type: 'select'; trackId: string | null } | { type: 'delay'; seconds: number }

export interface PlayerProgress {
  currentTime: number
  duration: number
  percent: number
  finished: boolean
}

export interface SubtitleCue {
  start: number
  end: number
  text: string
}

export interface PlayerCacheUsage {
  bytes: number
  files: number
  limitBytes: number
}

/** mini / 悬浮窗模式（渲染层 UI 状态） */
export type PlayerViewMode = 'full' | 'mini'

/** 服务端推断的 MIME（Tier A 直连） */
export function mimeOfContainer(container: string): string {
  switch (container.toLowerCase()) {
    case 'webm':
      return 'video/webm'
    case 'ogv':
    case 'ogg':
      return 'video/ogg'
    case 'm4a':
      return 'audio/mp4'
    case 'mp3':
      return 'audio/mpeg'
    case 'flac':
      return 'audio/flac'
    case 'wav':
      return 'audio/wav'
    case 'aac':
      return 'audio/aac'
    default:
      return 'video/mp4'
  }
}

/** 音轨/字幕语言标签的可读化（zh-CN → 中文） */
export function languageLabel(language: string | undefined): string {
  if (!language) return ''
  const lower = language.toLowerCase()
  if (lower.startsWith('zh')) return '中文'
  if (lower.startsWith('ja')) return '日语'
  if (lower.startsWith('en')) return '英语'
  if (lower.startsWith('ko')) return '韩语'
  return language
}
