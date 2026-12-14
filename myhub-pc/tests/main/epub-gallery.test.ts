import { describe, expect, it } from 'vitest'
import { classifyEpubGallery, parseEpub } from '@main/novel/epub'
import type { StorageAdapter } from '@main/storage/types'

function pages(
  count: number,
  text: number,
  images: number
): Array<{ text: number; images: number }> {
  return Array.from({ length: count }, () => ({ text, images }))
}

describe('epub 图集判定', () => {
  it('逐页一图的漫画（每章 1 图、几乎无正文）判为图集', () => {
    expect(classifyEpubGallery(pages(5, 2, 1))).toBe(true)
  })

  it('每章一张插图但有正文的小说不算图集', () => {
    expect(classifyEpubGallery(pages(5, 1200, 1))).toBe(false)
  })

  it('只有封面有图的纯文字小说不算图集', () => {
    expect(
      classifyEpubGallery([
        { text: 8, images: 1 },
        { text: 1500, images: 0 },
        { text: 1500, images: 0 },
        { text: 1500, images: 0 },
        { text: 1500, images: 0 }
      ])
    ).toBe(false)
  })

  it('文字极少但多数页无图时不算图集', () => {
    expect(
      classifyEpubGallery([
        { text: 10, images: 1 },
        { text: 10, images: 1 },
        { text: 10, images: 0 },
        { text: 10, images: 0 },
        { text: 10, images: 0 }
      ])
    ).toBe(false)
  })

  it('每章多图且文字极少判为图集（保留旧判定）', () => {
    expect(classifyEpubGallery(pages(5, 10, 4))).toBe(true)
  })

  it('没有抽样样本时不判为图集', () => {
    expect(classifyEpubGallery([])).toBe(false)
  })
})

interface ZipSourceEntry {
  name: string
  data: Buffer
}

/** 构造最小 ZIP（stored），供 RangeZipReader 读取 */
function buildZip(entries: ZipSourceEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const local = Buffer.alloc(30 + name.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(entry.data.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    name.copy(local, 30)
    localParts.push(local, entry.data)

    const central = Buffer.alloc(46 + name.length)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt32LE(entry.data.length, 20)
    central.writeUInt32LE(entry.data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    name.copy(central, 46)
    centralParts.push(central)

    offset += local.length + entry.data.length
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
    readRange: (_path, options) =>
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

/** 最小 epub：container.xml + OPF + 指定章节 */
function epubOf(chapters: string[]): Buffer {
  const container =
    '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
  const items = chapters
    .map(
      (_html, index) =>
        `<item id="c${index}" href="ch${index}.xhtml" media-type="application/xhtml+xml"/>`
    )
    .join('')
  const refs = chapters.map((_html, index) => `<itemref idref="c${index}"/>`).join('')
  const opf =
    `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0">` +
    `<metadata><dc:title>测试</dc:title></metadata>` +
    `<manifest>${items}</manifest><spine>${refs}</spine></package>`
  return buildZip([
    { name: 'META-INF/container.xml', data: Buffer.from(container) },
    { name: 'OPS/content.opf', data: Buffer.from(opf) },
    ...chapters.map((html, index) => ({ name: `OPS/ch${index}.xhtml`, data: Buffer.from(html) }))
  ])
}

const PAGE_IMAGE = '<html><body><div><img src="p.jpg"/></div></body></html>'

describe('epub 打开时的图集判定', () => {
  it('逐页一图的 epub 判为图集', async () => {
    const bytes = epubOf(Array.from({ length: 6 }, () => PAGE_IMAGE))
    const meta = await parseEpub(adapterOf(bytes), '/a.epub', bytes.length, { cover: false })
    expect(meta.gallery).toBe(true)
  })

  it('正文充足的 epub 判为小说', async () => {
    const text = `<html><body><p>${'正文'.repeat(200)}</p><img src="p.jpg"/></body></html>`
    const bytes = epubOf(Array.from({ length: 6 }, () => text))
    const meta = await parseEpub(adapterOf(bytes), '/b.epub', bytes.length, { cover: false })
    expect(meta.gallery).toBe(false)
  })
})
