import { describe, expect, it } from 'vitest'
import {
  decodeHtmlDocument,
  injectPreviewScrollbarCss,
  isHtmlExtension,
  mimeTypeForExtension,
  parseByteRange,
  resolvePreviewPath
} from '@main/html-preview/utils'

describe('resolvePreviewPath', () => {
  it('站点根为 HTML 所在目录：相对路径与根路径都回到该目录', () => {
    expect(resolvePreviewPath('/index.html', '/site')).toBe('/site/index.html')
    expect(resolvePreviewPath('/css/a.css', '/site')).toBe('/site/css/a.css')
    expect(resolvePreviewPath('/style.css', '/site')).toBe('/site/style.css')
    expect(resolvePreviewPath('/中文 页.html', '/site')).toBe('/site/中文 页.html')
    expect(resolvePreviewPath('/%E4%B8%AD%E6%96%87.html', '/site')).toBe('/site/中文.html')
  })

  it('目录入口补 index.html，连接根目录同样正确', () => {
    expect(resolvePreviewPath('/', '/site')).toBe('/site/index.html')
    expect(resolvePreviewPath('/sub/', '/site')).toBe('/site/sub/index.html')
    expect(resolvePreviewPath('/', '/')).toBe('/index.html')
  })

  it('.. 折叠后不越过连接根', () => {
    expect(resolvePreviewPath('/../up.js', '/site')).toBe('/up.js')
    expect(resolvePreviewPath('/a/../../b.txt', '/site')).toBe('/b.txt')
    expect(resolvePreviewPath('/sub/../main.js', '/site')).toBe('/site/main.js')
  })

  it('拒绝非法编码与空字节', () => {
    expect(resolvePreviewPath('/%ZZ', '/site')).toBeNull()
    expect(resolvePreviewPath('/a%00b.html', '/site')).toBeNull()
  })
})

describe('parseByteRange', () => {
  it('无 Range 返回 null', () => {
    expect(parseByteRange(undefined, 100)).toBeNull()
    expect(parseByteRange('', 100)).toBeNull()
  })

  it('解析闭区间 / 开放区间 / 后缀区间并夹取上界', () => {
    expect(parseByteRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 })
    expect(parseByteRange('bytes=10-', 100)).toEqual({ start: 10, end: 99 })
    expect(parseByteRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 })
    expect(parseByteRange('bytes=50-200', 100)).toEqual({ start: 50, end: 99 })
  })

  it('非法区间返回 invalid', () => {
    expect(parseByteRange('bytes=100-', 100)).toBe('invalid')
    expect(parseByteRange('bytes=9-3', 100)).toBe('invalid')
    expect(parseByteRange('bytes=abc', 100)).toBe('invalid')
    expect(parseByteRange('bytes=0-1,3-4', 100)).toBe('invalid')
    expect(parseByteRange('bytes=-0', 100)).toBe('invalid')
  })
})

describe('MIME 与 HTML 解码', () => {
  it('覆盖常见网页资源类型', () => {
    expect(isHtmlExtension('HTML')).toBe(true)
    expect(isHtmlExtension('htm')).toBe(true)
    expect(isHtmlExtension('xhtml')).toBe(false)
    expect(mimeTypeForExtension('html')).toBe('text/html')
    expect(mimeTypeForExtension('css')).toBe('text/css')
    expect(mimeTypeForExtension('js')).toBe('text/javascript')
    expect(mimeTypeForExtension('png')).toBe('image/png')
    expect(mimeTypeForExtension('woff2')).toBe('font/woff2')
    expect(mimeTypeForExtension('unknown')).toBe('application/octet-stream')
  })

  it('UTF-8 / GBK / UTF-16 编码的 HTML 都转为正确文本', () => {
    expect(decodeHtmlDocument(Buffer.from('<meta charset="utf-8"><p>你好</p>', 'utf8'))).toBe(
      '<meta charset="utf-8"><p>你好</p>'
    )
    // “中文”的 GBK 字节
    expect(decodeHtmlDocument(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]))).toBe('中文')
    const utf16 = Buffer.from('\uFEFF<p>中文</p>', 'utf16le')
    expect(decodeHtmlDocument(utf16)).toBe('<p>中文</p>')
  })

  it('滚动条样式注入到 </head> 前，大小写与无 head 文档同样处理', () => {
    const withHead = injectPreviewScrollbarCss('<html><head><title>t</title></HEAD><body>x</body>')
    expect(withHead).toContain('data-myhub-preview="scrollbar"')
    expect(withHead.indexOf('data-myhub-preview="scrollbar"')).toBeLessThan(
      withHead.indexOf('</HEAD>')
    )
    expect(withHead).toContain('#262626')
    expect(withHead).toContain('prefers-color-scheme:dark')

    const noHead = injectPreviewScrollbarCss('<p>裸片段</p>')
    expect(noHead.endsWith('<p>裸片段</p>')).toBe(true)
    expect(noHead.startsWith('<style')).toBe(true)
  })
})
