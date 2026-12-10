/**
 * 分章规则引擎（PC-205）。
 *
 * 设计要点：
 * - 数据驱动规则表，逐行首字符预筛，避免对每一行跑全部正则；
 * - **选最优规则而非并集**：每条规则独立成章集，按条数 / 间隔规律性 / 章长 / 重复度打分，
 *   只采用得分最高的一条，避免「章节 + 卷标题」混杂出重复章节；
 * - 始终保留首章：文件开头即命中时第一章就是第 1 章；开头有前言时补「前言」段。
 *
 * 纯函数，无 IO，便于单测。
 */

export interface LineCandidate {
  title: string
  /** 标题行在文件内的全局字节偏移 */
  startByte: number
}

export interface RuleCandidates {
  ruleID: string
  candidates: LineCandidate[]
}

export interface DetectedChapter {
  title: string
  startByte: number
  endByte: number
}

export interface RuleDetection {
  ruleID: string
  chapters: DetectedChapter[]
}

export interface ChapterRule {
  id: string
  /** 首字符预筛集合（空集表示不限） */
  firstChars: string
  pattern: RegExp
  /** 标题行最大字符数 */
  maxLength: number
}

const CN_NUMBER = '0-9０-９一二三四五六七八九十百千万零〇两'
const SEPARATOR = '(?:\\s|$|[：:、.．\\-—])'

export const CHAPTER_RULES: readonly ChapterRule[] = [
  {
    id: 'cn-chapter',
    firstChars: '第',
    pattern: new RegExp(`^第\\s*[${CN_NUMBER}]{1,10}\\s*[章回节]${SEPARATOR}`),
    maxLength: 60
  },
  {
    id: 'cn-volume',
    firstChars: '第',
    pattern: new RegExp(`^第\\s*[${CN_NUMBER}]{1,10}\\s*[卷部篇集]${SEPARATOR}`),
    maxLength: 60
  },
  {
    id: 'cn-special',
    firstChars: '楔序尾后番外终大前引',
    pattern:
      /^(?:楔子|序章|序言|序|前言|引子|引言|尾声|后记|番外|外传|终章|大结局)(?:\s|$|[：:、.．\-—])/,
    maxLength: 30
  },
  {
    id: 'en-chapter',
    firstChars: 'cC',
    pattern: /^chapter\s+[0-9ivxlcdm]{1,12}(?:\s|$|[:.．\-—])/i,
    maxLength: 60
  },
  {
    id: 'en-part',
    firstChars: 'pP',
    pattern: /^part\s+[0-9ivxlcdm]{1,12}(?:\s|$|[:.．\-—])/i,
    maxLength: 60
  },
  {
    id: 'cn-numbered',
    firstChars: '一二三四五六七八九十百千',
    pattern: /^[一二三四五六七八九十百千]{1,6}[、.．]\s*\S/,
    maxLength: 40
  },
  {
    id: 'numeric',
    firstChars: '0123456789０１２３４５６７８９',
    pattern: /^\d{1,4}[、.．]\s*\S/,
    maxLength: 40
  }
]

const SENTENCE_END = /[。！？!?；;]$/

