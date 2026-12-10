/**
 * 字幕（PC-201 / PC-710）：
 * - 外挂字幕自动匹配（精确同名优先 → `name.zh.srt` 语言后缀）；
 * - 编码检测（BOM + 乱码率），支持 GBK / Big5 / UTF-16；
 * - 内嵌字幕经 ffmpeg 提取为 SRT 后统一解析；
 * - ASS/SSA 交由渲染层按文本层渲染（本机无 libass WASM 依赖时退化为纯文本样式，不丢字幕内容）。
 */
import { spawn } from 'node:child_process'
import type { FileEntry } from '@shared/types'
import type { EmbeddedSubtitleEncoding } from '@shared/settings'
import type { SubtitleCue } from '@shared/player'
import { detectEncoding } from '../services/text-service'

export type { SubtitleCue }

const SUBTITLE_EXTS = new Set(['srt', 'ass', 'ssa', 'vtt', 'sub'])

export function isSubtitleFile(name: string): boolean {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  return SUBTITLE_EXTS.has(ext)
}

function stripMarkup(text: string): string {
  return text
    .replace(/\{[^}]*\}/g, '')
    .replace(/<\/?[^>]+>/g, '')
    .trim()
}

export function parseSrtTime(raw: string): number | null {
  const match = /^(\d+):(\d{2}):(\d{2})[,.](\d{1,3})$/.exec(raw.trim())
  if (!match) return null
  const [, hours, minutes, seconds, millis] = match
  return (
    Number(hours) * 3600 +
    Number(minutes) * 60 +
    Number(seconds) +
    Number(millis.padEnd(3, '0')) / 1000
  )
}

/** SRT / WebVTT 文本 → cue 列表（VTT 头与 NOTE 自动跳过） */
export function parseSrt(input: string): SubtitleCue[] {
  const text = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const blocks = text.split(/\n{2,}/)
  const cues: SubtitleCue[] = []
  for (const block of blocks) {
    const lines = block.split('\n').filter((line) => line.trim().length > 0)
    if (lines.length === 0) continue
    const timingIndex = lines.findIndex((line) => line.includes('-->'))
    if (timingIndex < 0) continue
    const timing = lines[timingIndex]
    const [rawStart, rawEnd] = timing.split('-->')
    const start = parseSrtTime(rawStart ?? '')
    const end = parseSrtTime((rawEnd ?? '').trim().split(/\s+/)[0] ?? '')
    if (start === null || end === null || end <= start) continue
    const content = lines
      .slice(timingIndex + 1)
      .map(stripMarkup)
      .filter(Boolean)
      .join('\n')
    if (!content) continue
    cues.push({ start, end, text: content })
  }
  return cues.sort((a, b) => a.start - b.start)
}

function parseAssTime(raw: string): number | null {
  const match = /^(\d+):(\d{2}):(\d{2})[.:](\d{1,2})$/.exec(raw.trim())
  if (!match) return null
  const [, hours, minutes, seconds, centis] = match
  return (
    Number(hours) * 3600 +
    Number(minutes) * 60 +
    Number(seconds) +
    Number(centis.padEnd(2, '0')) / 100
  )
}

/** ASS / SSA 的 Dialogue 行 → cue（特效标签剥离，时间轴完整） */
export function parseAss(input: string): SubtitleCue[] {
  const cues: SubtitleCue[] = []
  for (const rawLine of input.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.toLowerCase().startsWith('dialogue:')) continue
    const payload = line.slice(line.indexOf(':') + 1)
    const parts = payload.split(',')
    if (parts.length < 10) continue
    const start = parseAssTime(parts[1] ?? '')
    const end = parseAssTime(parts[2] ?? '')
    if (start === null || end === null || end <= start) continue
    const content = parts.slice(9).join(',').replace(/\\N/gi, '\n')
    const text = stripMarkup(content)
    if (!text) continue
    cues.push({ start, end, text })
  }
  return cues.sort((a, b) => a.start - b.start)
}

/** 统一入口：按格式选择解析器 */
export function parseSubtitle(input: string, format: 'srt' | 'ass' | 'ssa' | 'vtt'): SubtitleCue[] {
  return format === 'ass' || format === 'ssa' ? parseAss(input) : parseSrt(input)
}

/**
 * 字幕声明使用的字体族（§14.21）：
 * - `Style: 名称,字体名,...` 里的 Fontname；
 * - Dialogue 行内 `{\fn字体名}` 覆盖。
 * 桌面端不跑 libass，缺字体只会回落到系统字体（不会出方框），
 * 因此这里只负责「把缺的字体报给渲染层提示一次」，不阻塞播放。
 */
export function assFontNames(input: string): string[] {
  const names = new Set<string>()
  const text = input.replace(/^\uFEFF/, '')
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (/^style:/i.test(line)) {
      // Style: Name, Fontname, Fontsize, ...
      const fields = line.slice(line.indexOf(':') + 1).split(',')
      const family = (fields[1] ?? '').trim()
      if (family && family.toLowerCase() !== 'default') names.add(family)
    }
    for (const match of line.matchAll(/\\fn([^\\}]+)/gi)) {
      const family = match[1].trim()
      if (family) names.add(family)
    }
  }
  return [...names]
}

