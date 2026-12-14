/**
 * `app://` 自定义协议（M0）：
 * - `app://cover/<相对路径>` → 缓存目录下的封面/缩略图
 * - `app://cache/<相对路径>`  → 缓存目录（任意分区）
 * - `app://resources/<相对路径>` → 应用资源目录（只读）
 *
 * 只允许访问上述目录；路径先规范化再与根目录做前缀校验，软链接经 realpath 二次确认，防目录穿越。
 */
import { net, protocol } from 'electron'
import { realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { getAppPaths } from './paths'
import { isInsideRoot, resolveWithinRoot } from './protocol-path'
import { logger } from '../utils/logger'

const SCHEME = 'app'

type RootKind = 'cover' | 'cache' | 'resources'

const ROOT_RESOLVERS: Record<RootKind, () => string> = {
  cover: () => getAppPaths().thumbnailsDir,
  cache: () => getAppPaths().cacheDir,
  resources: () => getAppPaths().resourcesDir
}

const NOT_FOUND = (): Response => new Response('Not Found', { status: 404 })
const FORBIDDEN = (): Response => new Response('Forbidden', { status: 403 })

/**
 * 渲染层用 `fetch()` 读 `app://cache/...`（漫画分页解码）：
 * 页面 origin 是 dev 的 `http://localhost:PORT` 或打包后的 `file://`，与 `app://` 不同源。
 * 这里显式放行，避免 scheme 的 CORS 语义收紧后又被拦成 `Failed to fetch`
 * （`<img>` 走的是非 CORS 加载，所以只有 fetch 的分页会暴露问题）。
 */
function allowFetch(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('Access-Control-Allow-Origin', '*')
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  })
}

/** 必须在 app ready 之前调用（Electron 要求） */
export function registerAppScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        secure: true,
        // 渲染层要用 fetch() 读分页缓存（漫画解码），缺了 corsEnabled 会让请求
        // 直接失败为 `Failed to fetch`（Chromium 只放行 CORS 已启用的自定义 scheme）
        corsEnabled: true,
        supportFetchAPI: true,
        stream: true
      }
    }
  ])
}

export function registerAppProtocol(): void {
  protocol.handle(SCHEME, async (request) => {
    try {
      const url = new URL(request.url)
      const rootKind = url.hostname as RootKind
      const resolveRoot = ROOT_RESOLVERS[rootKind]
      if (!resolveRoot) return NOT_FOUND()

      const root = resolve(resolveRoot())
      const target = resolveWithinRoot(root, url.pathname)
      if (!target) {
        logger.warn('network-route', `app:// 路径越界已拦截：${request.url}`)
        return FORBIDDEN()
      }

      const info = await stat(target)
      if (!info.isFile()) return NOT_FOUND()

      // 软链接可能指向根目录之外，realpath 后再校验一次
      const realTarget = await realpath(target)
      if (!isInsideRoot(root, realTarget)) {
        logger.warn('network-route', `app:// 软链接越界已拦截：${request.url}`)
        return FORBIDDEN()
      }

      return allowFetch(await net.fetch(pathToFileURL(realTarget).toString()))
    } catch (error) {
      logger.debug(
        'network-route',
        `app:// 请求失败：${request.url}（${error instanceof Error ? error.message : String(error)}）`
      )
      return NOT_FOUND()
    }
  })
}
