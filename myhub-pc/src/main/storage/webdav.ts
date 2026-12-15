import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import {
  request as httpsRequest,
  Agent as HttpsAgent,
  type RequestOptions as HttpsRequestOptions
} from 'node:https'
import { Agent as HttpAgent } from 'node:http'
import type { ClientRequest } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { XMLParser } from 'fast-xml-parser'
import type { FileEntry, StatResult, WebDAVConfig } from '@shared/types'
import {
  COVER_CONCURRENCY,
  ROUTE_COOLDOWN_MS,
  ROUTE_RACE_DELAY_MS,
  STALL_TIMEOUT_MS
} from '@shared/constants'
import { fileNameOf, encodeVirtualPath, joinUrlPath, normalizeVirtualPath } from './path'
import { StorageError, isConnectionError, toStorageError } from './errors'
import type {
  RangePurpose,
  ReadRangeOptions,
  StorageAdapter,
  TestResult,
  WriteSource
} from './types'
import { iterateWithStall } from '../utils/async'
import { toEntry } from './local'
import { readRangeWithResume } from './read-range'
import { raceRoutes } from './routing'
import type { AppLogger } from '../utils/logger'

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:displayname/>
    <d:resourcetype/>
    <d:getcontentlength/>
    <d:getlastmodified/>
  </d:prop>
