import { describe, expect, it } from 'vitest'
import {
  delay,
  iterateWithStall,
  mapWithConcurrency,
  rechunk,
  withTransientRetry
} from '@main/utils/async'
import { StorageError } from '@main/storage/errors'

describe('mapWithConcurrency', () => {
  it('限制并发数且保持顺序', async () => {
    let active = 0
    let peak = 0
    const result = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (item) => {
      active += 1
      peak = Math.max(peak, active)
      await delay(1)
      active -= 1
      return item * 2
    })
    expect(result).toEqual([2, 4, 6, 8, 10])
    expect(peak).toBeLessThanOrEqual(2)
  })

  it('空数组直接返回', async () => {
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([])
  })
})

describe('delay', () => {
  it('已中止的 signal 立即失败', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(delay(10, controller.signal)).rejects.toBeInstanceOf(StorageError)
  })

  it('正常等待后完成', async () => {
    await expect(delay(1)).resolves.toBeUndefined()
  })
})

describe('rechunk', () => {
  async function* pieces(): AsyncGenerator<Uint8Array> {
    yield new Uint8Array([1])
    yield new Uint8Array([2, 3])
    yield new Uint8Array([4, 5, 6])
    yield new Uint8Array([7])
  }

  it('按固定大小重新切块，末块可不足', async () => {
    const sizes: number[] = []
    const values: number[] = []
    for await (const chunk of rechunk(pieces(), 3)) {
      sizes.push(chunk.byteLength)
      values.push(...chunk)
    }
    expect(sizes).toEqual([3, 3, 1])
    expect(values).toEqual([1, 2, 3, 4, 5, 6, 7])
  })

  it('丢弃空块', async () => {
    async function* withEmpty(): AsyncGenerator<Uint8Array> {
      yield new Uint8Array(0)
      yield new Uint8Array([9])
      yield new Uint8Array(0)
    }
    const collected: number[] = []
    for await (const chunk of rechunk(withEmpty(), 4)) collected.push(...chunk)
    expect(collected).toEqual([9])
  })
})

describe('iterateWithStall', () => {
  async function* chunks(): AsyncGenerator<Uint8Array> {
    yield new Uint8Array([1, 2])
    yield new Uint8Array([3])
  }

  it('逐块产出并回调字节数', async () => {
    const sizes: number[] = []
    const received: number[] = []
    for await (const chunk of iterateWithStall(chunks(), {
      stallTimeoutMs: 1000,
      onChunk: (bytes) => sizes.push(bytes)
    })) {
      received.push(chunk.byteLength)
    }
    expect(received).toEqual([2, 1])
    expect(sizes).toEqual([2, 1])
  })

  it('停滞超时抛 Offline 并释放句柄', async () => {
    let destroyed = false
    async function* slow(): AsyncGenerator<Uint8Array> {
      await new Promise<void>((resolve) => setTimeout(resolve, 3000))
      yield new Uint8Array([1])
    }
    const iterator = iterateWithStall(slow(), {
      stallTimeoutMs: 1000,
      destroy: () => {
        destroyed = true
      }
    })
    await expect(iterator.next()).rejects.toMatchObject({ code: 'Offline' })
    expect(destroyed).toBe(true)
  }, 10_000)
})

describe('withTransientRetry', () => {
  it('占用错误按 0.6s / 1.2s 退避重试后成功', async () => {
    let attempts = 0
    const waits: number[] = []
    const result = await withTransientRetry(
      async () => {
        attempts += 1
        if (attempts < 3) throw new StorageError('Busy', `占用 ${attempts}`)
        return 'ok'
      },
      [1, 1],
      (_shape, _attempt, waitMs) => waits.push(waitMs)
    )
    expect(result).toBe('ok')
    expect(attempts).toBe(3)
    expect(waits).toEqual([1, 1])
  })

  it('重试两次仍失败则抛出最后一次错误', async () => {
    let attempts = 0
    await expect(
      withTransientRetry(async () => {
        attempts += 1
        throw new StorageError('Busy', '始终占用')
      }, [1, 1])
    ).rejects.toMatchObject({ code: 'Busy', message: '始终占用' })
    expect(attempts).toBe(3)
  })

  it('业务错误与取消立即抛出，不等待重试', async () => {
    let attempts = 0
    await expect(
      withTransientRetry(async () => {
        attempts += 1
        throw new StorageError('NotFound', '不存在')
      }, [1, 1])
    ).rejects.toMatchObject({ code: 'NotFound' })
    expect(attempts).toBe(1)

    await expect(
      withTransientRetry(async () => {
        attempts += 1
        throw new StorageError('Cancelled', '已取消')
      }, [1, 1])
    ).rejects.toMatchObject({ code: 'Cancelled' })
    expect(attempts).toBe(2)
  })

  it('WebDAV 4xx 不重试，423/5xx 重试', async () => {
    let attempts = 0
    await expect(
      withTransientRetry(async () => {
        attempts += 1
        throw new StorageError('Http', '冲突', { status: 409 })
      }, [1, 1])
    ).rejects.toMatchObject({ code: 'Http' })
    expect(attempts).toBe(1)

    attempts = 0
    await expect(
      withTransientRetry(async () => {
        attempts += 1
        throw new StorageError('Http', '已锁定', { status: 423 })
      }, [1, 1])
    ).rejects.toMatchObject({ code: 'Http' })
    expect(attempts).toBe(3)
  })
})
