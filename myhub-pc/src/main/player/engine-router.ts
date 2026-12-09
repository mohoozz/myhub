/**
 * EngineRouter：ffprobe 结果 → Tier A/B/C（§4.3 / PC-201）。
 * 纯函数，便于单测；用户的「解码偏好」优先，但所选层不成立时自动降级并给出提示。
 */
import type { MediaProbe, PlayerTier } from '@shared/player'
import type { TierPreference } from '@shared/settings'
import { isCopyableVideo, isLikelySupportedAudio, isLikelySupportedVideo } from '@shared/codec'

export interface RouterCapabilities {
  ffmpeg: boolean
  mpv: boolean
  /** 音频不兼容时允许转 AAC（设置 `player.remuxAudioTranscode === 'aac'`） */
  transcodeAudio: boolean
}

export interface RouteDecision {
  tier: PlayerTier
  reason: string
  /** 用户偏好落空 / 被迫降级时的提示 */
  warning?: string
}

const NATIVE_CONTAINERS = new Set([
  'mp4',
  'm4v',
  'mov',
  'm4a',
  'webm',
  'ogv',
  'ogg',
  'mp3',
  'flac',
  'wav',
  'aac'
])

const COPY_VIDEO_CONTAINERS = new Set([
  'mkv',
  'avi',
  'flv',
  'ts',
  'm2ts',
  'wmv',
  'vob',
  'mpg',
  'mpeg',
  'asf',
  'divx',
  '3gp',
  'mov',
  'mp4',
  'm4v'
])

/** `mov,mp4,m4a,3gp,3g2,mj2` → `mp4`；`matroska` → `mkv`（webm 由探测环节按扩展名保留） */
export function containerOf(probe: MediaProbe): string {
  const raw = (probe.container || probe.formatName || '').toLowerCase()
  const first = raw.split(',')[0]?.trim() ?? ''
  if (first === 'mov') return 'mp4'
  if (first === 'matroska') return 'mkv'
  if (first === 'mpegts') return 'ts'
  return first
}

export function isNativeContainer(container: string): boolean {
  return NATIVE_CONTAINERS.has(container)
}

function isHeuristic(probe: MediaProbe): boolean {
  return probe.source === 'heuristic' || probe.video.length + probe.audio.length === 0
}

export function canUseTierA(probe: MediaProbe): boolean {
  const container = containerOf(probe)
  if (!isNativeContainer(container)) return false
  const videos = probe.video.filter((stream) => !stream.isAttachedPic)
  // 无探测数据时只按容器放行，交给渲染层 `canPlayType` 复核
  if (isHeuristic(probe)) return true
  if (videos.length === 0) {
    return probe.audio.every((stream) => isLikelySupportedAudio(stream.codec))
  }
  return (
    videos.every((stream) => isLikelySupportedVideo(stream.codec)) &&
    probe.audio.every((stream) => isLikelySupportedAudio(stream.codec))
  )
}

export function canUseTierB(probe: MediaProbe, caps: RouterCapabilities): boolean {
  if (!caps.ffmpeg) return false
  const container = containerOf(probe)
  if (!COPY_VIDEO_CONTAINERS.has(container)) return false
  if (isHeuristic(probe)) return probe.audio.length === 0 || caps.transcodeAudio

  const videos = probe.video.filter((stream) => !stream.isAttachedPic)
  if (videos.length === 0) {
    // 纯音频：音频不兼容时按策略转 AAC
    if (
      probe.audio.some((stream) => !isLikelySupportedAudio(stream.codec)) &&
      !caps.transcodeAudio
    ) {
      return false
    }
    return true
  }
  // HEVC / AV1 能否在 MSE 中解码随平台而异，交给渲染层 `isTypeSupported` 预判后再降级
  if (!videos.every((stream) => isCopyableVideo(stream.codec))) return false
  if (probe.audio.some((stream) => !isLikelySupportedAudio(stream.codec)) && !caps.transcodeAudio) {
    return false
  }
  return true
}

/**
 * 选层：
 * - auto：A（容器/编码原生）→ B（copy 视频 + 音频按需转 AAC）→ C（mpv）
 * - preferA / preferB：优先用户选择，不成立时按 A→B→C 顺序降级
 * - mpvOnly：强制 C
 */
export function chooseTier(
  probe: MediaProbe,
  preference: TierPreference,
  caps: RouterCapabilities
): RouteDecision {
  const a = canUseTierA(probe)
  const b = canUseTierB(probe, caps)
  const c = caps.mpv

  if (preference === 'mpvOnly') {
    return {
      tier: 'C',
      reason: '用户偏好：强制 mpv 兼容模式',
      ...(c ? {} : { warning: '未找到 mpv，兼容层不可用' })
    }
  }

  if (preference === 'preferA') {
    if (a) return { tier: 'A', reason: '用户偏好 Tier A，容器与编码可直连' }
    if (b)
      return {
        tier: 'B',
        reason: 'Tier A 不可用，已降级到重封装',
        warning: '已降级为兼容播放（Tier B）'
      }
    if (c)
      return {
        tier: 'C',
        reason: 'Tier A/B 不可用，已降级到 mpv',
        warning: '已降级为兼容播放（Tier C）'
      }
    return { tier: 'C', reason: '无可用解码层', warning: '未找到 mpv，兼容层不可用' }
  }

  if (preference === 'preferB') {
    if (b) return { tier: 'B', reason: '用户偏好 Tier B' }
    if (a)
      return {
        tier: 'A',
        reason: 'Tier B 不可用，回退 Tier A',
        warning: '已回退为直连播放（Tier A）'
      }
    if (c)
      return {
        tier: 'C',
        reason: 'Tier A/B 不可用，已降级到 mpv',
        warning: '已降级为兼容播放（Tier C）'
      }
    return { tier: 'C', reason: '无可用解码层', warning: '未找到 mpv，兼容层不可用' }
  }

  if (a) return { tier: 'A', reason: '容器与编码可在 Chromium 中直连' }
  if (b) return { tier: 'B', reason: '容器不原生支持，视频直通 + 音频重封装' }
  return {
    tier: 'C',
    reason: '视频编码无法直通或容器不受支持',
    ...(c ? {} : { warning: '未找到 mpv，兼容层不可用' })
  }
}

/** 渲染层 `isTypeSupported` 失败后，主进程给出下一层 */
export function fallbackTier(current: PlayerTier): PlayerTier | null {
  if (current === 'A') return 'B'
  if (current === 'B') return 'C'
  return null
}

export { mseMime } from '@shared/codec'
