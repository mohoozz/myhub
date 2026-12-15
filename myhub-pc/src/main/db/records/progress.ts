import type { ProgressSnapshot } from '@shared/types'
import type { SqlDatabase } from '../driver'

export interface ProgressSummary {
  percent: number
  finished: boolean
}

interface ProgressRow {
  filePath: string
  percent: number
  finished: number
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (token) => `\\${token}`)
}

/**
 * 目录内直接子项的进度摘要（浏览页环形进度角标）。
 * 只取一级子项：前缀命中后再按「剩余部分不含 /」过滤。
 */
export function progressByDir(
  db: SqlDatabase,
  connectionID: string,
  dir: string
): Record<string, ProgressSummary> {
  const prefix = dir === '/' ? '/' : `${dir}/`
  const rows = db
    .prepare(
      `SELECT filePath, percent, finished FROM readingProgress
       WHERE connectionID = ? AND filePath LIKE ? ESCAPE '\\'`
    )
    .all<ProgressRow>(connectionID, `${escapeLike(prefix)}%`)

  const result: Record<string, ProgressSummary> = {}
  const prefixLength = prefix.length
  for (const row of rows) {
    const rest = row.filePath.slice(prefixLength)
    if (!rest || rest.includes('/')) continue
    result[row.filePath] = { percent: row.percent, finished: row.finished === 1 }
  }
  return result
}

export interface ProgressRowFull {
  connectionID: string
  filePath: string
  mediaType: string
  title: string
  cover: string | null
  percent: number
  finished: boolean
  updatedAt: number
  fileSize: number
  modTime: number
  progressJSON: string
}

interface RawProgressRow {
  connectionID: string
  filePath: string
  mediaType: string
  title: string
  cover: string | null
  percent: number
  finished: number
  updatedAt: number
  fileSize: number
  modTime: number
  progressJSON: string
}

/** 「正在阅读」列表（PC-209）：一次查全所需字段，指纹直接取库内行 */
export function recentProgress(db: SqlDatabase, limit = 200): ProgressRowFull[] {
  const rows = db
    .prepare(
      `SELECT connectionID, filePath, mediaType, title, cover, percent, finished,
              updatedAt, fileSize, modTime, progressJSON
       FROM readingProgress ORDER BY updatedAt DESC LIMIT ?`
    )
    .all<RawProgressRow>(limit)
  return rows.map((row) => ({
    connectionID: row.connectionID,
    filePath: row.filePath,
    mediaType: row.mediaType,
    title: row.title,
    cover: row.cover,
    percent: row.percent,
    finished: row.finished === 1,
    updatedAt: row.updatedAt,
    fileSize: row.fileSize,
    modTime: row.modTime,
    progressJSON: row.progressJSON
  }))
}

export function progressOf(
  db: SqlDatabase,
  connectionID: string,
  filePath: string
): ProgressRowFull | null {
  const row = db
    .prepare(
      `SELECT connectionID, filePath, mediaType, title, cover, percent, finished,
              updatedAt, fileSize, modTime, progressJSON
       FROM readingProgress WHERE connectionID = ? AND filePath = ?`
    )
    .get<RawProgressRow>(connectionID, filePath)
  if (!row) return null
  return {
    connectionID: row.connectionID,
    filePath: row.filePath,
    mediaType: row.mediaType,
    title: row.title,
    cover: row.cover,
    percent: row.percent,
    finished: row.finished === 1,
    updatedAt: row.updatedAt,
    fileSize: row.fileSize,
    modTime: row.modTime,
    progressJSON: row.progressJSON
  }
}

/** 删除单条阅读记录（只清进度；批量删除由调用方逐条调用） */
export function deleteProgressRecord(
  db: SqlDatabase,
  connectionID: string,
  filePath: string
): number {
  return db
    .prepare('DELETE FROM readingProgress WHERE connectionID = ? AND filePath = ?')
    .run(connectionID, filePath).changes
}

/** 静默校正：外部改动后刷新指纹（不改百分比与锚点） */
export function updateProgressStat(
  db: SqlDatabase,
  connectionID: string,
  filePath: string,
  fileSize: number,
  modTime: number
): number {
  return db
    .prepare(
      'UPDATE readingProgress SET fileSize = ?, modTime = ? WHERE connectionID = ? AND filePath = ?'
    )
    .run(fileSize, modTime, connectionID, filePath).changes
}

