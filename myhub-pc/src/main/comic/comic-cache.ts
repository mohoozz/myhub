/**
 * 漫画页磁盘缓存（PC-207）。
 *
 * 目录：`cache/comics/<连接+路径哈希>/<指纹哈希>/`
 *  - `manifest.json`：页清单（指纹 + 页名 + 已知尺寸）
 *  - `pages/<index>-<页名哈希>.<ext>`：解压页，命中即秒开、离线可读
 *  - 缩略图落 `cache/thumbnails/comic-*.png`（`app://cover` 直出）
 *
 * 页名 + 指纹同时参与定位：指纹变化即换目录，旧缓存按目录粒度清理。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { nativeImage } from 'electron'
import type { ComicBook, ComicPage } from '@shared/comic'
import { getAppPaths } from '../app/paths'
import { cacheManager } from '../cache/cache-runtime'
import { recordCacheHit } from '../cache/metrics'

const SAVE_DEBOUNCE_MS = 500

function hash(value: string): string {
  return createHash('sha1').update(value).digest('hex')
}

function shortHash(value: string, length = 16): string {
  return hash(value).slice(0, length)
}

/** 字节魔数 → 图片扩展名（条目名不可信时兜底） */
export function imageExtOfBytes(bytes: Buffer): string | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg'
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50) return 'png'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF') return 'webp'
  if (bytes.length >= 6 && bytes.toString('ascii', 0, 3) === 'GIF') return 'gif'
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'bmp'
  return null
}

export function extOfPageName(name: string): string {
  const clean = name.slice(name.lastIndexOf('/') + 1)
  const dot = clean.lastIndexOf('.')
  if (dot <= 0 || dot === clean.length - 1) return ''
  return clean.slice(dot + 1).toLowerCase()
}

interface CachedPage {
  file: string
  url: string
  width?: number
  height?: number
  cached: boolean
}

class ComicCache {
  private readonly manifests = new Map<string, ComicBook>()
  private readonly timers = new Map<string, NodeJS.Timeout>()

  private keyOf(connId: string, path: string): string {
    return shortHash(`${connId}|${path}`, 20)
  }

  private baseDir(connId: string, path: string): string {
    return join(getAppPaths().cacheDir, 'comicPages', this.keyOf(connId, path))
  }

  private dirOf(book: ComicBook): string {
    return join(this.baseDir(book.connId, book.path), shortHash(book.fingerprint))
  }

  private manifestFile(book: ComicBook): string {
    return join(this.dirOf(book), 'manifest.json')
  }

  private pagesDir(book: ComicBook): string {
    return join(this.dirOf(book), 'pages')
  }

  private cacheKey(book: ComicBook): string {
    return `${book.connId}|${book.path}|${book.fingerprint}`
  }

