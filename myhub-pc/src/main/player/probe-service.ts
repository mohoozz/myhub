/**
 * 探测服务（§4.1 / PC-201）：ffprobe → MediaProbe，结果写入 mediaProbe 表。
 * 二次播放命中缓存（键含文件指纹）；ffprobe 缺失或失败时退化为扩展名启发式，不阻塞播放。
 */
import { spawn } from 'node:child_process'
import type { MediaProbe, ProbeStream } from '@shared/player'
import { database } from '../db/database'
import { readProbe, writeProbe } from '../db/records/player'
import { logger } from '../utils/logger'
import { directories } from '../services/directory-service'
import { favorites } from '../services/favorite-service'
import { resolveBinary } from './binaries'
import { heuristicProbe, parseProbeJson } from './probe-parse'

const PROBE_TIMEOUT_MS = 15_000
const PROBE_MAX_BYTES = 8 * 1024 * 1024

export interface ProbeRequest {
  connId: string
  path: string
  url: string
  size: number
  modTime: number
  fingerprint: string
  ext: string
}

function fingerprintOf(size: number, modTime: number): string {
  return `${size}:${modTime}`
}

function runFfprobe(path: string, url: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      path,
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        '-show_chapters',
        url
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    const chunks: Buffer[] = []
    const errors: Buffer[] = []
    let size = 0
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('ffprobe 探测超时'))
    }, PROBE_TIMEOUT_MS)

    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.byteLength
      if (size > PROBE_MAX_BYTES) {
        child.kill('SIGKILL')
        return
      }
      chunks.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => errors.push(chunk))
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        reject(new Error(Buffer.concat(errors).toString('utf8').trim() || 'ffprobe 失败'))
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown)
      } catch (error) {
        reject(error)
      }
    })
  })
}

class ProbeService {
  private readonly inflight = new Map<string, Promise<MediaProbe>>()

  videoStream(probe: MediaProbe): ProbeStream | undefined {
    return probe.video.find((stream) => !stream.isAttachedPic) ?? probe.video[0]
  }

  async probe(request: ProbeRequest): Promise<MediaProbe> {
    const { connId, path, size, modTime, fingerprint, ext } = request
    const key = `${connId}|${path}`

    if (database.isOpen()) {
      const cached = readProbe(database.connection, connId, path, size, modTime)
      if (cached) return cached
    }

    const pending = this.inflight.get(key)
    if (pending) return pending

    const task = this.probeUncached(request, fingerprint, ext)
    this.inflight.set(key, task)
    try {
      const probe = await task
      if (database.isOpen() && probe.source === 'ffprobe') {
        try {
          writeProbe(database.connection, connId, path, size, modTime, probe)
          // §14.3：时长回填到已缓存的目录列表（不重列网络目录）
          directories.noteDuration(connId, path, probe.duration)
          favorites.noteDuration(connId, path, probe.duration)
        } catch (error) {
          logger.warn(
            'player',
            `探测结果缓存失败：${error instanceof Error ? error.message : String(error)}`
          )
        }
      }
      return probe
    } finally {
      this.inflight.delete(key)
    }
  }

  private async probeUncached(
    request: ProbeRequest,
    fingerprint: string,
    ext: string
  ): Promise<MediaProbe> {
    const ffprobe = resolveBinary('ffprobe')
    if (!ffprobe) {
      logger.warn('player', '未找到 ffprobe，使用扩展名启发式探测')
      return heuristicProbe({ size: request.size, fingerprint, ext })
    }
    try {
      const json = await runFfprobe(ffprobe, request.url)
      const probe = parseProbeJson(json, {
        size: request.size,
        fingerprint,
        ext
      })
      if (probe.video.length + probe.audio.length === 0) {
        return { ...probe, source: 'heuristic' }
      }
      return probe
    } catch (error) {
      logger.warn(
        'player',
        `ffprobe 探测失败，退回启发式：${error instanceof Error ? error.message : String(error)}`
      )
      return heuristicProbe({ size: request.size, fingerprint, ext })
    }
  }

  fingerprintOf(size: number, modTime: number): string {
    return fingerprintOf(size, modTime)
  }
}

export const probes = new ProbeService()
