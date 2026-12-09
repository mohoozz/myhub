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
import { fileNameOf, normalizeVirtualPath } from '../storage/path'
import { broadcast } from '../ipc/events'
import { logger } from '../utils/logger'
import { connections } from './connection-service'

/** 文件收藏（PC-107）：全局唯一数据源 + `evt:favorites-changed` 实时同步 */
class FavoriteService {
  list(): FavoriteItem[] {
    return listFavorites(database.connection)
  }

  private publish(): void {
    broadcast('evt:favorites-changed', this.list())
  }

  toggle(
    connId: string,
    rawPath: string,
    mediaType: MediaType,
    size: number,
    isDir: boolean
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
