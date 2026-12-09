import { describe, expect, it } from 'vitest'
import {
  formatStderrSnapshot,
  STDERR_TAIL_LINES,
  StderrRingBuffer
} from '@main/utils/stderr-buffer'

describe('StderrRingBuffer', () => {
  it('只保留尾部 N 行', () => {
    const buffer = new StderrRingBuffer(3)
    buffer.push('a\nb\nc\nd\ne\n')
    expect(buffer.snapshot()).toEqual(['c', 'd', 'e'])
    expect(buffer.size).toBe(3)
  })

  it('默认容量为 200 行', () => {
    const buffer = new StderrRingBuffer()
    for (let index = 0; index < STDERR_TAIL_LINES + 20; index += 1) buffer.push(`line-${index}\n`)
    expect(buffer.size).toBe(STDERR_TAIL_LINES)
    expect(buffer.snapshot(1)).toEqual([`line-${STDERR_TAIL_LINES + 19}`])
  })

  it('兼容 CRLF、单独 CR 与跨分片半行', () => {
    const buffer = new StderrRingBuffer()
    buffer.push('first\r\nsec')
    buffer.push('ond\rprogress 10%')
    expect(buffer.snapshot()).toEqual(['first', 'second', 'progress 10%'])
    buffer.push('\rtail')
    expect(buffer.snapshot()).toEqual(['first', 'second', 'progress 10%', 'tail'])
  })

  it('可在快照中排除未换行的尾部片段', () => {
    const buffer = new StderrRingBuffer()
    buffer.push('done\npartial')
    expect(buffer.snapshot(10, false)).toEqual(['done'])
    expect(buffer.snapshot(10, true)).toEqual(['done', 'partial'])
  })

  it('清理后不残留内容', () => {
    const buffer = new StderrRingBuffer()
    buffer.push('a\nb\n')
    buffer.clear()
    expect(buffer.snapshot()).toEqual([])
    expect(buffer.size).toBe(0)
  })

  it('拒绝非法容量', () => {
    expect(() => new StderrRingBuffer(0)).toThrow()
    expect(() => new StderrRingBuffer(1.5)).toThrow()
  })

  it('生成带原因的失败快照', () => {
    const buffer = new StderrRingBuffer()
    buffer.push('frame=1\nframe=2\n')
    expect(formatStderrSnapshot(buffer, 'exit 1')).toBe(
      ['--- stderr 尾部 2 行（exit 1）---', 'frame=1', 'frame=2'].join('\n')
    )
  })
})