/** 字节 → UTF-8 文本（内嵌轨道按设置强制解码，外挂走检测） */
export function decodeSubtitle(bytes: Buffer, setting: EmbeddedSubtitleEncoding = 'auto'): string {
  let label: string
  let encoding = detectEncoding(bytes)
  if (setting !== 'auto') {
    encoding = setting
  }
  label = encoding === 'gbk' ? 'gb18030' : encoding
  try {
    return new TextDecoder(label).decode(bytes)
  } catch {
    return bytes.toString('utf8')
  }
}

/** 基于文件名的字幕语言标记：`name.zh.srt` → zh */
export function subtitleLanguageOf(fileName: string): string | undefined {
  const parts = fileName.split('.')
  if (parts.length < 3) return undefined
  const tag = parts[parts.length - 2]
  if (!tag || tag.length > 8) return undefined
  return /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/i.test(tag) ? tag.toLowerCase() : undefined
}

function baseName(fileName: string): string {
  const index = fileName.lastIndexOf('.')
  return index > 0 ? fileName.slice(0, index) : fileName
}

/**
 * 外挂字幕自动匹配：精确同名最高优先级，其次 `视频名.xx.srt`；
 * 同优先级内按扩展名（srt > vtt > ass > ssa）与语言标签排序。
 */
export function matchExternalSubtitles(
  entries: readonly FileEntry[],
  videoName: string
): FileEntry[] {
  const videoBase = baseName(videoName)
  const candidates: Array<{ entry: FileEntry; rank: number }> = []
  for (const entry of entries) {
    if (entry.isDir || !isSubtitleFile(entry.name)) continue
    const ext = entry.ext.toLowerCase()
    const extRank = ext === 'srt' ? 0 : ext === 'vtt' ? 1 : ext === 'ass' ? 2 : 3
    const stem = baseName(entry.name)
    if (stem === videoBase) {
      candidates.push({ entry, rank: extRank * 10 })
      continue
    }
    if (stem.startsWith(`${videoBase}.`)) {
      const lang = stem.slice(videoBase.length + 1)
      const langRank = lang.startsWith('zh') ? 0 : lang.startsWith('en') ? 1 : 2
      candidates.push({ entry, rank: 100 + extRank * 10 + langRank })
    }
  }
  return candidates
    .sort((a, b) => a.rank - b.rank || a.entry.name.localeCompare(b.entry.name))
    .map((item) => item.entry)
}

export interface ExtractResult {
  text: string
  format: 'srt'
}

/** 跑一次 ffmpeg 提取，返回 SRT 字节（编码转换由调用方决定） */
function runExtract(
  ffmpegPath: string,
  sourceUrl: string,
  streamIndex: number,
  extraArgs: string[],
  timeoutMs: number
): Promise<Buffer> {
  const args = [
    ...extraArgs,
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-i',
    sourceUrl,
    '-map',
    `0:${streamIndex}`,
    '-c:s',
    'srt',
    '-f',
    'srt',
    'pipe:1'
  ]
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const chunks: Buffer[] = []
    const errors: Buffer[] = []
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('内嵌字幕提取超时'))
    }, timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => errors.push(chunk))
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(Buffer.concat(errors).toString('utf8').trim() || '字幕提取失败'))
        return
      }
      resolve(Buffer.concat(chunks))
    })
  })
}

/**
 * 内嵌字幕轨提取：统一转为 SRT（ASS 特效不保留，但文字与时间轴完整）。
 * `streamIndex` 为 ffprobe 绝对序号，`-map 0:<index>` 精确定位。
 * `auto` 时 ffmpeg 默认按 UTF-8 转码，GBK/Big5 源会整段变成替换符：
 * 检出替换符后按 GB18030 → Big5 重试一次，避免内嵌中文字幕乱码。
 */
export async function extractEmbeddedSubtitle(options: {
  ffmpegPath: string
  sourceUrl: string
  streamIndex: number
  encoding: EmbeddedSubtitleEncoding
  timeoutMs?: number
}): Promise<ExtractResult> {
  const timeoutMs = options.timeoutMs ?? 30_000
  const explicit =
    options.encoding === 'auto'
      ? []
      : ['-sub_charenc', options.encoding === 'gbk' ? 'GBK' : options.encoding]
  const bytes = await runExtract(
    options.ffmpegPath,
    options.sourceUrl,
    options.streamIndex,
    explicit,
    timeoutMs
  )
  const text = decodeSubtitle(bytes, options.encoding)
  if (explicit.length > 0 || !text.includes('\uFFFD')) return { text, format: 'srt' }
  for (const label of ['GB18030', 'BIG5']) {
    try {
      const retry = await runExtract(
        options.ffmpegPath,
        options.sourceUrl,
        options.streamIndex,
        ['-sub_charenc', label],
        timeoutMs
      )
      const candidate = new TextDecoder(label).decode(retry)
      if (!candidate.includes('\uFFFD')) return { text: candidate, format: 'srt' }
    } catch {
      // 该编码重试失败：继续下一个候选
    }
  }
  return { text, format: 'srt' }
}