/** 章节标题规范化：去首尾空白、合并连续空白、截断过长标题 */
export function normalizeChapterTitle(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function ruleHits(rule: ChapterRule, line: string): boolean {
  if (!line) return false
  if (rule.firstChars && !rule.firstChars.includes(line[0])) return false
  return rule.pattern.test(line)
}

/**
 * 逐行增量收集候选：扫描大文件时不需要把全部行留在内存里。
 */
export class CandidateCollector {
  private readonly buckets: Array<{ ruleID: string; candidates: LineCandidate[] }>

  constructor(private readonly rules: readonly ChapterRule[] = CHAPTER_RULES) {
    this.buckets = rules.map((rule) => ({ ruleID: rule.id, candidates: [] }))
  }

  add(line: { text: string; startByte: number }): void {
    const text = normalizeChapterTitle(line.text)
    if (!text) return
    for (let index = 0; index < this.rules.length; index += 1) {
      const rule = this.rules[index]
      if (text.length > rule.maxLength) continue
      if (SENTENCE_END.test(text)) continue
      if (!ruleHits(rule, text)) continue
      const bucket = this.buckets[index]
      const last = bucket.candidates[bucket.candidates.length - 1]
      if (!last || last.startByte !== line.startByte) {
        bucket.candidates.push({ title: text, startByte: line.startByte })
      }
    }
  }

  results(): RuleCandidates[] {
    return this.buckets
      .filter((bucket) => bucket.candidates.length > 0)
      .map((bucket) => ({ ruleID: bucket.ruleID, candidates: bucket.candidates }))
  }
}

/** 逐行收集各规则候选（小数据量便捷入口） */
export function collectCandidates(
  lines: Iterable<{ text: string; startByte: number }>,
  rules: readonly ChapterRule[] = CHAPTER_RULES
): RuleCandidates[] {
  const collector = new CandidateCollector(rules)
  for (const line of lines) collector.add(line)
  return collector.results()
}

function standardDeviation(values: number[]): number {
  if (values.length === 0) return 0
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length
  const variance =
    values.reduce((sum, value) => sum + (value - mean) * (value - mean), 0) / values.length
  return Math.sqrt(variance)
}

/** 单规则得分：条数 + 间隔规律 + 章长合理 + 首章覆盖 - 标题重复惩罚 */
export function scoreCandidates(candidates: LineCandidate[], totalBytes: number): number {
  const count = candidates.length
  if (count === 0) return Number.NEGATIVE_INFINITY
  if (count === 1) {
    const nearStart = candidates[0].startByte <= Math.min(64, totalBytes * 0.1)
    return nearStart ? 8 : Number.NEGATIVE_INFINITY
  }

  const gaps: number[] = []
  for (let index = 1; index < count; index += 1) {
    const gap = candidates[index].startByte - candidates[index - 1].startByte
    if (gap > 0) gaps.push(gap)
  }
  const meanGap = gaps.length ? gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length : 0
  const regularity = meanGap > 0 ? 1 / (1 + (standardDeviation(gaps) / meanGap) * 3) : 0.5
  const lengthScore = meanGap >= 600 && meanGap <= 800_000 ? 1 : meanGap > 0 ? 0.35 : 0
  const unique = new Set(candidates.map((item) => item.title)).size
  const repetition = 1 - unique / count
  const coverage = candidates[0].startByte <= Math.max(64, totalBytes * 0.15) ? 1 : 0.2

  return (
    Math.min(count, 300) * 2 + regularity * 30 + lengthScore * 10 + coverage * 15 - repetition * 60
  )
}

/**
 * 选最优规则并生成章节区间（endByte 为下一章起点，末章到 EOF）。
 * `contentStart` 为去掉 BOM 后的正文起点，用于补「前言」与单章兜底。
 */
export function selectBestRule(
  sets: readonly RuleCandidates[],
  totalBytes: number,
  contentStart = 0
): RuleDetection | null {
  let best: RuleCandidates | null = null
  let bestScore = Number.NEGATIVE_INFINITY
  for (const set of sets) {
    if (set.candidates.length === 0) continue
    const score = scoreCandidates(set.candidates, totalBytes)
    if (score > bestScore) {
      bestScore = score
      best = set
    }
  }
  if (!best || !Number.isFinite(bestScore)) return null

  const candidates = [...best.candidates]
  // 文件开头有正文而首个标题明显不在开头：补「前言」，保证首屏可读内容不被吞掉
  if (candidates[0].startByte - contentStart > 32) {
    candidates.unshift({ title: '前言', startByte: contentStart })
  }

  const chapters: DetectedChapter[] = candidates.map((candidate, index) => ({
    title: candidate.title || `第 ${index + 1} 章`,
    startByte: candidate.startByte,
    endByte: index + 1 < candidates.length ? candidates[index + 1].startByte : totalBytes
  }))
  return { ruleID: best.ruleID, chapters }
}

/** 无法分章时退化为单章（标题由调用方按文件名替换） */
export function singleChapter(totalBytes: number, contentStart = 0): RuleDetection {
  return {
    ruleID: 'single',
    chapters: [{ title: '全文', startByte: contentStart, endByte: totalBytes }]
  }
}

/**
 * 超长章节按字节上限切分（§14.11：无章节标记的巨文件等价「单章全文」）。
 *
 * `boundaries` 是建索引扫描时记录的行首偏移（≈每 `maxBytes` 一个），
 * 切点只落在行首，避免把一个多字节字符/一行正文劈成两半。
 * 首段沿用原标题，续段标题加「（续 N）」，保证目录里可辨认。
 */
export function splitOversizeChapters(
  detection: RuleDetection,
  boundaries: number[],
  maxBytes: number
): RuleDetection {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return detection
  const sorted = [...boundaries].sort((a, b) => a - b)
  const chapters: DetectedChapter[] = []
  for (const chapter of detection.chapters) {
    const span = chapter.endByte - chapter.startByte
    if (span <= maxBytes) {
      chapters.push(chapter)
      continue
    }
    const cuts: number[] = []
    for (const boundary of sorted) {
      if (boundary <= chapter.startByte) continue
      if (boundary >= chapter.endByte) break
      cuts.push(boundary)
    }
    const edges = [chapter.startByte, ...cuts, chapter.endByte]
    const parts = edges.length - 1
    for (let index = 0; index < parts; index += 1) {
      const start = edges[index]
      const end = edges[index + 1]
      if (end - start <= 0) continue
      chapters.push({
        title: index === 0 ? chapter.title : `${chapter.title}（续 ${index + 1}）`,
        startByte: start,
        endByte: end
      })
    }
  }
  return { ruleID: detection.ruleID, chapters }
}
