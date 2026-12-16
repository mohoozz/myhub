/**
 * 网页图标本地化（PC-404 补充）：渲染层 CSP 只放行 `img-src 'self' data: blob: app:`，
 * 把 `page-favicon-updated` 的远端 URL（https://…）直接塞进 `<img>` 会被拦成破图。
 * 这里在主进程抓取图标字节落到缓存目录 `favicons/`，再以
 * `app://cache/favicons/<key>.<ext>` 提供给渲染层；顺带让会话恢复与历史 / 书签
 * 在离线时也能出图。
 */
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { net } from 'electron'
import { getAppPaths } from '../app/paths'
import { logger } from '../utils/logger'
import {
  FAVICON_EXTS,
  faviconAppUrl,
  faviconExtFromType,
  faviconExtFromUrl,
  faviconKey,
  faviconMime,
  inlineFavicon,
  sniffFaviconExt
} from './favicon-format'

const FETCH_TIMEOUT_MS = 5000
/** 失败冷却：同一图标短时间内不重复抓取，避免坏链在每次导航时打满请求 */
const RETRY_COOLDOWN_MS = 30_000
/** 单个图标上限：正常 favicon 只有几 KB，超过即视为异常资源 */
const MAX_BYTES = 256 * 1024

const failed = new Map<string, number>()
/** 原始值 → 渲染层地址的解析缓存：历史列表一次可能上千行，避免重复探测磁盘 */
const resolved = new Map<string, string | null>()
const RESOLVED_LIMIT = 2000
let cachedDir: string | null = null
let cachedRoot = ''

function dirOf(): string {
  const root = getAppPaths().cacheDir
  if (!cachedDir || cachedRoot !== root) {
    cachedRoot = root
    cachedDir = join(root, 'favicons')
    mkdirSync(cachedDir, { recursive: true })
  }
  return cachedDir
}

function cachedFavicon(key: string): string | null {
  const dir = dirOf()
  for (const ext of FAVICON_EXTS) {
    if (existsSync(join(dir, `${key}.${ext}`))) return faviconAppUrl(key, ext)
  }
  return null
}

/**
 * 库 / 设置里存的值 → 渲染层可用地址：
 * - `app://`（已本地化）与合法 data: 原样返回；
 * - 旧版本存下的远端 URL：有本地缓存就换成 app://，否则返回 null 让前端回退字标。
 */
export function storedFavicon(raw: string | null | undefined): string | null {
  if (!raw) return null
  if (raw.startsWith('app://') || inlineFavicon(raw)) return raw
  if (!/^https?:\/\//i.test(raw)) return null
  const memo = resolved.get(raw)
  if (memo !== undefined) return memo
  const value = cachedFavicon(faviconKey(raw))
  if (resolved.size >= RESOLVED_LIMIT) resolved.clear()
  resolved.set(raw, value)
  return value
}

/**
 * 抓取远端图标并本地化。
 * @param persist `false` 用于无痕标签：只返回 data: 内联地址，不落盘。
 */
export async function cacheFavicon(
  raw: string,
  options?: { persist?: boolean }
): Promise<string | null> {
  if (!raw) return null
  const inline = inlineFavicon(raw)
  if (inline) return inline
  if (!/^https?:\/\//i.test(raw)) return null

  const persist = options?.persist !== false
  const key = faviconKey(raw)
  if (persist) {
    const hit = cachedFavicon(key)
    if (hit) return hit
    const failedAt = failed.get(key)
    if (failedAt && Date.now() - failedAt < RETRY_COOLDOWN_MS) return null
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  timer.unref?.()
  try {
    const response = await net.fetch(raw, { signal: controller.signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.byteLength === 0) throw new Error('空响应')
    if (buffer.byteLength > MAX_BYTES) throw new Error(`图标过大 ${buffer.byteLength}B`)
    const ext =
      sniffFaviconExt(buffer) ??
      faviconExtFromType(response.headers.get('content-type')) ??
      faviconExtFromUrl(raw)
    if (!ext) throw new Error('无法识别图标格式')

    if (!persist) {
      return `data:${faviconMime(ext)};base64,${buffer.toString('base64')}`
    }

    const file = join(dirOf(), `${key}.${ext}`)
    const tmp = `${file}.tmp`
    writeFileSync(tmp, buffer)
    renameSync(tmp, file)
    failed.delete(key)
    const url = faviconAppUrl(key, ext)
    if (resolved.size >= RESOLVED_LIMIT) resolved.clear()
    resolved.set(raw, url)
    return url
  } catch (error) {
    if (persist) failed.set(key, Date.now())
    logger.debug(
      'browser',
      `图标缓存失败 ${raw}：${error instanceof Error ? error.message : String(error)}`
    )
    return null
  } finally {
    clearTimeout(timer)
  }
}
