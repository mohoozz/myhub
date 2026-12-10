/**
 * 内置浏览器（PC-401 ~ PC-404）共享类型与纯函数。
 * 起始页没有真实 URL：`url === ''` 即「可回退的虚拟第一页」，主进程据此隐藏原生视图
 * 并让渲染层绘制起始页，后退按钮仍可用（虚拟历史项）。
 */
import type { BrowserSearchEngine } from './settings'

/** 起始页标记（仅用于展示与判断，不进入 webContents 历史） */
export const BROWSER_START_URL = 'myhub://start'

export interface BrowserPageError {
  code: number
  description: string
  url: string
  /** 证书类错误（ERR_CERT_*），错误页文案区分 */
  certificate: boolean
}

export interface BrowserTab {
  id: string
  /** '' = 起始页（虚拟第一页） */
  url: string
  title: string
  favicon: string | null
  incognito: boolean
  loading: boolean
  /** 0~1 */
  progress: number
  canGoBack: boolean
  canGoForward: boolean
  /** 超出标签上限被丢弃：保留 URL/标题，切回时重建视图 */
  discarded: boolean
  /** 视图尚未创建（会话懒恢复 / 起始页） */
  lazy: boolean
  /** 当前展示虚拟起始页（从第一页后退），视图仍保活 */
  suspended: boolean
  error: BrowserPageError | null
}

export interface BrowserState {
  tabs: BrowserTab[]
  activeId: string | null
  /** 关闭栈长度（Ctrl+Shift+T 可恢复） */
  closedCount: number
  /** 当前标签是否已收藏 */
  bookmarked: boolean
}

export interface BrowserCapture {
  dataUrl: string
  width: number
  height: number
}

export interface BrowserLayout {
  x: number
  y: number
  width: number
  height: number
}

export type BrowserDownloadState = 'progressing' | 'completed' | 'cancelled' | 'interrupted'

export interface BrowserDownload {
  id: string
  filename: string
  url: string
  savePath: string
  received: number
  total: number
  state: BrowserDownloadState
  startedAt: number
}

export interface BrowserBookmark {
  id: string
  title: string
  url: string
  favicon: string | null
  createdAt: number
}

export interface BrowserHistoryItem {
  id: number
  title: string
  url: string
  favicon: string | null
  visitedAt: number
}

export interface BrowserShortcut {
  id: string
  title: string
  url: string
  sortOrder: number
}

export interface BrowserFindState {
  matches: number
  activeMatch: number
  text: string
}

/** 原生菜单 / 内置页快捷键回传渲染层的动作 */
export type BrowserCommand =
  | 'focus-address'
  | 'find'
  | 'show-history'
  | 'show-bookmarks'
  | 'show-grid'
  | 'downloads'
  | 'settings'
  | 'exit'

export const DEFAULT_BROWSER_SHORTCUTS: ReadonlyArray<{ title: string; url: string }> = [
  { title: 'GitHub', url: 'https://github.com' },
  { title: 'Qt 文档', url: 'https://doc.qt.io' },
  { title: 'YouTube', url: 'https://www.youtube.com' },
  { title: '知乎', url: 'https://www.zhihu.com' }
]

const SEARCH_TEMPLATES: Record<Exclude<BrowserSearchEngine, 'custom'>, string> = {
  google: 'https://www.google.com/search?q={query}',
  bing: 'https://www.bing.com/search?q={query}',
  baidu: 'https://www.baidu.com/s?wd={query}'
}

const SCHEME_RE = /^([a-z][a-z0-9+.-]*):\/\//i
/** 主机形态：localhost / IPv4 / [IPv6] / 含点域名，允许端口与路径；不接受 `scheme:` 前缀 */
const HOST_LIKE_RE =
  /^(localhost|(\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:]+\]|[a-z0-9-]+(\.[a-z0-9-]+)+)(:\d{1,5})?(\/[^\s]*)?$/i

