import { describe, expect, it } from 'vitest'
import type { MediaProbe, ProbeStream } from '@shared/player'
import {
  canUseTierA,
  canUseTierB,
  chooseTier,
  containerOf,
  fallbackTier,
  mseMime,
  type RouterCapabilities
} from '@main/player/engine-router'

function probe(overrides: Partial<MediaProbe> = {}): MediaProbe {
  return {
    container: 'mp4',
    duration: 100,
    size: 1024,
    fingerprint: '1024:1',
    video: [video('h264')],
    audio: [audio('aac')],
    subtitles: [],
    source: 'ffprobe',
    createdAt: 0,
    ...overrides
  }
}

function video(codec: string): ProbeStream {
  return {
    index: 0,
    type: 'video',
    codec,
    isDefault: true,
    isAttachedPic: false
  }
}

function audio(codec: string): ProbeStream {
  return {
    index: 1,
    type: 'audio',
    codec,
    isDefault: true,
    isAttachedPic: false
  }
}

const caps: RouterCapabilities = { ffmpeg: true, mpv: true, transcodeAudio: true }
const bare: RouterCapabilities = { ffmpeg: false, mpv: false, transcodeAudio: false }

describe('containerOf', () => {
  it('取 ffprobe format_name 第一段并归一容器名', () => {
    expect(containerOf(probe({ container: 'matroska,webm' }))).toBe('mkv')
    expect(containerOf(probe({ container: 'mpegts' }))).toBe('ts')
    expect(containerOf(probe({ container: 'mov,mp4,m4a,3gp,3g2,mj2' }))).toBe('mp4')
  })
})

describe('chooseTier', () => {
  it('mp4 + h264/aac 直连 Tier A', () => {
    expect(chooseTier(probe(), 'auto', caps).tier).toBe('A')
  })

  it('mkv + h264/aac 走 Tier B 重封装', () => {
    expect(chooseTier(probe({ container: 'matroska' }), 'auto', caps).tier).toBe('B')
  })

  it('hevc 不能直连，但可以 copy 进 Tier B', () => {
    const hevc = probe({ container: 'matroska', video: [video('hevc')] })
    expect(canUseTierA(hevc)).toBe(false)
    expect(chooseTier(hevc, 'auto', caps).tier).toBe('B')
  })

  it('mpeg4（divx）无法 copy 到 fMP4，降级 Tier C', () => {
    const legacy = probe({ container: 'avi', video: [video('mpeg4')] })
    expect(canUseTierB(legacy, caps)).toBe(false)
    expect(chooseTier(legacy, 'auto', caps).tier).toBe('C')
  })

  it('缺少 ffmpeg 时跳过 B；缺少 mpv 时给出降级提示', () => {
    const noB = { ...caps, ffmpeg: false }
    expect(chooseTier(probe({ container: 'matroska' }), 'auto', noB).tier).toBe('C')
    const decision = chooseTier(probe({ container: 'matroska' }), 'auto', bare)
    expect(decision.tier).toBe('C')
    expect(decision.warning).toBeTruthy()
  })

  it('preferA 不可用时降级并提示', () => {
    const decision = chooseTier(probe({ container: 'matroska' }), 'preferA', caps)
    expect(decision.tier).toBe('B')
    expect(decision.warning).toBeTruthy()
  })

  it('preferB 可用时优先 B', () => {
    expect(chooseTier(probe(), 'preferB', caps).tier).toBe('B')
  })

  it('mpvOnly 强制 C', () => {
    expect(chooseTier(probe(), 'mpvOnly', caps).tier).toBe('C')
  })

  it('音频编码不兼容且不允许转码时不能走 B', () => {
    const dts = probe({ container: 'matroska', audio: [audio('dts')] })
    expect(canUseTierB(dts, { ...caps, transcodeAudio: false })).toBe(false)
    expect(canUseTierB(dts, caps)).toBe(true)
  })

  it('探测失败时按容器放行 A', () => {
    const heuristic = probe({ source: 'heuristic', video: [], audio: [] })
    expect(canUseTierA(heuristic)).toBe(true)
  })
})

describe('fallbackTier / mseMime', () => {
  it('A→B→C→null', () => {
    expect(fallbackTier('A')).toBe('B')
    expect(fallbackTier('B')).toBe('C')
    expect(fallbackTier('C')).toBeNull()
  })

  it('拼接 codecs 参数', () => {
    expect(mseMime('video/mp4', 'avc1.64001F', 'mp4a.40.2')).toBe(
      'video/mp4; codecs="avc1.64001F,mp4a.40.2"'
    )
    expect(mseMime('video/mp4', null, null)).toBe('video/mp4')
  })
})
