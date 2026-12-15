/**
 * CachedRangeReader（§4.2 / PC-203）：
 * - 1MB 分片装配，命中磁盘缓存直接返回；
 * - 同一分片的并发请求去重（in-flight）；
 * - 前向预取（并发 4），不与关键读取抢带宽；
 * - 取消时置位并中断后续排队请求。
 */
import type { StorageAdapter } from '../storage/types'
import { PREFETCH_CONCURRENCY } from '@shared/constants'
import { StorageError } from '../storage/errors'
import { SegmentCache, cacheKeyOf } from './segment-cache'

export interface CachedRangeReaderOptions {
  adapter: StorageAdapter
  /** 连接标识；与路径、指纹一起散列成缓存目录名 */
  connId: string
  path: string
  /** 文件总字节；<=0 表示未知 */
  size: number
  fingerprint: string
  cache: SegmentCache
  segmentSize?: number
  prefetchConcurrency?: number
  prefetchCount?: number
  signal?: AbortSignal
  onError?: (error: unknown) => void
}

export interface SegmentWindow {
  start: number
  end: number
}

export function clampRange(start: number, end: number, size: number): SegmentWindow {
  const max = Math.max(0, size - 1)
  const safeStart = Math.max(0, Math.min(Math.floor(start), max))
  const safeEnd = Math.max(safeStart, Math.min(Math.floor(end), max))
  return { start: safeStart, end: safeEnd }
}

export function segmentIndexOf(offset: number, segmentSize: number): number {
  return Math.floor(offset / Math.max(1, segmentSize))
}

export function segmentWindow(index: number, segmentSize: number, size: number): SegmentWindow {
  const start = index * segmentSize
  const end = Math.min(size - 1, start + segmentSize - 1)
  return { start, end }
}

export class CachedRangeReader {
  private readonly adapter: StorageAdapter
  private readonly connId: string
  /** 会话起始路径：仅用于缓存键，移动/重命名后保持不变以复用已缓存分片 */
  private readonly path: string
  /** 当前文件位置：移动/重命名后由 setPath 更新，实际读取走这里 */
  private sourcePath: string
  private readonly size: number
  private readonly fingerprint: string
  private readonly cache: SegmentCache
  private readonly segmentSize: number
  private readonly prefetchConcurrency: number
  private prefetchCount: number
  private readonly controller = new AbortController()
  private readonly inFlight = new Map<number, Promise<Buffer>>()
  private readonly scheduled = new Set<number>()
  private activePrefetch = 0
  private readonly queue: number[] = []
  private cancelled = false
  private readonly onError?: (error: unknown) => void

  constructor(options: CachedRangeReaderOptions) {
    this.adapter = options.adapter
    this.connId = options.connId
    this.path = options.path
    this.sourcePath = options.path
    this.size = Math.max(0, options.size)
    this.fingerprint = options.fingerprint
    this.cache = options.cache
    this.segmentSize = options.segmentSize ?? 1024 * 1024
    this.prefetchConcurrency = Math.max(1, options.prefetchConcurrency ?? PREFETCH_CONCURRENCY)
    this.prefetchCount = Math.max(0, options.prefetchCount ?? 8)
    this.onError = options.onError
    if (options.signal) {
      if (options.signal.aborted) this.cancel()
      else options.signal.addEventListener('abort', () => this.cancel(), { once: true })
    }
  }

  /**
   * 缓存键必须是可做目录名的短串：虚拟路径可能含 `| : * ?` 等 Windows 非法字符，
   * 直接拼进 `<cache>/mediaSegments/<key>` 会让 mkdir 直接失败（ENOENT）并连带 5XX。
   */
  get cacheKey(): string {
    return cacheKeyOf(this.connId, this.path, this.fingerprint)
  }

  /** 文件移动/重命名后同步字节源路径（缓存键沿用原路径，不丢已缓存分片） */
  setPath(path: string): void {
    this.sourcePath = path
  }

  cancel(): void {
    if (this.cancelled) return
    this.cancelled = true
    this.queue.length = 0
    this.controller.abort()
  }

  get isCancelled(): boolean {
    return this.cancelled
  }