</d:propfind>`

const MAX_BODY_BYTES = 8 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 30_000

interface DavCandidate {
  base: string
  kind: 'internal' | 'external'
}

interface DavNode {
  href: string
  isDir: boolean
  name: string
  size: number
  modTime: number
}

interface HttpResponse {
  status: number
  headers: IncomingHttpHeaders
  response: IncomingMessage
}

function toArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return []
  return Array.isArray(value) ? value : [value]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * WebDAV 适配器（自封装 HTTP，含内外网竞速路由与失败自愈）。
 * 不依赖第三方 WebDAV 客户端，保证 Range / 停滞看门狗 / 路由锁定完全可控。
 */
export class WebDAVAdapter implements StorageAdapter {
  readonly kind = 'webdav' as const

  private readonly rootPath: string
  private readonly authHeader: string | null
  private readonly candidates: DavCandidate[]
  private readonly parser: XMLParser
  /** 目录 / stat / 变更：并发 4，独立于媒体读取 */
  private readonly httpAgent: HttpAgent
  private readonly httpsAgent: HttpsAgent
  /** 播放分片：并发 4，为播放预留配额，不被目录/封面挤占 */
  private readonly mediaHttpAgent: HttpAgent
  private readonly mediaHttpsAgent: HttpsAgent
  /** 封面 / 解压：并发与封面池一致，与播放隔离 */
  private readonly coverHttpAgent: HttpAgent
  private readonly coverHttpsAgent: HttpsAgent
  private readonly logger?: AppLogger

  private locked: DavCandidate | null = null
  private lastInvalidateAt = 0

  constructor(
    private readonly config: WebDAVConfig,
    password: string | null,
    logger?: AppLogger
  ) {
    this.logger = logger
    this.rootPath = normalizeVirtualPath(config.rootPath || '/')
    this.authHeader = config.username
      ? `Basic ${Buffer.from(`${config.username}:${password ?? ''}`).toString('base64')}`
      : null

    const candidates: DavCandidate[] = []
    const internal = normalizeBaseURL(config.internalBaseURL)
    const external = normalizeBaseURL(config.baseURL)
    if (internal) candidates.push({ base: internal, kind: 'internal' })
    if (external && external !== internal) candidates.push({ base: external, kind: 'external' })
    if (candidates.length === 0) {
      throw new StorageError('InvalidConfig', 'WebDAV 连接源缺少有效地址')
    }
    this.candidates = candidates

    this.parser = new XMLParser({
      ignoreAttributes: true,
      removeNSPrefix: true,
      trimValues: true,
      parseTagValue: false
    })
    this.httpAgent = new HttpAgent({ keepAlive: true, maxSockets: 4 })
    this.httpsAgent = new HttpsAgent({
      keepAlive: true,
      maxSockets: 4,
      rejectUnauthorized: !config.allowInsecureTLS
    })
    this.mediaHttpAgent = new HttpAgent({ keepAlive: true, maxSockets: 4 })
    this.mediaHttpsAgent = new HttpsAgent({
      keepAlive: true,
      maxSockets: 4,
      rejectUnauthorized: !config.allowInsecureTLS
    })
    this.coverHttpAgent = new HttpAgent({ keepAlive: true, maxSockets: COVER_CONCURRENCY })
    this.coverHttpsAgent = new HttpsAgent({
      keepAlive: true,
      maxSockets: COVER_CONCURRENCY,
      rejectUnauthorized: !config.allowInsecureTLS
    })
  }

  async list(dir: string, signal?: AbortSignal): Promise<FileEntry[]> {
    const virtualDir = normalizeVirtualPath(dir)
    const nodes = await this.propfind(virtualDir, 1, signal)
    const entries: FileEntry[] = []
    const seen = new Set<string>()

    for (const node of nodes) {
      const path = this.virtualPathOf(node.href)
      if (path === null) continue
      if (path === virtualDir) continue
      if (seen.has(path)) continue
      seen.add(path)
      const name = node.name || fileNameOf(path)
      if (!name) continue
      entries.push(toEntry(name, path, node.isDir, node.size, node.modTime))
    }
    return entries
  }

  async stat(path: string, signal?: AbortSignal): Promise<StatResult> {
    const virtualPath = normalizeVirtualPath(path)
    const nodes = await this.propfind(virtualPath, 0, signal)
    const node = nodes[0]
    if (!node) throw new StorageError('InvalidResponse', 'PROPFIND 未返回自身条目')
    const name = node.name || fileNameOf(virtualPath) || this.config.baseURL
    const entry = toEntry(name, virtualPath, node.isDir, node.size, node.modTime)
    return { ...entry, fingerprint: `${entry.size}:${entry.modTime}` }
  }

  async *readRange(path: string, options: ReadRangeOptions): AsyncGenerator<Uint8Array> {
    const virtualPath = normalizeVirtualPath(path)

    yield* readRangeWithResume({
      start: options.start ?? 0,
      ...(options.end !== undefined ? { end: options.end } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      stallTimeoutMs: options.stallTimeoutMs ?? STALL_TIMEOUT_MS,
      // 同一地址的断点续传不受换址冷却限制；换址只在冷却期外发生
      canRetry: (error) => isConnectionError(error),
      onRetry: (error) => {
        this.logger?.warn(
          'storage',
          `读取中断，尝试断点续传：${error instanceof Error ? error.message : String(error)}`
        )
        if (this.cooldownElapsed()) this.invalidateRoute()
      },
      open: (offset, signal) =>
        this.openRange(virtualPath, offset, options.end, signal, options.purpose)
    })
  }

  /** 按绝对偏移发起 GET Range，返回已定位到 offset 的流 */
  private async openRange(
    virtualPath: string,
    offset: number,
    end: number | undefined,
    signal: AbortSignal,
    purpose: RangePurpose | undefined
  ): Promise<{ stream: AsyncIterable<unknown>; total?: number; destroy: () => void }> {
    const base = await this.resolveBase(signal)
    const url = this.urlFor(base, virtualPath)
    const headers: Record<string, string> = {
      Range: `bytes=${offset}-${end ?? ''}`
    }
    if (this.authHeader) headers.Authorization = this.authHeader

    const response = await this.send('GET', url, {
      headers,
      signal,
      purpose: purpose ?? 'media'
    })
    const { status } = response
    if (status === 404) {
      response.response.resume()
      throw new StorageError('NotFound', `文件不存在：${virtualPath}`, { status: 404 })
    }
    if (status === 401 || status === 403) {
      response.response.resume()
      throw new StorageError('AuthFailed', '认证失败', { status })
    }
    if (status === 416) {
      response.response.resume()
      throw new StorageError('NotFound', '请求范围超出文件大小', { status: 416 })
    }
    if (status >= 400) {
      response.response.resume()
      throw new StorageError('Http', `读取失败（HTTP ${status}）`, { status })
    }

    // 服务端忽略 Range 时（200 全量）跳过前置字节，保证断点位置对齐
    const skip = status === 200 && offset > 0 ? offset : 0
    const total = totalFromHeaders(response.headers, status, offset)
    return {
      stream: skip > 0 ? skipBytes(response.response, skip) : response.response,
      ...(total !== undefined ? { total } : {}),
      destroy: () => response.response.destroy()
    }
  }

  async write(path: string, source: WriteSource, length?: number): Promise<void> {
    const virtualPath = normalizeVirtualPath(path)
    const base = await this.resolveBase()
    const url = this.urlFor(base, virtualPath)
    const headers: Record<string, string> = {}
    if (length !== undefined) headers['Content-Length'] = String(length)
    if (this.authHeader) headers.Authorization = this.authHeader

    const response = await this.sendStream('PUT', url, { headers, source })
    this.assertStatus(response, '写入文件', [200, 201, 204])
  }

  async move(src: string, dest: string): Promise<void> {
    const virtualSrc = normalizeVirtualPath(src)
    const virtualDest = normalizeVirtualPath(dest)
    const base = await this.resolveBase()
    const response = await this.send('MOVE', this.urlFor(base, virtualSrc), {
      headers: this.mutationHeaders(base, virtualDest, { Overwrite: 'T' })
    })
    this.assertStatus(response, '移动文件', [200, 201, 204])
  }

  async copy(src: string, dest: string): Promise<void> {
    const virtualSrc = normalizeVirtualPath(src)
    const virtualDest = normalizeVirtualPath(dest)
    const base = await this.resolveBase()
    const response = await this.send('COPY', this.urlFor(base, virtualSrc), {
      headers: this.mutationHeaders(base, virtualDest, { Overwrite: 'T', Depth: 'infinity' })
    })
    this.assertStatus(response, '复制文件', [200, 201, 204])
  }

  async remove(path: string): Promise<void> {
    const virtualPath = normalizeVirtualPath(path)
    const base = await this.resolveBase()
    const headers: Record<string, string> = {}
    if (this.authHeader) headers.Authorization = this.authHeader
    const response = await this.send('DELETE', this.urlFor(base, virtualPath), { headers })
    this.assertStatus(response, '删除文件', [200, 202, 204])
  }

  async mkdir(path: string): Promise<void> {
    const virtualPath = normalizeVirtualPath(path)
    const base = await this.resolveBase()
    const headers: Record<string, string> = {}
    if (this.authHeader) headers.Authorization = this.authHeader
    const response = await this.send('MKCOL', this.urlFor(base, virtualPath), { headers })
    // 405 表示目录已存在：按幂等成功处理
    if (response.status === 405) {
      response.response.resume()
      return
    }
    this.assertStatus(response, '新建目录', [200, 201, 204])
  }

  async testConnection(): Promise<TestResult> {
    const startedAt = Date.now()
    // 手动重测：先清锁，让下一次请求重新内外网竞速（§14.9 手动重测清锁）
    this.invalidateRoute()
    try {
      const nodes = await this.propfind('/', 0)
      if (nodes.length === 0) {
        return { ok: false, latencyMs: Date.now() - startedAt, error: '服务器未返回 DAV 资源信息' }
      }
      const route = this.locked?.kind ?? this.candidates[0]?.kind ?? 'external'
      const routeLabel =
        this.candidates.length > 1 ? (route === 'internal' ? '内网可达' : '外网可达') : '直连可达'
      return {
        ok: true,
        route,
        latencyMs: Date.now() - startedAt,
        message: `${routeLabel} · ${this.locked?.base ?? this.config.baseURL}`
      }
    } catch (error) {
      const mapped = toStorageError(error)
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: mapped.message,
        errorCode: mapped.code
      }
    }
  }

  invalidateRoute(): void {
    const hadLock = this.locked !== null
    this.locked = null
    this.lastInvalidateAt = Date.now()
    if (hadLock) {
      this.logger?.info('network-route', 'WebDAV 地址锁定已清除，下次请求重新竞速')
    }
  }

  invalidateAllLocks(): void {
    this.invalidateRoute()
  }

  dispose(): void {
    this.httpAgent.destroy()
    this.httpsAgent.destroy()
    this.mediaHttpAgent.destroy()
    this.mediaHttpsAgent.destroy()
    this.coverHttpAgent.destroy()
    this.coverHttpsAgent.destroy()
  }

  /** 按用途 + 协议挑选连接池（PC-709 连接池隔离） */
  private agentFor(isHttps: boolean, purpose: RangePurpose | undefined): HttpAgent | HttpsAgent {
    if (purpose === 'cover') return isHttps ? this.coverHttpsAgent : this.coverHttpAgent
    if (purpose === 'media') return isHttps ? this.mediaHttpsAgent : this.mediaHttpAgent
    return isHttps ? this.httpsAgent : this.httpAgent
  }

  private async propfind(
    virtualPath: string,
    depth: 0 | 1,
    signal?: AbortSignal
  ): Promise<DavNode[]> {
    const run = async (base: string): Promise<DavNode[]> => {
      const url = this.urlFor(base, virtualPath, virtualPath === '/' || virtualPath === '')
      const headers: Record<string, string> = {
        Depth: String(depth),
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(PROPFIND_BODY))
      }
      if (this.authHeader) headers.Authorization = this.authHeader

      const response = await this.send('PROPFIND', url, {
        headers,
        body: PROPFIND_BODY,
        signal
      })
      if (response.status === 401 || response.status === 403) {
        response.response.resume()
        throw new StorageError('AuthFailed', '认证失败，请检查账号密码', {
          status: response.status
        })
      }
      if (response.status === 404) {
        response.response.resume()
        throw new StorageError('NotFound', `目录不存在：${virtualPath}`, { status: 404 })
      }
      if (response.status !== 207 && response.status !== 200) {
        response.response.resume()
        throw new StorageError('Http', `PROPFIND 失败（HTTP ${response.status}）`, {
          status: response.status
        })
      }

      const body = await this.readBody(response)
      return this.parseMultistatus(body, response.status, response.headers)
    }

    return this.execute(run, signal)
  }

  private async execute<T>(run: (base: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.locked) {
      try {
        return await run(this.locked.base)
      } catch (error) {
        if (!isConnectionError(error) || !this.cooldownElapsed()) throw error
        this.invalidateRoute()
      }
    }
    if (this.candidates.length === 1) {
      const value = await run(this.candidates[0]!.base)
      this.locked = this.candidates[0]!
      return value
    }
    return this.race(run, signal)
  }

  /** Happy Eyeballs：内网先发，外网延迟 ~700ms 兜底，先成功者锁定 */
  private async race<T>(run: (base: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const winner = await raceRoutes(
      this.candidates,
      ROUTE_RACE_DELAY_MS,
      (candidate) => run(candidate.base),
      signal
    )
    this.locked = winner.candidate
    this.logger?.info(
      'network-route',
      `WebDAV 路由锁定 ${winner.candidate.kind}：${winner.candidate.base}`
    )
    return winner.value
  }

  private cooldownElapsed(): boolean {
    return Date.now() - this.lastInvalidateAt >= ROUTE_COOLDOWN_MS
  }

  /** 变更类请求的公共头：鉴权 + 目标地址 */
  private mutationHeaders(
    base: string,
    dest: string,
    extra: Record<string, string> = {}
  ): Record<string, string> {
    const headers: Record<string, string> = {
      Destination: this.urlFor(base, dest),
      ...extra
    }
    if (this.authHeader) headers.Authorization = this.authHeader
    return headers
  }

  /** 变更类请求的状态校验：失败按业务码抛错（不把 404/409 当作可切换地址） */
  private assertStatus(response: HttpResponse, action: string, allowed: number[]): void {
    if (allowed.includes(response.status)) {
      response.response.resume()
      return
    }
    response.response.resume()
    const status = response.status
    if (status === 401 || status === 403) {
      throw new StorageError('AuthFailed', `${action}失败：认证被拒绝`, { status })
    }
    if (status === 404) {
      throw new StorageError('NotFound', `${action}失败：目标不存在`, { status })
    }
    if (status === 409) {
      throw new StorageError('Http', `${action}失败：目标已存在或父目录不存在`, { status })
    }
    if (status === 423) {
      throw new StorageError('Busy', `${action}失败：文件被占用`, { status })
    }
    throw new StorageError('Http', `${action}失败（HTTP ${status}）`, { status })
  }

  private async resolveBase(signal?: AbortSignal): Promise<string> {
    if (this.locked) return this.locked.base
    if (this.candidates.length === 1) {
      this.locked = this.candidates[0]!
      return this.candidates[0]!.base
    }
    return this.race(async (base) => {
      const headers: Record<string, string> = {
        Depth: '0',
        'Content-Type': 'application/xml; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(PROPFIND_BODY))
      }
      if (this.authHeader) headers.Authorization = this.authHeader
      const response = await this.send('PROPFIND', this.urlFor(base, '/', true), {
        headers,
        body: PROPFIND_BODY,
        signal
      })
      await this.readBody(response)
      if (response.status >= 400) {
        throw new StorageError('Http', `探测失败（HTTP ${response.status}）`, {
          status: response.status
        })
      }
      return base
    }, signal)
  }

  private urlFor(base: string, virtualPath: string, trailingSlash = false): string {
    const url = new URL(base)
    const basePath = url.pathname.replace(/\/+$/, '')
    const rootPart = this.rootPath === '/' ? '' : this.rootPath
    const encoded = encodeVirtualPath(normalizeVirtualPath(virtualPath))
    let pathname = joinUrlPath(basePath, rootPart, encoded)
    if (trailingSlash && !pathname.endsWith('/')) pathname += '/'
    if (!pathname.startsWith('/')) pathname = `/${pathname}`
    url.pathname = pathname
    return url.toString()
  }

  private virtualPathOf(
    href: string,
    base = this.locked?.base ?? this.config.baseURL
  ): string | null {
    try {
      const decoded = decodeURIComponent(new URL(href, base).pathname)
      const basePath = decodeURIComponent(new URL(base).pathname).replace(/\/+$/, '')
      const rootPart = this.rootPath === '/' ? '' : this.rootPath
      const prefix = `${basePath}${rootPart}`.replace(/\/+$/, '') || '/'
      let pathname = decoded
      if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '')

      if (prefix !== '/') {
        if (pathname === prefix) return '/'
        if (!pathname.startsWith(`${prefix}/`)) return null
        return normalizeVirtualPath(pathname.slice(prefix.length) || '/')
      }
      return normalizeVirtualPath(pathname || '/')
    } catch {
      return null
    }
  }

  private async send(
    method: string,
    url: string,
    options: {
      headers?: Record<string, string>
      body?: string
      signal?: AbortSignal
      purpose?: RangePurpose
    }
  ): Promise<HttpResponse> {
    const target = new URL(url)
    const isHttps = target.protocol === 'https:'
    const transport = (isHttps ? httpsRequest : httpRequest) as (
      options: HttpsRequestOptions,
      callback: (response: IncomingMessage) => void
    ) => ClientRequest
    const signal = options.signal

    return new Promise<HttpResponse>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new StorageError('Cancelled', '操作已取消'))
        return
      }

      const req = transport(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (isHttps ? 443 : 80),
          path: `${target.pathname}${target.search}`,
          method,
          headers: options.headers,
          agent: this.agentFor(isHttps, options.purpose),
          timeout: REQUEST_TIMEOUT_MS
        },
        (response) =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, response })
      )

      const onAbort = (): void => {
        req.destroy(new StorageError('Cancelled', '操作已取消'))
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      req.on('error', (error) => {
        signal?.removeEventListener('abort', onAbort)
        if (error instanceof StorageError) reject(error)
        else reject(translateNetworkError(error))
      })
      req.on('timeout', () => {
        req.destroy(new StorageError('Offline', `请求超时（${REQUEST_TIMEOUT_MS}ms）`))
      })
      req.on('response', () => {
        signal?.removeEventListener('abort', onAbort)
      })

      if (options.body) req.write(options.body)
      req.end()
    })
  }

  /** 流式 PUT：边读边写，不把内容整体读入内存（上传 / 跨源中转） */
  private sendStream(
    method: string,
    url: string,
    options: {
      headers?: Record<string, string>
      source: WriteSource
    }
  ): Promise<HttpResponse> {
    const target = new URL(url)
    const isHttps = target.protocol === 'https:'
    const transport = (isHttps ? httpsRequest : httpRequest) as (
      options: HttpsRequestOptions,
      callback: (response: IncomingMessage) => void
    ) => ClientRequest

    return new Promise<HttpResponse>((resolve, reject) => {
      const req = transport(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (isHttps ? 443 : 80),
          path: `${target.pathname}${target.search}`,
          method,
          headers: options.headers,
          agent: isHttps ? this.httpsAgent : this.httpAgent,
          timeout: REQUEST_TIMEOUT_MS
        },
        (response) =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, response })
      )

      req.on('error', (error) => {
        if (error instanceof StorageError) reject(error)
        else reject(translateNetworkError(error as NodeJS.ErrnoException))
      })
      req.on('timeout', () => {
        req.destroy(new StorageError('Offline', `请求超时（${REQUEST_TIMEOUT_MS}ms）`))
      })

      const source =
        options.source instanceof Readable ? options.source : Readable.from(options.source)
      void pipeline(source, req).catch((error: unknown) => {
        req.destroy(error instanceof Error ? error : new StorageError('Underlying', String(error)))
      })
    })
  }

  private async readBody(response: HttpResponse): Promise<string> {
    const chunks: Uint8Array[] = []
    let total = 0
    for await (const chunk of iterateWithStall(response.response, {
      stallTimeoutMs: STALL_TIMEOUT_MS,
      destroy: () => response.response.destroy()
    })) {
      total += chunk.byteLength
      if (total > MAX_BODY_BYTES) {
        response.response.destroy()
        throw new StorageError('InvalidResponse', 'PROPFIND 响应体超过上限')
      }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
  }

  private parseMultistatus(body: string, status: number, headers: IncomingHttpHeaders): DavNode[] {
    const contentType = String(headers['content-type'] ?? '')
    let parsed: unknown
    try {
      parsed = this.parser.parse(body)
    } catch (error) {
      throw this.invalidResponse(status, contentType, body, error)
    }

    const multistatus = isPlainObject(parsed) ? parsed.multistatus : undefined
    if (!isPlainObject(multistatus)) {
      // 严禁把异常响应当作空目录返回（PC-708）
      throw this.invalidResponse(status, contentType, body)
    }

    const responses = toArray(multistatus.response as unknown)
    const nodes: DavNode[] = []
    for (const item of responses) {
      if (!isPlainObject(item)) continue
      const href = typeof item.href === 'string' ? item.href : ''
      if (!href) continue

      let prop: Record<string, unknown> = {}
      for (const propstat of toArray(item.propstat as unknown)) {
        if (!isPlainObject(propstat)) continue
        const statusText = typeof propstat.status === 'string' ? propstat.status : ''
        if (statusText && !/200/.test(statusText)) continue
        if (isPlainObject(propstat.prop)) prop = propstat.prop
        break
      }

      const resourceType = prop.resourcetype
      const isDir =
        isPlainObject(resourceType) &&
        Object.prototype.hasOwnProperty.call(resourceType, 'collection')
      const sizeRaw = prop.getcontentlength
      const size = typeof sizeRaw === 'string' || typeof sizeRaw === 'number' ? Number(sizeRaw) : 0
      const modRaw = prop.getlastmodified
      const modTime = typeof modRaw === 'string' ? Date.parse(modRaw) : 0
      const displayName = typeof prop.displayname === 'string' ? prop.displayname : ''

      nodes.push({
        href,
        isDir,
        name: displayName,
        size: Number.isFinite(size) ? size : 0,
        modTime: Number.isFinite(modTime) ? modTime : 0
      })
    }
    return nodes
  }

  private invalidResponse(
    status: number,
    contentType: string,
    body: string,
    cause?: unknown
  ): StorageError {
    const prefix = body.replace(/\s+/g, ' ').slice(0, 200)
    this.logger?.warn(
      'storage',
      `PROPFIND 响应无法解析（status=${status}, content-type=${contentType || '-'}, body=${prefix}）`
    )
    return new StorageError(
      'InvalidResponse',
      `服务器响应无法解析（HTTP ${status}${contentType ? `, ${contentType}` : ''}）`,
      { status, cause }
    )
  }
}

function normalizeBaseURL(value: string | undefined): string | null {
  if (!value) return null
  const trimmed = value.trim()
  if (!trimmed) return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`
    return url.toString()
  } catch {
    return null
  }
}

