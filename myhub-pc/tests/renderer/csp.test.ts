import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * 回归保护：Tier A/B 的媒体源固定是 `http://127.0.0.1:<随机端口>`（LoopbackProxy），
 * CSP 若不显式放行回环地址，Chromium 会以「Media load rejected by URL safety check」
 * 拒绝加载，表现为「播放失败」但日志里没有任何 ffmpeg/mpv 报错。
 */
describe('renderer CSP', () => {
  const html = readFileSync(join(__dirname, '../../src/renderer/index.html'), 'utf8')

  function directive(name: string): string {
    const match = new RegExp(`${name}\\s([^;]+);`).exec(html)
    return match?.[1] ?? ''
  }

  it('media-src 允许回环代理端口', () => {
    const media = directive('media-src')
    expect(media).toContain("'self'")
    expect(media).toContain('blob:')
    expect(media).toContain('http://127.0.0.1:*')
  })

  it('media-src 不放开任意公网 http 源', () => {
    const sources = directive('media-src').split(/\s+/).filter(Boolean)
    expect(sources).not.toContain('http:')
    expect(sources).not.toContain('*')
  })

  it('frame-src 允许回环预览服务且不放开任意公网 http 源', () => {
    const frame = directive('frame-src')
    expect(frame).toContain("'self'")
    expect(frame).toContain('http://127.0.0.1:*')
    const sources = frame.split(/\s+/).filter(Boolean)
    expect(sources).not.toContain('http:')
    expect(sources).not.toContain('*')
  })
})
