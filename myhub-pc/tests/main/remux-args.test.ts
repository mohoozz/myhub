import { describe, expect, it } from 'vitest'
import { buildRemuxArgs } from '@main/player/remux'

const base = {
  ffmpegPath: 'ffmpeg',
  sourceUrl: 'http://127.0.0.1/source.m4a',
  audioIndex: 0,
  hasAudio: true,
  transcodeAudio: true,
  audioOnly: true,
  start: 0
}

describe('buildRemuxArgs', () => {
  it('纯音频转码输出带周期切片，避免管道大分片 moof 尺寸无法回写', () => {
    const args = buildRemuxArgs(base)
    expect(args).toContain('-vn')
    expect(args).toContain('-map')
    expect(args[args.indexOf('-map') + 1]).toBe('0:a:0')
    expect(args[args.indexOf('-c:a') + 1]).toBe('aac')
    const fragIndex = args.indexOf('-frag_duration')
    expect(fragIndex).toBeGreaterThan(-1)
    expect(args[fragIndex + 1]).toBe('1000000')
    expect(args[args.length - 1]).toBe('pipe:1')
  })

  it('视频直通保留 -c:v copy，seek 带 2s 前置量', () => {
    const args = buildRemuxArgs({ ...base, audioOnly: false, transcodeAudio: false, start: 10 })
    expect(args[args.indexOf('-c:v') + 1]).toBe('copy')
    expect(args[args.indexOf('-c:a') + 1]).toBe('copy')
    expect(args[args.indexOf('-ss') + 1]).toBe('8.000')
  })

  it('视频直通 + 音频转码带 seek 时关闭音频精确 seek，避免音频领先关键帧间隔', () => {
    const args = buildRemuxArgs({ ...base, audioOnly: false, transcodeAudio: true, start: 10 })
    const seekIndex = args.indexOf('-ss')
    const noAccIndex = args.indexOf('-noaccurate_seek')
    expect(noAccIndex).toBeGreaterThan(-1)
    expect(noAccIndex).toBeLessThan(seekIndex)
    expect(seekIndex).toBeLessThan(args.indexOf('-i'))
    expect(args[seekIndex + 1]).toBe('8.000')
  })

  it('纯音频 / 不 seek / 音频直通不带 -noaccurate_seek', () => {
    expect(buildRemuxArgs({ ...base, audioOnly: true, start: 10 })).not.toContain(
      '-noaccurate_seek'
    )
    expect(
      buildRemuxArgs({ ...base, audioOnly: false, transcodeAudio: true, start: 0 })
    ).not.toContain('-noaccurate_seek')
    expect(
      buildRemuxArgs({ ...base, audioOnly: false, transcodeAudio: false, start: 10 })
    ).not.toContain('-noaccurate_seek')
  })
})