  private readManifestFile(dir: string): ComicBook | null {
    const file = join(dir, 'manifest.json')
    if (!existsSync(file)) return null
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as ComicBook & { savedAt?: number }
      if (!parsed || !Array.isArray(parsed.pages) || parsed.pages.length === 0) return null
      if (typeof parsed.fingerprint !== 'string' || !parsed.fingerprint) return null
      return parsed
    } catch {
      return null
    }
  }

  /** 命中内存 / 磁盘清单（指纹必须一致） */
  manifest(connId: string, path: string, fingerprint: string): ComicBook | null {
    const key = `${connId}|${path}|${fingerprint}`
    const memory = this.manifests.get(key)
    if (memory) return memory
    const book = this.readManifestFile(join(this.baseDir(connId, path), shortHash(fingerprint)))
    if (!book || book.fingerprint !== fingerprint) return null
    this.manifests.set(key, book)
    return book
  }

  /** 离线兜底：取该文件最新一份清单（不校验源指纹） */
  latestManifest(connId: string, path: string): ComicBook | null {
    const base = this.baseDir(connId, path)
    if (!existsSync(base)) return null
    let best: (ComicBook & { savedAt?: number }) | null = null
    let names: string[] = []
    try {
      names = readdirSync(base)
    } catch {
      return null
    }
    for (const name of names) {
      const book = this.readManifestFile(join(base, name))
      if (!book) continue
      if (
        !best ||
        ((book as ComicBook & { savedAt?: number }).savedAt ?? 0) > (best.savedAt ?? 0)
      ) {
        best = book
      }
    }
    return best
  }

  save(book: ComicBook): void {
    this.manifests.set(this.cacheKey(book), book)
    const key = this.cacheKey(book)
    if (this.timers.has(key)) return
    const timer = setTimeout(() => {
      this.timers.delete(key)
      this.writeManifest(book)
    }, SAVE_DEBOUNCE_MS)
    timer.unref?.()
    this.timers.set(key, timer)
  }

  private writeManifest(book: ComicBook): void {
    try {
      const dir = this.dirOf(book)
      mkdirSync(dir, { recursive: true })
      writeFileSync(this.manifestFile(book), JSON.stringify({ ...book, savedAt: Date.now() }))
      cacheManager.scheduleEnforce('comicPages')
    } catch {
      // 清单写入失败只会影响下次秒开，不影响当前阅读
    }
  }

  /** 清掉同一文件的其他指纹目录（体积不累积） */
  prune(book: ComicBook): void {
    const base = this.baseDir(book.connId, book.path)
    const keep = shortHash(book.fingerprint)
    try {
      for (const name of readdirSync(base)) {
        if (name === keep) continue
        rmSync(join(base, name), { recursive: true, force: true })
      }
    } catch {
      // 目录不存在 / 并发删除时忽略
    }
  }

  private pageFile(book: ComicBook, page: ComicPage, ext: string): string {
    return join(this.pagesDir(book), `${page.index}-${shortHash(page.src, 12)}.${ext}`)
  }

  private pageUrl(file: string): string {
    const base = getAppPaths().cacheDir.replace(/\\/g, '/')
    const normalized = file.replace(/\\/g, '/')
    const relative = normalized.startsWith(`${base}/`)
      ? normalized.slice(base.length + 1)
      : normalized
    return `app://cache/${relative
      .split('/')
      .map((segment) => encodeURIComponent(segment))
      .join('/')}`
  }

  readPage(book: ComicBook, page: ComicPage): CachedPage | null {
    const candidates = extOfPageName(page.src)
      ? [extOfPageName(page.src)]
      : ['jpg', 'png', 'webp', 'gif', 'bmp', 'avif']
    for (const ext of candidates) {
      const file = this.pageFile(book, page, ext)
      if (!existsSync(file)) continue
      recordCacheHit('comicPages', true)
      return {
        file,
        url: this.pageUrl(file),
        ...(page.width ? { width: page.width } : {}),
        ...(page.height ? { height: page.height } : {}),
        cached: true
      }
    }
    recordCacheHit('comicPages', false)
    return null
  }

  writePage(book: ComicBook, page: ComicPage, bytes: Buffer): CachedPage {
    const ext = extOfPageName(page.src) || imageExtOfBytes(bytes) || 'jpg'
    mkdirSync(this.pagesDir(book), { recursive: true })
    const file = this.pageFile(book, page, ext)
    if (!existsSync(file)) writeFileSync(file, bytes)

    let width = page.width
    let height = page.height
    if (!width || !height) {
      const size = measure(bytes)
      if (size) {
        width = size.width
        height = size.height
        page.width = width
        page.height = height
        this.save(book)
      }
    }
    cacheManager.scheduleEnforce('comicPages')
    return {
      file,
      url: this.pageUrl(file),
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      cached: false
    }
  }

  private thumbName(book: ComicBook, page: ComicPage): string {
    return `comic-${shortHash(`${book.connId}|${book.path}`, 16)}-${shortHash(
      book.fingerprint,
      8
    )}-${page.index}.png`
  }

  /** 已生成的缩略图地址（未生成返回 null） */
  thumbUrl(book: ComicBook, page: ComicPage): string | null {
    const name = this.thumbName(book, page)
    const hit = existsSync(join(getAppPaths().thumbnailsDir, name))
    recordCacheHit('thumbnails', hit)
    return hit ? `app://cover/${name}` : null
  }

  /** 缩略图（独立目录，不占解压并发）；返回 `app://cover/...` */
  thumb(book: ComicBook, page: ComicPage, bytes: Buffer): string | null {
    try {
      const image = nativeImage.createFromBuffer(bytes)
      if (image.isEmpty()) return null
      const resized = image.resize({ width: 180, quality: 'good' })
      const png = resized.toPNG()
      if (png.length === 0) return null
      const name = this.thumbName(book, page)
      writeFileSync(join(getAppPaths().thumbnailsDir, name), png)
      cacheManager.scheduleEnforce('thumbnails')
      return `app://cover/${name}`
    } catch {
      return null
    }
  }

  clearFile(connId: string, path: string): void {
    const base = this.baseDir(connId, path)
    try {
      rmSync(base, { recursive: true, force: true })
    } catch {
      // 忽略
    }
  }
}

function measure(bytes: Buffer): { width: number; height: number } | null {
  try {
    const image = nativeImage.createFromBuffer(bytes)
    if (image.isEmpty()) return null
    const size = image.getSize()
    return size.width > 0 && size.height > 0 ? size : null
  } catch {
    return null
  }
}

export const comicCache = new ComicCache()
