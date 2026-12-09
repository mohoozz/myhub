import { describe, expect, it } from 'vitest'
import { composeSignals, raceRoutes, type RouteCandidate } from '@main/storage/routing'
import { StorageError } from '@main/storage/errors'

const CANDIDATES: Array<RouteCandidate<'internal' | 'external'>> = [
  { base: 'http://192.168.1.10/dav/', kind: 'internal' },
  { base: 'https://nas.example.com/dav/', kind: 'external' }
]

describe('raceRoutes', () => {
  it('内网先成功则锁定内网', async () => {
    const calls: string[] = []
    const winner = await raceRoutes(CANDIDATES, 20, async (candidate) => {
      calls.push(candidate.kind)
      if (candidate.kind === 'internal') return 'internal-ok'
      return 'external-ok'
    })

    expect(winner.candidate.kind).toBe('internal')
    expect(winner.value).toBe('internal-ok')
    expect(calls).toEqual(['internal'])
  })

  it('内网失败后外网兜底成功', async () => {
    const winner = await raceRoutes(CANDIDATES, 20, async (candidate) => {
      if (candidate.kind === 'internal') throw new StorageError('Offline', '连接被拒绝')
      return 'external-ok'
    })

    expect(winner.candidate.kind).toBe('external')
  })

  it('全部失败时抛首个错误', async () => {
    await expect(
      raceRoutes(CANDIDATES, 10, async (candidate) => {
        throw new StorageError('Offline', `${candidate.kind} down`)
      })
    ).rejects.toMatchObject({ code: 'Offline', message: 'internal down' })
  })

  it('候选为空直接报配置错误', async () => {
    await expect(raceRoutes([], 10, async () => 'x')).rejects.toMatchObject({
      code: 'InvalidConfig'
    })
  })

  it('取消信号中断竞速', async () => {
    const controller = new AbortController()
    const pending = raceRoutes(
      CANDIDATES,
      5000,
      () =>
        new Promise<string>((_resolve, reject) => {
          controller.signal.addEventListener(
            'abort',
            () => reject(new StorageError('Cancelled', '操作已取消')),
            { once: true }
          )
        }),
      controller.signal
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'Cancelled' })
  })
})

describe('composeSignals', () => {
  it('任一信号取消即整体取消', () => {
    const first = new AbortController()
    const second = new AbortController()
    const merged = composeSignals([first.signal, second.signal])
    second.abort()
    expect(merged.aborted).toBe(true)
  })

  it('无信号时返回未取消信号', () => {
    expect(composeSignals([]).aborted).toBe(false)
  })
})
