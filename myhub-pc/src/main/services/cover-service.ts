import { createHash } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Connection, CoverResult } from '@shared/types'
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
      if (stats.pending >= 24) {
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
    const info = await adapter.stat(path)
    if (info.isDir) return null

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

    // MP4 内嵌 covr 直取
    if (info.mediaType === 'video' && ['mp4', 'm4v', 'mov'].includes(info.ext)) {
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
    if (info.mediaType === 'audio' && options.embeddedAudio && connection.type === 'local') {
      const embedded = await this.extractEmbeddedAudioArt(connection, path, key, signal)
      if (embedded) return embedded
    }

    // ffmpeg 首帧抽图（仅本地连接可交给 ffmpeg 直接读取）
    if (info.mediaType === 'video' && connection.type === 'local') {
      const result = await this.extractWithFfmpeg(connection, path, key, signal)
      if (result) return result
    }
    return null
  }

  private async extractWithFfmpeg(
    connection: Connection,
    path: string,
    key: string,
    signal: AbortSignal
  ): Promise<CoverResult | null> {
    if (!('path' in connection.config)) return null
    const binary = ffmpegPath()
    if (!binary) return null
    const input = resolve(connection.config.path, ...segmentsOf(path))
    const output = join(getAppPaths().thumbnailsDir, `${key}.jpg`)
    try {
      await execFileAsync(
        binary,
        ['-y', '-ss', '0', '-i', input, '-frames:v', '1', '-vf', 'scale=320:-2', output],
        {
          timeout: FRAME_TIMEOUT_MS,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
          // 超时级联：abort 时直接杀掉 ffmpeg，不留孤儿进程
          signal
        }
      )
      if (!existsSync(output)) return null
      cacheManager.scheduleEnforce('thumbnails')
      return { url: `app://cover/${key}.jpg` }
    } catch {
      return null
    }
  }

  /**
   * 音频内嵌封面（ID3 APIC / FLAC PICTURE / m4a covr）：让 ffmpeg 解码「附加图片」流。
   * - 不能带 `-ss 0`：附带图片只有起始那一个包，输入定位会把整帧丢掉（输出空文件）；
   * - 统一输出 png：封面常见 rgb24，mjpeg 编码器会以「Non full-range YUV」直接失败。
   */
  private async extractEmbeddedAudioArt(
    connection: Connection,
    path: string,
    key: string,
    signal: AbortSignal
  ): Promise<CoverResult | null> {
    if (!('path' in connection.config)) return null
    const binary = ffmpegPath()
    if (!binary) return null
    const input = resolve(connection.config.path, ...segmentsOf(path))
    const output = join(getAppPaths().thumbnailsDir, `${key}.png`)
    try {
      await execFileAsync(
        binary,
        ['-y', '-i', input, '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=320:-2', output],
        {
          timeout: FRAME_TIMEOUT_MS,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
          signal
        }
      )
      if (!existsSync(output)) return null
      cacheManager.scheduleEnforce('thumbnails')
      return { url: `app://cover/${key}.png` }
    } catch {
      return null
    }
  }

  clearMemory(): void {
    this.memory.clear()
    this.failed.clear()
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
