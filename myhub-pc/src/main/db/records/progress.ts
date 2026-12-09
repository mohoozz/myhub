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
  filePath: string
  mediaType: string
  title: string
  percent: number
  finished: boolean
  updatedAt: number
}

interface RawProgressRow {
  filePath: string
  mediaType: string
  title: string
  percent: number
  finished: number
  updatedAt: number
}

/** 「正在阅读」列表（M3 使用，此处提供读取入口以便属性面板复用） */
export function recentProgress(db: SqlDatabase, limit = 200): ProgressRowFull[] {
  const rows = db
    .prepare(
      `SELECT filePath, mediaType, title, percent, finished, updatedAt
       FROM readingProgress ORDER BY updatedAt DESC LIMIT ?`
    )
    .all<RawProgressRow>(limit)
  return rows.map((row) => ({
    filePath: row.filePath,
    mediaType: row.mediaType,
    title: row.title,
    percent: row.percent,
    finished: row.finished === 1,
    updatedAt: row.updatedAt
  }))
}

export function progressOf(
  db: SqlDatabase,
  connectionID: string,
  filePath: string
): ProgressRowFull | null {
  const row = db
    .prepare(
      `SELECT filePath, mediaType, title, percent, finished, updatedAt
       FROM readingProgress WHERE connectionID = ? AND filePath = ?`
    )
    .get<RawProgressRow>(connectionID, filePath)
  if (!row) return null
  return {
    filePath: row.filePath,
    mediaType: row.mediaType,
    title: row.title,
    percent: row.percent,
    finished: row.finished === 1,
    updatedAt: row.updatedAt
  }
}

/** 删除/移动后同步阅读记录：目录场景按前缀一并改写（PC-106） */
export function renameProgressPath(
  db: SqlDatabase,
  connectionID: string,
  from: string,
  to: string
): number {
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
