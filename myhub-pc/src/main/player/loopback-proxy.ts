/**
 * LoopbackProxy（§4.2 / PC-203）：把存储适配器包装为仅绑定 127.0.0.1 的 HTTP 源。
 *
 * 安全约束：
 * - URL 内嵌每次启动随机 token；
 * - 校验 `Host` 必须是 127.0.0.1:<port>；
 * - 只允许已登记会话，路径中的文件名不参与文件系统定位；
 * - 拒绝 `..` / 绝对路径 / 未登记 token。
 */
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { connect } from 'node:net'
import { basename } from 'node:path'
import type { CachedRangeReader } from './cached-range-reader'
import { REMUX_START_TIMEOUT_MS } from '@shared/constants'
import type { AppLogger } from '../utils/logger'

/** 代理会话的字节源：播放会话用 CachedRangeReader，封面抽帧等短任务可用轻量直读实现 */
export interface ProxyRangeReader {
  read(start: number, end: number, signal?: AbortSignal): AsyncIterable<Uint8Array>
  cancel(): void
}

export interface ProxySession {
  id: string
  name: string
  contentType: string
  size: number
  reader: CachedRangeReader | ProxyRangeReader
}

export interface RemuxStream {
  stream: AsyncIterable<Uint8Array>
  kill: () => void
  contentType: string
}

export type RemuxFactory = (options: {
  start: number
  audioIndex: number
  signal: AbortSignal
}) => Promise<RemuxStream>

export interface ProxyOptions {
  logger: AppLogger
  onError?: (error: unknown) => void
}

interface RangeSpec {
  start: number
  end: number
}

function parseRange(header: string | undefined, size: number): RangeSpec | 'invalid' | null {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match) return 'invalid'
  const [, rawStart, rawEnd] = match
  if (!rawStart && !rawEnd) return 'invalid'
  let start: number
  let end: number
  if (!rawStart) {
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(rawStart)
    end = rawEnd ? Number(rawEnd) : size - 1
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
    return 'invalid'
  }
  return { start, end: Math.min(end, size - 1) }
}

function safeName(raw: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return null
  }
  if (!decoded || decoded.includes('/') || decoded.includes('\\')) return null
  if (decoded === '.' || decoded === '..' || basename(decoded) !== decoded) return null
  return decoded
}

/**
 * 背压等待：写满缓冲后等 `drain`，连接中断 / 会话取消时立即返回。
 *
 * 不要用 `Promise.race([once(res,'drain'), once(res,'close')])`：落败那侧的 once
 * 连同它注册的 error 监听会一直挂在 ServerResponse 上，长片反复卡顿就会攒出
 * 「11 close/error listeners」告警。这里每次都成对摘除。
 */
export function waitDrain(res: ServerResponse, signal: AbortSignal): Promise<void> {
  if (signal.aborted || res.destroyed) return Promise.resolve()
  return new Promise((resolve) => {
    const done = (): void => {
      res.off('drain', done)
      res.off('close', done)
      signal.removeEventListener('abort', done)
      resolve()
    }
    res.on('drain', done)
    res.on('close', done)
    signal.addEventListener('abort', done, { once: true })
  })
}

export class LoopbackProxy {
  private server: Server | null = null
  private port = 0
  private token = randomBytes(16).toString('hex')
  private readonly sessions = new Map<string, ProxySession>()
  private readonly remuxes = new Map<string, RemuxFactory>()
  private readonly logger: AppLogger
  private readonly onError?: (error: unknown) => void
  private starting: Promise<void> | null = null

