/** 排序与自然比较（纯函数，主进程与渲染层共用） */
import type { FileEntry, SortPreference } from './types'

const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' })

export function naturalCompare(a: string, b: string): number {
  return collator.compare(a, b)
}

export interface SortOptions extends SortPreference {
  /** 目录是否恒排在最前（默认 true，与 iOS 浏览页一致） */
  dirsFirst?: boolean
}

/** 排序：目录恒在前，组内按 key/ascending 排序；同值时回落名称自然序 */
export function sortEntries(entries: readonly FileEntry[], options: SortOptions): FileEntry[] {
  const dirsFirst = options.dirsFirst ?? true
  const dir = options.ascending ? 1 : -1

  return [...entries].sort((a, b) => {
    if (dirsFirst && a.isDir !== b.isDir) return a.isDir ? -1 : 1
    let primary = 0
    switch (options.key) {
      case 'size':
        primary = a.size - b.size
        break
      case 'modTime':
        primary = a.modTime - b.modTime
        break
      case 'name':
      default:
        primary = naturalCompare(a.name, b.name)
        break
    }
    if (primary !== 0) return primary * dir
    return naturalCompare(a.name, b.name)
  })
}

export function sortPreferenceKey(connId: string, dir: string): string {
  return `${connId}|${dir}`
}

/**
 * 每目录排序偏好 LRU 上限（§2.4 PC-102）。
 * 写入新键时淘汰最久未使用的条目，保证对象体积可控。
 */
export function rememberSortPreference(
  store: Record<string, SortPreference>,
  key: string,
  pref: SortPreference,
  limit = 500
): Record<string, SortPreference> {
  const next: Record<string, SortPreference> = { ...store }
  delete next[key]
  next[key] = pref
  const keys = Object.keys(next)
  if (keys.length > limit) {
    for (const stale of keys.slice(0, keys.length - limit)) delete next[stale]
  }
  return next
}

/** 按名称过滤（当前目录内搜索，忽略大小写） */
export function filterEntries(entries: readonly FileEntry[], query: string): FileEntry[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...entries]
  return entries.filter((entry) => entry.name.toLowerCase().includes(q))
}
