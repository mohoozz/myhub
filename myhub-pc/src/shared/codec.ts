/**
 * codec 字符串构造（§4.3.1 第 3 条 / PC-201）：
 * MSE 的 `isTypeSupported` 要求精确到 profile/level，盲目 append 会让 SourceBuffer 报错。
 * 这里只做纯字符串推导；最终是否支持由渲染层 `MediaSource.isTypeSupported` 复核。
 */
import type { MediaProbe, ProbeStream } from './player'

const H264_PROFILE_IDC: Record<string, number> = {
  constrainedbaseline: 0x42,
  baseline: 0x42,
  main: 0x4d,
  extended: 0x58,
  high: 0x64,
  high10: 0x6e,
  high422: 0x7a,
  high444: 0xf4
}

const HEVC_PROFILE_IDC: Record<string, number> = {
  main: 1,
  main10: 2,
  mainstill: 3,
  'main still picture': 3
}

function normalizeProfile(profile: string | undefined): string {
  return (profile ?? '').toLowerCase().replace(/[\s_-]/g, '')
}

function hex2(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .toUpperCase()
    .padStart(2, '0')
}

/** `avc1.64001F`：profile 字节 + 约束位（00）+ level 字节 */
export function avcCodecString(profile?: string, level?: number): string {
  const idc = H264_PROFILE_IDC[normalizeProfile(profile)] ?? 0x64
  const levelByte = level && level > 0 ? level : 41
  return `avc1.${hex2(idc)}00${hex2(levelByte)}`
}

/** `hvc1.1.6.L93.B0`：profile space + idc + 兼容位 + tier/level + 约束位 */
export function hevcCodecString(profile?: string, level?: number): string {
  const idc = HEVC_PROFILE_IDC[normalizeProfile(profile)] ?? 1
  const levelIdc = level && level > 0 ? level : 120
  return `hvc1.${idc}.6.L${levelIdc}.B0`
}

export function vp9CodecString(profile?: number, level?: number, bitDepth?: number): string {
  const p = Number.isFinite(profile) ? Math.max(0, profile as number) : 0
  const l = Number.isFinite(level) ? Math.max(1, level as number) : 10
  const b = Number.isFinite(bitDepth) ? Math.max(8, bitDepth as number) : 8
  return `vp09.${String(p).padStart(2, '0')}.${String(l).padStart(2, '0')}.${String(b).padStart(
    2,
    '0'
  )}`
}

export function av1CodecString(profile?: number, level?: number, bitDepth?: number): string {
  const p = Number.isFinite(profile) ? Math.max(0, profile as number) : 0
  const l = Number.isFinite(level) ? Math.max(1, level as number) : 8
  const b = Number.isFinite(bitDepth) ? Math.max(8, bitDepth as number) : 8
  return `av01.${p}.${String(l).padStart(2, '0')}M.${String(b).padStart(2, '0')}`
}

export function audioCodecString(codec: string, profile?: string): string | null {
  const name = codec.toLowerCase()
  if (name === 'aac' || name === 'aac_latm') {
    const p = normalizeProfile(profile)
    if (p.includes('he-aacv2') || p.includes('heaacv2')) return 'mp4a.40.29'
    if (p.includes('he-aac') || p.includes('heaac')) return 'mp4a.40.5'
    return 'mp4a.40.2'
  }
  if (name === 'mp3' || name === 'mp3float') return 'mp4a.40.34'
  if (name === 'opus') return 'opus'
  if (name === 'vorbis') return 'vorbis'
  if (name === 'flac') return 'flac'
  if (name === 'ac3') return 'ac-3'
  if (name === 'eac3') return 'ec-3'
  return null
}

function bitDepthOf(pixelFormat: string | undefined): number {
  if (!pixelFormat) return 8
  const match = /p(10|12|16)/i.exec(pixelFormat)
  return match ? Number(match[1]) : 8
}

/** 视频流 → MSE codec 字符串（无法构造返回 null） */
export function videoCodecString(stream: ProbeStream): string | null {
  const codec = stream.codec.toLowerCase()
  switch (codec) {
    case 'h264':
    case 'avc1':
      return avcCodecString(stream.profile, stream.level)
    case 'hevc':
    case 'h265':
      return hevcCodecString(stream.profile, stream.level)
    case 'vp9':
      return vp9CodecString(undefined, stream.level, bitDepthOf(stream.pixelFormat))
    case 'av1':
      return av1CodecString(undefined, stream.level, bitDepthOf(stream.pixelFormat))
    case 'vp8':
      return 'vp8'
    default:
      return null
  }
}

export function streamCodecString(stream: ProbeStream): string | null {
  if (stream.type === 'video') return videoCodecString(stream)
  if (stream.type === 'audio') return audioCodecString(stream.codec, stream.profile)
  return null
}

/** `video/mp4; codecs="avc1...,mp4a..."`；无需 codec 时返回基础 MIME */
export function mseMime(
  base: string,
  videoCodec: string | null,
  audioCodec: string | null
): string {
  const codecs = [videoCodec, audioCodec].filter((value): value is string => Boolean(value))
  return codecs.length > 0 ? `${base}; codecs="${codecs.join(',')}"` : base
}

/** 探测结果 → 渲染层可交给 `canPlayType` / `MediaSource.isTypeSupported` 的完整 MIME */
export function probeMime(base: string, probe: MediaProbe): string {
  const video = probe.video.find((stream) => !stream.isAttachedPic)
  const audio = probe.audio[0]
  return mseMime(
    base,
    video ? videoCodecString(video) : null,
    audio ? audioCodecString(audio.codec, audio.profile) : null
  )
}

/** 保守的「Chromium 可直通」判断：仅用于主进程选路，最终以渲染层为准 */
export function isLikelySupportedVideo(codec: string): boolean {
  const name = codec.toLowerCase()
  return name === 'h264' || name === 'avc1' || name === 'vp8' || name === 'vp9' || name === 'av1'
}

export function isLikelySupportedAudio(codec: string): boolean {
  const name = codec.toLowerCase()
  return (
    name === 'aac' ||
    name === 'mp3' ||
    name === 'opus' ||
    name === 'vorbis' ||
    name === 'flac' ||
    name === 'ac3' ||
    name === 'eac3'
  )
}

/** 可被 `-c:v copy` 直通进 fMP4 的编码 */
export function isCopyableVideo(codec: string): boolean {
  const name = codec.toLowerCase()
  return (
    name === 'h264' ||
    name === 'avc1' ||
    name === 'hevc' ||
    name === 'h265' ||
    name === 'vp9' ||
    name === 'av1'
  )
}
