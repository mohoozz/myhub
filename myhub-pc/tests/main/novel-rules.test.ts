import { describe, expect, it } from 'vitest'
import {
  collectCandidates,
  selectBestRule,
  singleChapter,
  splitOversizeChapters
} from '@main/novel/chapter-rules'
import { ByteLineScanner, decodeRange, detectEncoding } from '@main/novel/encoding'

function line(text: string, startByte: number): { text: string; startByte: number } {
  return { text, startByte }
}

describe('分章规则引擎', () => {
  it('多规则命中时选最优点集而非并集', () => {
    const lines = [
      line('第一章 科学边界', 0),
      line('第一卷 地球往事', 60),
      line('第二章 台球', 200),
      line('第二卷 黑暗森林', 260),
      line('第三章 射手和农场主', 400)
    ]
    const best = selectBestRule(collectCandidates(lines), 800, 0)
    expect(best?.ruleID).toBe('cn-chapter')
    expect(best?.chapters.map((chapter) => chapter.title)).toEqual([
      '第一章 科学边界',
      '第二章 台球',
      '第三章 射手和农场主'
    ])
  })

  it('文件开头即第一章时不补前言', () => {
    const best = selectBestRule(
      collectCandidates([line('第一章 起', 0), line('第二章 承', 500)]),
      1000,
      0
    )
    expect(best?.chapters[0].startByte).toBe(0)
    expect(best?.chapters[0].title).toBe('第一章 起')
  })

  it('开头有正文时补「前言」，首章内容不被吞掉', () => {
    const best = selectBestRule(
      collectCandidates([
        line('这是一段引子正文', 0),
        line('第一章 起', 200),
        line('第二章 承', 600)
      ]),
      900,
      0
    )
    expect(best?.chapters[0].title).toBe('前言')
    expect(best?.chapters[1].startByte).toBe(200)
  })

  it('无法分章时退化为单章', () => {
    expect(selectBestRule([], 100, 0)).toBeNull()
    expect(singleChapter(100, 0).chapters).toEqual([{ title: '全文', startByte: 0, endByte: 100 }])
  })

  it('单条特殊标题仅在文首时成立', () => {
    const best = selectBestRule(collectCandidates([line('番外 后记', 0)]), 500, 0)
    expect(best?.ruleID).toBe('cn-special')
    const late = selectBestRule(collectCandidates([line('番外 后记', 400)]), 500, 0)
    expect(late).toBeNull()
  })

  it('Chapter N 规则命中英文小说', () => {
    const best = selectBestRule(
      collectCandidates([line('Chapter 1 Start', 0), line('Chapter 2 Next', 300)]),
      600,
      0
    )
    expect(best?.ruleID).toBe('en-chapter')
  })
})

describe('编码检测与字节行扫描', () => {
  it('识别 BOM：UTF-8 / UTF-16 LE / UTF-16 BE', () => {
    expect(detectEncoding(Buffer.from([0xef, 0xbb, 0xbf, 0x41]))).toBe('utf-8')
    expect(detectEncoding(Buffer.from([0xff, 0xfe, 0x41, 0x00]))).toBe('utf-16le')
    expect(detectEncoding(Buffer.from([0xfe, 0xff, 0x00, 0x41]))).toBe('utf-16be')
  })

  it('无 BOM 的中文 UTF-16 也能识别', () => {
    const little = Buffer.from('第一章 科学边界\r\n正文内容', 'utf16le')
    expect(detectEncoding(little)).toBe('utf-16le')
    const big = Buffer.alloc(little.length)
    for (let index = 0; index + 1 < little.length; index += 2) {
      big[index] = little[index + 1]
      big[index + 1] = little[index]
    }
    expect(detectEncoding(big)).toBe('utf-16be')
  })

  it('UTF-8 中文保持 UTF-8', () => {
    expect(detectEncoding(Buffer.from('第一章 科学边界\n正文', 'utf8'))).toBe('utf-8')
  })

  it('嗅探块在汉字中间截断时仍判定为 UTF-8', () => {
    const full = Buffer.from('第一章 科学边界\n正文内容测试', 'utf8')
    for (let cut = 1; cut <= 3; cut += 1) {
      const truncated = full.subarray(0, full.length - cut)
      if (truncated[truncated.length - 1] >= 0x80) {
        expect(detectEncoding(truncated)).toBe('utf-8')
      }
    }
  })

  it('真实 GBK 文件仍判定为 GBK', () => {
    const bytes = Buffer.from([0xb5, 0xda, 0xd2, 0xbb, 0xd5, 0xc2])
    expect(detectEncoding(bytes)).toBe('gbk')
  })

  it('UTF-8 行扫描记录全局字节偏移并处理 CRLF', () => {
    const scanner = new ByteLineScanner('utf-8')
    const body = Buffer.from('第一章\r\n正文第一行\r\n', 'utf8')
    const lines = scanner.push(body, true)
    expect(lines.map((item) => item.text)).toEqual(['第一章', '正文第一行'])
    expect(lines[0].startByte).toBe(0)
    expect(lines[1].startByte).toBe(Buffer.byteLength('第一章\r\n', 'utf8'))
  })

  it('UTF-16 LE 跨块扫描不拆坏码元', () => {
    const scanner = new ByteLineScanner('utf-16le')
    const body = Buffer.from('第一章\n第二行\n', 'utf16le')
    const cut = 5
    const first = scanner.push(body.subarray(0, cut))
    const second = scanner.push(body.subarray(cut), true)
    const lines = [...first, ...second]
    expect(lines.map((item) => item.text)).toEqual(['第一章', '第二行'])
    expect(lines[1].startByte).toBe(body.indexOf(0x0a) + 2)
  })

  it('末章解码跳过 BOM', () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('正文', 'utf8')])
    expect(decodeRange(bytes, 'utf-8', true)).toBe('正文')
  })
})

describe('超长章节切块（§14.11）', () => {
  it('单章超过上限时按行首偏移切成多段，标题保留续段标记', () => {
    const detection = singleChapter(3000, 0)
    const split = splitOversizeChapters(detection, [1000, 2000], 1000)
    expect(split.chapters.map((chapter) => [chapter.startByte, chapter.endByte])).toEqual([
      [0, 1000],
      [1000, 2000],
      [2000, 3000]
    ])
    expect(split.chapters.map((chapter) => chapter.title)).toEqual([
      '全文',
      '全文（续 2）',
      '全文（续 3）'
    ])
  })

  it('正常章节不受影响，切点落在章节外时忽略', () => {
    const detection = {
      ruleID: 'cn-chapter',
      chapters: [
        { title: '第一章', startByte: 0, endByte: 500 },
        { title: '第二章', startByte: 500, endByte: 2400 }
      ]
    }
    const split = splitOversizeChapters(detection, [300, 1000, 1800], 1000)
    expect(split.chapters.map((chapter) => chapter.title)).toEqual([
      '第一章',
      '第二章',
      '第二章（续 2）',
      '第二章（续 3）'
    ])
    expect(split.chapters[0]).toEqual({ title: '第一章', startByte: 0, endByte: 500 })
  })

  it('没有切点时保持单段，不产生空章节', () => {
    const split = splitOversizeChapters(singleChapter(5000, 0), [], 1000)
    expect(split.chapters).toHaveLength(1)
    expect(split.chapters[0].endByte).toBe(5000)
  })
})
