import { describe, expect, it } from 'vitest'
import {
  domainOf,
  isBrowserStart,
  isHttpUrl,
  resolveAddressInput,
  searchUrl,
  siteHue,
  siteMonogram,
  urlParts
} from '@shared/browser'

describe('resolveAddressInput', () => {
  it('显式 http/https 直接导航', () => {
    expect(resolveAddressInput('https://example.com/a', 'bing', '')).toEqual({
      kind: 'url',
      url: 'https://example.com/a'
    })
    expect(resolveAddressInput('http://localhost:8080', 'bing', '')).toEqual({
      kind: 'url',
      url: 'http://localhost:8080'
    })
  })

  it('形如域名的输入补 https://', () => {
    expect(resolveAddressInput('example.com', 'bing', '')).toEqual({
      kind: 'url',
      url: 'https://example.com'
    })
    expect(resolveAddressInput('localhost:5173', 'bing', '')).toEqual({
      kind: 'url',
      url: 'https://localhost:5173'
    })
  })

  it('其他协议与普通文本按搜索处理', () => {
    const file = resolveAddressInput('file:///etc/passwd', 'bing', '')
    expect(file.kind).toBe('search')
    expect(file.url).toContain('file%3A%2F%2F%2Fetc%2Fpasswd')

    const words = resolveAddressInput('electron 入门 教程', 'bing', '')
    expect(words.kind).toBe('search')
    expect(words.url).toContain('electron%20%E5%85%A5%E9%97%A8')
  })
})

describe('searchUrl', () => {
  it('内置引擎模板', () => {
    expect(searchUrl('google', '', 'a b')).toBe('https://www.google.com/search?q=a%20b')
    expect(searchUrl('baidu', '', 'q')).toBe('https://www.baidu.com/s?wd=q')
  })

  it('自定义模板缺占位符时回落 Bing', () => {
    expect(searchUrl('custom', 'https://s.example/search?q={query}', 'x y')).toBe(
      'https://s.example/search?q=x%20y'
    )
    expect(searchUrl('custom', 'https://s.example/search', 'x')).toBe(
      'https://www.bing.com/search?q=x'
    )
  })
})

describe('urlParts / domainOf', () => {
  it('拆分域名与路径', () => {
    const parts = urlParts('https://doc.qt.io/qt-6/qquickrhiitem.html')
    expect(parts.host).toBe('doc.qt.io')
    expect(parts.path).toBe('/qt-6/qquickrhiitem.html')
    expect(parts.secure).toBe(true)
    expect(parts.isStart).toBe(false)
  })

  it('根路径不显示 /', () => {
    expect(urlParts('https://example.com/').path).toBe('')
  })

  it('起始页标记', () => {
    expect(urlParts('').isStart).toBe(true)
    expect(isBrowserStart('')).toBe(true)
  })

  it('保留二级后缀', () => {
    expect(domainOf('www.bbc.co.uk')).toBe('bbc.co.uk')
    expect(domainOf('a.b.example.com')).toBe('example.com')
  })
})

describe('站点占位', () => {
  it('散列取色稳定且在 0~359', () => {
    const first = siteHue('https://github.com/x')
    expect(first).toBe(siteHue('https://github.com/y'))
    expect(first).toBeGreaterThanOrEqual(0)
    expect(first).toBeLessThan(360)
  })

  it('首字优先标题，其次主域', () => {
    expect(siteMonogram('Qt 6', 'https://doc.qt.io')).toBe('Q')
    expect(siteMonogram('', 'https://github.com')).toBe('G')
  })
})

describe('isHttpUrl', () => {
  it('仅接受 http/https', () => {
    expect(isHttpUrl('https://a.com')).toBe(true)
    expect(isHttpUrl('http://a.com')).toBe(true)
    expect(isHttpUrl('ftp://a.com')).toBe(false)
    expect(isHttpUrl('javascript:alert(1)')).toBe(false)
  })
})
