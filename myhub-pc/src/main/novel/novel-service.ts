/**
 * 小说阅读服务（PC-205 / PC-206）。
 *
 * - txt：流式字节扫描建章索引（字节偏移精确），索引 + 指纹入库；
 * - epub：Range 读 ZIP → container → OPF spine → NAV/NCX，章节 XHTML 转段落流；
 * - 章节解码产物落盘缓存（离线可读），替换符异常自动重建；
 * - 锚点一步定位：按章内字符偏移返回，渲染层换算页码，不依赖「先跳章再定位」两步时序。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  NovelAnchor,
  NovelBlock,
  NovelBook,
  NovelChapter,
  NovelChapterContent,
  NovelImageResult,
  NovelIndexPayload,
  NovelOpenResult,
  NovelProgressReport
} from '@shared/novel'
import { EPUB_GALLERY_VERSION, NOVEL_INDEX_VERSION, textStreamOf } from '@shared/novel'
import type { TextEncoding } from '@shared/types'
import { TEXT_CHUNK_BYTES } from '@shared/constants'
import { getAppPaths } from '../app/paths'
import { cacheManager } from '../cache/cache-runtime'
import { recordCacheHit } from '../cache/metrics'
import { database } from '../db/database'
import {
  readNovelAnchor,
  readNovelIndex,
  writeNovelIndex,
  writeNovelProgress
} from '../db/records/novel'
import type { NovelIndexRow } from '../db/records/novel'
import { connections } from '../services/connection-service'
import { comicHints } from '../services/hint-cache'
import {
  ENCODING_SNIFF_BYTES,
  ByteLineScanner,
  bomLength,
  decodeRange,
  detectEncoding,
  looksCorrupted
} from './encoding'
import {
  CandidateCollector,
  normalizeChapterTitle,
  selectBestRule,
  singleChapter,
  splitOversizeChapters
} from './chapter-rules'
import { parseEpub, readEpubChapter, readEpubImage } from './epub'
import { collectBytes, mimeOfExtension } from '../utils/bytes'
import { logger } from '../utils/logger'
import { broadcast } from '../ipc/events'
import { extensionOf, fileNameOf, normalizeVirtualPath } from '../storage/path'
import type { StorageAdapter } from '../storage/types'

const IMAGE_LIMIT = 12 * 1024 * 1024
const BYTE_ANCHOR_LIMIT = 8 * 1024 * 1024

function fingerprintOf(size: number, modTime: number): string {
  return `${size}:${modTime}`
}

function cacheKey(connId: string, path: string): string {
  return createHash('sha1').update(`${connId}|${path}`).digest('hex').slice(0, 24)
}

function coverKey(connId: string, path: string, fingerprint: string): string {
  return createHash('sha1').update(`${connId}|${path}|${fingerprint}`).digest('hex')
}

function titleFromPath(path: string): string {
  const name = fileNameOf(path)
  const dot = name.lastIndexOf('.')
  return (dot > 0 ? name.slice(0, dot) : name) || '未命名'
}

/** 章节正文 → 段落块；标题行改为 heading，避免重复正文 */
export function textToBlocks(text: string, title: string): NovelBlock[] {
  const blocks: NovelBlock[] = []
  const normalizedTitle = normalizeChapterTitle(title)
  let first = true
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (first && normalizeChapterTitle(line) === normalizedTitle) {
      blocks.push({ type: 'heading', text: line })
      first = false
      continue
    }
    first = false
    blocks.push({ type: 'paragraph', text: line })
  }
  if (blocks.length === 0) blocks.push({ type: 'paragraph', text: '(本章暂无内容)' })
  return blocks
}

function decodeAnchorByteOffset(
  anchor: NovelAnchor,
  chapters: NovelChapter[],
  readRange: (start: number, end: number) => Promise<Buffer>,
  encoding: TextEncoding
): Promise<void> {
  return (async (): Promise<void> => {
    const target = anchor.byteOffset
    if (target === undefined) return
    let low = 0
    let high = chapters.length - 1
    let found = -1
    while (low <= high) {
      const mid = Math.floor((low + high) / 2)
      if (chapters[mid].startByte <= target) {
        found = mid
        low = mid + 1
      } else {
        high = mid - 1
      }
    }
    if (found < 0) return
    const chapter = chapters[found]
    const end = Math.min(chapter.endByte, target)
    const start = chapter.startByte
    if (end <= start) {
      anchor.chapterIndex = found
      anchor.chapterCharOffset = 0
      return
    }
    if (end - start > BYTE_ANCHOR_LIMIT) return
    const bytes = await readRange(start, end - 1)
    const text = decodeRange(bytes, encoding, start === 0)
    anchor.chapterIndex = found
    anchor.chapterCharOffset = text.length
    anchor.paragraphIndex = 0
    anchor.characterOffset = 0
    anchor.chapterTitle = anchor.chapterTitle || chapter.title
  })()
}

