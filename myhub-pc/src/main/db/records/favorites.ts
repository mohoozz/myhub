import type { FavoriteItem, MediaType } from '@shared/types'
import { fileNameOf } from '../../storage/path'
import type { SqlDatabase } from '../driver'

interface FavoriteRow {
  id: string
  connectionID: string
  filePath: string
  mediaType: string
  size: number
  modTime: number
  createdAt: number
  name: string
  isDir: number
  connectionName: string | null
}

function toFavorite(row: FavoriteRow): FavoriteItem {
  return {
    id: row.id,
    connectionID: row.connectionID,
    connectionName: row.connectionName ?? '已删除的连接源',
    filePath: row.filePath,
    name: row.name || fileNameOf(row.filePath),
    isDir: row.isDir === 1,
    mediaType: row.mediaType as MediaType,
    size: row.size,
    modTime: row.modTime,
    createdAt: row.createdAt
  }
}

export function listFavorites(db: SqlDatabase): FavoriteItem[] {
  const rows = db
    .prepare(
      `SELECT f.id, f.connectionID, f.filePath, f.mediaType, f.size, f.modTime, f.createdAt,
              f.name, f.isDir, c.name AS connectionName
       FROM favorite f LEFT JOIN connection c ON c.id = f.connectionID
       ORDER BY f.createdAt DESC`
    )
    .all<FavoriteRow>()
  return rows.map(toFavorite)
}

export function findFavorite(
  db: SqlDatabase,
  connectionID: string,
  filePath: string
): FavoriteItem | null {
  const row = db
    .prepare(
      `SELECT f.id, f.connectionID, f.filePath, f.mediaType, f.size, f.modTime, f.createdAt,
              f.name, f.isDir, c.name AS connectionName
       FROM favorite f LEFT JOIN connection c ON c.id = f.connectionID
       WHERE f.connectionID = ? AND f.filePath = ?`
    )
    .get<FavoriteRow>(connectionID, filePath)
  return row ? toFavorite(row) : null
}

export function insertFavorite(
  db: SqlDatabase,
  item: {
    id: string
    connectionID: string
    filePath: string
    mediaType: MediaType
    size: number
    modTime: number
    name: string
    isDir: boolean
    createdAt: number
  }
): void {
  db.prepare(
    `INSERT INTO favorite (id, connectionID, filePath, mediaType, size, modTime, name, isDir, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    item.id,
    item.connectionID,
    item.filePath,
    item.mediaType,
    item.size,
    item.modTime,
    item.name,
    item.isDir ? 1 : 0,
    item.createdAt
  )
}

export function deleteFavorite(db: SqlDatabase, id: string): void {
  db.prepare('DELETE FROM favorite WHERE id = ?').run(id)
}

/**
 * 撤销删除时按原 id 回插（§14.25）。
 * 唯一冲突（同 id 或同 `connectionID + filePath` 已有行）时丢弃，不覆盖现有收藏。
 * 返回是否真的插入。
 */
export function insertFavoriteIfAbsent(
  db: SqlDatabase,
  item: {
    id: string
    connectionID: string
    filePath: string
    mediaType: MediaType
    size: number
    modTime: number
    name: string
    isDir: boolean
    createdAt: number
  }
): boolean {
  const result = db
    .prepare(
      `INSERT INTO favorite (id, connectionID, filePath, mediaType, size, modTime, name, isDir, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`
    )
    .run(
      item.id,
      item.connectionID,
      item.filePath,
      item.mediaType,
      item.size,
      item.modTime,
      item.name,
      item.isDir ? 1 : 0,
      item.createdAt
    )
  return result.changes > 0
}

/** 重命名 / 移动后同步收藏路径与展示名，避免星标与「定位到原路径」失效 */
export function updateFavoritePath(
  db: SqlDatabase,
  id: string,
  filePath: string,
  name: string
): void {
  db.prepare('UPDATE favorite SET filePath = ?, name = ? WHERE id = ?').run(filePath, name, id)
}

export function deleteFavoriteByPath(
  db: SqlDatabase,
  connectionID: string,
  filePath: string
): void {
  db.prepare('DELETE FROM favorite WHERE connectionID = ? AND filePath = ?').run(
    connectionID,
    filePath
  )
}
