/**
 * HTML 预览专用：进程内回环静态服务（同一时刻只服务一份文档）。
 *
 * 浏览界面点到 .html/.htm 时无需经过内置浏览器页签：注册一份「文档」（连接 + HTML 所在目录）
 * 后拿到 `http://127.0.0.1:<port>/<文件名>`，交给渲染层 iframe 直接渲染即可。站点根 = HTML
 * 文件所在目录，因此页面里的相对路径（`css/a.css`、`img/x.png`）与根路径（`/style.css`）
 * 都会回到同一存储目录按需读取——远程 WebDAV / SMB 上的整站也能带样式、带图片地预览。
 *
 * 安全约束：
 * - 只监听 127.0.0.1 随机端口；校验 `Host` 与来源地址；
 * - 只接受 GET / HEAD；
 * - 路径折叠后不越过连接根，不访问连接外文件；
 * - 只看当前登记的一份文档，预览关闭即停掉监听释放端口。
 */
import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { HtmlPreviewSession } from '@shared/types'
import { logger } from '../utils/logger'
import { connections } from '../services/connection-service'
import type { StorageAdapter } from '../storage/types'
import { fileNameOf, joinPath, normalizeVirtualPath, parentPath } from '../storage/path'
import { waitDrain } from '../player/loopback-proxy'
import {
  HTML_PREVIEW_DECODE_LIMIT,
  decodeHtmlDocument,
  injectPreviewScrollbarCss,
  isHtmlExtension,
  mimeTypeForExtension,
  parseByteRange,
  resolvePreviewPath
} from './utils'

interface ActiveSession {
  id: string
  connId: string
  /** 站点根：HTML 文件所在目录（连接内虚拟路径） */
  rootDir: string
  name: string
}

class HtmlPreviewService {
  private server: Server | null = null
  private port = 0
  private session: ActiveSession | null = null
  /** 串行化打开/关闭，避免 StrictMode 双挂载或快速切换时旧请求关掉新会话 */
  private chain: Promise<void> = Promise.resolve()

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task)
    this.chain = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  isActive(): boolean {
    return this.session !== null
  }

  open(connId: string, rawPath: string): Promise<HtmlPreviewSession> {
    return this.enqueue(async () => {
      const path = normalizeVirtualPath(rawPath)
      const adapter = connections.factory.get(connections.requireEnabled(connId))
      const entry = await adapter.stat(path)
      if (entry.isDir) throw new Error('目录不能作为网页预览打开')

      await this.stop()
      const rootDir = parentPath(path)
      const name = entry.name || fileNameOf(path)
      const id = randomUUID()

      const server = createServer((req, res) => {
        void this.handle(req, res).catch((error) => {
          logger.warn(
            'html-preview',
            `请求处理失败：${error instanceof Error ? error.message : String(error)}`
          )
          this.fail(res, 500, '读取失败')
        })
      })
      const port = await new Promise<number>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject)
          const address = server.address()
          if (!address || typeof address !== 'object') {
            reject(new Error('HTML 预览服务启动失败'))
            return
          }
          resolve(address.port)
        })
      })

      this.server = server
      this.port = port
      this.session = { id, connId, rootDir, name }
      const url = `http://127.0.0.1:${port}/${encodeURIComponent(name)}`
      logger.info('html-preview', `注册预览 file=${name} root=${rootDir} port=${port}`)
      return { id, url, name }
    })
  }

  close(id: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.session?.id !== id) return
      await this.stop()
    })
  }

  dispose(): Promise<void> {
    return this.enqueue(() => this.stop())
  }

  private async stop(): Promise<void> {
    const server = this.server
    const hadDocument = this.session !== null
    this.server = null
    this.port = 0
    this.session = null
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    }
    if (hadDocument) logger.debug('html-preview', '预览已关闭，监听已停止')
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
    res.setHeader('Cache-Control', 'no-store')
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
    const session = this.session
    if (!session) {
      this.fail(res, 404, 'Not Found')
      return
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const virtualPath = resolvePreviewPath(url.pathname, session.rootDir)
    if (!virtualPath) {
      this.fail(res, 403, 'Forbidden')
      return
    }

    const head = req.method === 'HEAD'
    let committed = false
    try {
      const adapter = connections.factory.get(connections.requireEnabled(session.connId))
      let resolvedPath = virtualPath
      let entry = await adapter.stat(resolvedPath)
      if (entry.isDir) {
        resolvedPath = joinPath(resolvedPath, 'index.html')
        entry = await adapter.stat(resolvedPath)
      }
      if (entry.isDir) {
        this.fail(res, 404, 'Not Found')
        return
      }
      const ext = entry.ext
      const total = Math.max(0, entry.size)

      // HTML：按编码探测解码成 UTF-8 再直出（GBK/Big5/UTF-16 页面不依赖浏览器猜测）
      if (isHtmlExtension(ext) && total <= HTML_PREVIEW_DECODE_LIMIT) {
        const raw = await readAll(adapter, resolvedPath, total)
        const utf8 = Buffer.from(injectPreviewScrollbarCss(decodeHtmlDocument(raw)), 'utf8')
        this.writeCommonHead(res, 200, 'text/html; charset=utf-8', utf8.length)
        committed = true
        res.end(head ? undefined : utf8)
        return
      }

      const contentType = mimeTypeForExtension(ext)
      if (total === 0) {
        this.writeCommonHead(res, 200, contentType, 0)
        committed = true
        res.end()
        return
      }

      const range = parseByteRange(req.headers.range, total)
      if (range === 'invalid') {
        res.statusCode = 416
        res.setHeader('Content-Range', `bytes */${total}`)
        res.setHeader('Content-Length', '0')
        res.setHeader('Cache-Control', 'no-store')
        res.end()
        return
      }
      const start = range ? range.start : 0
      const end = range ? range.end : total - 1
      const length = end - start + 1
      this.writeCommonHead(res, range ? 206 : 200, contentType, length)
      if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`)
      committed = true
      if (head) {
        res.end()
        return
      }

      const controller = new AbortController()
      const onClose = (): void => controller.abort()
      res.on('close', onClose)
      try {
        let sent = 0
        for await (const chunk of adapter.readRange(resolvedPath, {
          start,
          end,
          signal: controller.signal
        })) {
          if (controller.signal.aborted || sent >= length) break
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          const take = Math.min(buffer.length, length - sent)
          if (take <= 0) continue
          sent += take
          const slice = take === buffer.length ? buffer : buffer.subarray(0, take)
          if (!res.write(slice)) await waitDrain(res, controller.signal)
        }
        res.end()
      } finally {
        res.off('close', onClose)
      }
    } catch (error) {
      logger.warn(
        'html-preview',
        `资源读取失败 ${virtualPath}：${error instanceof Error ? error.message : String(error)}`
      )
      if (!committed) this.fail(res, 404, 'Not Found')
      else res.destroy()
    }
  }

  private writeCommonHead(
    res: ServerResponse,
    status: number,
    contentType: string,
    contentLength: number
  ): void {
    res.statusCode = status
    res.setHeader('Content-Type', contentType)
    res.setHeader('Content-Length', String(contentLength))
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
  }
}

async function readAll(adapter: StorageAdapter, path: string, size: number): Promise<Buffer> {
  if (size <= 0) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  const end = Math.min(size, HTML_PREVIEW_DECODE_LIMIT) - 1
  for await (const chunk of adapter.readRange(path, { start: 0, end })) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

export const htmlPreviews = new HtmlPreviewService()
