import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { RangeZipReader } from '@main/archive/range-zip-reader'
import type { RangePurpose, StorageAdapter } from '@main/storage/types'

interface ZipSourceEntry {
  name: string
  data: Buffer
  method?: 0 | 8
}

/** 构造最小 ZIP：本地头 + 中央目录 + EOCD（CRC 不参与读取，置 0） */
function buildZip(entries: ZipSourceEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const method = entry.method ?? 0
    const payload = method === 8 ? deflateRawSync(entry.data) : entry.data
    const name = Buffer.from(entry.name, 'utf8')

    const local = Buffer.alloc(30 + name.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    name.copy(local, 30)
    localParts.push(local, payload)

    const central = Buffer.alloc(46 + name.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(payload.length, 20)
    central.writeUInt32LE(entry.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    name.copy(central, 46)
    centralParts.push(central)

    offset += local.length + payload.length
  }

  const directory = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(directory.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, directory, eocd])
}

function adapterOf(bytes: Buffer, chunkSize = 7): StorageAdapter {
  return {
    kind: 'local',
    readRange: (_path: string, options: { start?: number; end?: number }) =>
      (async function* (): AsyncGenerator<Uint8Array> {
        const start = Math.max(0, options.start ?? 0)
        const end = Math.min(bytes.length - 1, options.end ?? bytes.length - 1)
        for (let cursor = start; cursor <= end; cursor += chunkSize) {
          yield bytes.subarray(cursor, Math.min(end + 1, cursor + chunkSize))
        }
      })(),
    list: async () => [],
    stat: async () => {
      throw new Error('unused')
    },
    write: async () => undefined,
    move: async () => undefined,
    copy: async () => undefined,
    remove: async () => undefined,
    mkdir: async () => undefined,
    testConnection: async () => ({ ok: true, latencyMs: 0 }),
    dispose: () => undefined
  }
}

const STORED = Buffer.from('hello range zip', 'utf8')
const DEFLATED = Buffer.from('重复内容'.repeat(40), 'utf8')

describe('RangeZipReader', () => {
  const zip = buildZip([
    { name: 'mimetype', data: STORED },
    { name: 'book/OPS/ch1.xhtml', data: DEFLATED, method: 8 },
    { name: '图/封 面.jpg', data: Buffer.from([0xff, 0xd8, 0xff]) }
  ])

  it('解析中央目录并保留条目顺序', async () => {
    const reader = new RangeZipReader(adapterOf(zip), '/book.epub', zip.length)
    await reader.ready()
    expect(reader.names()).toEqual(['mimetype', 'book/OPS/ch1.xhtml', '图/封 面.jpg'])
    const entry = reader.entry('book/OPS/ch1.xhtml')
    expect(entry).toMatchObject({ method: 8, uncompressedSize: DEFLATED.length })
    expect(entry?.compressedSize).toBeLessThan(DEFLATED.length)
  })

  it('stored / deflate 读取还原原始字节', async () => {
    const reader = new RangeZipReader(adapterOf(zip), '/book.epub', zip.length)
    await expect(reader.read('mimetype')).resolves.toEqual(STORED)
    await expect(reader.read('book/OPS/ch1.xhtml')).resolves.toEqual(DEFLATED)
    await expect(reader.text('mimetype')).resolves.toBe('hello range zip')
  })

  it('UTF-8 名称与百分号编码名称都能命中', async () => {
    const reader = new RangeZipReader(adapterOf(zip), '/book.epub', zip.length)
    await reader.ready()
    const encoded = encodeURIComponent('图/封 面.jpg')
    expect(reader.find(encoded)).toMatchObject({ name: '图/封 面.jpg' })
    await expect(reader.read('图/封 面.jpg')).resolves.toEqual(Buffer.from([0xff, 0xd8, 0xff]))
  })

  it('条目不存在返回 null', async () => {
    const reader = new RangeZipReader(adapterOf(zip), '/book.epub', zip.length)
    await expect(reader.read('missing.txt')).resolves.toBeNull()
    expect(reader.entry('missing.txt')).toBeNull()
  })

  it('超过单条目上限抛错，避免撑爆内存', async () => {
    const reader = new RangeZipReader(adapterOf(zip), '/book.epub', zip.length)
    await expect(reader.read('book/OPS/ch1.xhtml', 16)).rejects.toThrow('压缩包条目过大')
  })

  it('不支持的压缩方式给出明确错误', async () => {
    const unsupported = buildZip([{ name: 'x.bin', data: Buffer.from('x'), method: 0 }])
    // 把中央目录与本地头的方法字段改成 99（bzip2 占位），验证拒绝路径
    const broken = Buffer.from(unsupported)
    const eocdAt = broken.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    const cdOffset = broken.readUInt32LE(eocdAt + 16)
    const localMethodAt = 8
    const centralMethodAt = cdOffset + 10
    broken.writeUInt16LE(99, localMethodAt)
    broken.writeUInt16LE(99, centralMethodAt)
    const reader = new RangeZipReader(adapterOf(broken), '/x.zip', broken.length)
    await expect(reader.read('x.bin')).rejects.toThrow('不支持的压缩方式')
  })

  it('非 ZIP / 截断文件给出可读错误', async () => {
    await expect(
      new RangeZipReader(adapterOf(Buffer.alloc(4)), '/a.zip', 4).ready()
    ).rejects.toThrow('文件过小')
    const noEocd = Buffer.alloc(64, 0x41)
    await expect(new RangeZipReader(adapterOf(noEocd), '/b.zip', 64).ready()).rejects.toThrow(
      '未找到目录'
    )
  })

  it('读取用途默认走封面池（与播放分片隔离）', async () => {
    const purposes: Array<RangePurpose | undefined> = []
    const adapter = adapterOf(zip)
    const original = adapter.readRange
    adapter.readRange = (path, options) => {
      purposes.push(options.purpose)
      return original(path, options)
    }
    const reader = new RangeZipReader(adapter, '/book.epub', zip.length)
    await reader.read('mimetype')
    expect(purposes.length).toBeGreaterThan(0)
    expect(purposes.every((purpose) => purpose === 'cover')).toBe(true)
  })
})
