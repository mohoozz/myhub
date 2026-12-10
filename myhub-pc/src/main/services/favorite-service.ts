import { randomUUID } from 'node:crypto'
import type { FavoriteItem, MediaType } from '@shared/types'
import { database } from '../db/database'
import {
  deleteFavorite,
  findFavorite,
  insertFavorite,
  listFavorites,
  updateFavoritePath
} from '../db/records/favorites'
import { probeDurations } from '../db/records/player'
import { fileNameOf, normalizeVirtualPath } from '../storage/path'
import { broadcast } from '../ipc/events'
import { logger } from '../utils/logger'
import { connections } from './connection-service'

/** 文件收藏（PC-107）：全局唯一数据源 + `evt:favorites-changed` 实时同步 */
class FavoriteService {
  list(): FavoriteItem[] {
    const items = listFavorites(database.connection)
    if (items.length === 0 || !database.isOpen()) return items
    // §14.3：已探测过的音视频补上时长（按连接分组，一次查询一组）
    const groups = new Map<string, FavoriteItem[]>()
    for (const item of items) {
      if (item.isDir || (item.mediaType !== 'video' && item.mediaType !== 'audio')) continue
      const bucket = groups.get(item.connectionID)
      if (bucket) bucket.push(item)
      else groups.set(item.connectionID, [item])
    }
    if (groups.size === 0) return items
    for (const [connectionID, group] of groups) {
      try {
        const found = probeDurations(
          database.connection,
          connectionID,
          group.map((item) => item.filePath)
        )
        for (const item of group) {
          const hit = found.get(item.filePath)
          if (!hit || hit.fileSize !== item.size || hit.modTime !== item.modTime) continue
          item.duration = hit.duration
        }
      } catch {
        // 查询失败不影响收藏列表本身
      }
    }
    return items
  }

  private publish(): void {
    broadcast('evt:favorites-changed', this.list())
  }

  /** 外部写入收藏行后主动广播（撤销回插等） */
  refresh(): void {
    this.publish()
  }

  /** 探测完成补上时长（§14.3）：仅该路径已收藏时广播，避免无谓 IPC */
  noteDuration(connId: string, rawPath: string, duration: number): void {
    if (!database.isOpen() || !Number.isFinite(duration) || duration <= 0) return
    if (!findFavorite(database.connection, connId, normalizeVirtualPath(rawPath))) return
    this.publish()
  }

  toggle(
    connId: string,
    rawPath: string,
    mediaType: MediaType,
    size: number,
    isDir: boolean,
    modTime = 0
  ): { favorited: boolean } {
    connections.require(connId)
    const path = normalizeVirtualPath(rawPath)
    const existing = findFavorite(database.connection, connId, path)
    if (existing) {
      deleteFavorite(database.connection, existing.id)
      this.publish()
      logger.info('storage', `取消收藏 ${path}`)
      return { favorited: false }
    }
    insertFavorite(database.connection, {
      id: randomUUID(),
      connectionID: connId,
      filePath: path,
      mediaType,
      size,
      modTime,
      name: fileNameOf(path),
      isDir,
      createdAt: Date.now()
    })
    this.publish()
    logger.info('storage', `收藏 ${path}`)
    return { favorited: true }
  }

  remove(id: string): void {
    deleteFavorite(database.connection, id)
    this.publish()
  }

  private covers(candidate: string, base: string): boolean {
    return candidate === base || candidate.startsWith(`${base}/`)
  }

  /** 重命名 / 同源移动：同步更新条目本身及其子路径 */
  renamePath(connId: string, from: string, to: string): void {
    let changed = false
    for (const item of this.list()) {
      if (item.connectionID !== connId || !this.covers(item.filePath, from)) continue
      const next = `${to}${item.filePath.slice(from.length)}`
      if (next === item.filePath) continue
      updateFavoritePath(database.connection, item.id, next, fileNameOf(next))
      changed = true
    }
    if (changed) this.publish()
  }

  /** 删除 / 跨源移动：移除条目本身及其子路径的收藏 */
  removePath(connId: string, path: string): void {
    let changed = false
    for (const item of this.list()) {
      if (item.connectionID !== connId || !this.covers(item.filePath, path)) continue
      deleteFavorite(database.connection, item.id)
      changed = true
    }
    if (changed) {
      this.publish()
      logger.info('storage', `清理收藏 ${path}`)
    }
  }
}

export const favorites = new FavoriteService()
