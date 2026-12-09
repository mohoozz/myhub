/** 漫画阅读进度仓储（PC-207）：与小说共用 readingProgress，progresJSON 以 kind 区分 */
import type { SqlDatabase } from '../driver'
import type { ComicProgressAnchor } from '@shared/comic'

interface ProgressRow {
  progressJSON: string
}

export function readComicProgress(
  db: SqlDatabase,
  connectionID: string,
  filePath: string
): ComicProgressAnchor | null {
  const row = db
    .prepare('SELECT progressJSON FROM readingProgress WHERE connectionID = ? AND filePath = ?')
    .get<ProgressRow>(connectionID, filePath)
  if (!row) return null
  try {
    const parsed = JSON.parse(row.progressJSON) as Partial<ComicProgressAnchor>
    if (parsed.kind && parsed.kind !== 'comic') return null
    const pageIndex = Number(parsed.pageIndex)
    if (!Number.isFinite(pageIndex)) return null
    return {
      kind: 'comic',
      pageIndex: Math.max(0, Math.floor(pageIndex)),
      pageName: String(parsed.pageName ?? ''),
      percent: Math.max(0, Math.min(1, Number(parsed.percent) || 0)),
      fingerprint: String(parsed.fingerprint ?? ''),
      totalPages: Math.max(0, Math.floor(Number(parsed.totalPages) || 0))
    }
  } catch {
    return null
  }
}

export interface ComicProgressInput {
  connectionID: string
  filePath: string
  title: string
  cover: string | null
  fileSize: number
  modTime: number
  anchor: ComicProgressAnchor
  percent: number
  finished: boolean
}

export function writeComicProgress(db: SqlDatabase, input: ComicProgressInput): void {
  const now = Date.now()
  db.prepare(
    `INSERT INTO readingProgress
       (connectionID, filePath, mediaType, title, cover, progressJSON, percent, finished,
        updatedAt, fileSize, modTime)
     VALUES (?, ?, 'comic', ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(connectionID, filePath) DO UPDATE SET
       mediaType = 'comic',
       title = excluded.title,
       cover = excluded.cover,
       progressJSON = excluded.progressJSON,
       percent = excluded.percent,
       finished = excluded.finished,
       updatedAt = excluded.updatedAt,
       fileSize = excluded.fileSize,
       modTime = excluded.modTime`
  ).run(
    input.connectionID,
    input.filePath,
    input.title,
    input.cover,
    JSON.stringify(input.anchor),
    Math.max(0, Math.min(1, input.percent)),
    input.finished ? 1 : 0,
    now,
    input.fileSize,
    input.modTime
  )
}
