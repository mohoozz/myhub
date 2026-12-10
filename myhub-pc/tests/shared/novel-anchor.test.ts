import { describe, expect, it } from 'vitest'
import { blockAtOffset, clampCodePointOffset, textStreamOf } from '@shared/novel'
import type { NovelBlock } from '@shared/novel'

const BLOCKS: NovelBlock[] = [
  { type: 'heading', text: '第一章 起点' },
  { type: 'paragraph', text: '这是第一段。' },
  { type: 'image', src: 'img/1.png' },
  { type: 'paragraph', text: 'Emoji 也要安全😀。' },
  { type: 'paragraph', text: '' }
]

describe('textStreamOf', () => {
  it('跳过插图、空段占位、块间 1 字符分隔', () => {
    const stream = textStreamOf(BLOCKS)
    expect(stream.blocks.map((block) => block.blockIndex)).toEqual([0, 1, 3, 4])
    const heading = stream.blocks[0]
    const firstParagraph = stream.blocks[1]
    expect(heading.start).toBe(0)
    expect(firstParagraph.start).toBe(heading.text.length + 1)
    const last = stream.blocks[3]
    // 空段仍占一个块位：从「上一块末尾 + 1」开始
    expect(last.text).toBe('')
    expect(last.start).toBe(stream.blocks[2].start + stream.blocks[2].text.length + 1)
    expect(stream.total).toBe(stream.blocks[2].start + stream.blocks[2].text.length + 1)
  })

  it('无文本块时总长为 0', () => {
    const stream = textStreamOf([{ type: 'image', src: 'a.png' }])
    expect(stream.blocks).toEqual([])
    expect(stream.total).toBe(0)
  })
})

describe('blockAtOffset', () => {
  const stream = textStreamOf(BLOCKS)

  it('偏移 → 块 + 段内偏移', () => {
    const start = stream.blocks[1].start
    const located = blockAtOffset(stream, start + 3)
    expect(located?.paragraphIndex).toBe(1)
    expect(located?.block.blockIndex).toBe(1)
    expect(located?.local).toBe(3)
  })

  it('块分隔符归入前一块末尾', () => {
    const heading = stream.blocks[0]
    const separator = heading.start + heading.text.length
    const located = blockAtOffset(stream, separator)
    expect(located?.block.blockIndex).toBe(0)
    expect(located?.local).toBe(heading.text.length)
  })

  it('越界偏移吸附到首/尾', () => {
    expect(blockAtOffset(stream, -10)?.local).toBe(0)
    const tail = blockAtOffset(stream, 99999)
    expect(tail?.paragraphIndex).toBe(stream.blocks.length - 1)
    expect(tail?.local).toBe(0)
    expect(blockAtOffset(textStreamOf([]), 2)).toBeNull()
  })

  it('偏移 → 块 → 偏移 往返恒等（随机 2000 个偏移）', () => {
    let seed = 20261210
    const random = (): number => {
      seed = (seed * 1103515245 + 12345) % 0x80000000
      return seed / 0x80000000
    }
    for (let i = 0; i < 2000; i += 1) {
      const offset = Math.floor(random() * stream.total)
      const located = blockAtOffset(stream, offset)
      expect(located).not.toBeNull()
      expect((located?.block.start ?? 0) + (located?.local ?? 0)).toBe(offset)
    }
  })
})

describe('clampCodePointOffset', () => {
  it('代理对中间吸附到码点起点', () => {
    const text = 'A😀B'
    expect(clampCodePointOffset(text, 2)).toBe(1)
    expect(clampCodePointOffset(text, 3)).toBe(3)
    expect(clampCodePointOffset(text, 0)).toBe(0)
    expect(clampCodePointOffset(text, 99)).toBe(text.length)
    expect(clampCodePointOffset(text, -5)).toBe(0)
  })

  it('普通字符不移动', () => {
    expect(clampCodePointOffset('中文ab', 2)).toBe(2)
  })
})