  constructor(options: ProxyOptions) {
    this.logger = options.logger
    this.onError = options.onError
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`
  }

  get isRunning(): boolean {
    return this.server !== null && this.port > 0
  }

  registerSession(session: ProxySession): void {
    this.sessions.set(session.id, session)
  }

  unregisterSession(sessionId: string): void {
    this.sessions.delete(sessionId)
    this.remuxes.delete(sessionId)
  }

  /** 会话已死（重封装超时等）：取消预取/在途读流后注销，避免僵尸会话继续吃带宽 */
  private releaseSession(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    try {
      session?.reader.cancel()
    } catch {
      // 取消失败不影响注销
    }
    this.unregisterSession(sessionId)
  }

  registerRemux(sessionId: string, factory: RemuxFactory | null): void {
    if (factory) this.remuxes.set(sessionId, factory)
    else this.remuxes.delete(sessionId)
  }

  /** Tier A 直连 URL */
  streamUrl(session: ProxySession): string {
    return `${this.baseUrl}/s/${this.token}/${session.id}/${encodeURIComponent(session.name)}`
  }

  remuxUrl(sessionId: string, name: string, start: number, audioIndex: number): string {
    const params = new URLSearchParams()
    if (start > 0) params.set('start', start.toFixed(3))
    if (audioIndex > 0) params.set('audio', String(audioIndex))
    const query = params.toString()
    return `${this.baseUrl}/r/${this.token}/${sessionId}/${encodeURIComponent(
      name
    )}${query ? `?${query}` : ''}`
  }

  async ensureStarted(): Promise<void> {
    if (this.isRunning) return
    if (this.starting) return this.starting
    this.starting = new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handle(req, res).catch((error) => {
          this.onError?.(error)
          this.fail(res, 500, '代理处理失败')
        })
      })
      server.on('error', (error) => {
        this.logger.warn('network-route', `回环代理监听失败：${error.message}`)
        reject(error)
      })
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (address && typeof address === 'object') this.port = address.port
        this.server = server
        this.logger.info('network-route', `回环代理已启动：${this.baseUrl}`)
        resolve()
      })
    })
    try {
      await this.starting
    } finally {
      this.starting = null
    }
  }

  /** 探活失败即重启并更换端口（PC-203 代理自愈） */
  async ensureAlive(): Promise<boolean> {
    if (!this.isRunning) {
      this.logger.warn('network-route', '回环代理未运行，重建监听')
      await this.restart()
      return true
    }
    const alive = await this.probe()
    if (alive) return true
    // 僵尸监听：端口被系统回收后 connect 立即失败；重建即换端口，会话/reader 保持不变
    this.logger.warn('network-route', '回环代理探活失败（僵尸监听），重建监听并更换端口')
    await this.restart()
    return true
  }

  private probe(): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = connect({ host: '127.0.0.1', port: this.port })
      const timer = setTimeout(() => {
        socket.destroy()
        resolve(false)
      }, 300)
      socket.once('connect', () => {
        clearTimeout(timer)
        socket.destroy()
        resolve(true)
      })
      socket.once('error', () => {
        clearTimeout(timer)
        socket.destroy()
        resolve(false)
      })
    })
  }

  async restart(): Promise<void> {
    await this.close()
    this.token = randomBytes(16).toString('hex')
    await this.ensureStarted()
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = null
    this.port = 0
    if (!server) return
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
  }

  private hostValid(req: IncomingMessage): boolean {
    const host = String(req.headers.host ?? '').toLowerCase()
    return host === `127.0.0.1:${this.port}` || host === `localhost:${this.port}`
  }

  private fail(res: ServerResponse, status: number, message: string): void {
    if (res.headersSent) {
      res.destroy()
      return
    }
    res.statusCode = status
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.end(message)
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.hostValid(req)) {
      this.fail(res, 403, 'Forbidden')
      return
    }
    const remote = req.socket.remoteAddress ?? ''
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      this.fail(res, 403, 'Forbidden')
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      this.fail(res, 405, 'Method Not Allowed')
      return
    }

    const url = new URL(req.url ?? '/', this.baseUrl)
    const parts = url.pathname.split('/').filter(Boolean)
    if (parts.length < 4) {
      this.fail(res, 404, 'Not Found')
      return
    }
    const [mode, token, sessionId, rawName] = parts
    if (token !== this.token) {
      this.fail(res, 403, 'Forbidden')
      return
    }
    const name = safeName(rawName)
    if (!name) {
      this.fail(res, 403, 'Forbidden')
      return
    }
    if (!this.sessions.has(sessionId)) {
      this.fail(res, 403, 'Forbidden')
      return
    }

    if (mode === 's') {
      await this.serveRange(req, res, sessionId)
      return
    }
    if (mode === 'r') {
      await this.serveRemux(req, res, sessionId, url)
      return
    }
    this.fail(res, 404, 'Not Found')
  }

  private async serveRange(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string
  ): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session) {
      this.fail(res, 403, 'Forbidden')
      return
    }
    const size = session.size
    const range = parseRange(req.headers.range, size)
    if (range === 'invalid') {
      res.statusCode = 416
      res.setHeader('Content-Range', `bytes */${size}`)
      res.end()
      return
    }

    const start = range ? range.start : 0
    const end = range ? range.end : size - 1
    res.statusCode = range ? 206 : 200
    res.setHeader('Content-Type', session.contentType)
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Content-Length', String(Math.max(0, end - start + 1)))
    if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader(
      'Content-Disposition',
      `inline; filename*=UTF-8''${encodeURIComponent(session.name)}`
    )
    if (req.method === 'HEAD') {
      res.end()
      return
    }

    const controller = new AbortController()
    const onClose = (): void => controller.abort()
    res.on('close', onClose)
    try {
      // 把连接关闭信号透传给字节源：ffmpeg 等客户端中途断开时立即中止远端读流
      for await (const chunk of session.reader.read(start, end, controller.signal)) {
        if (controller.signal.aborted) break
        if (!res.write(chunk)) await waitDrain(res, controller.signal)
      }
      res.end()
    } catch (error) {
      this.onError?.(error)
      if (!res.headersSent) this.fail(res, 502, '读取失败')
      else res.destroy()
    } finally {
      res.off('close', onClose)
    }
  }

  private async serveRemux(
    req: IncomingMessage,
    res: ServerResponse,
    sessionId: string,
    url: URL
  ): Promise<void> {
    const factory = this.remuxes.get(sessionId)
    if (!factory) {
      this.fail(res, 404, 'Not Found')
      return
    }
    const start = Math.max(0, Number(url.searchParams.get('start')) || 0)
    const audioIndex = Math.max(0, Math.floor(Number(url.searchParams.get('audio')) || 0))
    const controller = new AbortController()
    let kill: (() => void) | null = null
    const cleanup = (): void => {
      controller.abort()
      kill?.()
    }
    res.on('close', cleanup)
    req.on('aborted', cleanup)

    try {
      const remux = await factory({ start, audioIndex, signal: controller.signal })
      kill = remux.kill
      res.statusCode = 200
      res.setHeader('Content-Type', remux.contentType)
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Access-Control-Allow-Origin', '*')
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      // 首块硬超时：ffmpeg 卡在探测/解码时立刻杀子进程，避免菊花常转。
      // 同时级联注销会话并取消读流：超时说明这次重封装已经死掉，留着会话只会让后续
      // 请求继续命中同一组坏状态（§14.20）。
      let startTimer: NodeJS.Timeout | undefined = setTimeout(() => {
        this.logger.warn(
          'player-remux',
          `重封装 ${REMUX_START_TIMEOUT_MS}ms 未出首块，注销会话并释放读流`
        )
        this.releaseSession(sessionId)
        cleanup()
        if (!res.headersSent) this.fail(res, 502, '重封装启动超时')
        else res.destroy()
      }, REMUX_START_TIMEOUT_MS)
      try {
        for await (const chunk of remux.stream) {
          if (startTimer) {
            clearTimeout(startTimer)
            startTimer = undefined
          }
          if (controller.signal.aborted) break
          if (!res.write(chunk)) await waitDrain(res, controller.signal)
        }
        res.end()
      } finally {
        if (startTimer) clearTimeout(startTimer)
      }
    } catch (error) {
      this.onError?.(error)
      if (!res.headersSent) this.fail(res, 502, '重封装失败')
      else res.destroy()
    } finally {
      res.off('close', cleanup)
      req.off('aborted', cleanup)
      cleanup()
    }
  }
}
