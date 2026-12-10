/**
 * 漫画阅读服务（PC-207 / PC-208）。
 *
 * 识别顺序：目录 → 扩展名 / 内容嗅探 → epub 图集（spine 内插图）→ 手动入口（右键）。
 * 读取路径：
 *  - ZIP/CBZ：Range 直读中央目录（ZIP64 + stored/deflate），不整包下载；
 *  - RAR/CBR：系统 libarchive（bsdtar）解析，远程源先流式落地缓存（带下载进度）；
 *  - epub：复用 Range ZIP 读取器，按 spine 顺序收集插图页；
 *  - 目录：仅取一级图片文件，自然排序后作为漫画库。
 *
 * 解压页按「指纹 + 页名」落盘：缓存优先秒开、离线可读；缩略图独立限流不占解压并发。
 */
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type {
  ComicBook,
  ComicNextResult,
  ComicOpenResult,
  ComicPage,
  ComicPageResult,
  ComicProgressAnchor,
  ComicProgressReport,
  ComicThumbResult
} from '@shared/comic'
import {
  COMIC_PAGE_MAX_BYTES,
  classifyComicNames,
  isComicArchiveExt,
  isComicImageName,
  naturalCompare,
  resolveComicDirection,
  sortPageNames
} from '@shared/comic'
import type { FileEntry, StatResult } from '@shared/types'
import { getAppPaths } from '../app/paths'
import { database } from '../db/database'
import { readComicProgress, writeComicProgress } from '../db/records/comic'
import { broadcast } from '../ipc/events'
import { RangeZipReader } from '../archive/range-zip-reader'
import { listEpubPageImages } from '../novel/epub'
import { connections } from '../services/connection-service'
import { comicHints } from '../services/hint-cache'
import { collectBytes, mimeOfExtension } from '../utils/bytes'
import { logger } from '../utils/logger'
import {
  extensionOf,
  fileNameOf,
  normalizeVirtualPath,
  parentPath,
  segmentsOf
} from '../storage/path'
import type { StorageAdapter } from '../storage/types'
import { comicCache } from './comic-cache'
import { RarArchive } from './rar-reader'

const THUMB_CONCURRENCY = 2

class Limiter {
  private active = 0
  private readonly queue: Array<() => void> = []

  constructor(private readonly max: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire()
    try {
      return await task()
    } finally {
      this.release()
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolveTask) => this.queue.push(resolveTask))
  }

  private release(): void {
    this.active -= 1
    const next = this.queue.shift()
    if (next) {
      this.active += 1
      next()
    }
  }
}

interface ArchiveSource {
  names?: () => Promise<string[]>
  read(name: string): Promise<Buffer>
  close(): void
}

class ZipSource implements ArchiveSource {
  private readonly zip: RangeZipReader

  constructor(adapter: StorageAdapter, path: string, size: number) {
    this.zip = new RangeZipReader(adapter, path, size)
  }

  async names(): Promise<string[]> {
    await this.zip.ready()
    return this.zip.names()
  }

  async read(name: string): Promise<Buffer> {
    await this.zip.ready()
    const bytes = await this.zip.read(name, COMIC_PAGE_MAX_BYTES)
    if (!bytes) throw new Error(`压缩包内未找到页：${name}`)
    return bytes
  }

  close(): void {
    // Range 读取器不持有句柄
  }
}

class DirSource implements ArchiveSource {
  constructor(
    private readonly adapter: StorageAdapter,
    private readonly dir: string
  ) {}

  read(name: string): Promise<Buffer> {
    const path = this.dir === '/' ? `/${name}` : `${this.dir}/${name}`
    return collectBytes(this.adapter.readRange(path, {}), COMIC_PAGE_MAX_BYTES)
  }

  close(): void {
    // 无句柄
  }
}

class RarSource implements ArchiveSource {
  constructor(private readonly archive: RarArchive) {}

  names(): Promise<string[]> {
    return this.archive.names()
  }

