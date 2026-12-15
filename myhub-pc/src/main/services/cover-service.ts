import { createHash, randomUUID } from 'node:crypto'
import { existsSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Connection, CoverResult, StatResult } from '@shared/types'
import {
  COVER_CONCURRENCY,
  COVER_FAIL_COOLDOWN_MS,
  COVER_MAX_BYTES,
  COVER_TIMEOUT_MS,
  FRAME_TIMEOUT_MS
} from '@shared/constants'
import { getAppPaths } from '../app/paths'
import { cacheManager } from '../cache/cache-runtime'
import { recordCacheHit } from '../cache/metrics'
import { connections } from './connection-service'
import { segmentsOf } from '../storage/path'
import { StorageError } from '../storage/errors'
import type { StorageAdapter } from '../storage/types'
import { LoopbackProxy, type ProxyRangeReader, type ProxySession } from '../player/loopback-proxy'
import { withHardTimeout } from '../utils/async'
import { ConcurrencyLimiter } from '../utils/limiter'
import { logger } from '../utils/logger'

const execFileAsync = promisify(execFile)
const COVER_EXTS = ['jpg', 'png', 'webp'] as const

interface MemoryEntry {
  url: string
  at: number
}

/** 封面生成选项：`embeddedAudio` 只在播放页为音频按需抽取内嵌封面，浏览页不触发 */
export interface CoverOptions {
  embeddedAudio?: boolean
}

function hashOf(connId: string, path: string, size: number, modTime: number): string {
  return createHash('sha1').update(`${connId}|${path}|${size}|${modTime}`).digest('hex')
}

function imageExtOf(bytes: Buffer): 'jpg' | 'png' | 'webp' | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg'
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50) return 'png'
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF') return 'webp'
  return null
}

/** 从 MP4 的 `moov/udta/meta/ilst/covr` 直取内嵌封面（PC-102） */
function extractMp4Cover(buffer: Buffer): Buffer | null {
  const marker = buffer.indexOf('covr')
  if (marker < 4) return null
  const atomStart = marker - 4
  const size = buffer.readUInt32BE(atomStart)
  if (!Number.isFinite(size) || size <= 8 || atomStart + size > buffer.length) return null
  const body = buffer.subarray(atomStart + 8, atomStart + size)
  const dataIndex = body.indexOf('data')
  if (dataIndex < 4) return null
  // data atom：size(4) + 'data'(4) + type(4) + locale(4) + payload
  const payloadStart = dataIndex - 4 + 16
  if (payloadStart >= atomStart + size) return null
  const payload = buffer.subarray(payloadStart, atomStart + size)
  return imageExtOf(payload) ? payload : null
}

/** 读取 top-level atom 以定位 moov（mov 可能放在文件末尾） */
async function readMoov(
  connId: string,
  path: string,
  size: number,
  signal: AbortSignal
): Promise<Buffer | null> {
  const adapter = connections.factory.get(connections.require(connId))
  let offset = 0
  while (offset + 16 <= size) {
    if (signal.aborted) return null
    const header = await collect(
      adapter.readRange(path, { start: offset, end: offset + 15, purpose: 'cover', signal })
    )
    if (header.length < 8) return null
    const atomSize = header.readUInt32BE(0)
    const type = header.toString('ascii', 4, 8)
    const realSize = atomSize === 1 ? Number(header.readBigUInt64BE(8)) : atomSize
    if (!Number.isFinite(realSize) || realSize < 8) return null
    if (type === 'moov') {
      if (realSize > 32 * 1024 * 1024) return null
      const end = Math.min(size - 1, offset + realSize - 1)
      return collect(adapter.readRange(path, { start: offset, end, purpose: 'cover', signal }))
    }
    offset += realSize
  }
  return null
}

async function collect(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of source) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks)
}

function mediaContentType(ext: string): string {
  switch (ext) {
    case 'mkv':
      return 'video/x-matroska'
    case 'webm':
      return 'video/webm'
    case 'mp3':
      return 'audio/mpeg'
    case 'flac':
      return 'audio/flac'
    case 'm4a':
      return 'audio/mp4'
    case 'wav':
      return 'audio/wav'
    default:
      return 'video/mp4'
  }
}