class NovelService {
  private readonly books = new Map<string, NovelBook>()
  private readonly locks = new Map<string, Promise<NovelBook>>()

  private adapterOf(connId: string): StorageAdapter {
    return connections.factory.get(connections.requireEnabled(connId))
  }

  /** 小说索引分区（PC-605 §5.5） */
  private indexDir(connId: string, path: string): string {
    return join(getAppPaths().cacheDir, 'novelIndexes', cacheKey(connId, path))
  }

  /** 小说章节分区 */
  private chapterDir(connId: string, path: string): string {
    return join(getAppPaths().cacheDir, 'novelChapters', cacheKey(connId, path))
  }

  /** 旧版合并目录（迁移失败时仍可读） */
  private legacyBookDir(connId: string, path: string): string {
    return join(getAppPaths().cacheDir, 'novels', cacheKey(connId, path))
  }

  private readMeta(connId: string, path: string): NovelBook | null {
    const candidates = [
      join(this.indexDir(connId, path), 'meta.json'),
      join(this.legacyBookDir(connId, path), 'meta.json')
    ]
    for (const file of candidates) {
      if (!existsSync(file)) continue
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as NovelBook
        if (!parsed || !Array.isArray(parsed.chapters) || parsed.chapters.length === 0) continue
        return parsed
      } catch {
        // 尝试下一份
      }
    }
    return null
  }

  private writeMeta(book: NovelBook): void {
    try {
      const dir = this.indexDir(book.connId, book.path)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'meta.json'), JSON.stringify(book))
      cacheManager.scheduleEnforce('novelIndexes')
    } catch (error) {
      logger.debug(
        'novel-index',
        `写入书籍缓存失败：${error instanceof Error ? error.message : error}`
      )
    }
  }

  private async readBytes(
    adapter: StorageAdapter,
    path: string,
    start: number,
    end: number
  ): Promise<Buffer> {
    if (end < start) return Buffer.alloc(0)
    return collectBytes(adapter.readRange(path, { start, end }))
  }

  /** txt：流式扫描整文件，逐行喂给规则引擎，记录全局字节偏移 */
  private async buildTxtBook(
    connId: string,
    path: string,
    size: number,
    modTime: number,
    adapter: StorageAdapter
  ): Promise<NovelBook> {
    const sniffLength = Math.min(size, ENCODING_SNIFF_BYTES)
    const head = await this.readBytes(adapter, path, 0, Math.max(0, sniffLength - 1))
    const encoding = detectEncoding(head)
    const contentStart = bomLength(head)
    const scanner = new ByteLineScanner(encoding)
    const collector = new CandidateCollector()
    /**
     * §14.11：记下「约每 TEXT_CHUNK_BYTES 一处」的行首偏移，用于把超长章节切块。
     * 只保留切点（文件大小 / 512KB 量级），不保留全部行，避免索引本身吃内存。
     */
    const boundaries: number[] = []
    let chunkStart = contentStart

    for await (const chunk of adapter.readRange(path, {})) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      for (const line of scanner.push(buffer)) {
        collector.add(line)
        if (line.startByte - chunkStart >= TEXT_CHUNK_BYTES) {
          boundaries.push(line.startByte)
          chunkStart = line.startByte
        }
      }
    }
    for (const line of scanner.push(Buffer.alloc(0), true)) collector.add(line)

    const detected =
      selectBestRule(collector.results(), size, contentStart) ?? singleChapter(size, contentStart)
    const detection = splitOversizeChapters(detected, boundaries, TEXT_CHUNK_BYTES)
    const bookTitle = titleFromPath(path)
    const chapters: NovelChapter[] = detection.chapters.map((chapter, index) => ({
      index,
      // 占位标题「全文」替换成书名；切块后的「全文（续 N）」同样保留续段标记
      title: chapter.title.startsWith('全文')
        ? chapter.title.replace(/^全文/, bookTitle)
        : chapter.title,
      startByte: chapter.startByte,
      endByte: chapter.endByte
    }))

    const fingerprint = fingerprintOf(size, modTime)
    const payload: NovelIndexPayload = {
      v: NOVEL_INDEX_VERSION,
      ruleID: detection.ruleID,
      chapters,
      encoding,
      title: titleFromPath(path),
      coverUrl: null,
      gallery: false
    }
    writeNovelIndex(database.connection, connId, path, size, modTime, payload)
    this.clearChapterCache(connId, path)
    logger.info(
      'novel-index',
      `已建 txt 索引 ${path}（${chapters.length} 章，${detection.ruleID}，${encoding}）`
    )
    return {
      connId,
      path,
      format: 'txt',
      title: payload.title ?? titleFromPath(path),
      encoding,
      chapters,
      fileSize: size,
      modTime,
      fingerprint,
      ruleID: detection.ruleID,
      coverUrl: null,
      gallery: false
    }
  }

  private async buildEpubBook(
    connId: string,
    path: string,
    size: number,
    modTime: number,
    adapter: StorageAdapter
  ): Promise<NovelBook> {
    const meta = await parseEpub(adapter, path, size)
    const fingerprint = fingerprintOf(size, modTime)
    let coverUrl: string | null = null
    if (meta.cover) {
      const key = coverKey(connId, path, fingerprint)
      const file = join(getAppPaths().thumbnailsDir, `novel-${key}.${meta.cover.ext}`)
      if (!existsSync(file)) writeFileSync(file, meta.cover.bytes)
      coverUrl = `app://cover/novel-${key}.${meta.cover.ext}`
    }
    const chapters: NovelChapter[] = meta.chapters.map((chapter, index) => ({
      index,
      title: chapter.title,
      startByte: 0,
      endByte: 0,
      href: chapter.href
    }))
    const payload: NovelIndexPayload = {
      v: NOVEL_INDEX_VERSION,
      ruleID: 'epub-spine',
      chapters,
      encoding: 'utf-8',
      title: meta.title || titleFromPath(path),
      coverUrl,
      gallery: meta.gallery,
      galleryV: EPUB_GALLERY_VERSION
    }
    writeNovelIndex(database.connection, connId, path, size, modTime, payload)
    logger.info('novel-index', `已解析 epub ${path}（${chapters.length} 章）`)
    return {
      connId,
      path,
      format: 'epub',
      title: payload.title ?? titleFromPath(path),
      encoding: 'utf-8',
      chapters,
      fileSize: size,
      modTime,
      fingerprint,
      ruleID: 'epub-spine',
      coverUrl,
      gallery: meta.gallery
    }
  }

  private async openUnlocked(
    connId: string,
    rawPath: string,
    rebuild: boolean
  ): Promise<NovelBook> {
    const path = normalizeVirtualPath(rawPath)
    const adapter = this.adapterOf(connId)
    const info = await adapter.stat(path)
    if (info.isDir) throw new Error('目录不能作为小说打开')
    const format = extensionOf(path) === 'epub' ? 'epub' : 'txt'
    const fingerprint = fingerprintOf(info.size, info.modTime)

    const memory = this.books.get(`${connId}|${path}`)
    if (memory && memory.fingerprint === fingerprint && !rebuild) {
      recordCacheHit('novelIndexes', true)
      return memory
    }

    if (!rebuild) {
      const row = readNovelIndex(database.connection, connId, path)
      if (
        row &&
        row.fileSize === info.size &&
        row.modTime === info.modTime &&
        row.payload.v === NOVEL_INDEX_VERSION &&
        row.payload.chapters.length > 0 &&
        row.payload.chapters.every((chapter) => format === 'txt' || Boolean(chapter.href))
      ) {
        if (format === 'epub' && row.payload.galleryV !== EPUB_GALLERY_VERSION) {
          await this.refreshEpubGallery(connId, adapter, path, info.size, info.modTime, row)
        }
        const book: NovelBook = {
          connId,
          path,
          format,
          title: row.payload.title || titleFromPath(path),
          encoding: row.encoding,
          chapters: row.payload.chapters,
          fileSize: info.size,
          modTime: info.modTime,
          fingerprint,
          ruleID: row.payload.ruleID,
          coverUrl: row.payload.coverUrl ?? null,
          gallery: row.payload.gallery === true
        }
        this.books.set(`${connId}|${path}`, book)
        this.writeMeta(book)
        recordCacheHit('novelIndexes', true)
        return book
      }
    }

    recordCacheHit('novelIndexes', false)
    const book =
      format === 'epub'
        ? await this.buildEpubBook(connId, path, info.size, info.modTime, adapter)
        : await this.buildTxtBook(connId, path, info.size, info.modTime, adapter)
    this.books.set(`${connId}|${path}`, book)
    this.writeMeta(book)
    return book
  }

  /**
   * 旧版图集判定按「每章 ≥3 图」，逐页一图的漫画会被漏判成小说。
   * 打开时按新算法重新抽样判定并回写索引；解析失败（如离线）保留旧结果。
   */
  private async refreshEpubGallery(
    connId: string,
    adapter: StorageAdapter,
    path: string,
    size: number,
    modTime: number,
    row: NovelIndexRow
  ): Promise<void> {
    try {
      const meta = await parseEpub(adapter, path, size, { cover: false })
      const payload: NovelIndexPayload = {
        ...row.payload,
        gallery: meta.gallery,
        galleryV: EPUB_GALLERY_VERSION
      }
      row.payload = payload
      writeNovelIndex(database.connection, connId, path, size, modTime, payload)
    } catch (error) {
      logger.debug(
        'novel-index',
        `epub 图集重判定失败 ${path}：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  private async ensureBook(connId: string, path: string, rebuild = false): Promise<NovelBook> {
    const key = `${connId}|${normalizeVirtualPath(path)}`
    const memory = this.books.get(key)
    if (memory && !rebuild) return memory
    const pending = this.locks.get(key)
    if (pending) return pending
    const task = this.openUnlocked(connId, path, rebuild).finally(() => this.locks.delete(key))
    this.locks.set(key, task)
    return task
  }

  async open(connId: string, rawPath: string, rebuild = false): Promise<NovelOpenResult> {
    const path = normalizeVirtualPath(rawPath)
    let book: NovelBook
    let offlineWarning: string | null = null
    try {
      book = await this.ensureBook(connId, path, rebuild)
    } catch (error) {
      // 连接不可用时退回本地 meta + 章节缓存（离线可读）
      const meta = this.readMeta(connId, path)
      if (!meta) throw error
      recordCacheHit('novelIndexes', true)
      book = meta
      offlineWarning = '当前离线，显示本地已缓存章节；未缓存的章节需联网后阅读'
      logger.warn(
        'novel-index',
        `离线打开 ${path}：${error instanceof Error ? error.message : String(error)}`
      )
    }
    let anchor = readNovelAnchor(database.connection, connId, path)
    let warning: string | null = offlineWarning

    // 目录层预判：epub 图集下次列目录直接显示「图集」徽标
    comicHints.set(
      connId,
      path,
      book.fileSize,
      book.modTime,
      book.format === 'epub' && book.gallery ? 'gallery' : 'novel'
    )

    if (anchor && anchor.fingerprint && anchor.fingerprint !== book.fingerprint) {
      warning = `${offlineWarning ? `${offlineWarning}；` : ''}源文件已变化，已重建索引并回到开头`
      anchor = null
    }
    if (anchor) {
      if (anchor.chapterIndex < 0) {
        if (book.format === 'txt') {
          const adapter = this.adapterOf(connId)
          try {
            await decodeAnchorByteOffset(
              anchor,
              book.chapters,
              (start, end) => this.readBytes(adapter, path, start, end),
              book.encoding
            )
          } catch (error) {
            logger.warn(
              'novel-index',
              `旧版字节锚点换算失败：${error instanceof Error ? error.message : String(error)}`
            )
          }
        }
        if (anchor.chapterIndex < 0) anchor = null
      }
      if (anchor) {
        anchor.chapterIndex = Math.max(0, Math.min(book.chapters.length - 1, anchor.chapterIndex))
        if (!anchor.chapterTitle)
          anchor.chapterTitle = book.chapters[anchor.chapterIndex]?.title ?? ''
      }
    }
    return { book, anchor, warning }
  }

  private chapterCacheFile(connId: string, path: string, index: number): string {
    return join(this.chapterDir(connId, path), `chapter-${index}.json`)
  }

  /** 重建索引时清掉旧章节缓存，避免沿用旧编码解码出的乱码内容 */
  private clearChapterCache(connId: string, path: string): void {
    try {
      rmSync(this.chapterDir(connId, path), { recursive: true, force: true })
    } catch {
      // 清理失败不阻塞打开
    }
    const legacy = this.legacyBookDir(connId, path)
    if (!existsSync(legacy)) return
    try {
      for (const name of readdirSync(legacy)) {
        if (/^chapter-\d+\.json$/.test(name)) rmSync(join(legacy, name), { force: true })
      }
    } catch {
      // 忽略单个文件清理失败
    }
  }

  private readChapterCache(
    connId: string,
    path: string,
    index: number,
    fingerprint: string
  ): NovelChapterContent | null {
    const candidates = [
      this.chapterCacheFile(connId, path, index),
      join(this.legacyBookDir(connId, path), `chapter-${index}.json`)
    ]
    const file = candidates.find((candidate) => existsSync(candidate))
    if (!file) {
      recordCacheHit('novelChapters', false)
      return null
    }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as NovelChapterContent
      if (!parsed || !Array.isArray(parsed.blocks)) {
        recordCacheHit('novelChapters', false)
        return null
      }
      if (parsed.fingerprint !== fingerprint) {
        recordCacheHit('novelChapters', false)
        return null
      }
      const text = parsed.blocks
        .map((block) => (block.type === 'image' ? '' : block.text))
        .join('\n')
      if (looksCorrupted(text)) {
        try {
          unlinkSync(file)
        } catch {
          // 删除失败则下次继续覆盖
        }
        logger.warn('novel-index', `章节缓存乱码率异常，已重建：${file}`)
        recordCacheHit('novelChapters', false)
        return null
      }
      recordCacheHit('novelChapters', true)
      return parsed
    } catch {
      recordCacheHit('novelChapters', false)
      return null
    }
  }

  private writeChapterCache(content: NovelChapterContent): void {
    try {
      const dir = this.chapterDir(content.connId, content.path)
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        this.chapterCacheFile(content.connId, content.path, content.index),
        JSON.stringify(content)
      )
      cacheManager.scheduleEnforce('novelChapters')
    } catch (error) {
      logger.debug(
        'novel-index',
        `写入章节缓存失败：${error instanceof Error ? error.message : error}`
      )
    }
  }

  async chapter(connId: string, rawPath: string, rawIndex: number): Promise<NovelChapterContent> {
    const path = normalizeVirtualPath(rawPath)
    const index = Math.max(0, Math.floor(Number(rawIndex) || 0))
    let book: NovelBook
    let offline = false
    try {
      book = await this.ensureBook(connId, path)
    } catch (error) {
      const meta = this.readMeta(connId, path)
      if (!meta) throw error
      book = meta
      offline = true
      logger.warn('novel-index', `离线打开 ${path}，使用章节缓存`)
    }

    const chapter = book.chapters[index]
    if (!chapter) throw new Error('章节不存在')

    const cached = this.readChapterCache(connId, path, index, book.fingerprint)
    if (cached) return cached
    if (offline) throw new Error('离线且未缓存：本章节需联网后再打开')

    let blocks: NovelBlock[]
    if (book.format === 'epub') {
      if (!chapter.href) throw new Error('章节资源缺失')
      const adapter = this.adapterOf(connId)
      blocks = await readEpubChapter(adapter, path, book.fileSize, chapter.href)
    } else {
      const adapter = this.adapterOf(connId)
      const start = Math.max(0, Math.min(book.fileSize - 1, chapter.startByte))
      const end = Math.max(start, Math.min(book.fileSize - 1, chapter.endByte - 1))
      const bytes = await this.readBytes(adapter, path, start, end)
      const text = decodeRange(bytes, book.encoding, start === 0)
      blocks = textToBlocks(text, chapter.title)
    }

    const stream = textStreamOf(blocks)
    const content: NovelChapterContent = {
      connId,
      path,
      index,
      title: chapter.title,
      blocks,
      charCount: stream.total,
      fingerprint: book.fingerprint
    }
    this.writeChapterCache(content)
    return content
  }

  async image(connId: string, rawPath: string, src: string): Promise<NovelImageResult> {
    const path = normalizeVirtualPath(rawPath)
    const book = await this.ensureBook(connId, path)
    if (book.format !== 'epub') throw new Error('仅 epub 包含插图')
    const adapter = this.adapterOf(connId)
    const bytes = await readEpubImage(adapter, path, book.fileSize, src)
    if (!bytes) throw new Error('插图不存在')
    if (bytes.length > IMAGE_LIMIT) throw new Error('插图过大，已跳过')
    const mime = mimeOfExtension(extensionOf(src))
    return { dataUrl: `data:${mime};base64,${bytes.toString('base64')}` }
  }

  async report(report: NovelProgressReport): Promise<void> {
    const path = normalizeVirtualPath(report.path)
    if (!database.isOpen()) return
    const book = this.books.get(`${report.connId}|${path}`) ?? this.readMeta(report.connId, path)
    const anchor = report.anchor
    writeNovelProgress(database.connection, {
      connectionID: report.connId,
      filePath: path,
      title: report.title || book?.title || titleFromPath(path),
      cover: book?.coverUrl ?? null,
      fileSize: book?.fileSize ?? 0,
      modTime: book?.modTime ?? 0,
      anchor,
      percent: Math.max(0, Math.min(1, Number(report.percent) || 0)),
      finished: report.finished === true
    })
    broadcast('evt:progress-changed', { connId: report.connId, path })
  }

  /** 设置页缓存清理使用：清掉内存索引（磁盘缓存由缓存服务统一处理） */
  clearMemory(): void {
    this.books.clear()
  }
}

export const novels = new NovelService()
