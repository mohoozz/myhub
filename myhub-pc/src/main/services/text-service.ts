import type { TextChunk, TextEncoding } from '@shared/types'
import { TEXT_CHUNK_BYTES, TEXT_EDIT_MAX_BYTES } from '@shared/constants'
import { connections } from './connection-service'
import { fileOps } from './file-ops-service'
import { logger } from '../utils/logger'
import { normalizeVirtualPath } from '../storage/path'

const SNIFF_BYTES = 64 * 1024
const DETECT_TTL_MS = 5 * 60_000

interface Detection {
  encoding: TextEncoding
  at: number
}

function decodeWith(label: string, bytes: Uint8Array, fatal = false): string | null {
  try {
    return new TextDecoder(label, { fatal }).decode(bytes)
  } catch {
    return null
  }
}

function bomEncoding(bytes: Buffer): TextEncoding | null {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    return 'utf-8'
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  return null
}

function replacementRate(text: string): number {
  if (!text) return 1
  let count = 0
  for (const char of text) if (char === '\uFFFD') count += 1
  return count / text.length
}

/** 编码检测：BOM → UTF-8 严格校验 → GB18030 / Big5 乱码率对比（PC-108） */
export function detectEncoding(bytes: Buffer): TextEncoding {
  const bom = bomEncoding(bytes)
  if (bom) return bom
  if (bytes.length === 0) return 'utf-8'
  if (decodeWith('utf-8', bytes, true) !== null) return 'utf-8'

  const gb = decodeWith('gb18030', bytes)
  const big5 = decodeWith('big5', bytes)
  if (gb === null && big5 === null) return 'utf-8'
  if (gb === null) return 'big5'
  if (big5 === null) return 'gbk'
  return replacementRate(gb) <= replacementRate(big5) ? 'gbk' : 'big5'
}

/** 非 EOF 分块末尾可能截断多字节字符：回退到安全边界，返回可消费字节数 */
function safeLength(bytes: Buffer, encoding: TextEncoding, eof: boolean): number {
  if (eof || bytes.length === 0) return bytes.length
  if (encoding === 'utf-16le' || encoding === 'utf-16be') return bytes.length - (bytes.length % 2)
  if (encoding === 'utf-8') {
    let index = bytes.length
    let continued = 0
    while (index > 0 && continued < 3 && (bytes[index - 1] & 0xc0) === 0x80) {
      index -= 1
      continued += 1
    }
    if (index === 0) return bytes.length
    const lead = bytes[index - 1]
    let need = 1
    if (lead >= 0xf0) need = 4
    else if (lead >= 0xe0) need = 3
    else if (lead >= 0xc0) need = 2
    const have = bytes.length - (index - 1)
    return have >= need ? bytes.length : index - 1
  }
  let index = 0
  while (index < bytes.length) {
    if (bytes[index] < 0x81) {
      index += 1
      continue
    }
    if (index + 1 >= bytes.length) return index
    index += 2
  }
  return bytes.length
}

function labelOf(encoding: TextEncoding): string {
  switch (encoding) {
    case 'utf-16le':
      return 'utf-16le'
    case 'utf-16be':
      return 'utf-16be'
    case 'big5':
      return 'big5'
    case 'gbk':
      return 'gbk'
    case 'gb18030':
      return 'gb18030'
    default:
      return 'utf-8'
  }
}

/** 纯文本查看器：编码检测 + 512KB 分块懒加载，绝不整文件读入（PC-108） */
class TextService {
  private readonly detections = new Map<string, Detection>()

  private async encodingOf(connId: string, path: string, total: number): Promise<TextEncoding> {
    const key = `${connId}|${path}`
    const cached = this.detections.get(key)
    if (cached && Date.now() - cached.at < DETECT_TTL_MS) return cached.encoding
    const head = await fileOps.readBytes(connId, path, Math.min(total, SNIFF_BYTES) || SNIFF_BYTES)
    const encoding = detectEncoding(head)
    this.detections.set(key, { encoding, at: Date.now() })
    return encoding
  }

  async chunk(
    connId: string,
    rawPath: string,
    offset: number,
    length?: number
  ): Promise<TextChunk> {
    const path = normalizeVirtualPath(rawPath)
    const adapter = connections.factory.get(connections.requireEnabled(connId))
    const info = await adapter.stat(path)
    const total = info.size
    const start = Math.max(0, Math.min(total, Math.floor(offset)))
    const size = Math.max(1, Math.min(length ?? TEXT_CHUNK_BYTES, TEXT_CHUNK_BYTES))

    if (start >= total) {
      return {
        connId,
        path,
        offset: start,
        nextOffset: start,
        total,
        encoding: 'utf-8',
        text: '',
        eof: true
      }
    }

    const encoding = await this.encodingOf(connId, path, total)

    const end = Math.min(total - 1, start + size - 1)
    const range = await this.readRange(adapter, path, start, end)
    const eof = start + range.length >= total
    const usable = safeLength(range, encoding, eof)
    const slice = range.subarray(0, usable)
    const text = decodeWith(labelOf(encoding), slice) ?? slice.toString('utf8')
    return {
      connId,
      path,
      offset: start,
      nextOffset: start + usable,
      total,
      encoding,
      text,
      eof
    }
  }

  private async readRange(
    adapter: ReturnType<typeof connections.factory.get>,
    path: string,
    start: number,
    end: number
  ): Promise<Buffer> {
    const chunks: Buffer[] = []
    for await (const chunk of adapter.readRange(path, { start, end })) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    return Buffer.concat(chunks)
  }

  async save(connId: string, path: string, content: string, encoding: TextEncoding): Promise<void> {
    if (Buffer.byteLength(content, 'utf8') > TEXT_EDIT_MAX_BYTES * 4) {
      throw new Error('内容过大，无法保存')
    }
    let bytes: Buffer
    switch (encoding) {
      case 'utf-16le':
        bytes = Buffer.from(content, 'utf16le')
        break
      case 'utf-16be': {
        const le = Buffer.from(content, 'utf16le')
        bytes = Buffer.alloc(le.length)
        for (let index = 0; index + 1 < le.length; index += 2) {
          bytes[index] = le[index + 1]
          bytes[index + 1] = le[index]
        }
        break
      }
      case 'gbk':
      case 'gb18030':
      case 'big5':
        // Node 无对应编码器：不可表示时按需求回退 UTF-8
        logger.warn('storage', `${path} 原编码 ${encoding} 暂不支持回写，已保存为 UTF-8`)
        bytes = Buffer.from(content, 'utf8')
        break
      default:
        bytes = Buffer.from(content, 'utf8')
        break
    }
    await fileOps.writeBytes(connId, path, bytes)
    this.detections.delete(`${connId}|${normalizeVirtualPath(path)}`)
    logger.info('storage', `已保存文本 ${path}（${encoding} → ${bytes.length} 字节）`)
  }
}

export const textFiles = new TextService()
