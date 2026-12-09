import { Readable } from 'node:stream'

/** 把增量字节流收敛为一个 Buffer；超过 `limit` 立即抛错，避免内存被大文件撑爆 */
export async function collectBytes(
  source: AsyncIterable<Uint8Array>,
  limit = Number.POSITIVE_INFINITY
): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of source) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.byteLength
    if (total > limit) throw new Error(`内容超过上限 ${Math.round(limit / 1024)} KB`)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks)
}

/** 字符串 → 可写入 `StorageAdapter.write` 的可读流 */
export function streamOf(text: string | Uint8Array): Readable {
  return Readable.from([typeof text === 'string' ? Buffer.from(text, 'utf8') : text])
}

/** 解析 data URL（图片复制 / 另存为复用） */
export function parseDataUrl(dataUrl: string): { mime: string; bytes: Buffer } {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(dataUrl)
  if (!match) throw new Error('图片数据格式不正确')
  const mime = match[1] || 'image/png'
  const payload = match[3] ?? ''
  const bytes = match[2] ? Buffer.from(payload, 'base64') : Buffer.from(decodeURIComponent(payload))
  return { mime, bytes }
}

export function mimeOfExtension(ext: string): string {
  switch (ext.toLowerCase()) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'png':
      return 'image/png'
    case 'gif':
      return 'image/gif'
    case 'webp':
      return 'image/webp'
    case 'bmp':
      return 'image/bmp'
    case 'avif':
      return 'image/avif'
    case 'heic':
      return 'image/heic'
    default:
      return 'application/octet-stream'
  }
}
