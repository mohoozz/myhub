/**
 * 增量 Range ZIP 读取器（PC-206 / PC-207 共用）。
 *
 * EOCD → 中央目录 → 目标条目的本地头 + 压缩数据，按需拉取，不整包下载。
 * 支持 ZIP64、stored(0) / deflate(8)；`fflate` 未引入，deflate 用 `node:zlib inflateRawSync`。
 */
import { inflateRawSync } from 'node:zlib'
import type { RangePurpose, StorageAdapter } from '../storage/types'

export interface ZipEntry {
  name: string
  method: number
  compressedSize: number
  uncompressedSize: number
  localOffset: number
}

export class RangeZipReader {
  private entries: Map<string, ZipEntry> | null = null
  private readonly initPromise: Promise<void>

  constructor(
    private readonly adapter: StorageAdapter,
    private readonly path: string,
    readonly size: number,
    /** 连接池归属：漫画/小说解压默认走封面池，避免与播放分片抢连接 */
    private readonly purpose: RangePurpose = 'cover'
  ) {
    this.initPromise = this.init()
  }

  ready(): Promise<void> {
    return this.initPromise
  }

  private async readAt(start: number, end: number): Promise<Buffer> {
    const from = Math.max(0, Math.min(this.size - 1, Math.floor(start)))
    const to = Math.max(from, Math.min(this.size - 1, Math.floor(end)))
    const chunks: Buffer[] = []
    for await (const chunk of this.adapter.readRange(this.path, {
      start: from,
      end: to,
      purpose: this.purpose
    })) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    return Buffer.concat(chunks)
  }

  private parseZip64Extra(
    extra: Buffer,
    need: { uncompressed: boolean; compressed: boolean; offset: boolean }
  ): { uncompressed?: number; compressed?: number; offset?: number } {
    const result: { uncompressed?: number; compressed?: number; offset?: number } = {}
    let cursor = 0
    while (cursor + 4 <= extra.length) {
      const id = extra.readUInt16LE(cursor)
      const length = extra.readUInt16LE(cursor + 2)
      const bodyStart = cursor + 4
      if (bodyStart + length > extra.length) break
      if (id === 0x0001) {
        let body = bodyStart
        if (need.uncompressed && body + 8 <= bodyStart + length) {
          result.uncompressed = Number(extra.readBigUInt64LE(body))
          body += 8
        }
        if (need.compressed && body + 8 <= bodyStart + length) {
          result.compressed = Number(extra.readBigUInt64LE(body))
          body += 8
        }
        if (need.offset && body + 8 <= bodyStart + length) {
          result.offset = Number(extra.readBigUInt64LE(body))
        }
        break
      }
      cursor = bodyStart + length
    }
    return result
  }

  private async init(): Promise<void> {
    if (this.size < 22) throw new Error('不是有效的 ZIP（文件过小）')
    const tailLength = Math.min(this.size, 66_000)
    const tail = await this.readAt(this.size - tailLength, this.size - 1)
    let eocd = -1
    for (let index = tail.length - 22; index >= 0; index -= 1) {
      if (tail.readUInt32LE(index) === 0x06054b50) {
        eocd = index
        break
      }
    }
    if (eocd < 0) throw new Error('不是有效的 ZIP（未找到目录）')

    let entriesTotal = tail.readUInt16LE(eocd + 10)
    let cdSize = tail.readUInt32LE(eocd + 12)
    let cdOffset = tail.readUInt32LE(eocd + 16)

    if (entriesTotal === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locatorAt = eocd - 20
      if (locatorAt >= 0 && tail.readUInt32LE(locatorAt) === 0x07064b50) {
        const zip64Offset = Number(tail.readBigUInt64LE(locatorAt + 8))
        const record = await this.readAt(zip64Offset, zip64Offset + 55)
        if (record.length >= 56 && record.readUInt32LE(0) === 0x06064b50) {
          entriesTotal = Number(record.readBigUInt64LE(32))
          cdSize = Number(record.readBigUInt64LE(40))
          cdOffset = Number(record.readBigUInt64LE(48))
        }
      }
    }

    if (cdOffset + cdSize > this.size) throw new Error('ZIP 目录偏移越界')
    const directory = await this.readAt(cdOffset, cdOffset + cdSize - 1)
    const map = new Map<string, ZipEntry>()
    let cursor = 0
    for (let index = 0; index < entriesTotal && cursor + 46 <= directory.length; index += 1) {
      if (directory.readUInt32LE(cursor) !== 0x02014b50) break
      const method = directory.readUInt16LE(cursor + 10)
      let compressedSize = directory.readUInt32LE(cursor + 20)
      let uncompressedSize = directory.readUInt32LE(cursor + 24)
      const nameLength = directory.readUInt16LE(cursor + 28)
      const extraLength = directory.readUInt16LE(cursor + 30)
      const commentLength = directory.readUInt16LE(cursor + 32)
      let localOffset = directory.readUInt32LE(cursor + 42)
      const name = directory.toString('utf8', cursor + 46, cursor + 46 + nameLength)
      const extra = directory.subarray(
        cursor + 46 + nameLength,
        cursor + 46 + nameLength + extraLength
      )

      if (
        compressedSize === 0xffffffff ||
        uncompressedSize === 0xffffffff ||
        localOffset === 0xffffffff
      ) {
        const zip64 = this.parseZip64Extra(extra, {
          uncompressed: uncompressedSize === 0xffffffff,
          compressed: compressedSize === 0xffffffff,
          offset: localOffset === 0xffffffff
        })
        if (zip64.uncompressed !== undefined) uncompressedSize = zip64.uncompressed
        if (zip64.compressed !== undefined) compressedSize = zip64.compressed
        if (zip64.offset !== undefined) localOffset = zip64.offset
      }

      map.set(name, { name, method, compressedSize, uncompressedSize, localOffset })
      cursor += 46 + nameLength + extraLength + commentLength
    }
    if (map.size === 0) throw new Error('ZIP 目录为空')
    this.entries = map
  }

  names(): string[] {
    return this.entries ? [...this.entries.keys()] : []
  }

  entry(name: string): ZipEntry | null {
    return this.find(name)
  }

  find(name: string): ZipEntry | null {
    if (!this.entries) return null
    const direct = this.entries.get(name)
    if (direct) return direct
    let decoded = name
    try {
      decoded = decodeURIComponent(name)
    } catch {
      // 保留原样
    }
    return this.entries.get(decoded) ?? null
  }

  async read(name: string, limit = 32 * 1024 * 1024): Promise<Buffer | null> {
    await this.initPromise
    const entry = this.find(name)
    if (!entry) return null
    if (entry.uncompressedSize > limit) throw new Error(`压缩包条目过大：${name}`)
    if (entry.compressedSize === 0) return Buffer.alloc(0)
    const header = await this.readAt(entry.localOffset, entry.localOffset + 29)
    if (header.length < 30 || header.readUInt32LE(0) !== 0x04034b50) return null
    const nameLength = header.readUInt16LE(26)
    const extraLength = header.readUInt16LE(28)
    const dataStart = entry.localOffset + 30 + nameLength + extraLength
    const compressed = await this.readAt(dataStart, dataStart + entry.compressedSize - 1)
    if (entry.method === 0) return compressed
    if (entry.method === 8) {
      try {
        return inflateRawSync(compressed)
      } catch {
        return null
      }
    }
    throw new Error(`不支持的压缩方式：${entry.method}`)
  }

  text(name: string): Promise<string | null> {
    return this.read(name, 8 * 1024 * 1024).then((buffer) =>
      buffer ? buffer.toString('utf8') : null
    )
  }
}
