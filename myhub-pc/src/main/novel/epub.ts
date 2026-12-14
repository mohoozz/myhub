/**
 * EPUB 按需解析（PC-206）。
 *
 * 只读取需要的字节：EOCD → 中央目录 → 目标条目的本地头 + 压缩数据，
 * 支持 ZIP64、stored / deflate，不整包下载。
 * XML 用 `fast-xml-parser`，章节 XHTML 在这里转成段落流（主进程完成，渲染层只排版）。
 */
import { XMLParser } from 'fast-xml-parser'
import { posix } from 'node:path'
import type { NovelBlock } from '@shared/novel'
import type { StorageAdapter } from '../storage/types'
import { RangeZipReader } from '../archive/range-zip-reader'

type XmlNode = Record<string, unknown>

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  textNodeName: '#text',
  trimValues: true,
  parseTagValue: false,
  parseAttributeValue: false,
  processEntities: true
})

function asNode(value: unknown): XmlNode | null {
  return value && typeof value === 'object' ? (value as XmlNode) : null
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

function attr(node: XmlNode | null, name: string): string {
  if (!node) return ''
  const value = node[`@_${name}`]
  return value === undefined || value === null ? '' : String(value)
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  const node = asNode(value)
  if (!node) return ''
  const text = node['#text']
  return typeof text === 'string' ? text : ''
}

function safeDecodeUri(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** 相对 href 解析为包内路径（禁止逃出包根） */
export function resolveHref(baseHref: string, href: string): string {
  const clean = safeDecodeUri(href.split('#')[0] ?? '').replace(/\\/g, '/')
  if (!clean) return ''
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) return clean
  const baseDir = posix.dirname(baseHref)
  const joined = clean.startsWith('/')
    ? clean.slice(1)
    : posix.join(baseDir === '.' ? '' : baseDir, clean)
  const normalized = posix.normalize(joined).replace(/^(\.\.\/)+/, '')
  return normalized.replace(/^\.\//, '')
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ldquo: '“',
  rdquo: '”',
  hellip: '…',
  mdash: '—'
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X'
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    return ENTITIES[body.toLowerCase()] ?? match
  })
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

const TOKEN = /<(\/?)(h[1-6]|p|div|li|blockquote|section|article|tr|br|img)\b([^>]*)>/gi

/** 章节 XHTML → 段落流（标题、正文、插图），不依赖浏览器 DOM */
export function htmlToBlocks(html: string, baseHref: string): NovelBlock[] {
  const body = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<head\b[\s\S]*?<\/head>/gi, '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')

  const blocks: NovelBlock[] = []
  let headingLevel = 0
  let cursor = 0

  const flushText = (raw: string): void => {
    const text = decodeEntities(raw.replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim()
    if (!text) return
    blocks.push(headingLevel > 0 ? { type: 'heading', text } : { type: 'paragraph', text })
  }

  TOKEN.lastIndex = 0
  let match = TOKEN.exec(body)
  while (match) {
    flushText(body.slice(cursor, match.index))
    const closing = match[1] === '/'
    const tag = match[2].toLowerCase()
    const attrs = match[3] ?? ''
    if (tag === 'img' && !closing) {
      const srcMatch = /src\s*=\s*["']([^"']+)["']/i.exec(attrs)
      const rawSrc = srcMatch ? decodeEntities(srcMatch[1]) : ''
      if (rawSrc && !/^(data:|https?:|\/\/)/i.test(rawSrc)) {
        const altMatch = /alt\s*=\s*["']([^"']*)["']/i.exec(attrs)
        const alt = altMatch && altMatch[1] ? decodeEntities(altMatch[1]) : ''
        blocks.push(
          alt
            ? { type: 'image', src: resolveHref(baseHref, rawSrc), alt }
            : { type: 'image', src: resolveHref(baseHref, rawSrc) }
        )
      }
    } else if (/^h[1-6]$/.test(tag)) {
      headingLevel = closing ? 0 : Number(tag[1])
    }
    cursor = match.index + match[0].length
    match = TOKEN.exec(body)
  }
  flushText(body.slice(cursor))
  return blocks
}

function firstRootfile(containerXml: string): string {
  const parsed = asNode(parser.parse(containerXml))
  const container = asNode(parsed?.container)
  const rootfiles = asNode(container?.rootfiles)
  const rootfile = asArray(rootfiles?.rootfile as unknown)[0]
  return attr(asNode(rootfile), 'full-path')
}

interface ManifestItem {
  id: string
  href: string
  mediaType: string
  properties: string
}

function manifestOf(opf: XmlNode): Map<string, ManifestItem> {
  const pkg = asNode(opf.package)
  const manifest = asNode(pkg?.manifest)
  const items = asArray(manifest?.item as unknown)
  const map = new Map<string, ManifestItem>()
  for (const raw of items) {
    const node = asNode(raw)
    if (!node) continue
    const id = attr(node, 'id')
    if (!id) continue
    map.set(id, {
      id,
      href: attr(node, 'href'),
      mediaType: attr(node, 'media-type'),
      properties: attr(node, 'properties')
    })
  }
  return map
}

function opfTitle(opf: XmlNode): string {
  const pkg = asNode(opf.package)
  const metadata = asNode(pkg?.metadata)
  const title = metadata?.['dc:title'] ?? metadata?.title
  const value = textOf(Array.isArray(title) ? title[0] : title)
  return value.trim()
}

interface TocEntry {
  href: string
  title: string
}

function tocFromNav(navHtml: string, navHref: string): TocEntry[] {
  const entries: TocEntry[] = []
  const link = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
  let match = link.exec(navHtml)
  while (match) {
    const title = stripTags(match[2])
    if (title) entries.push({ href: resolveHref(navHref, match[1]), title })
    match = link.exec(navHtml)
  }
  return entries
}

function tocFromNcx(ncxXml: string, ncxHref: string): TocEntry[] {
  const parsed = asNode(parser.parse(ncxXml))
  const ncx = asNode(parsed?.ncx)
  const navMap = asNode(ncx?.navMap)
  const entries: TocEntry[] = []
  const walk = (value: unknown): void => {
    for (const raw of asArray(value)) {
      const node = asNode(raw)
      if (!node) continue
      const label = asNode(node.navLabel)
      const title = textOf(label?.text).trim()
      const content = asNode(node.content)
      const src = attr(content, 'src')
      if (title && src) entries.push({ href: resolveHref(ncxHref, src), title })
      walk(node.navPoint)
    }
  }
  walk(navMap?.navPoint)
  return entries
}

function coverFromOpf(opf: XmlNode, manifest: Map<string, ManifestItem>): ManifestItem | null {
  const pkg = asNode(opf.package)
  const metadata = asNode(pkg?.metadata)
  for (const raw of asArray(metadata?.meta as unknown)) {
    const node = asNode(raw)
    if (!node) continue
    if (attr(node, 'name').toLowerCase() !== 'cover') continue
    const content = attr(node, 'content')
    const item = manifest.get(content)
    if (item) return item
  }
  for (const item of manifest.values()) {
    if (item.properties.split(/\s+/).includes('cover-image')) return item
  }
  for (const item of manifest.values()) {
    if (item.id.toLowerCase() === 'cover' && item.mediaType.startsWith('image/')) return item
  }
  return null
}

export interface EpubBookMeta {
  title: string
  chapters: Array<{ title: string; href: string }>
  cover: { bytes: Buffer; ext: string } | null
  gallery: boolean
}

export interface EpubGallerySample {
  /** 该章正文字符数（不含标签） */
  text: number
  /** 该章 `<img>` 数量 */
  images: number
}

const GALLERY_TEXT_LIMIT = 300
const GALLERY_IMAGE_PAGE_RATIO = 0.6
/** 图集判定抽样章数：打开与列目录预判共用同一口径 */
const GALLERY_SAMPLE_PAGES = 5

/**
 * 图集判定（漫画 vs 小说）。
 *
 * 逐页一图的漫画 epub 每个 spine 项只有 1 张图、几乎没有正文，
 * 按「每章多图」判断会漏判成小说；改为看「图片页占比」：
 * 文字极少且多数页含图即视为图集。
 */
export function classifyEpubGallery(samples: readonly EpubGallerySample[]): boolean {
  if (samples.length === 0) return false
  const text = samples.reduce((sum, sample) => sum + sample.text, 0) / samples.length
  if (text >= GALLERY_TEXT_LIMIT) return false
  const imagePages = samples.filter((sample) => sample.images > 0).length
  if (imagePages / samples.length >= GALLERY_IMAGE_PAGE_RATIO) return true
  const avgImages = samples.reduce((sum, sample) => sum + sample.images, 0) / samples.length
  return avgImages >= 3
}

/** 清单 href → 包内路径（相对 OPF 目录） */
function resolveManifestHref(opfDir: string, item: ManifestItem): string {
  const href = safeDecodeUri(item.href)
  if (!href) return ''
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return href
  const relative = href.startsWith('/') ? href.slice(1) : href
  return posix.normalize(posix.join(opfDir === '.' ? '' : opfDir, relative)).replace(/^\.\//, '')
}

/** 解析 EPUB 书目结构：container → OPF → spine → NAV/NCX，并抽样判定图集 */
export async function parseEpub(
  adapter: StorageAdapter,
  path: string,
  size: number,
  options: { cover?: boolean } = {}
): Promise<EpubBookMeta> {
  const zip = new RangeZipReader(adapter, path, size)
  await zip.ready()

  const containerXml = await zip.text('META-INF/container.xml')
  if (!containerXml) throw new Error('EPUB 缺少 META-INF/container.xml')
  const opfPath = firstRootfile(containerXml)
  if (!opfPath) throw new Error('EPUB 缺少 OPF 路径')
  const opfXml = await zip.text(opfPath)
  if (!opfXml) throw new Error('EPUB 无法读取 OPF')
  const opf = asNode(parser.parse(opfXml)) as XmlNode
  const manifest = manifestOf(opf)

  const pkg = asNode(opf.package)
  const spine = asNode(pkg?.spine)
  const spineRefs = asArray(spine?.itemref as unknown)
  const opfDir = posix.dirname(opfPath)

  const resolveItemHref = (item: ManifestItem): string => resolveManifestHref(opfDir, item)

  const tocHref = attr(spine, 'toc')
  let toc: TocEntry[] = []
  const navItem = [...manifest.values()].find((item) =>
    item.properties.split(/\s+/).includes('nav')
  )
  if (navItem) {
    const navHref = resolveItemHref(navItem)
    const navHtml = await zip.text(navHref)
    if (navHtml) toc = tocFromNav(navHtml, navHref)
  }
  if (toc.length === 0 && tocHref) {
    const ncx = manifest.get(tocHref)
    if (ncx) {
      const ncxHref = resolveItemHref(ncx)
      const ncxXml = await zip.text(ncxHref)
      if (ncxXml) toc = tocFromNcx(ncxXml, ncxHref)
    }
  }

  const tocMap = new Map<string, string>()
  for (const entry of toc) {
    const key = entry.href.split('#')[0]
    if (key && !tocMap.has(key)) tocMap.set(key, entry.title)
  }

  const chapters: Array<{ title: string; href: string }> = []
  for (const raw of spineRefs) {
    const ref = asNode(raw)
    if (!ref) continue
    const item = manifest.get(attr(ref, 'idref'))
    if (!item) continue
    if (item.mediaType && !/xhtml|html|xml/i.test(item.mediaType)) continue
    const href = resolveItemHref(item)
    if (!href) continue
    const title = tocMap.get(href) ?? `第 ${chapters.length + 1} 章`
    chapters.push({ title, href })
  }
  if (chapters.length === 0) throw new Error('EPUB 没有可读章节')

  // 图集判定：抽样正文，文字极少且图片页占多数 → 更像漫画
  const samples: EpubGallerySample[] = []
  const sampleCount = Math.min(GALLERY_SAMPLE_PAGES, chapters.length)
  for (let index = 0; index < sampleCount; index += 1) {
    const html = await zip.text(chapters[index].href)
    if (!html) continue
    samples.push({
      text: stripTags(html).length,
      images: (html.match(/<img\b/gi) ?? []).length
    })
  }
  const gallery = classifyEpubGallery(samples)

  let cover: { bytes: Buffer; ext: string } | null = null
  if (options.cover !== false) {
    const coverItem = coverFromOpf(opf, manifest)
    if (coverItem) {
      const bytes = await zip.read(resolveItemHref(coverItem), 12 * 1024 * 1024)
      if (bytes) {
        const lower = coverItem.href.toLowerCase()
        const ext = lower.endsWith('.png')
          ? 'png'
          : lower.endsWith('.webp')
            ? 'webp'
            : lower.endsWith('.gif')
              ? 'gif'
              : 'jpg'
        cover = { bytes, ext }
      }
    }
  }

  return { title: opfTitle(opf), chapters, cover, gallery }
}

/**
 * 读取 EPUB 章节 XHTML 并转为段落流
 */
export async function readEpubChapter(
  adapter: StorageAdapter,
  path: string,
  size: number,
  href: string
): Promise<NovelBlock[]> {
  const zip = new RangeZipReader(adapter, path, size)
  const html = await zip.text(href)
  if (!html) throw new Error('EPUB 章节读取失败')
  return htmlToBlocks(html, href)
}

/** 读取 EPUB 包内图片（插图 / 封面） */
export async function readEpubImage(
  adapter: StorageAdapter,
  path: string,
  size: number,
  src: string
): Promise<Buffer | null> {
  const zip = new RangeZipReader(adapter, path, size)
  return zip.read(src, 12 * 1024 * 1024)
}

export interface EpubPageImage {
  href: string
  name: string
}

/**
 * 按 spine 顺序收集 EPUB 内的插图页（图集转漫画阅读器）。
 * 只读一次中央目录，逐章扫描 `<img>`；同一资源去重。
 */
export async function listEpubPageImages(
  adapter: StorageAdapter,
  path: string,
  size: number
): Promise<EpubPageImage[]> {
  const zip = new RangeZipReader(adapter, path, size)
  await zip.ready()
  const containerXml = await zip.text('META-INF/container.xml')
  if (!containerXml) throw new Error('EPUB 缺少 META-INF/container.xml')
  const opfPath = firstRootfile(containerXml)
  if (!opfPath) throw new Error('EPUB 缺少 OPF 路径')
  const opfXml = await zip.text(opfPath)
  if (!opfXml) throw new Error('EPUB 无法读取 OPF')
  const opf = asNode(parser.parse(opfXml)) as XmlNode
  const manifest = manifestOf(opf)
  const spine = asNode(asNode(opf.package)?.spine)
  const opfDir = posix.dirname(opfPath)
  const pages: EpubPageImage[] = []
  const seen = new Set<string>()

  for (const raw of asArray(spine?.itemref as unknown)) {
    const item = manifest.get(attr(asNode(raw), 'idref'))
    if (!item) continue
    if (item.mediaType && !/xhtml|html/i.test(item.mediaType)) continue
    const href = resolveManifestHref(opfDir, item)
    if (!href) continue
    const html = await zip.text(href)
    if (!html) continue
    for (const block of htmlToBlocks(html, href)) {
      if (block.type !== 'image' || seen.has(block.src)) continue
      seen.add(block.src)
      const name = block.src.slice(block.src.lastIndexOf('/') + 1) || block.src
      pages.push({ href: block.src, name })
    }
  }
  return pages
}