  /**
   * 运行期调整前向预读分片数（按 `player.preloadSeconds` × 码率换算）。
   * 0 表示关闭预取；调小时丢弃尚未开始排队的任务，不影响在飞分片。
   */
  setPrefetchCount(count: number): void {
    const next = Math.max(0, Math.min(64, Math.floor(count)))
    if (next === this.prefetchCount) return
    this.prefetchCount = next
    if (next === 0) {
      this.queue.length = 0
      this.scheduled.clear()
    }
  }

  private assertActive(): void {
    if (this.cancelled) throw new StorageError('Cancelled', '播放会话已取消')
  }

  private async fetchSegment(index: number): Promise<Buffer> {
    const shared = this.inFlight.get(index)
    if (shared) return shared

    const task = (async () => {
      this.assertActive()
      const { start, end } = segmentWindow(index, this.segmentSize, this.size)
      if (end < start) return Buffer.alloc(0)
      const pieces: Buffer[] = []
      let received = 0
      for await (const chunk of this.adapter.readRange(this.sourcePath, {
        start,
        end,
        signal: this.controller.signal,
        stallTimeoutMs: 15_000,
        purpose: 'media'
      })) {
        this.assertActive()
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        pieces.push(buffer)
        received += buffer.byteLength
        if (received >= end - start + 1) break
      }
      const bytes = Buffer.concat(pieces, received)
      if (bytes.byteLength > 0) {
        await this.cache.put(this.cacheKey, index, bytes)
      }
      return bytes
    })()

    this.inFlight.set(index, task)
    try {
      return await task
    } finally {
      this.inFlight.delete(index)
    }
  }

  private async segment(index: number): Promise<Buffer> {
    this.assertActive()
    const cached = await this.cache.get(this.cacheKey, index)
    if (cached) return cached
    return this.fetchSegment(index)
  }

  private enqueuePrefetch(fromIndex: number): void {
    if (this.prefetchCount === 0 || this.cancelled) return
    for (let i = 0; i < this.prefetchCount; i += 1) {
      const index = fromIndex + i
      if (index < 0 || index >= this.segmentCount()) break
      if (this.scheduled.has(index)) continue
      this.scheduled.add(index)
      this.queue.push(index)
    }
    this.drainPrefetch()
  }

  private drainPrefetch(): void {
    while (this.activePrefetch < this.prefetchConcurrency && this.queue.length > 0) {
      const index = this.queue.shift() as number
      this.activePrefetch += 1
      void this.segment(index)
        .catch((error) => {
          if (!this.cancelled) this.onError?.(error)
        })
        .finally(() => {
          this.activePrefetch -= 1
          this.scheduled.delete(index)
          this.drainPrefetch()
        })
    }
  }

  private segmentCount(): number {
    if (this.size <= 0) return 0
    return Math.ceil(this.size / this.segmentSize)
  }

  /**
   * 起播点铺路：从 `byteOffset` 对应分片（再回退一个分片）开始前向预取。
   * 解码器 seek 常落到上一分片尾部（帧边界回溯），回退一片可省一次网络等待。
   */
  warmup(byteOffset: number): void {
    const index = segmentIndexOf(byteOffset, this.segmentSize)
    this.enqueuePrefetch(Math.max(0, index - 1))
  }

  /**
   * 按字节区间流式产出。end 含端点；超出 EOF 自动截断。
   * 分片命中缓存时不发网络请求。
   */
  async *read(start: number, end: number): AsyncGenerator<Uint8Array> {
    this.assertActive()
    if (this.size <= 0) {
      // 大小未知：退化为直读，不落分片缓存
      for await (const chunk of this.adapter.readRange(this.sourcePath, {
        start: Math.max(0, start),
        ...(end >= 0 ? { end } : {}),
        signal: this.controller.signal,
        stallTimeoutMs: 15_000,
        purpose: 'media'
      })) {
        this.assertActive()
        yield chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
      }
      return
    }

    const range = clampRange(start, end, this.size)
    const first = segmentIndexOf(range.start, this.segmentSize)
    const last = segmentIndexOf(range.end, this.segmentSize)

    for (let index = first; index <= last; index += 1) {
      const bytes = await this.segment(index)
      const windowStart = index * this.segmentSize
      const from = Math.max(0, range.start - windowStart)
      const to = Math.min(bytes.byteLength, range.end - windowStart + 1)
      if (to > from) yield bytes.subarray(from, to)
      this.enqueuePrefetch(index + 1)
    }
  }
}
