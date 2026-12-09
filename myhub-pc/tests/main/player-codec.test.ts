import { describe, expect, it } from 'vitest'
import type { ProbeStream } from '@shared/player'
import {
  audioCodecString,
  avcCodecString,
  av1CodecString,
  hevcCodecString,
  isCopyableVideo,
  isLikelySupportedAudio,
  isLikelySupportedVideo,
  vp9CodecString,
  videoCodecString
} from '@shared/codec'

function stream(overrides: Partial<ProbeStream>): ProbeStream {
  return {
    index: 0,
    type: 'video',
    codec: 'h264',
    isDefault: true,
    isAttachedPic: false,
    ...overrides
  }
}

describe('codec 字符串', () => {
  it('H.264 profile/level 映射为 avc1.xxxxxx', () => {
    expect(avcCodecString('High', 41)).toBe('avc1.640029')
    expect(avcCodecString('main', 31)).toBe('avc1.4D001F')
    expect(avcCodecString(undefined, undefined)).toBe('avc1.640029')
  })

  it('HEVC profile idc 进入 codec 字符串', () => {
    expect(hevcCodecString('Main', 93)).toBe('hvc1.1.6.L93.B0')
    expect(hevcCodecString('Main 10', 120)).toBe('hvc1.2.6.L120.B0')
  })

  it('VP9 / AV1 按位深补零', () => {
    expect(vp9CodecString(0, 10, 10)).toBe('vp09.00.10.10')
    expect(av1CodecString(0, 8, 10)).toBe('av01.0.08M.10')
  })

  it('音频 codec 覆盖 AAC-LC / HE-AAC / AC3', () => {
    expect(audioCodecString('aac')).toBe('mp4a.40.2')
    expect(audioCodecString('aac', 'HE-AAC')).toBe('mp4a.40.5')
    expect(audioCodecString('eac3')).toBe('ec-3')
    expect(audioCodecString('dts')).toBeNull()
  })

  it('视频流按编码与位深构造 MSE 字符串', () => {
    expect(videoCodecString(stream({ codec: 'h264', profile: 'High', level: 41 }))).toBe(
      'avc1.640029'
    )
    expect(videoCodecString(stream({ codec: 'hevc', profile: 'Main 10', level: 120 }))).toBe(
      'hvc1.2.6.L120.B0'
    )
    expect(videoCodecString(stream({ codec: 'vp9', level: 10, pixelFormat: 'yuv420p10le' }))).toBe(
      'vp09.00.10.10'
    )
    expect(videoCodecString(stream({ codec: 'mpeg4' }))).toBeNull()
  })

  it('直通/直连判断保持保守', () => {
    expect(isLikelySupportedAudio('aac')).toBe(true)
    expect(isLikelySupportedAudio('truehd')).toBe(false)
    expect(isLikelySupportedVideo('h264')).toBe(true)
    expect(isLikelySupportedVideo('hevc')).toBe(false)
    expect(isCopyableVideo('hevc')).toBe(true)
    expect(isCopyableVideo('mpeg4')).toBe(false)
  })
})
