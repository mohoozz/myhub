import { StorageError } from './errors'
import { iterateWithStall } from '../utils/async'

/** 一次 Range 请求的结果：已定位到 offset 的流 + 文件总字节（已知时） */
export interface RangeStream {
  stream: AsyncIterable<unknown>
  total?: number
  /** 停滞超时 / 取消时释放底层句柄（destroy 响应或读流） */
  destroy?: () => void
}

export interface ResumableReadOptions {
  /** 起始字节（含） */
  start?: number
  /** 结束字节（含），省略表示到 EOF */
  end?: number
  signal?: AbortSignal
  onProgress?: (received: number, total?: number) => void
  stallTimeoutMs: number
  /** 连续无进展的最大尝试次数（有进展即重置） */
  maxAttempts?: number
  /** 该错误是否允许换址重试（仅连接类错误） */
  canRetry: (error: unknown) => boolean
  /** 每次重试前回调（清路由锁、记录日志） */
  onRetry?: (error: unknown, attempt: number) => void | Promise<void>
  /** 按绝对偏移打开 Range 流 */
  open: (offset: number, signal: AbortSignal) => Promise<RangeStream>
}

/**
 * 断点续传读取状态机（§4.2 / PC-708）：
 * 已产出的字节不回退，失败后从当前偏移继续；只有连接类错误且冷却期已过才重试。
 * 有进展即重置尝试计数，连续无进展达到上限才放弃，避免挂死。
 */
export async function* readRangeWithResume(
  options: ResumableReadOptions
): AsyncGenerator<Uint8Array> {
  const start = Math.max(0, Math.floor(options.start ?? 0))
  const end = options.end === undefined ? undefined : Math.floor(options.end)
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3)
  const idleSignal = new AbortController().signal
  const signal = options.signal ?? idleSignal

  if (end !== undefined && end < start) return

  let offset = start
  let total: number | undefined
  let attempts = 0

  while (true) {
    if (signal.aborted) throw new StorageError('Cancelled', '操作已取消')
    if (end !== undefined && offset > end) return

    try {
      const opened = await options.open(offset, signal)
      if (opened.total !== undefined && Number.isFinite(opened.total)) total = opened.total

      for await (const bytes of iterateWithStall(opened.stream, {
        stallTimeoutMs: options.stallTimeoutMs,
        ...(opened.destroy ? { destroy: opened.destroy } : {})
      })) {
        if (signal.aborted) throw new StorageError('Cancelled', '操作已取消')

        let slice = bytes
        if (end !== undefined) {
          const remaining = end - offset + 1
          if (remaining <= 0) return
          if (slice.byteLength > remaining) slice = slice.subarray(0, remaining)
        }

        offset += slice.byteLength
        attempts = 0
        options.onProgress?.(offset - start, total)
        yield slice
        if (end !== undefined && offset > end) return
      }
      return
    } catch (error) {
      if (signal.aborted) throw new StorageError('Cancelled', '操作已取消')
      if (attempts + 1 >= maxAttempts || !options.canRetry(error)) throw error
      attempts += 1
      await options.onRetry?.(error, attempts)
    }
  }
}
