/**
 * 小说阅读领域类型（PC-205 / PC-206 / PC-210）
 * 锚点字段与 iOS 版保持一致：章序 + 段序 + 段内偏移 + 章内偏移 + 后续文本 + 百分比 + 指纹。
 */
import type { TextEncoding } from './types'

export type NovelFormat = 'txt' | 'epub'

/**
 * 索引结构版本：v2 起超长章节按 `TEXT_CHUNK_BYTES` 切块（§14.11）；
 * v3 修正截断嗅探块的编码误判，旧索引需重建
 */
export const NOVEL_INDEX_VERSION = 3

/**
 * epub 图集判定算法版本：旧版按「每章 ≥3 图」判断，逐页一图的漫画会漏判成小说。
 * 版本不一致时打开会重新抽样判定并回写索引（只影响 epub）。
 */
export const EPUB_GALLERY_VERSION = 2

/** 章节索引项：txt 记录全局字节区间，epub 记录 spine 资源路径 */
export interface NovelChapter {
  index: number
  title: string
  /** 章节标题行在文件内的起始字节（epub 为 0） */
  startByte: number
  /** 章节结束字节（含端点，epub 为 0） */
  endByte: number
  /** epub 章节资源路径（已相对 OPF 解析） */
  href?: string
}

/** 章节内容块：标题 / 正文段落 / 插图 */
export type NovelBlock =
  | { type: 'heading'; text: string }
  | { type: 'paragraph'; text: string }
  | { type: 'image'; src: string; alt?: string }

/** 打开小说返回的书籍信息 */
export interface NovelBook {
  connId: string
  path: string
  format: NovelFormat
  title: string
  encoding: TextEncoding
  chapters: NovelChapter[]
  fileSize: number
  modTime: number
  /** `${size}:${modTime}` */
  fingerprint: string
  /** 命中的分章规则 ID（epub 为 `epub-spine`） */
  ruleID: string
  /** epub 封面（`app://cover/...`）；txt 为 null */
  coverUrl: string | null
  /** epub 抽样判定为图集（更像漫画） */
  gallery: boolean
}

export interface NovelChapterContent {
  connId: string
  path: string
  index: number
  title: string
  blocks: NovelBlock[]
  /** 正文字符数（UTF-16 单元，含段落分隔） */
  charCount: number
  fingerprint: string
}

/**
 * 排版无关锚点。
 * `byteOffset` 为 iOS 旧版纯全局字节偏移，仅 txt 兼容读取；新写入以章内偏移为准。
 */
export interface NovelAnchor {
  chapterIndex: number
  chapterTitle: string
  paragraphIndex: number
  /** 段内字符偏移（UTF-16 计数） */
  characterOffset: number
  /** 章内字符偏移（UTF-16 计数，含块间分隔） */
  chapterCharOffset: number
  /** 后续文本片段（重定位兜底） */
  textAfter: string
  percent: number
  fingerprint: string
  byteOffset?: number
}

export interface NovelOpenResult {
  book: NovelBook
  anchor: NovelAnchor | null
  /** 索引重建 / 指纹不匹配等提示 */
  warning: string | null
}

export interface NovelProgressReport {
  connId: string
  path: string
  title: string
  anchor: NovelAnchor
  percent: number
  finished: boolean
}

export interface NovelImageResult {
  dataUrl: string
}

/** 索引缓存结构（存 novelIndex.chaptersJSON，ruleID 一并入库） */
export interface NovelIndexPayload {
  /**
   * 索引结构版本（§14.11）：v2 起超长章节按 `TEXT_CHUNK_BYTES` 切块，
   * 旧版本索引在读取时判定失效并重建。
   */
  v?: number
  ruleID: string
  chapters: NovelChapter[]
  encoding: TextEncoding
  title?: string
  coverUrl?: string | null
  gallery?: boolean
  /** 图集判定算法版本（见 `EPUB_GALLERY_VERSION`），仅 epub 使用 */
  galleryV?: number
}

/** 纯文本块流：块间以 1 个字符分隔，`start` 为块首在章内的字符偏移 */
export interface NovelTextBlock {
  blockIndex: number
  text: string
  start: number
}

export interface NovelTextStream {
  blocks: NovelTextBlock[]
  total: number
}

/**
 * 把章节块压平成字符流（只统计文本块，插图不占字符）。
 * 主进程计算 charCount、渲染层换算锚点必须共用同一口径。
 */
export function textStreamOf(blocks: NovelBlock[]): NovelTextStream {
  const result: NovelTextBlock[] = []
  let cursor = 0
  blocks.forEach((block, blockIndex) => {
    if (block.type === 'image') return
    if (result.length > 0) cursor += 1
    result.push({ blockIndex, text: block.text, start: cursor })
    cursor += block.text.length
  })
  return { blocks: result, total: cursor }
}

/** 字符偏移 → 所在文本块（无文本时返回 null） */
export function blockAtOffset(
  stream: NovelTextStream,
  offset: number
): { block: NovelTextBlock; local: number; paragraphIndex: number } | null {
  if (stream.blocks.length === 0) return null
  const safe = Math.max(0, Math.min(stream.total, Math.floor(offset)))
  let low = 0
  let high = stream.blocks.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (stream.blocks[mid].start <= safe) low = mid
    else high = mid - 1
  }
  const block = stream.blocks[low]
  const local = Math.max(0, Math.min(block.text.length, safe - block.start))
  return { block, local, paragraphIndex: low }
}

/** UTF-16 代理对安全：偏移吸附到码点边界 */
export function clampCodePointOffset(text: string, offset: number): number {
  const safe = Math.max(0, Math.min(text.length, Math.floor(offset)))
  if (safe > 0 && safe < text.length) {
    const code = text.charCodeAt(safe)
    const previous = text.charCodeAt(safe - 1)
    if (code >= 0xdc00 && code <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff) {
      return safe - 1
    }
  }
  return safe
}