  read(name: string): Promise<Buffer> {
    return this.archive.read(name)
  }

  close(): void {
    // 落地文件保留在缓存目录供离线重读
  }
}

interface SourceEntry {
  fingerprint: string
  source: ArchiveSource
}

function shortHash(value: string, length = 16): string {
  return createHash('sha1').update(value).digest('hex').slice(0, length)
}

function fingerprintOf(size: number, modTime: number): string {
  return `${size}:${modTime}`
}

function titleOf(path: string): string {
  const name = fileNameOf(path)
  const dot = name.lastIndexOf('.')
  return (dot > 0 ? name.slice(0, dot) : name) || '未命名漫画'
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 MB'
  const mb = value / 1024 / 1024
  return mb >= 100 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`
}

class ComicService {
  private readonly books = new Map<string, ComicBook>()
  private readonly sources = new Map<string, SourceEntry>()
  private readonly extract = new Limiter(3)
  private readonly thumbs = new Limiter(THUMB_CONCURRENCY)
  private readonly progressAt = new Map<string, number>()

  private adapterOf(connId: string): StorageAdapter {
    return connections.factory.get(connections.requireEnabled(connId))
  }

  private keyOf(connId: string, path: string): string {
    return `${connId}|${path}`
  }

  private emitProgress(
    connId: string,
    path: string,
    phase: 'download' | 'parse',
    percent: number,
    message?: string
  ): void {
    const key = this.keyOf(connId, path)
    const now = Date.now()
    const last = this.progressAt.get(key) ?? 0
    if (percent >= 0 && percent < 1 && now - last < 400) return
    this.progressAt.set(key, now)
    broadcast('evt:comic-progress', {
      connId,
      path,
      phase,
      percent,
      ...(message ? { message } : {})
    })
  }

  /** 本地连接的原生路径（交给 bsdtar 直接读，无需落地） */
  private localFileOf(connId: string, path: string): string | null {
    const connection = connections.requireEnabled(connId)
    if (connection.type !== 'local') return null
    const config = connection.config
    if (!('path' in config)) return null
    return resolve(config.path, ...segmentsOf(path))
  }

  private async ensureRarFile(book: ComicBook, adapter: StorageAdapter): Promise<string> {
    const local = this.localFileOf(book.connId, book.path)
    if (local && existsSync(local)) return local

    const dir = join(
      getAppPaths().cacheDir,
      'comics',
      shortHash(`${book.connId}|${book.path}`, 20),
      shortHash(book.fingerprint)
    )
    const target = join(dir, 'source.rar')
    if (existsSync(target) && statSync(target).size === book.fileSize) {
      this.emitProgress(book.connId, book.path, 'parse', -1, '正在解析归档…')
      return target
    }

    mkdirSync(dir, { recursive: true })
    try {
      rmSync(target, { force: true })
    } catch {
      // 覆盖写即可
    }
    let lastEmitted = 0
    await pipeline(
      Readable.from(
        adapter.readRange(book.path, {
          onProgress: (received, total) => {
            const now = Date.now()
            if (now - lastEmitted < 300 && received < (total ?? Number.POSITIVE_INFINITY)) return
            lastEmitted = now
            const percent = total && total > 0 ? Math.min(1, received / total) : -1
            this.emitProgress(
              book.connId,
              book.path,
              'download',
              percent,
              percent >= 0
                ? `正在下载归档… ${Math.round(percent * 100)}%（${formatBytes(received)} / ${formatBytes(total ?? 0)}）`
                : `正在下载归档… ${formatBytes(received)}`
            )
          }
        })
      ),
      createWriteStream(target)
    )
    this.emitProgress(book.connId, book.path, 'parse', -1, '正在解析归档…')
    return target
  }

  private async acquireSource(book: ComicBook): Promise<ArchiveSource> {
    const key = this.keyOf(book.connId, book.path)
    const existing = this.sources.get(key)
    if (existing && existing.fingerprint === book.fingerprint) return existing.source
    existing?.source.close()
    this.sources.delete(key)

    const adapter = this.adapterOf(book.connId)
    let source: ArchiveSource
    if (book.format === 'rar') {
      source = new RarSource(new RarArchive(await this.ensureRarFile(book, adapter)))
    } else if (book.format === 'dir') {
      source = new DirSource(adapter, book.path)
    } else {
      source = new ZipSource(adapter, book.path, book.fileSize)
    }
    this.sources.set(key, { fingerprint: book.fingerprint, source })
    return source
  }

  private pagesOf(names: string[]): ComicPage[] {
    return sortPageNames(names.filter(isComicImageName)).map((name, index) => ({
      index,
      name: name.slice(name.lastIndexOf('/') + 1),
      src: name
    }))
  }

  private async buildBook(
    connId: string,
    path: string,
    info: StatResult,
    adapter: StorageAdapter
  ): Promise<{ book: ComicBook; warning: string | null }> {
    const fingerprint = fingerprintOf(info.size, info.modTime)
    const ext = extensionOf(path)
    let format: ComicBook['format']
    let pages: ComicPage[]
    let gallery = false
    let warning: string | null = null

    if (info.isDir) {
      format = 'dir'
      const entries = await adapter.list(path)
      const names = entries.filter((entry) => !entry.isDir).map((entry) => entry.name)
      pages = this.pagesOf(names)
      const classification = classifyComicNames(names)
      gallery = classification.comic
      if (!classification.comic && names.length > 0) {
        warning = '该目录图片占比不足 90% 或页名无自然序列，已按漫画库打开'
      }
    } else if (ext === 'epub') {
      format = 'epub'
      const images = await listEpubPageImages(adapter, path, info.size)
      if (images.length === 0) throw new Error('该 epub 内没有插图，无法作为漫画打开')
      pages = images.map((image, index) => ({ index, name: image.name, src: image.href }))
      gallery = true
    } else if (isComicArchiveExt(ext)) {
      format = ext === 'rar' || ext === 'cbr' ? 'rar' : 'zip'
      const source = await this.acquireSource({
        connId,
        path,
        format,
        title: titleOf(path),
        pages: [],
        fileSize: info.size,
        modTime: info.modTime,
        fingerprint,
        direction: 'rtl',
        gallery: false
      })
      const names = source.names ? await source.names() : []
      pages = this.pagesOf(names)
      const classification = classifyComicNames(names)
      gallery = classification.comic
      if (!classification.comic && names.length > 0) {
        warning = '该压缩包图片占比不足 90% 或页名无自然序列，已按漫画打开'
      }
    } else {
      throw new Error('该文件不是漫画格式（支持 zip/cbz/rar/cbr/epub）')
    }

    if (pages.length === 0) throw new Error('没有找到可阅读的图片页')

    const direction = resolveComicDirection('auto', format)
    const book: ComicBook = {
      connId,
      path,
      format,
      title: info.isDir ? fileNameOf(path) || '漫画库' : titleOf(path),
      pages,
      fileSize: info.size,
      modTime: info.modTime,
      fingerprint,
      direction,
      gallery
    }
    return { book, warning }
  }

  private progressOf(
    connId: string,
    path: string,
    book: ComicBook
  ): { progress: ComicProgressAnchor | null; warning: string | null } {
    let anchor: ComicProgressAnchor | null = null
    try {
      if (database.isOpen()) anchor = readComicProgress(database.connection, connId, path)
    } catch {
      anchor = null
    }
    if (!anchor) return { progress: null, warning: null }
    if (anchor.fingerprint && anchor.fingerprint !== book.fingerprint) {
      return { progress: null, warning: '源文件已变化，已回到第一页' }
    }
    anchor.pageIndex = Math.max(0, Math.min(book.pages.length - 1, anchor.pageIndex))
    anchor.totalPages = book.pages.length
    return { progress: anchor, warning: null }
  }

  async open(connId: string, rawPath: string): Promise<ComicOpenResult> {
    const path = normalizeVirtualPath(rawPath)
    const key = this.keyOf(connId, path)
    const adapter = this.adapterOf(connId)

    let info: StatResult | null = null
    try {
      info = await adapter.stat(path)
    } catch (error) {
      logger.warn(
        'comic-reader',
        `漫画 stat 失败，尝试离线缓存 ${path}：${error instanceof Error ? error.message : String(error)}`
      )
    }

    if (!info) {
      const cached = comicCache.latestManifest(connId, path)
      if (!cached) throw new Error('当前离线，且没有该漫画的缓存页')
      this.books.set(key, cached)
      const { progress } = this.progressOf(connId, path, cached)
      return { book: cached, progress, warning: '当前离线，仅显示已缓存的页面' }
    }

    const fingerprint = fingerprintOf(info.size, info.modTime)
    const cached = comicCache.manifest(connId, path, fingerprint)
    if (cached) {
      this.books.set(key, cached)
      const { progress, warning } = this.progressOf(connId, path, cached)
      return { book: cached, progress, warning }
    }

    this.emitProgress(connId, path, 'parse', -1, '正在解析漫画…')
    const built = await this.buildBook(connId, path, info, adapter)
    this.books.set(key, built.book)
    comicCache.save(built.book)
    comicCache.prune(built.book)
    comicHints.set(connId, path, info.size, info.modTime, built.book.gallery ? 'gallery' : 'comic')

    const { progress, warning } = this.progressOf(connId, path, built.book)
    let finalWarning = built.warning
    if (warning) finalWarning = finalWarning ? `${finalWarning}；${warning}` : warning
    logger.info(
      'comic-reader',
      `已打开漫画 ${path}（${built.book.format}，${built.book.pages.length} 页）`
    )
    return { book: built.book, progress, warning: finalWarning }
  }

  private async bookOf(connId: string, path: string): Promise<ComicBook> {
    const memory = this.books.get(this.keyOf(connId, path))
    if (memory) return memory
    const result = await this.open(connId, path)
    return result.book
  }

  async page(connId: string, rawPath: string, rawIndex: number): Promise<ComicPageResult> {
    const path = normalizeVirtualPath(rawPath)
    const book = await this.bookOf(connId, path)
    const index = Math.max(0, Math.min(book.pages.length - 1, Math.floor(Number(rawIndex) || 0)))
    const page = book.pages[index]
    if (!page) throw new Error('页码超出范围')

    const hit = comicCache.readPage(book, page)
    if (hit) {
      return {
        index,
        url: hit.url,
        mime: mimeOfExtension(extensionOf(page.src)),
        ...(hit.width ? { width: hit.width } : {}),
        ...(hit.height ? { height: hit.height } : {}),
        cached: true
      }
    }

    return this.extract.run(async () => {
      // 并发排队后二次确认，避免同一页重复解压
      const again = comicCache.readPage(book, page)
      if (again) {
        return {
          index,
          url: again.url,
          mime: mimeOfExtension(extensionOf(page.src)),
          ...(again.width ? { width: again.width } : {}),
          ...(again.height ? { height: again.height } : {}),
          cached: true
        }
      }
      const source = await this.acquireSource(book)
      const bytes = await source.read(page.src)
      if (bytes.length > COMIC_PAGE_MAX_BYTES) throw new Error('页面图片过大，已跳过')
      const written = comicCache.writePage(book, page, bytes)
      return {
        index,
        url: written.url,
        mime: mimeOfExtension(extensionOf(page.src)),
        ...(written.width ? { width: written.width } : {}),
        ...(written.height ? { height: written.height } : {}),
        cached: false
      }
    })
  }

  async thumb(connId: string, rawPath: string, rawIndex: number): Promise<ComicThumbResult | null> {
    const path = normalizeVirtualPath(rawPath)
    const book = await this.bookOf(connId, path)
    const index = Math.max(0, Math.min(book.pages.length - 1, Math.floor(Number(rawIndex) || 0)))
    const page = book.pages[index]
    if (!page) return null

    const existing = comicCache.thumbUrl(book, page)
    if (existing) return { index, url: existing }

    return this.thumbs.run(async () => {
      const again = comicCache.thumbUrl(book, page)
      if (again) return { index, url: again }
      try {
        const hit = comicCache.readPage(book, page)
        let bytes: Buffer
        if (hit) {
          bytes = readFileSync(hit.file)
        } else {
          const source = await this.acquireSource(book)
          bytes = await source.read(page.src)
          if (bytes.length > COMIC_PAGE_MAX_BYTES) return null
          comicCache.writePage(book, page, bytes)
        }
        const url = comicCache.thumb(book, page, bytes)
        return url ? { index, url } : null
      } catch (error) {
        logger.debug(
          'comic-reader',
          `缩略图生成失败 ${path}#${index}：${error instanceof Error ? error.message : String(error)}`
        )
        return null
      }
    })
  }

  async report(report: ComicProgressReport): Promise<void> {
    if (!database.isOpen()) return
    const path = normalizeVirtualPath(report.path)
    const book = this.books.get(this.keyOf(report.connId, path))
    const total = Math.max(1, Math.floor(Number(report.totalPages) || book?.pages.length || 1))
    const pageIndex = Math.max(0, Math.min(total - 1, Math.floor(Number(report.pageIndex) || 0)))
    writeComicProgress(database.connection, {
      connectionID: report.connId,
      filePath: path,
      title: report.title || book?.title || titleOf(path),
      cover: null,
      fileSize: book?.fileSize ?? 0,
      modTime: book?.modTime ?? 0,
      anchor: {
        kind: 'comic',
        pageIndex,
        pageName: report.pageName || book?.pages[pageIndex]?.name || '',
        percent: Math.max(0, Math.min(1, Number(report.percent) || 0)),
        fingerprint: report.fingerprint || book?.fingerprint || '',
        totalPages: total
      },
      percent: Math.max(0, Math.min(1, Number(report.percent) || 0)),
      finished: report.finished === true
    })
    broadcast('evt:progress-changed', { connId: report.connId, path })
  }

  /** 同目录下一本：漫画包 / epub 图集 / 已判定为漫画库的目录 */
  async next(connId: string, rawPath: string): Promise<ComicNextResult | null> {
    const path = normalizeVirtualPath(rawPath)
    const adapter = this.adapterOf(connId)
    let entries: FileEntry[]
    try {
      entries = await adapter.list(parentPath(path))
    } catch {
      return null
    }
    const candidates = entries
      .filter((entry) => {
        if (entry.isDir) {
          return comicHints.get(connId, entry.path, entry.size, entry.modTime) === 'gallery'
        }
        if (entry.mediaType === 'comic') return true
        return (
          entry.ext === 'epub' &&
          comicHints.get(connId, entry.path, entry.size, entry.modTime) === 'gallery'
        )
      })
      .sort((left, right) => naturalCompare(left.name, right.name))
    const current = candidates.findIndex((entry) => entry.path === path)
    const nextEntry = current >= 0 ? candidates[current + 1] : null
    if (!nextEntry) return null
    return { path: nextEntry.path, title: nextEntry.name }
  }

  close(connId: string, rawPath: string): void {
    const path = normalizeVirtualPath(rawPath)
    const key = this.keyOf(connId, path)
    this.sources.get(key)?.source.close()
    this.sources.delete(key)
    this.books.delete(key)
  }

  /** 设置页「清理内容缓存」：释放内存清单（磁盘由缓存服务处理） */
  clearMemory(): void {
    for (const entry of this.sources.values()) entry.source.close()
    this.sources.clear()
    this.books.clear()
  }
}

export const comics = new ComicService()
