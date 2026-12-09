/**
 * 漫画阅读领域类型与纯函数（PC-207 / PC-208）。
 *
 * 页码锚点以「页序号 + 页名 + 指纹」记录：页名重定位兜底，指纹不匹配则回到首页重建。
 * 页名自然排序与图集判定放这里，主进程与渲染层共用同一口径（含单测）。
 */
import type { ComicMode } from './settings'

export type ComicFormat = 'zip' | 'rar' | 'epub' | 'dir'
export type ComicDirection = 'rtl' | 'ltr'

/** 单页上限：超过视为异常图片，直接报错而不是把内存撑爆 */
export const COMIC_PAGE_MAX_BYTES = 48 * 1024 * 1024
/** 缩略图最大边长 */
export const COMIC_THUMB_SIZE = 180
/** 内存 LRU：当前页 ±6（ImageBitmap） */
export const COMIC_LRU_RADIUS = 6
/** 预加载：方向优先 ±3 页 */
export const COMIC_PRELOAD_RADIUS = 3
/** 预加载并发 ≤3 */
export const COMIC_PRELOAD_CONCURRENCY = 3

export interface ComicPage {
  index: number
  /** 展示名（条目名 / 文件名 / epub 资源名） */
  name: string
  /** 包内条目名 / epub 资源路径 / 目录内文件名 */
  src: string
  /** 已知像素尺寸（提取后回填，用于条漫占位与双页宽图判定） */
  width?: number
  height?: number
}

export interface ComicBook {
  connId: string
  path: string
  format: ComicFormat
  title: string
  pages: ComicPage[]
  fileSize: number
  modTime: number
  /** `${size}:${modTime}`（远程归档下载后为落地文件的指纹） */
  fingerprint: string
  /** 双页方向；`auto` 在打开时已解析为具体值 */
  direction: ComicDirection
  /** 图集 / 漫画库判定（目录、epub 图集） */
  gallery: boolean
}

/** 页码锚点（存 readingProgress.progressJSON） */
export interface ComicProgressAnchor {
  kind?: 'comic'
  pageIndex: number
  pageName: string
  percent: number
  fingerprint: string
  totalPages: number
  updatedAt?: number
}

export interface ComicOpenResult {
  book: ComicBook
  progress: ComicProgressAnchor | null
  /** 离线缓存 / 非漫画内容等提示 */
  warning: string | null
}

export interface ComicPageResult {
  index: number
  /** `app://cache/...` 磁盘缓存地址（离线可读） */
  url: string
  mime: string
  width?: number
  height?: number
  /** 命中已有磁盘缓存（未重新解压） */
  cached: boolean
}

export interface ComicThumbResult {
  index: number
  url: string
}

export interface ComicProgressReport {
  connId: string
  path: string
  title: string
  pageIndex: number
  pageName: string
  percent: number
  fingerprint: string
  totalPages: number
  finished: boolean
}

export interface ComicNextResult {
  path: string
  title: string
}

/** 目录层预判徽标缓存（打开后回写，下次列目录即显徽标） */
export type ComicHintKind = 'comic' | 'gallery' | 'novel' | 'not-comic'

export const COMIC_MODES: ComicMode[] = ['single', 'double', 'webtoon']

/** 自然排序：数字段按数值比较（`2.jpg` < `10.jpg`），其余忽略大小写 */
export function naturalCompare(left: string, right: string): number {
  const a = left.toLowerCase()
  const b = right.toLowerCase()
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    const ca = a.charCodeAt(i)
    const cb = b.charCodeAt(j)
    const da = ca >= 48 && ca <= 57
    const db = cb >= 48 && cb <= 57
    if (da && db) {
      let startA = i
      let startB = j
      while (i < a.length && a.charCodeAt(i) >= 48 && a.charCodeAt(i) <= 57) i += 1
      while (j < b.length && b.charCodeAt(j) >= 48 && b.charCodeAt(j) <= 57) j += 1
      let numA = a.slice(startA, i).replace(/^0+(?=\d)/, '')
      let numB = b.slice(startB, j).replace(/^0+(?=\d)/, '')
      if (numA.length !== numB.length) return numA.length - numB.length
      if (numA !== numB) return numA < numB ? -1 : 1
      // 数值相同则继续比较后续（`01` 与 `1`）
      continue
    }
    if (ca !== cb) return ca - cb
    i += 1
    j += 1
  }
  const restA = a.length - i
  const restB = b.length - j
  if (restA !== restB) return restA - restB
  return left < right ? -1 : left > right ? 1 : 0
}

