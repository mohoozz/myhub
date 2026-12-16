/**
 * 小说文本编码与字节级行扫描（PC-205）。
 *
 * - 编码检测：BOM → UTF-8 严格校验 → GB18030 / Big5 乱码率对比，覆盖 UTF-16 LE·BE；
 * - 行扫描在**字节层**完成，记录每一行的全局字节偏移，保证章节定位精确无漂移；
 * - 解码始终用 `TextDecoder`（Electron 自带 full-icu，原生支持 gbk / gb18030 / big5 / utf-16）。
 */
import type { TextEncoding } from '@shared/types'

export const ENCODING_SNIFF_BYTES = 64 * 1024

export interface ScanLine {
  text: string
  /** 行首全局字节偏移 */
  startByte: number
  /** 行尾换行符前偏移（不含换行符） */
  endByte: number
}

function decodeWith(label: string, bytes: Buffer, fatal = false): string | null {
  try {
    return new TextDecoder(label, { fatal }).decode(bytes)
  } catch {
    return null
  }
}

export function bomLength(bytes: Buffer): number {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 3
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 2
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 2
  return 0
}

function bomEncoding(bytes: Buffer): TextEncoding | null {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    return 'utf-8'
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  return null
}

export function replacementRate(text: string): number {
  if (!text) return 0
  let count = 0
  for (const char of text) if (char === '\uFFFD') count += 1
  return count / text.length
}

const UTF16_COMMON = new Set(
  '的一是了我不人在他有这个上们来到时大地为子中你说生国年着就那和要她出也得里后自以会家可下而过天去能对小多然于心学么之都好看起发当没成只如事把还用第样道想作种开美总从无情己面最女但现前些所同日手又行意动方期它头经长儿回位分爱老因很给名法间知世什两次使身者被高已亲其进此话常与活正感'
)

function utf16ByZeroPattern(bytes: Buffer): TextEncoding | null {
  const pairs = Math.floor(bytes.length / 2)
  if (pairs < 8) return null
  let evenZero = 0
  let oddZero = 0
  for (let index = 0; index + 1 < bytes.length; index += 2) {
    if (bytes[index] === 0) evenZero += 1
    if (bytes[index + 1] === 0) oddZero += 1
  }
  if (oddZero / pairs > 0.2 && evenZero / pairs < 0.05) return 'utf-16le'
  if (evenZero / pairs > 0.2 && oddZero / pairs < 0.05) return 'utf-16be'
  return null
}

/** 无 BOM 的 UTF-16 无法用 NUL 判定时，按常见汉字命中率区分（GBK 误判得分明显更低） */
function utf16ByCommonChars(bytes: Buffer): TextEncoding | null {
  const le = decodeWith('utf-16le', bytes)
  const be = decodeWith('utf-16be', bytes)
  if (le === null && be === null) return null
  const scoreOf = (text: string | null): number => {
    if (!text) return Number.NEGATIVE_INFINITY
    let hits = 0
    let control = 0
    for (const char of text) {
      if (UTF16_COMMON.has(char)) hits += 1
      const code = char.codePointAt(0) ?? 0
      if (code < 0x20 && char !== '\n' && char !== '\r' && char !== '\t') control += 1
    }
    return (hits * 3 - control * 6) / Math.max(1, text.length)
  }
  const leScore = scoreOf(le)
  const beScore = scoreOf(be)
  if (Math.max(leScore, beScore) < 0.05) return null
  return leScore >= beScore ? 'utf-16le' : 'utf-16be'
}

/** 嗅探块可能在多字节字符中间截断：去掉尾部不完整的 UTF-8 序列后再做严格校验 */
function trimIncompleteUtf8Tail(bytes: Buffer): Buffer {
  if (bytes.length === 0) return bytes
  let index = bytes.length
  let continued = 0
  while (index > 0 && continued < 3 && (bytes[index - 1] & 0xc0) === 0x80) {
    index -= 1
    continued += 1
  }
  if (index === 0) return bytes
  const lead = bytes[index - 1]
  let need = 1
  if (lead >= 0xf0 && lead <= 0xf7) need = 4
  else if (lead >= 0xe0) need = 3
  else if (lead >= 0xc0) need = 2
  const have = bytes.length - (index - 1)
  return have < need ? bytes.subarray(0, index - 1) : bytes
}

/** BOM → UTF-16 无 BOM 启发式 → UTF-8 严格校验 → GB18030 / Big5 乱码率对比（PC-205 编码检测） */
export function detectEncoding(bytes: Buffer): TextEncoding {
  const bom = bomEncoding(bytes)
  if (bom) return bom
  if (bytes.length === 0) return 'utf-8'

  const zeroPattern = utf16ByZeroPattern(bytes)
  if (zeroPattern) return zeroPattern

  if (decodeWith('utf-8', trimIncompleteUtf8Tail(bytes), true) !== null) return 'utf-8'

  const utf16 = utf16ByCommonChars(bytes)
  if (utf16) return utf16

  const gb = decodeWith('gb18030', bytes)
  const big5 = decodeWith('big5', bytes)
  if (gb === null && big5 === null) return 'utf-8'
  if (gb === null) return 'big5'
  if (big5 === null) return 'gbk'
  return replacementRate(gb) <= replacementRate(big5) ? 'gbk' : 'big5'
}

