import type { Connection, DirListing, SortPreference, StatResult } from '@shared/types'
import {
  DIR_CACHE_FRESH_MS,
  LIST_CONCURRENCY,
  SORT_PREF_LIMIT,
  TRASH_DIR_NAME
} from '@shared/constants'
import { settings } from '../settings/store'
import { database } from '../db/database'
import { progressByDir } from '../db/records/progress'
import { probeDurations } from '../db/records/player'
import { sortPreferenceKey } from '@shared/sort'
import { normalizeVirtualPath, parentPath } from '../storage/path'
import { storageErrorShape } from '../storage/errors'
import { ConcurrencyLimiter } from '../utils/limiter'
import { logger } from '../utils/logger'
import { broadcast } from '../ipc/events'
import { connections } from './connection-service'
import { comicHints } from './hint-cache'

function toListing(
  connection: Connection,
  dir: string,
  entries: DirListing['entries'],
  fromCache: boolean,
  cachedAt: number,
  error?: DirListing['error']
): DirListing {
  return {
    connId: connection.id,
    dir,
    entries,
    fromCache,
    cachedAt,
    ...(error ? { error } : {})
  }
}

/**
 * 目录服务：stale-while-revalidate + 同目录并发去重（§3.1 PC-102）。
 * 缓存先出，后台刷新完成后经 `evt:dir-updated` 推送到渲染层；
 * 刷新失败保留旧缓存（error 随结果返回，不删缓存）。
 */
class DirectoryService {
  private readonly inflight = new Map<string, Promise<DirListing>>()
  /** 目录列举池：并发 4，封面/播放连接池独立，互不挤占（PC-709） */
  private readonly listPool = new ConcurrencyLimiter(LIST_CONCURRENCY, 'dir-list')

  async list(connId: string, dir: string, refresh = false): Promise<DirListing> {
    const connection = connections.requireEnabled(connId)
    const virtualDir = normalizeVirtualPath(dir)
    const key = `${connection.id}|${virtualDir}`
    const cache = connections.dirCache
    const cached = cache.read(connection.id, virtualDir)
    const fresh = cached !== null && Date.now() - cached.cachedAt < DIR_CACHE_FRESH_MS

    if (!refresh && fresh && cached) {
      return toListing(connection, virtualDir, cached.entries, true, cached.cachedAt)
    }

    const pending = this.inflight.get(key)
    if (pending) return pending

    const task = this.fetch(connection, virtualDir, cached?.entries ?? null, refresh)
    this.inflight.set(key, task)
    try {
      if (!refresh && cached) {
        // 过期缓存立即返回，网络结果后台落缓存并广播（不阻塞首屏）
        void task
          .catch((error) => {
            logger.warn(
              'cache',
              `目录后台刷新失败（保留缓存）：${error instanceof Error ? error.message : String(error)}`
            )
          })
          .finally(() => this.inflight.delete(key))
        return toListing(connection, virtualDir, cached.entries, true, cached.cachedAt)
      }
      return await task
    } finally {
      this.inflight.delete(key)
    }
  }

  private async fetch(
    connection: Connection,
    dir: string,
    staleEntries: DirListing['entries'] | null,
    refresh: boolean
  ): Promise<DirListing> {
    const adapter = connections.factory.get(connection)
    try {
      const raw = await this.listPool.run(() => adapter.list(dir))
      // 回收站是挂载点根目录下的隐藏目录，不进入浏览列表
      const visible = dir === '/' ? raw.filter((entry) => entry.name !== TRASH_DIR_NAME) : raw
      // 目录层类型预判（epub 图集 / 内容嗅探）回填徽标
      const enriched = this.withDurations(connection.id, comicHints.apply(connection.id, visible))
      const entries = enriched
      connections.dirCache.write(connection.id, dir, entries)
      const listing = toListing(connection, dir, entries, false, Date.now())
      broadcast('evt:dir-updated', listing)
      return listing
    } catch (error) {
      const shape = storageErrorShape(error)
      if (staleEntries) {
        // 刷新失败：保留旧数据并携带具体原因（不冷却、不清缓存）
        const listing = toListing(connection, dir, staleEntries, true, Date.now(), shape)
        if (refresh) {
          logger.warn(
            'storage',
            `刷新目录失败，保留缓存 ${connection.mountPoint}${dir}：${shape.message}`
          )
        }
        return listing
      }
      throw error
    }
  }

