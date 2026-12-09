import { delay } from '../utils/async'
import { StorageError } from './errors'

export interface RouteCandidate<K extends string = string> {
  base: string
  kind: K
}

export interface RaceWinner<T, K extends string> {
  value: T
  candidate: RouteCandidate<K>
}

/**
 * Happy Eyeballs 选路（PC-708）：第一个候选立即发起，其余按 delayMs 依次错开，
 * 先成功者胜出并锁定；全部失败时抛首个错误（无错误时抛 Offline）。
 * 与传输解耦，便于单测竞速策略。
 */
export async function raceRoutes<T, K extends string>(
  candidates: readonly RouteCandidate<K>[],
  delayMs: number,
  run: (candidate: RouteCandidate<K>) => Promise<T>,
  signal?: AbortSignal
): Promise<RaceWinner<T, K>> {
  if (candidates.length === 0) {
    throw new StorageError('InvalidConfig', '没有可用的服务器地址')
  }

  const controller = new AbortController()
  const composed = composeSignals([signal, controller.signal])
  const attempts = candidates.map((candidate, index) =>
    delay(index * Math.max(0, delayMs), composed).then(async () => {
      const value = await run(candidate)
      return { value, candidate }
    })
  )

  try {
    return await Promise.any(attempts)
  } catch (error) {
    const aggregate = error as AggregateError
    const first = aggregate?.errors?.[0]
    if (first instanceof Error) throw first
    throw new StorageError('Offline', '所有地址均不可达')
  } finally {
    controller.abort()
  }
}

/** 合并多个取消信号（Electron 的 Node 版本可能没有 AbortSignal.any） */
export function composeSignals(signals: Array<AbortSignal | undefined>): AbortSignal {
  const list = signals.filter((signal): signal is AbortSignal => Boolean(signal))
  if (list.length === 0) return new AbortController().signal
  if (list.length === 1) return list[0] as AbortSignal
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list)

  const controller = new AbortController()
  for (const signal of list) {
    if (signal.aborted) {
      controller.abort()
      break
    }
    signal.addEventListener('abort', () => controller.abort(), { once: true })
  }
  return controller.signal
}