/** 删除/移动后同步阅读记录：目录场景按前缀一并改写（PC-106） */
export function renameProgressPath(
  db: SqlDatabase,
  connectionID: string,
  from: string,
  to: string
): number {
  // 目标路径若残留旧记录（已不存在文件的历史进度），先清理，避免唯一索引冲突中断改名
  db.prepare(
    `DELETE FROM readingProgress
     WHERE connectionID = ? AND (filePath = ? OR filePath LIKE ? ESCAPE '\\')`
  ).run(connectionID, to, `${escapeLike(to)}/%`)
  const exact = db
    .prepare(
      'UPDATE readingProgress SET filePath = ?, updatedAt = ? WHERE connectionID = ? AND filePath = ?'
    )
    .run(to, Date.now(), connectionID, from)
  const prefix = db
    .prepare(
      `UPDATE readingProgress SET filePath = ? || substr(filePath, ?), updatedAt = ?
       WHERE connectionID = ? AND filePath LIKE ? ESCAPE '\\'`
    )
    .run(to, from.length + 1, Date.now(), connectionID, `${escapeLike(from)}/%`)
  return exact.changes + prefix.changes
}

export function deleteProgressPath(db: SqlDatabase, connectionID: string, path: string): number {
  const exact = db
    .prepare('DELETE FROM readingProgress WHERE connectionID = ? AND filePath = ?')
    .run(connectionID, path)
  const prefix = db
    .prepare(`DELETE FROM readingProgress WHERE connectionID = ? AND filePath LIKE ? ESCAPE '\\'`)
    .run(connectionID, `${escapeLike(path)}/%`)
  return exact.changes + prefix.changes
}

/** 删除前的阅读进度快照（§14.25 撤销）：含自增 id，目录场景带上子路径 */
export type ProgressSnapshotRow = ProgressSnapshot

interface RawSnapshotRow extends Omit<ProgressSnapshotRow, 'connectionID'> {
  connectionID: string
}

/** 单条记录精确快照（不含子路径），用于「删除阅读记录」的撤销 */
export function snapshotProgressExact(
  db: SqlDatabase,
  connectionID: string,
  filePath: string
): ProgressSnapshotRow[] {
  return db
    .prepare(
      `SELECT id, connectionID, filePath, mediaType, title, cover, progressJSON,
              percent, finished, updatedAt, fileSize, modTime
       FROM readingProgress
       WHERE connectionID = ? AND filePath = ?`
    )
    .all<RawSnapshotRow>(connectionID, filePath)
}

export function snapshotProgressPath(
  db: SqlDatabase,
  connectionID: string,
  path: string
): ProgressSnapshotRow[] {
  return db
    .prepare(
      `SELECT id, connectionID, filePath, mediaType, title, cover, progressJSON,
              percent, finished, updatedAt, fileSize, modTime
       FROM readingProgress
       WHERE connectionID = ? AND (filePath = ? OR filePath LIKE ? ESCAPE '\\')
       ORDER BY id`
    )
    .all<RawSnapshotRow>(connectionID, path, `${escapeLike(path)}/%`)
}

/**
 * 撤销回插：保留原 id 与更新时间；同 id / 同路径已有记录时丢弃（不覆盖新产生的进度）。
 * 返回实际插入条数。
 */
export function restoreProgressSnapshots(db: SqlDatabase, rows: ProgressSnapshotRow[]): number {
  if (rows.length === 0) return 0
  const statement = db.prepare(
    `INSERT INTO readingProgress
       (id, connectionID, filePath, mediaType, title, cover, progressJSON, percent, finished,
        updatedAt, fileSize, modTime)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`
  )
  let inserted = 0
  for (const row of rows) {
    inserted += statement.run(
      row.id,
      row.connectionID,
      row.filePath,
      row.mediaType,
      row.title,
      row.cover,
      row.progressJSON,
      row.percent,
      row.finished,
      row.updatedAt,
      row.fileSize,
      row.modTime
    ).changes
  }
  return inserted
}