  async stat(connId: string, path: string): Promise<StatResult> {
    const connection = connections.requireEnabled(connId)
    const virtualPath = normalizeVirtualPath(path)
    const adapter = connections.factory.get(connection)
    return adapter.stat(virtualPath)
  }

  /**
   * 列表时长回填（§14.3）：只读 `mediaProbe`，不 probe、不阻塞首屏。
   * 指纹不一致（文件被替换过）时不贴旧时长。
   */
  private withDurations(
    connectionID: string,
    entries: DirListing['entries']
  ): DirListing['entries'] {
    const targets = entries.filter(
      (entry) => !entry.isDir && (entry.mediaType === 'video' || entry.mediaType === 'audio')
    )
    if (targets.length === 0) return entries
    let found: ReturnType<typeof probeDurations>
    try {
      found = probeDurations(
        database.connection,
        connectionID,
        targets.map((entry) => entry.path)
      )
    } catch {
      return entries
    }
    if (found.size === 0) return entries
    return entries.map((entry) => {
      const hit = found.get(entry.path)
      if (!hit || hit.fileSize !== entry.size || hit.modTime !== entry.modTime) return entry
      return { ...entry, duration: hit.duration }
    })
  }

  /**
   * 探测完成后把时长写回已缓存的目录列表（§14.3）：不重新列举网络目录，
   * 命中当前展示目录时顺带广播一次，列表即时出现时长。
   */
  noteDuration(connId: string, rawPath: string, duration: number): void {
    if (!Number.isFinite(duration) || duration <= 0) return
    const filePath = normalizeVirtualPath(rawPath)
    const dir = parentPath(filePath)
    const cached = connections.dirCache.read(connId, dir)
    if (!cached) return
    let touched = false
    const entries = cached.entries.map((entry) => {
      if (entry.path !== filePath || entry.duration === duration) return entry
      touched = true
      return { ...entry, duration }
    })
    if (!touched) return
    connections.dirCache.write(connId, dir, entries)
    try {
      const connection = connections.require(connId)
      broadcast('evt:dir-updated', toListing(connection, dir, entries, true, cached.cachedAt))
    } catch {
      // 连接已禁用/删除：只更新缓存即可
    }
  }

  progress(connId: string, dir: string): Record<string, { percent: number; finished: boolean }> {
    return progressByDir(database.connection, connId, normalizeVirtualPath(dir))
  }

  sortPreference(connId: string, dir: string): SortPreference {
    const key = sortPreferenceKey(connId, normalizeVirtualPath(dir))
    const stored = settings.get('browse.sortPreferences.v1')[key]
    if (stored) return stored
    return {
      key: settings.get('browse.sortKey'),
      ascending: settings.get('browse.sortAscending')
    }
  }

  rememberSort(connId: string, dir: string, preference: SortPreference): void {
    const key = sortPreferenceKey(connId, normalizeVirtualPath(dir))
    const current = settings.get('browse.sortPreferences.v1')
    const next = { ...current }
    delete next[key]
    next[key] = preference
    const keys = Object.keys(next)
    if (keys.length > SORT_PREF_LIMIT) {
      for (const stale of keys.slice(0, keys.length - SORT_PREF_LIMIT)) delete next[stale]
    }
    settings.set('browse.sortPreferences.v1', next)
  }

  /** 连接源删除/配置变更时清理其全部目录缓存 */
  dropConnectionCache(connId: string): void {
    connections.dirCache.removeConnection(connId)
  }
}

export const directories = new DirectoryService()
