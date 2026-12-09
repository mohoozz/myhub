import { describe, expect, it } from 'vitest'
import { readRangeWithResume, type RangeStream } from '@main/storage/read-range'
import { StorageError } from '@main/storage/errors'

const encoder = new TextEncoder()

async function collect(iterable: AsyncIterable<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const chunk of iterable) chunks.push(chunk)
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
}

function streamOf(...parts: Array<string | Error>): RangeStream['stream'] {
  return (async function* () {
    for (const part of parts) {
      if (part instanceof Error) throw part
      yield encoder.encode(part)
    }
  })()
}

describe('readRangeWithResume', () => {
  it('中途断流后从已收字节继续，不重复不丢失', async () => {
    const opens: number[] = []
    const progress: Array<[number, number | undefined]> = []
    const payload = 'ABCDEFGHIJ'

    const result = await collect(
      readRangeWithResume({
        stallTimeoutMs: 1000,
        canRetry: () => true,
        onProgress: (received, total) => progress.push([received, total]),
        open: async (offset) => {
          opens.push(offset)
          if (opens.length === 1) {
            return { stream: streamOf('ABCD', new StorageError('Offline', '断网')), total: 10 }
          }
          return { stream: streamOf(payload.slice(offset)), total: 10 }
        }
      })
    )

    expect(result).toBe(payload)
    expect(opens).toEqual([0, 4])
    expect(progress.at(-1)).toEqual([10, 10])
  })

  it('有进展即重置重试计数，可多次续传长文件', async () => {
    let opens = 0
    const text = 'abcdef'
    const result = await collect(
      readRangeWithResume({
        stallTimeoutMs: 1000,
        canRetry: () => true,
        open: async (offset) => {
          opens += 1
          if (offset < text.length) {
            return {
              stream: streamOf(text.slice(offset, offset + 2), new StorageError('Offline', '抖动')),
              total: text.length
            }
          }
          return { stream: streamOf(text.slice(offset)), total: text.length }
        }
      })
    )

    expect(result).toBe(text)
    expect(opens).toBe(4)
  })

  it('连续无进展达到上限后放弃', async () => {
    let opens = 0
    const iterate = collect(
      readRangeWithResume({
        stallTimeoutMs: 1000,
        maxAttempts: 3,
        canRetry: () => true,
        open: async () => {
          opens += 1
          throw new StorageError('Offline', '不可达')
        }
      })
    )

    await expect(iterate).rejects.toMatchObject({ code: 'Offline' })
    expect(opens).toBe(3)
  })

  it('业务错误不重试（鉴权 / 不存在）', async () => {
    let opens = 0
    const iterate = collect(
      readRangeWithResume({
        stallTimeoutMs: 1000,
        canRetry: (error) => (error as StorageError).code === 'Offline',
        open: async () => {
          opens += 1
          throw new StorageError('NotFound', '不存在')
        }
      })
    )

    await expect(iterate).rejects.toMatchObject({ code: 'NotFound' })
    expect(opens).toBe(1)
  })

  it('end 为含端点，按区间截断', async () => {
    const result = await collect(
      readRangeWithResume({
        start: 2,
        end: 5,
        stallTimeoutMs: 1000,
        canRetry: () => true,
        open: async (offset) => ({
          stream: streamOf('abcdefghij'.slice(offset)),
          total: 10
        })
      })
    )
    expect(result).toBe('cdef')
  })

  it('取消后立即停止且不重试', async () => {
    const controller = new AbortController()
    controller.abort()
    let opens = 0

    const iterate = collect(
      readRangeWithResume({
        signal: controller.signal,
        stallTimeoutMs: 1000,
        canRetry: () => true,
        open: async () => {
          opens += 1
          return { stream: streamOf('x') }
        }
      })
    )

    await expect(iterate).rejects.toMatchObject({ code: 'Cancelled' })
    expect(opens).toBe(0)
  })
})
