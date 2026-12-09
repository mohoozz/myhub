/** 小说索引与阅读进度仓储（PC-205 / PC-206） */
import type { SqlDatabase } from '../driver'
import type { NovelAnchor, NovelIndexPayload } from '@shared/novel'
import type { TextEncoding } from '@shared/types'

export interface NovelIndexRow {
  encoding: TextEncoding
  payload: NovelIndexPayload
  fileSize: number
  modTime: number
}

interface IndexRow {
  encoding: string
  chaptersJSON: string
  fileSize: number
  modTime: number
}

/** 读取索引；JSON 损坏时返回 null，由调用方重建 */
export function readNovelIndex(
  db: SqlDatabase,
  connectionID: string,
  filePath: string
): NovelIndexRow | null {
  const row = db
    .prepare(
      `SELECT encoding, chaptersJSON, fileSize, modTime FROM novelIndex
       WHERE connectionID = ? AND filePath = ?`
    )
    .get<IndexRow>(connectionID, filePath)
  if (!row) return null
  try {
    const payload = JSON.parse(row.chaptersJSON) as NovelIndexPayload
    if (!payload || !Array.isArray(payload.chapters) || payload.chapters.length === 0) return null
    return {
      encoding: row.encoding as TextEncoding,
      payload,
      fileSize: row.fileSize,
      modTime: row.modTime
    }
  } catch {
    return null
  }
}

export function writeNovelIndex(
  db: SqlDatabase,
  connectionID: string,
  filePath: string,
  fileSize: number,
  modTime: number,
  payload: NovelIndexPayload
): void {
  db.prepare(
    `INSERT INTO novelIndex (connectionID, filePath, encoding, chaptersJSON, fileSize, modTime)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(connectionID, filePath) DO UPDATE SET
       encoding = excluded.encoding,
       chaptersJSON = excluded.chaptersJSON,
       fileSize = excluded.fileSize,
       modTime = excluded.modTime`
  ).run(connectionID, filePath, payload.encoding, JSON.stringify(payload), fileSize, modTime)
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (token) => `\\${token}`)
}

export function deleteNovelIndexPath(db: SqlDatabase, connectionID: string, path: string): number {
  const exact = db
    .prepare('DELETE FROM novelIndex WHERE connectionID = ? AND filePath = ?')
    .run(connectionID, path)
  const prefix = db
    .prepare(`DELETE FROM novelIndex WHERE connectionID = ? AND filePath LIKE ? ESCAPE '\\'`)
    .run(connectionID, `${escapeLike(path)}/%`)
  return exact.changes + prefix.changes
}

export function renameNovelIndexPath(
  db: SqlDatabase,
  connectionID: string,
  from: string,
  to: string
): number {
  const exact = db
    .prepare('UPDATE novelIndex SET filePath = ? WHERE connectionID = ? AND filePath = ?')
    .run(to, connectionID, from)
  const prefix = db
    .prepare(
      `UPDATE novelIndex SET filePath = ? || substr(filePath, ?)
       WHERE connectionID = ? AND filePath LIKE ? ESCAPE '\\'`
    )
    .run(to, from.length + 1, connectionID, `${escapeLike(from)}/%`)
  return exact.changes + prefix.changes
}

interface ProgressRow {
  progressJSON: string
}

/** 读取小说锚点；仅接受结构完整的锚点对象 */
export function readNovelAnchor(
  db: SqlDatabase,
  connectionID: string,
  filePath: string
): NovelAnchor | null {
  const row = db
    .prepare('SELECT progressJSON FROM readingProgress WHERE connectionID = ? AND filePath = ?')
    .get<ProgressRow>(connectionID, filePath)
  if (!row) return null
  try {
    const parsed = JSON.parse(row.progressJSON) as Partial<NovelAnchor> & { kind?: string }
    if (parsed.kind && parsed.kind !== 'novel') return null
    const chapterIndex = Number(parsed.chapterIndex)
    if (Number.isFinite(chapterIndex) && parsed.paragraphIndex !== undefined) {
      return {
        chapterIndex: Math.max(0, Math.floor(chapterIndex)),
        chapterTitle: String(parsed.chapterTitle ?? ''),
        paragraphIndex: Math.max(0, Math.floor(Number(parsed.paragraphIndex) || 0)),
        characterOffset: Math.max(0, Math.floor(Number(parsed.characterOffset) || 0)),
        chapterCharOffset: Math.max(0, Math.floor(Number(parsed.chapterCharOffset) || 0)),
        textAfter: String(parsed.textAfter ?? ''),
        percent: Math.max(0, Math.min(1, Number(parsed.percent) || 0)),
        fingerprint: String(parsed.fingerprint ?? ''),
        ...(parsed.byteOffset === undefined
          ? {}
          : { byteOffset: Math.max(0, Math.floor(Number(parsed.byteOffset) || 0)) })
      }
    }
    // iOS 旧版仅有全局字节偏移：交给调用方按章起点换算
    if (parsed.byteOffset !== undefined) {
      return {
        chapterIndex: -1,
        chapterTitle: '',
        paragraphIndex: 0,
        characterOffset: 0,
        chapterCharOffset: 0,
        textAfter: '',
        percent: Math.max(0, Math.min(1, Number(parsed.percent) || 0)),
        fingerprint: String(parsed.fingerprint ?? ''),
        byteOffset: Math.max(0, Math.floor(Number(parsed.byteOffset) || 0))
      }
    }
    return null
  } catch {
    return null
  }
}

export interface NovelProgressInput {
  connectionID: string
  filePath: string
  title: string
  cover: string | null
  fileSize: number
  modTime: number
  anchor: NovelAnchor
  percent: number
  finished: boolean
}

export function writeNovelProgress(db: SqlDatabase, input: NovelProgressInput): void {
  const now = Date.now()
  db.prepare(
    `INSERT INTO readingProgress
       (connectionID, filePath, mediaType, title, cover, progressJSON, percent, finished,
        updatedAt, fileSize, modTime)
     VALUES (?, ?, 'novel', ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(connectionID, filePath) DO UPDATE SET
       mediaType = 'novel',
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