/**
 * 封面回环代理的字节源：按 ffmpeg 发来的 Range 直读存储适配器（封面连接池），
 * 不落播放分片缓存也不做前向预取；连接关闭 / 任务取消时立即中止远端读流。
 */
class CoverRangeReader implements ProxyRangeReader {
  private readonly controller = new AbortController()

  constructor(
    private readonly adapter: StorageAdapter,
    private readonly path: string
  ) {}

  async *read(start: number, end: number, signal?: AbortSignal): AsyncIterable<Uint8Array> {
    const local = new AbortController()
    const abort = (): void => local.abort()
    if (this.controller.signal.aborted) abort()
    else this.controller.signal.addEventListener('abort', abort, { once: true })
    if (signal) {
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }
    try {
      for await (const chunk of this.adapter.readRange(this.path, {
        start,
        ...(end >= 0 ? { end } : {}),
        purpose: 'cover',
        signal: local.signal
      })) {
        if (local.signal.aborted) return
        yield chunk
      }
    } catch (error) {
      if (!local.signal.aborted) throw error
    } finally {
      this.controller.signal.removeEventListener('abort', abort)
      signal?.removeEventListener('abort', abort)
    }
  }

  cancel(): void {
    this.controller.abort()
  }
}

/**
 * 封面服务（PC-102）：内存 + 磁盘双缓存、in-flight 去重、并发 6、
 * 失败 30s 冷却；封面加载失败绝不影响点击进入。
 *
 * 资源池异常安全（PC-709）：许可在 `finally` 归还；整体生成 30s 硬超时，
 * 单次 ffmpeg 抽帧 12s；超时采用非结构化竞速——立即释放许可，挂死任务不再拖住队列。
 */
class CoverService {
  private readonly memory = new Map<string, MemoryEntry>()
  private readonly failed = new Map<string, number>()
  private readonly inflight = new Map<string, Promise<CoverResult | null>>()
  private readonly pool = new ConcurrencyLimiter(COVER_CONCURRENCY, 'cover')
  /** 远端视频/音频抽帧专用回环代理：复用存储适配器的寻址、鉴权与断点续传 */
  private readonly remoteProxy = new LoopbackProxy({
    logger,
    onError: (error) => {
      if (error instanceof StorageError && error.code === 'Cancelled') return
      logger.debug(
        'cache',
        `封面回环代理异常：${error instanceof Error ? error.message : String(error)}`
      )
    }
  })
  private lastQueueWarnAt = 0

  private cachedFile(key: string): string | null {
    for (const ext of COVER_EXTS) {
      const file = join(getAppPaths().thumbnailsDir, `${key}.${ext}`)
      if (existsSync(file)) {
        recordCacheHit('thumbnails', true)
        return file
      }
    }
    recordCacheHit('thumbnails', false)
    return null
  }

  async ensure(
    connId: string,
    path: string,
    size: number,
    modTime: number,
    options: CoverOptions = {}
  ): Promise<CoverResult | null> {
    // 音频内嵌封面走独立的缓存键：浏览页可能已为同一文件请求过「无封面」并进入冷却，
    // 复用同一个键会让播放页的抽取永远拿不到机会
    const key = hashOf(connId, path, size, modTime) + (options.embeddedAudio ? '-audio' : '')
    const cached = this.memory.get(key)
    if (cached) return { url: cached.url }

    const existing = this.cachedFile(key)
    if (existing) {
      const url = `app://cover/${key}.${existing.slice(existing.lastIndexOf('.') + 1)}`
      this.memory.set(key, { url, at: Date.now() })
      return { url }
    }

    const cooldown = this.failed.get(key)
    if (cooldown && Date.now() < cooldown) return null

    const pending = this.inflight.get(key)
    if (pending) return pending

    const task = (async (): Promise<CoverResult | null> => {
      const stats = this.pool.stats()
      // 一次进入大目录会瞬时入队上百条封面，排队告警按时间节流避免刷屏
      if (stats.pending >= 24 && Date.now() - this.lastQueueWarnAt >= 10_000) {
        this.lastQueueWarnAt = Date.now()
        logger.warn('cache', `封面池排队 ${stats.pending}（占用 ${stats.active}/${stats.max}）`)
      }
      await this.pool.acquire()
      try {
        // 硬超时同时级联中止：超时后 abort 掉读流/ffmpeg，避免挂死任务继续占带宽与句柄
        const controller = new AbortController()
        const outcome = await withHardTimeout(
          this.generate(connId, path, key, controller.signal, options),
          COVER_TIMEOUT_MS,
          () => {
            controller.abort()
            logger.warn(
              'cache',
              `封面打点硬超时（${COVER_TIMEOUT_MS}ms），已中止并释放许可：${path}`
            )
          }
        )
        if (outcome.timedOut) {
          this.failed.set(key, Date.now() + COVER_FAIL_COOLDOWN_MS)
          return null
        }
        const result = outcome.value
        if (!result) {
          this.failed.set(key, Date.now() + COVER_FAIL_COOLDOWN_MS)
          return null
        }
        this.memory.set(key, { url: result.url, at: Date.now() })
        return result
      } catch (error) {
        this.failed.set(key, Date.now() + COVER_FAIL_COOLDOWN_MS)
        logger.debug(
          'cache',
          `封面生成失败 ${path}：${error instanceof Error ? error.message : String(error)}`
        )
        return null
      } finally {
        this.pool.release()
      }
    })()

    this.inflight.set(key, task)
    try {
      return await task
    } finally {
      this.inflight.delete(key)
    }
  }

