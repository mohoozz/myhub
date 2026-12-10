import { describe, expect, it } from 'vitest'
import { withHardTimeout } from '@main/utils/async'
import { ConcurrencyLimiter } from '@main/utils/limiter'

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('ConcurrencyLimiter', () => {
  it('并发不超过池容量', async () => {
    const pool = new ConcurrencyLimiter(2, 'test')
    let active = 0
    let peak = 0
    const tasks = Array.from({ length: 8 }, (_, index) =>
      pool.run(async () => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 5))
        active -= 1
        return index
      })
    )
    const results = await Promise.all(tasks)
    expect(peak).toBe(2)
    expect(results).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(pool.stats()).toEqual({ active: 0, pending: 0, max: 2 })
  })

  it('任务抛错也归还许可（异常安全）', async () => {
    const pool = new ConcurrencyLimiter(1, 'test')
    await expect(
      pool.run(async () => {
        throw new Error('boom')
      })
    ).rejects.toThrow('boom')
    expect(pool.stats().active).toBe(0)
    await expect(pool.run(async () => 'next')).resolves.toBe('next')
  })

  it('排队长度可观测', async () => {
    const pool = new ConcurrencyLimiter(1, 'test')
    const gate = deferred<void>()
    const first = pool.run(async () => {
      await gate.promise
    })
    const second = pool.run(async () => 'second')
    await Promise.resolve()
    expect(pool.stats()).toMatchObject({ active: 1, pending: 1 })
    gate.resolve()
    await Promise.all([first, second])
    expect(pool.stats()).toMatchObject({ active: 0, pending: 0 })
  })
})

describe('withHardTimeout', () => {
  it('按时返回 timedOut，且不等待挂死任务收尾', async () => {
    const startedAt = Date.now()
    let cleaned = false
    const hung = new Promise<string>(() => {
      // 永不决议：模拟挂在不可取消系统调用上的抽帧任务
    })
    const outcome = await withHardTimeout(hung, 20, () => {
      cleaned = true
    })
    expect(outcome.timedOut).toBe(true)
    expect(cleaned).toBe(true)
    expect(Date.now() - startedAt).toBeLessThan(300)
  })

  it('正常任务原样返回', async () => {
    await expect(withHardTimeout(Promise.resolve(42), 1000)).resolves.toEqual({
      timedOut: false,
      value: 42
    })
  })

  it('超时返回后池可继续调度，不被挂死任务拖住', async () => {
    const pool = new ConcurrencyLimiter(1, 'cover')
    const hung = pool.run(() => withHardTimeout(new Promise<void>(() => {}), 20))
    await hung
    await expect(pool.run(async () => 'ok')).resolves.toBe('ok')
  })

  it('落败任务的迟到 rejection 不产生 unhandled', async () => {
    const late = new Promise<string>((_resolve, reject) => {
      setTimeout(() => reject(new Error('late')), 30)
    })
    const outcome = await withHardTimeout(late, 5)
    expect(outcome.timedOut).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 60))
  })
})
