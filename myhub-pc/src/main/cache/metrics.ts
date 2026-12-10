/**
 * 缓存命中率埋点（PC-605）。
 *
 * 各缓存模块只记录「命中 / 未命中」两个计数，诊断页按分区换算命中率。
 * 计数为进程内累计，重启归零；缓存用量本身落盘，不受影响。
 */
import type { CachePartitionId } from '@shared/ipc'

export interface CacheCounter {
  hits: number
  misses: number
}

const counters = new Map<CachePartitionId, CacheCounter>()

function counterOf(id: CachePartitionId): CacheCounter {
  let counter = counters.get(id)
  if (!counter) {
    counter = { hits: 0, misses: 0 }
    counters.set(id, counter)
  }
  return counter
}

/** 记录一次缓存查询结果 */
export function recordCacheHit(id: CachePartitionId, hit: boolean): void {
  const counter = counterOf(id)
  if (hit) counter.hits += 1
  else counter.misses += 1
}

export function cacheCounter(id: CachePartitionId): CacheCounter {
  const counter = counters.get(id)
  return counter ? { ...counter } : { hits: 0, misses: 0 }
}

export function resetCacheMetrics(): void {
  counters.clear()
}
