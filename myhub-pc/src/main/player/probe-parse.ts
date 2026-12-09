/**
 * ffprobe JSON → MediaProbe（纯函数，便于单测）。
 * 字段来源：`ffprobe -v error -print_format json -show_format -show_streams`。
 */
import type { MediaProbe, ProbeStream } from '@shared/player'
import { streamCodecString } from '@shared/codec'

interface RawFfprobeStream {
  index?: number
  codec_type?: string
  codec_name?: string
  profile?: string
  level?: number
  width?: number
  height?: number
  pix_fmt?: string
  sample_rate?: string
  channels?: number
  channel_layout?: string
  bit_rate?: string
  avg_frame_rate?: string
  tags?: Record<string, string>
  disposition?: Record<string, number>
}

interface RawFfprobeJson {
  streams?: RawFfprobeStream[]
  format?: {
    format_name?: string
    duration?: string
    bit_rate?: string
    size?: string
  }
}

function num(value: unknown): number | undefined {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

function parseFrameRate(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const [numerator, denominator] = raw.split('/').map(Number)
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) {
    return undefined
  }
  const value = numerator / denominator
  return value > 0 ? Math.round(value * 1000) / 1000 : undefined
}

function streamType(raw: RawFfprobeStream): ProbeStream['type'] | null {
  switch (raw.codec_type) {
    case 'video':
    case 'audio':
    case 'subtitle':
    case 'attachment':
    case 'data':
      return raw.codec_type
    default:
      return null
  }
}

function toStream(raw: RawFfprobeStream, fallbackIndex: number): ProbeStream | null {
  const type = streamType(raw)
  if (!type) return null
  const codec = (raw.codec_name ?? 'unknown').toLowerCase()
  const isAttachedPic = (raw.disposition?.attached_pic ?? 0) === 1
  const stream: ProbeStream = {
    index: typeof raw.index === 'number' ? raw.index : fallbackIndex,
    type,
    codec,
    isDefault: (raw.disposition?.default ?? 0) === 1,
    isAttachedPic,
    ...(raw.profile ? { profile: raw.profile } : {}),
    ...(num(raw.level) ? { level: num(raw.level) } : {}),
    ...(num(raw.width) ? { width: num(raw.width) as number } : {}),
    ...(num(raw.height) ? { height: num(raw.height) as number } : {}),
    ...(raw.pix_fmt ? { pixelFormat: raw.pix_fmt } : {}),
    ...(num(raw.sample_rate) ? { sampleRate: num(raw.sample_rate) as number } : {}),
    ...(num(raw.channels) ? { channels: num(raw.channels) as number } : {}),
    ...(raw.channel_layout ? { channelLayout: raw.channel_layout } : {}),
    ...(raw.tags?.language ? { language: raw.tags.language } : {}),
    ...(raw.tags?.title ? { title: raw.tags.title } : {}),
    ...(num(raw.bit_rate) ? { bitrate: num(raw.bit_rate) as number } : {}),
    ...(parseFrameRate(raw.avg_frame_rate)
      ? { frameRate: parseFrameRate(raw.avg_frame_rate) as number }
      : {})
  }
  const codecString = streamCodecString(stream)
  if (codecString) stream.codecString = codecString
  return stream
}

export interface ProbeParseInput {
  size: number
  fingerprint: string
  /** 扩展名（格式无法识别时兜底） */
  ext?: string
}

export function parseProbeJson(raw: unknown, input: ProbeParseInput): MediaProbe {
  const json = (raw ?? {}) as RawFfprobeJson
  const streams: ProbeStream[] = []
  const rawStreams = Array.isArray(json.streams) ? json.streams : []
  rawStreams.forEach((item, index) => {
    const stream = toStream(item, index)
    if (stream) streams.push(stream)
  })

  const formatName = json.format?.format_name
  const container =
    (formatName ? formatName.split(',')[0]?.trim() : '') ||
    (input.ext ? input.ext.toLowerCase() : 'unknown')
  const duration = num(json.format?.duration) ?? 0
  const bitrate = num(json.format?.bit_rate)

  return {
    container: input.ext && container === 'unknown' ? input.ext.toLowerCase() : container,
    ...(formatName ? { formatName } : {}),
    duration,
    size: input.size,
    ...(bitrate ? { bitrate } : {}),
    fingerprint: input.fingerprint,
    video: streams.filter((stream) => stream.type === 'video'),
    audio: streams.filter((stream) => stream.type === 'audio'),
    subtitles: streams.filter((stream) => stream.type === 'subtitle'),
    source: 'ffprobe',
    createdAt: Date.now()
  }
}

/** 探测不可用时的扩展名兜底（不阻塞播放，交给渲染层/路由降级） */
export function heuristicProbe(input: ProbeParseInput): MediaProbe {
  const container = (input.ext ?? 'unknown').toLowerCase()
  return {
    container,
    duration: 0,
    size: input.size,
    fingerprint: input.fingerprint,
    video: [],
    audio: [],
    subtitles: [],
    source: 'heuristic',
    createdAt: Date.now()
  }
}