  private async generate(
    connId: string,
    path: string,
    key: string,
    signal: AbortSignal,
    options: CoverOptions
  ): Promise<CoverResult | null> {
    const connection = connections.require(connId)
    const adapter = connections.factory.get(connection)
    const info = await adapter.stat(path, signal)
    if (info.isDir) return null
    const isLocal = connection.type === 'local'

    // 图片：直接转存到封面缓存（大图跳过，避免缓存膨胀）
    if (info.mediaType === 'image') {
      if (info.size > COVER_MAX_BYTES) return null
      const bytes = await collect(adapter.readRange(path, { purpose: 'cover', signal }))
      const ext = imageExtOf(bytes)
      if (!ext) return null
      const file = join(getAppPaths().thumbnailsDir, `${key}.${ext}`)
      writeFileSync(file, bytes)
      cacheManager.scheduleEnforce('thumbnails')
      return { url: `app://cover/${key}.${ext}` }
    }

    // MP4 内嵌 covr 直取：仅本地连接。远端读 moov 要走多次 Range 请求，且绝大多数
    // 下载视频没有 covr，直接交给 ffmpeg 抽帧，避免白白下载 moov 后再抽一次
    if (isLocal && info.mediaType === 'video' && ['mp4', 'm4v', 'mov'].includes(info.ext)) {
      const moov = await readMoov(connId, path, info.size, signal)
      const cover = moov ? extractMp4Cover(moov) : null
      if (cover) {
        const ext = imageExtOf(cover) ?? 'jpg'
        const file = join(getAppPaths().thumbnailsDir, `${key}.${ext}`)
        writeFileSync(file, cover)
        cacheManager.scheduleEnforce('thumbnails')
        return { url: `app://cover/${key}.${ext}` }
      }
    }

    // 音频内嵌封面（ID3 APIC / FLAC PICTURE / m4a covr）：交给 ffmpeg 抽图，
    // 无内嵌图时 ffmpeg 报错，按「无封面」处理
    if (info.mediaType === 'audio' && options.embeddedAudio) {
      const embedded = await this.extractEmbeddedAudioArt(
        connection,
        adapter,
        path,
        info,
        key,
        signal
      )
      if (embedded) return embedded
    }

    // ffmpeg 首帧抽图：本地直接读路径，远端经回环代理按 Range 读取后交给 ffmpeg
    if (info.mediaType === 'video') {
      const result = await this.extractWithFfmpeg(connection, adapter, path, info, key, signal)
      if (result) return result
    }
    return null
  }