/** 页名自然排序（返回新数组） */
export function sortPageNames(names: readonly string[]): string[] {
  return [...names].sort(naturalCompare)
}

const IGNORED_PAGE = /^(?:__MACOSX|\.|Thumbs\.db$|desktop\.ini$)/i

/** 归档内条目是否可能是漫画页（过滤目录、系统垃圾、隐藏文件） */
export function isComicImageName(name: string): boolean {
  if (!name || name.endsWith('/')) return false
  if (IGNORED_PAGE.test(name)) return false
  const clean = name.slice(name.lastIndexOf('/') + 1)
  if (!clean || clean.startsWith('.')) return false
  const dot = clean.lastIndexOf('.')
  if (dot <= 0 || dot === clean.length - 1) return false
  const ext = clean.slice(dot + 1).toLowerCase()
  return (
    ext === 'jpg' ||
    ext === 'jpeg' ||
    ext === 'png' ||
    ext === 'gif' ||
    ext === 'webp' ||
    ext === 'bmp' ||
    ext === 'avif'
  )
}

/** 从页名提取末尾数字（`第012话_003.jpg` → 3），用于自然序列判定 */
function trailingNumber(name: string): number | null {
  const base = name.slice(name.lastIndexOf('/') + 1)
  const matches = base.match(/\d+/g)
  if (!matches || matches.length === 0) return null
  const value = Number.parseInt(matches[matches.length - 1] ?? '', 10)
  return Number.isFinite(value) ? value : null
}

export interface ComicClassification {
  /** 图片条目占比（0~1） */
  imageRatio: number
  /** 图片名含自然数字序列（≥80% 带数字且多数步进为 1） */
  sequential: boolean
  /** 更像漫画：图片 ≥90% 且自然序列 */
  comic: boolean
  imageCount: number
  totalCount: number
}

/**
 * 内容嗅探：图片占比 ≥90% 且页名自然序列 → 判定为漫画。
 * 目录、压缩包、epub 共用；不改变打开决策，只用于提示与徽标。
 */
export function classifyComicNames(names: readonly string[]): ComicClassification {
  const filtered = names.filter((name) => !IGNORED_PAGE.test(name) && !name.endsWith('/'))
  const images = filtered.filter(isComicImageName)
  const totalCount = filtered.length
  const imageCount = images.length
  const imageRatio = totalCount === 0 ? 0 : imageCount / totalCount

  const numbers = images.map(trailingNumber).filter((value): value is number => value !== null)
  const numberedRatio = images.length === 0 ? 0 : numbers.length / images.length
  const sorted = [...numbers].sort((a, b) => a - b)
  let steps = 0
  let increments = 0
  for (let index = 1; index < sorted.length; index += 1) {
    const delta = sorted[index] - sorted[index - 1]
    if (delta === 0) continue
    steps += 1
    if (delta === 1) increments += 1
  }
  const sequential = numberedRatio >= 0.8 && (steps === 0 || increments / steps >= 0.7)

  return {
    imageRatio,
    sequential,
    comic: imageRatio >= 0.9 && sequential,
    imageCount,
    totalCount
  }
}

/** 归档扩展名是否按漫画处理（zip/cbz/rar/cbr） */
export function isComicArchiveExt(ext: string): boolean {
  const value = ext.toLowerCase()
  return value === 'zip' || value === 'cbz' || value === 'rar' || value === 'cbr'
}

/** `auto` 方向解析：压缩包 / epub 默认 RTL（日漫），图片目录默认 LTR */
export function resolveComicDirection(
  preference: 'auto' | ComicDirection,
  format: ComicFormat
): ComicDirection {
  if (preference === 'rtl' || preference === 'ltr') return preference
  return format === 'dir' ? 'ltr' : 'rtl'
}

/** 双页配对：当前页为宽图时单独成页；余下按两页一组 */
export function pageSpread(
  pages: readonly ComicPage[],
  index: number
): { indexes: number[]; start: number } {
  const total = pages.length
  if (total === 0) return { indexes: [], start: 0 }
  const safe = Math.max(0, Math.min(total - 1, index))
  const current = pages[safe]
  const wide = Boolean(
    current && current.width && current.height && current.width / current.height > 1.05
  )
  if (wide || safe + 1 >= total) return { indexes: [safe], start: safe }
  return { indexes: [safe, safe + 1], start: safe }
}
