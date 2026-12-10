import { describe, expect, it } from 'vitest'
import {
  faviconAppUrl,
  faviconExtFromType,
  faviconExtFromUrl,
  faviconKey,
  faviconMime,
  inlineFavicon,
  sniffFaviconExt
} from '@main/browser/favicon-format'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
const ICO = Buffer.from([0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10])
const GIF = Buffer.from('GIF89a............', 'ascii')
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const WEBP = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.alloc(4),
  Buffer.from('WEBP', 'ascii')
])

describe('sniffFaviconExt', () => {
  it('按魔数识别常见图标格式', () => {
    expect(sniffFaviconExt(PNG)).toBe('png')
    expect(sniffFaviconExt(ICO)).toBe('ico')
    expect(sniffFaviconExt(GIF)).toBe('gif')
    expect(sniffFaviconExt(JPEG)).toBe('jpg')
    expect(sniffFaviconExt(WEBP)).toBe('webp')
  })

  it('识别 SVG 文本（含 XML 声明与 BOM）', () => {
    expect(sniffFaviconExt(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe('svg')
    expect(
      sniffFaviconExt(
        Buffer.from('\uFEFF<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>')
      )
    ).toBe('svg')
  })

  it('无法识别的字节返回 null', () => {
    expect(sniffFaviconExt(Buffer.from('not an image'))).toBeNull()
    expect(sniffFaviconExt(Buffer.alloc(0))).toBeNull()
  })
})

describe('inlineFavicon', () => {
  it('放行 image/* 的 data URL', () => {
    const raw = 'data:image/png;base64,iVBORw0KGgo='
    expect(inlineFavicon(raw)).toBe(raw)
  })

  it('拒绝非图片与超长 data URL', () => {
    expect(inlineFavicon('data:text/html;base64,PHNjcmlwdD4=')).toBeNull()
    expect(inlineFavicon('https://example.com/favicon.ico')).toBeNull()
    const huge = `data:image/png;base64,${'A'.repeat(70 * 1024)}`
    expect(inlineFavicon(huge)).toBeNull()
    expect(inlineFavicon(null)).toBeNull()
  })
})

describe('faviconKey / faviconAppUrl', () => {
  it('同一 URL 键稳定，不同 URL 不同键', () => {
    const a = faviconKey('https://www.baidu.com/favicon.ico')
    expect(a).toBe(faviconKey('https://www.baidu.com/favicon.ico'))
    expect(a).not.toBe(faviconKey('https://example.com/favicon.ico'))
    expect(a).toMatch(/^[0-9a-f]{24}$/)
  })

  it('拼接渲染层可用的 app:// 地址', () => {
    expect(faviconAppUrl('abc123', 'png')).toBe('app://cache/favicons/abc123.png')
  })
})

describe('格式兜底', () => {
  it('Content-Type 带 charset 时仍能取到扩展名', () => {
    expect(faviconExtFromType('image/svg+xml; charset=utf-8')).toBe('svg')
    expect(faviconExtFromType('text/html')).toBeNull()
    expect(faviconExtFromType(null)).toBeNull()
  })

  it('从 URL 后缀推断扩展名', () => {
    expect(faviconExtFromUrl('https://a.com/favicon.ICO')).toBe('ico')
    expect(faviconExtFromUrl('https://a.com/icon.png?v=2')).toBe('png')
    expect(faviconExtFromUrl('https://a.com/favicon')).toBeNull()
    expect(faviconExtFromUrl('not a url')).toBeNull()
  })

  it('扩展名映射到 MIME', () => {
    expect(faviconMime('ico')).toBe('image/x-icon')
    expect(faviconMime('png')).toBe('image/png')
    expect(faviconMime('unknown')).toBe('image/png')
  })
})