/** 跳过流头部若干字节（服务端忽略 Range 时的等价定位） */
async function* skipBytes(
  source: AsyncIterable<Uint8Array>,
  count: number
): AsyncGenerator<Uint8Array> {
  let skip = count
  for await (const chunk of source) {
    if (skip > 0) {
      if (chunk.byteLength <= skip) {
        skip -= chunk.byteLength
        continue
      }
      yield chunk.subarray(skip)
      skip = 0
      continue
    }
    yield chunk
  }
}

function totalFromHeaders(
  headers: IncomingHttpHeaders,
  status: number,
  start: number
): number | undefined {
  const range = headers['content-range']
  if (typeof range === 'string') {
    const match = /\/(\d+)/.exec(range)
    if (match) return Number(match[1])
  }
  const length = headers['content-length']
  if (typeof length === 'string' && status === 200) {
    const total = Number(length)
    return Number.isFinite(total) ? total : start
  }
  return undefined
}

function translateNetworkError(error: NodeJS.ErrnoException): StorageError {
  const code = error.code ?? ''
  if (code === 'ENOTFOUND') return new StorageError('Offline', '域名无法解析', { cause: error })
  if (code === 'ECONNREFUSED') return new StorageError('Offline', '连接被拒绝', { cause: error })
  if (code === 'ETIMEDOUT' || code === 'ECONNRESET' || code === 'EPIPE') {
    return new StorageError('Offline', '网络连接中断', { cause: error })
  }
  if (/certificate|self signed|unable to verify/i.test(error.message)) {
    return new StorageError('Offline', '证书校验失败（可在连接源中开启「信任自签证书」）', {
      cause: error
    })
  }
  return new StorageError('Underlying', error.message, { cause: error })
}

/** 供其他适配器复用：URL 末段名称 */
export function urlBaseName(url: string): string {
  const path = new URL(url).pathname.replace(/\/+$/, '')
  return fileNameOf(path) || url
}
