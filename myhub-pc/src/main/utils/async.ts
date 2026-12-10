import type { StorageErrorShape } from '@shared/types'
import { StorageError, storageErrorShape } from '../storage/errors'

/** 限并发映射（目录列举 / 封面池等） */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const size = Math.max(1, Math.min(limit, items.length || 1))

  await Promise.all(
    Array.from({ length: size }, async () => {
      while (true) {
        const index = cursor
        cursor += 1
        if (index >= items.length) return
        results[index] = await worker(items[index] as T, index)
      }
    })
  )
  return results
}

export type HardTimeoutOutcome<T> = { timedOut: false; value: T } | { timedOut: true }

/**
 * 非结构化硬超时（§4.7 PC-709）：先到者胜出，超时立即返回，**不等待、不取消**挂死的子任务。
 *
 * 与结构化并发（`await Promise.allSettled` / `AbortSignal` 收尾）不同，
 * 底层若卡在不可中断的系统调用（网络读 / 原生解码 / SMB），这里仍能按时返回；
 * 调用方必须在 `finally` 里自行归还许可，超时任务完成后不得再占用池容量。
 * 落败任务由 Promise.race 订阅，迟到 rejection 不会变成 unhandled。
 */
export function withHardTimeout<T>(
  task: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void
): Promise<HardTimeoutOutcome<T>> {
  const ms = Math.max(1, Math.floor(timeoutMs))
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<HardTimeoutOutcome<T>>((resolve) => {
    timer = setTimeout(() => {
      try {
        onTimeout?.()
      } finally {
        resolve({ timedOut: true })
      }
    }, ms)
  })
  return Promise.race([
    task.then((value): HardTimeoutOutcome<T> => ({ timedOut: false, value })),
    timeout
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new StorageError('Cancelled', '操作已取消'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new StorageError('Cancelled', '操作已取消'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 把任意分块流重新切成固定大小（SMB 分块读取 256KB，§4.4）。
 * 末块可小于 chunkSize；空块丢弃。
 */
export async function* rechunk(
  source: AsyncIterable<Uint8Array> | AsyncIterable<unknown>,
  chunkSize: number
): AsyncGenerator<Uint8Array> {
  const size = Math.max(1, Math.floor(chunkSize))
  let pending: Uint8Array[] = []
  let pendingBytes = 0

  for await (const raw of source) {
    if (!(raw instanceof Uint8Array) || raw.byteLength === 0) continue
    pending.push(raw)
    pendingBytes += raw.byteLength
    if (pendingBytes < size) continue

    const merged = new Uint8Array(pendingBytes)
    let offset = 0
    for (const piece of pending) {
      merged.set(piece, offset)
      offset += piece.byteLength
    }
    pending = []
    pendingBytes = 0

    let cursor = 0
    while (merged.byteLength - cursor >= size) {
      yield merged.subarray(cursor, cursor + size)
      cursor += size
    }
    if (cursor < merged.byteLength) {
      const rest = merged.subarray(cursor)
      pending.push(rest)
      pendingBytes = rest.byteLength
    }
  }

  if (pendingBytes > 0) {
    const merged = new Uint8Array(pendingBytes)
    let offset = 0
    for (const piece of pending) {
      merged.set(piece, offset)
      offset += piece.byteLength
    }
    yield merged
  }
}

/** 瞬时错误退避间隔：占用/锁冲突重试 2 次（PC-106） */
export const TRANSIENT_RETRY_DELAYS: readonly number[] = [600, 1200]

function isTransient(shape: StorageErrorShape): boolean {
  if (!shape.retryable) return false
  // WebDAV 4xx 多为业务失败（409 冲突 / 403 权限），只有 423 Locked 值得重试
  if (shape.code === 'Http' && typeof shape.status === 'number') {
    return shape.status >= 500 || shape.status === 423
  }
  return shape.code === 'Busy' || shape.code === 'Offline' || shape.code === 'Http'
}

/**
 * 占用/瞬时错误退避重试（0.6s / 1.2s）。
 * 业务错误与取消立即抛出，不做无意义等待。
 */
export async function withTransientRetry<T>(
  run: () => Promise<T>,
  delays: readonly number[] = TRANSIENT_RETRY_DELAYS,
  onRetry?: (shape: StorageErrorShape, attempt: number, waitMs: number) => void
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      const shape = storageErrorShape(error)
      const waitMs = delays[attempt]
      if (shape.code === 'Cancelled' || waitMs === undefined || !isTransient(shape)) throw error
      onRetry?.(shape, attempt + 1, waitMs)
      await delay(waitMs)
    }
  }
}

export interface StallOptions {
  stallTimeoutMs: number
  onChunk?: (bytes: number) => void
  /** 超时时用于释放底层句柄（destroy 读流 / 关闭响应） */
  destroy?: () => void
}

/**
 * 增量流式读取 + 停滞看门狗：收到数据即重置计时（§PC-203 弱网优化）。
 * 超时立刻抛错并释放句柄，不等上层主动 abort。
 */
export async function* iterateWithStall(
  source: AsyncIterable<unknown>,
  options: StallOptions
): AsyncGenerator<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]()
  const stallMs = Math.max(1000, options.stallTimeoutMs)

  try {
    while (true) {
      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new StorageError('Offline', `读取停滞超过 ${Math.round(stallMs / 1000)}s`))
        }, stallMs)
      })

      let result: IteratorResult<unknown>
      try {
        result = await Promise.race([iterator.next(), timeout])
      } catch (error) {
        options.destroy?.()
        throw error
      } finally {
        if (timer) clearTimeout(timer)
      }

      if (result.done) return
      const chunk = result.value
      const bytes =
        chunk instanceof Uint8Array
          ? chunk
          : typeof chunk === 'string'
            ? new TextEncoder().encode(chunk)
            : new Uint8Array(0)
      if (bytes.byteLength === 0) continue
      options.onChunk?.(bytes.byteLength)
      yield bytes
    }
  } finally {
    const maybeReturn = iterator.return
    if (typeof maybeReturn === 'function') {
      try {
        await maybeReturn.call(iterator)
      } catch {
        // 迭代器收尾失败可忽略
      }
    }
  }
}