/** 搜索引擎查询地址；自定义模板缺少 `{query}` 时回落 Bing */
export function searchUrl(
  engine: BrowserSearchEngine,
  customTemplate: string,
  query: string
): string {
  const encoded = encodeURIComponent(query)
  if (engine === 'custom') {
    const template = customTemplate.includes('{query}') ? customTemplate : SEARCH_TEMPLATES.bing
    return template.replace(/\{query\}/g, encoded)
  }
  return (SEARCH_TEMPLATES[engine] ?? SEARCH_TEMPLATES.bing).replace('{query}', encoded)
}

export interface ResolvedAddress {
  kind: 'url' | 'search'
  url: string
}

/**
 * 地址栏智能识别（Safari 口径）：
 * - 显式 `scheme://` 只有 http/https 直接导航；其他协议（file/javascript 等）按搜索处理，避免绕过导航策略
 * - 形如 `example.com` / `localhost:8080` / IP 的输入补 `https://`
 * - 其余按默认搜索引擎查询
 */
export function resolveAddressInput(
  input: string,
  engine: BrowserSearchEngine,
  customTemplate: string
): ResolvedAddress {
  const text = input.trim()
  if (!text) return { kind: 'search', url: searchUrl(engine, customTemplate, '') }

  const scheme = SCHEME_RE.exec(text)
  if (scheme) {
    const protocol = scheme[1]?.toLowerCase() ?? ''
    if (protocol === 'http' || protocol === 'https') return { kind: 'url', url: text }
    return { kind: 'search', url: searchUrl(engine, customTemplate, text) }
  }

  if (HOST_LIKE_RE.test(text) && !text.includes(' ')) {
    return { kind: 'url', url: `https://${text}` }
  }

  return { kind: 'search', url: searchUrl(engine, customTemplate, text) }
}

export function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

export interface UrlParts {
  host: string
  path: string
  secure: boolean
  isStart: boolean
  /** 主域（用于占位色散列） */
  domain: string
}

/** 地址栏展示用拆分；解析失败时原样放入 host */
export function urlParts(url: string): UrlParts {
  if (!url) {
    return { host: '', path: '', secure: false, isStart: true, domain: '' }
  }
  try {
    const parsed = new URL(url)
    const secure = parsed.protocol === 'https:'
    const domain = domainOf(parsed.hostname)
    return {
      host: parsed.host,
      path:
        `${parsed.pathname}${parsed.search}${parsed.hash}` === '/'
          ? ''
          : `${parsed.pathname}${parsed.search}${parsed.hash}`,
      secure,
      isStart: false,
      domain
    }
  } catch {
    return { host: url, path: '', secure: false, isStart: false, domain: url }
  }
}

export function domainOf(hostname: string): string {
  const host = hostname.toLowerCase().replace(/^www\./, '')
  const parts = host.split('.')
  if (parts.length <= 2) return host
  // 常见二级后缀（co.uk / com.cn 等）保留三段
  const secondLevel = parts[parts.length - 2] ?? ''
  if (['co', 'com', 'net', 'org', 'gov', 'edu', 'ac'].includes(secondLevel)) {
    return parts.slice(-3).join('.')
  }
  return parts.slice(-2).join('.')
}

/** 主域稳定散列取色（纯本地，用于缩略图占位卡） */
export function siteHue(urlOrHost: string): number {
  const key = urlParts(urlOrHost).domain || urlOrHost
  let hash = 0
  for (let index = 0; index < key.length; index += 1) {
    hash = (hash * 31 + key.charCodeAt(index)) | 0
  }
  return Math.abs(hash) % 360
}

/** 站点首字（标题优先，其次主域），用于占位卡 */
export function siteMonogram(title: string, url: string): string {
  const first = title.trim().charAt(0)
  if (first) return first.toUpperCase()
  const parts = urlParts(url)
  return (parts.domain || parts.host || '·').charAt(0).toUpperCase()
}

export function isBrowserStart(url: string): boolean {
  return url === ''
}
