/**
 * 网页图标的纯函数部分（不依赖 Electron / 文件系统，便于单测）：
 * 格式嗅探、data: 内联校验、缓存键与 `app://` 地址拼装。
 */
import { createHash } from 'node:crypto'

/** 缓存文件允许的扩展名：探测已有缓存时按该顺序查找 */
export const FAVICON_EXTS = ['png', 'ico', 'svg', 'jpg', 'gif', 'webp', 'avif'] as const

/** 内联 data: 图标上限：会话持久化会写进 settings.json，过大不值得保存 */
const MAX_INLINE_CHARS = 64 * 1024

const EXT_BY_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'image/ico': 'ico',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg'
}

const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif'
}

export function faviconMime(ext: string): string {
  return MIME_BY_EXT[ext] ?? 'image/png'
}

/** 按魔数识别格式：服务器 Content-Type 经常缺失或写错，字节最可靠 */
export function sniffFaviconExt(buffer: Buffer): string | null {
  if (
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'png'
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpg'
  }
  if (buffer.length >= 4 && buffer.toString('ascii', 0, 3) === 'GIF') return 'gif'
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp'
  }
  if (
    buffer.length >= 4 &&
    buffer[0] === 0 &&
    buffer[1] === 0 &&
    buffer[2] === 1 &&
    buffer[3] === 0
  ) {
    return 'ico'
  }
  const head = buffer
    .toString('utf8', 0, Math.min(buffer.length, 512))
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase()
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'svg'
  return null
}

/** 只接受 image/* 的 data: 内联图标，且限制体积（会写入 settings.json / 数据库） */
export function inlineFavicon(raw: string | null | undefined): string | null {
  if (!raw || !/^data:image\//i.test(raw)) return null
  return raw.length <= MAX_INLINE_CHARS ? raw : null
}

export function faviconExtFromType(type: string | null): string | null {
  const mime = (type ?? '').split(';')[0]?.trim().toLowerCase()
  return mime ? (EXT_BY_TYPE[mime] ?? null) : null
}

export function faviconExtFromUrl(raw: string): string | null {
  try {
    const path = new URL(raw).pathname.toLowerCase()
    const suffix = path.slice(path.lastIndexOf('.') + 1)
    return (FAVICON_EXTS as readonly string[]).includes(suffix) ? suffix : null
  } catch {
    return null
  }
}

export function faviconKey(raw: string): string {
  return createHash('sha1').update(raw).digest('hex').slice(0, 24)
}

export function faviconAppUrl(key: string, ext: string): string {
  return `app://cache/favicons/${key}.${ext}`
}