export function encodingLabel(encoding: TextEncoding): string {
  switch (encoding) {
    case 'utf-16le':
      return 'utf-16le'
    case 'utf-16be':
      return 'utf-16be'
    case 'big5':
      return 'big5'
    case 'gbk':
      return 'gbk'
    case 'gb18030':
      return 'gb18030'
    default:
      return 'utf-8'
  }
}

function isUtf16(encoding: TextEncoding): boolean {
  return encoding === 'utf-16le' || encoding === 'utf-16be'
}

interface NewlineHit {
  index: number
  length: number
}

/** 按编码寻找换行字节；UTF-16 只承认偶数边界的 LF，避免把高位字节误判 */
function findNewline(
  data: Buffer,
  from: number,
  encoding: TextEncoding,
  absoluteBase: number
): NewlineHit | null {
  if (!isUtf16(encoding)) {
    const index = data.indexOf(0x0a, from)
    return index >= 0 ? { index, length: 1 } : null
  }
  const littleEndian = encoding === 'utf-16le'
  for (let index = from; index + 1 < data.length; index += 1) {
    if ((absoluteBase + index) % 2 !== 0) continue
    const low = littleEndian ? data[index] : data[index + 1]
    const high = littleEndian ? data[index + 1] : data[index]
    if (low === 0x0a && high === 0x00) return { index, length: 2 }
  }
  return null
}

/** 去掉行尾 CR（CRLF 场景），UTF-16 为 2 字节 */
function trimCarriageReturn(line: Buffer, encoding: TextEncoding): Buffer {
  if (line.length === 0) return line
  if (!isUtf16(encoding)) {
    return line[line.length - 1] === 0x0d ? line.subarray(0, line.length - 1) : line
  }
  const le = encoding === 'utf-16le'
  if (line.length >= 2) {
    const first = line[line.length - 2]
    const second = line[line.length - 1]
    const isCr = le ? first === 0x0d && second === 0x00 : first === 0x00 && second === 0x0d
    if (isCr) return line.subarray(0, line.length - 2)
  }
  return line
}

/**
 * 增量字节行扫描器：`push` 任意块，返回完整行；`final` 收尾剩余内容。
 * 跨块保留未结束行，UTF-16 不完整码元同样留到下一块。
 */
export class ByteLineScanner {
  private carry: Buffer = Buffer.alloc(0)
  private carryStart = 0
  private readonly label: string
  private readonly decoder: InstanceType<typeof TextDecoder>

  constructor(readonly encoding: TextEncoding) {
    this.label = encodingLabel(encoding)
    this.decoder = new TextDecoder(this.label, { fatal: false })
  }

  get baseOffset(): number {
    return this.carryStart
  }

  push(chunk: Buffer, final = false): ScanLine[] {
    const data = this.carry.length > 0 ? Buffer.concat([this.carry, chunk]) : chunk
    const absoluteBase = this.carryStart
    const lines: ScanLine[] = []
    let cursor = 0
    let lineStart = 0

    while (true) {
      const hit = findNewline(data, cursor, this.encoding, absoluteBase)
      if (!hit) break
      lines.push(this.emit(data.subarray(lineStart, hit.index), absoluteBase + lineStart))
      cursor = hit.index + hit.length
      lineStart = cursor
    }

    if (final) {
      if (lineStart < data.length) {
        lines.push(this.emit(data.subarray(lineStart), absoluteBase + lineStart))
      }
      this.carry = Buffer.alloc(0)
      this.carryStart = absoluteBase + data.length
    } else {
      this.carry = data.subarray(lineStart)
      this.carryStart = absoluteBase + lineStart
    }
    return lines
  }

  private emit(rawLine: Buffer, startByte: number): ScanLine {
    const bom = startByte === 0 ? bomLength(rawLine) : 0
    const line = trimCarriageReturn(bom > 0 ? rawLine.subarray(bom) : rawLine, this.encoding)
    let text: string
    try {
      text = this.decoder.decode(line)
    } catch {
      text = line.toString('utf8')
    }
    return { text, startByte, endByte: startByte + rawLine.length }
  }
}

/** 解码任意字节区间；文件头部自动跳过 BOM */
export function decodeRange(bytes: Buffer, encoding: TextEncoding, atFileStart = false): string {
  const bom = bomLength(bytes)
  const slice = atFileStart && bom > 0 ? bytes.subarray(bom) : bytes
  try {
    return new TextDecoder(encodingLabel(encoding), { fatal: false }).decode(slice)
  } catch {
    return slice.toString('utf8')
  }
}

/** 缓存自愈：替换符占比异常说明编码判断错误或缓存损坏 */
export function looksCorrupted(text: string): boolean {
  if (text.length < 200) return false
  return replacementRate(text) > 0.02
}
