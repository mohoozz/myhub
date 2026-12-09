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

/** 必须在 app ready 之前调用（Electron 要求） */
export function registerAppScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        secure: true,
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

      return await net.fetch(pathToFileURL(realTarget).toString())
    } catch (error) {
      logger.debug(
        'network-route',
        `app:// 请求失败：${request.url}（${error instanceof Error ? error.message : String(error)}）`
      )
      return NOT_FOUND()
    }
  })
}