  /**
   * 为 ffmpeg 准备可读输入：本地连接给绝对路径；远端连接登记回环代理会话，
   * 返回仅监听 127.0.0.1 的带 token URL，读流经存储适配器（封面连接池）完成。
   */
  private async openFfmpegInput(
    connection: Connection,
    adapter: StorageAdapter,
    path: string,
    info: StatResult,
    signal: AbortSignal
  ): Promise<{ input: string; release: () => void } | null> {
    if (signal.aborted) return null
    if (connection.type === 'local') {
      if (!('path' in connection.config)) return null
      return {
        input: resolve(connection.config.path, ...segmentsOf(path)),
        release: () => {}
      }
    }
    if (info.size <= 0) return null
    await this.remoteProxy.ensureStarted()
    const reader = new CoverRangeReader(adapter, path)
    const session: ProxySession = {
      id: randomUUID(),
      name: info.name || 'cover-media',
      contentType: mediaContentType(info.ext),
      size: info.size,
      reader
    }
    this.remoteProxy.registerSession(session)
    // 硬超时 abort 时同步掐断远端读流（ffmpeg 由 execFile 的 signal 杀掉）
    const onAbort = (): void => reader.cancel()
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    return {
      input: this.remoteProxy.streamUrl(session),
      release: () => {
        signal.removeEventListener('abort', onAbort)
        reader.cancel()
        this.remoteProxy.unregisterSession(session.id)
      }
    }
  }

  private async runFfmpeg(
    binary: string,
    source: { input: string; release: () => void },
    args: (input: string) => string[],
    output: string,
    signal: AbortSignal
  ): Promise<boolean> {
    try {
      await execFileAsync(binary, args(source.input), {
        timeout: FRAME_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        // 超时级联：abort 时直接杀掉 ffmpeg，不留孤儿进程
        signal
      })
      return existsSync(output)
    } catch {
      // 被中止/超时杀掉的 ffmpeg 可能留下半张图：清掉避免后续命中坏封面
      try {
        if (existsSync(output)) unlinkSync(output)
      } catch {
        // 清理失败不影响「无封面」结果
      }
      return false
    } finally {
      source.release()
    }
  }

  private async extractWithFfmpeg(
    connection: Connection,
    adapter: StorageAdapter,
    path: string,
    info: StatResult,
    key: string,
    signal: AbortSignal
  ): Promise<CoverResult | null> {
    const binary = ffmpegPath()
    if (!binary) return null
    const source = await this.openFfmpegInput(connection, adapter, path, info, signal)
    if (!source) return null
    const output = join(getAppPaths().thumbnailsDir, `${key}.jpg`)
    const ok = await this.runFfmpeg(
      binary,
      source,
      (input) => ['-y', '-ss', '0', '-i', input, '-frames:v', '1', '-vf', 'scale=320:-2', output],
      output,
      signal
    )
    if (!ok) return null
    cacheManager.scheduleEnforce('thumbnails')
    return { url: `app://cover/${key}.jpg` }
  }

  /**
   * 音频内嵌封面（ID3 APIC / FLAC PICTURE / m4a covr）：让 ffmpeg 解码「附加图片」流。
   * - 不能带 `-ss 0`：附带图片只有起始那一个包，输入定位会把整帧丢掉（输出空文件）；
   * - 统一输出 png：封面常见 rgb24，mjpeg 编码器会以「Non full-range YUV」直接失败。
   */
  private async extractEmbeddedAudioArt(
    connection: Connection,
    adapter: StorageAdapter,
    path: string,
    info: StatResult,
    key: string,
    signal: AbortSignal
  ): Promise<CoverResult | null> {
    const binary = ffmpegPath()
    if (!binary) return null
    const source = await this.openFfmpegInput(connection, adapter, path, info, signal)
    if (!source) return null
    const output = join(getAppPaths().thumbnailsDir, `${key}.png`)
    const ok = await this.runFfmpeg(
      binary,
      source,
      (input) => [
        '-y',
        '-i',
        input,
        '-map',
        '0:v:0',
        '-frames:v',
        '1',
        '-vf',
        'scale=320:-2',
        output
      ],
      output,
      signal
    )
    if (!ok) return null
    cacheManager.scheduleEnforce('thumbnails')
    return { url: `app://cover/${key}.png` }
  }

  clearMemory(): void {
    this.memory.clear()
    this.failed.clear()
  }

  async dispose(): Promise<void> {
    this.memory.clear()
    this.failed.clear()
    await this.remoteProxy.close()
  }
}

function ffmpegPath(): string | null {
  const paths = getAppPaths()
  const binary = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  const packed = join(paths.resourcesDir, 'bin', `${process.platform}-${process.arch}`, binary)
  if (existsSync(packed)) return packed
  return null
}

export const covers = new CoverService()
