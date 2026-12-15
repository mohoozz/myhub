/**
 * HTML 预览服务的纯函数部分（不依赖 Electron / 连接服务，便于单测）：
 * URL 路径 → 连接内虚拟路径、MIME 表、Range 解析与 HTML 编码转 UTF-8。
 */
import { decodeRange, detectEncoding } from '../novel/encoding'
import { segmentsOf } from '../storage/path'

/** HTML 统一转 UTF-8 的读取上限：超过则按原始字节直出（交给浏览器按 meta 判编码） */
export const HTML_PREVIEW_DECODE_LIMIT = 8 * 1024 * 1024

export function isHtmlExtension(ext: string): boolean {
  const lower = ext.toLowerCase()
  return lower === 'html' || lower === 'htm'
}

/**
 * URL 路径 → 连接内虚拟路径。
 *
 * 站点根 = HTML 文件所在目录；开头斜杠视为站点根（与 iOS 版一致：`/style.css`
 * 对应 `<html 所在目录>/style.css`），`..` 折叠且不能越过连接根 `/`。
 * 路径为空或以 `/` 结尾时按目录入口补 `index.html`。
 */
export function resolvePreviewPath(rawPathname: string, rootDir: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPathname)
  } catch {
    return null
  }
  if (decoded.includes('\0')) return null

  let relative = decoded.replace(/\\/g, '/')
  if (relative.startsWith('/')) relative = relative.slice(1)
  if (relative === '' || relative.endsWith('/')) relative += 'index.html'

  const segments = segmentsOf(rootDir)
  for (const part of relative.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') {
      if (segments.length > 0) segments.pop()
      continue
    }
    segments.push(part)
  }
  return `/${segments.join('/')}`
}

export function mimeTypeForExtension(ext: string): string {
  switch (ext.toLowerCase()) {
    case 'html':
    case 'htm':
      return 'text/html'
    case 'xhtml':
      return 'application/xhtml+xml'
    case 'css':
      return 'text/css'
    case 'js':
    case 'mjs':
      return 'text/javascript'
    case 'json':
    case 'map':
      return 'application/json'
    case 'xml':
      return 'application/xml'
    case 'txt':
    case 'md':
      return 'text/plain'
    case 'svg':
      return 'image/svg+xml'
    case 'png':
      return 'image/png'
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
    case 'heic':
      return 'image/heic'
    case 'bmp':
      return 'image/bmp'
    case 'ico':
      return 'image/x-icon'
    case 'avif':
      return 'image/avif'
    case 'woff':
      return 'font/woff'
    case 'woff2':
      return 'font/woff2'
    case 'ttf':
      return 'font/ttf'
    case 'otf':
      return 'font/otf'
    case 'mp4':
    case 'm4v':
      return 'video/mp4'
    case 'webm':
      return 'video/webm'
    case 'mov':
      return 'video/quicktime'
    case 'mp3':
      return 'audio/mpeg'
    case 'm4a':
      return 'audio/mp4'
    case 'wav':
      return 'audio/wav'
    case 'ogg':
      return 'audio/ogg'
    case 'pdf':
      return 'application/pdf'
    case 'wasm':
      return 'application/wasm'
    default:
      return 'application/octet-stream'
  }
}

export interface ByteRange {
  start: number
  end: number
}

/** 解析单区间 `Range: bytes=...`；无请求头返回 null，非法返回 'invalid' */
export function parseByteRange(
  header: string | undefined | null,
  total: number
): ByteRange | 'invalid' | null {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return 'invalid'
  const [, rawStart, rawEnd] = match
  if (!rawStart && !rawEnd) return 'invalid'

  let start: number
  let end: number
  if (!rawStart) {
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid'
    start = Math.max(0, total - suffix)
    end = total - 1
  } else {
    start = Number(rawStart)
    end = rawEnd ? Number(rawEnd) : total - 1
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
    return 'invalid'
  }
  return { start, end: Math.min(end, total - 1) }
}

/** HTML：编码探测后解码为文本（后续按 UTF-8 输出，GBK / Big5 / UTF-16 页面不乱码） */
export function decodeHtmlDocument(bytes: Buffer): string {
  return decodeRange(bytes, detectEncoding(bytes), true)
}

/** 与 renderer/src/theme/tokens.css 对齐：浅色 separator/text-faint、深色 separator/text-faint */
const PREVIEW_SCROLLBAR_STYLE = [
  '<style data-myhub-preview="scrollbar">',
  '*::-webkit-scrollbar{width:9px;height:9px}',
  '*::-webkit-scrollbar-track{background:transparent}',
  '*::-webkit-scrollbar-thumb{background:#e5e7eb;border-radius:5px}',
  '*::-webkit-scrollbar-thumb:hover{background:#9ca3af}',
  '@media (prefers-color-scheme:dark){',
  '*::-webkit-scrollbar-thumb{background:#262626}',
  '*::-webkit-scrollbar-thumb:hover{background:#5a5a5e}',
  '}',
  '</style>'
].join('')

/** 在预览 HTML 中注入与 app 主题一致的细滚动条样式（插在 </head> 前，无 head 时放最前） */
export function injectPreviewScrollbarCss(html: string): string {
  const match = /<\/head\s*>/i.exec(html)
  if (match && match.index !== undefined) {
    return `${html.slice(0, match.index)}${PREVIEW_SCROLLBAR_STYLE}${html.slice(match.index)}`
  }
  return `${PREVIEW_SCROLLBAR_STYLE}${html}`
}
