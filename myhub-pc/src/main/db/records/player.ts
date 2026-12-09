/** 播放相关仓储：mediaProbe 缓存 + readingProgress 写入（§5.3） */
import type { SqlDatabase } from '../driver'
import type { MediaProbe } from '@shared/player'

interface ProbeRow {
  probeJSON: string
  fileSize: number
  modTime: number
}

/** 键含文件指纹：size / modTime 变化即视为未命中 */
export function readProbe(
  db: SqlDatabase,
  connectionID: string,
  filePath: string,
  fileSize: number,
  modTime: number
): MediaProbe | null {
  const row = db
    .prepare(
      'SELECT probeJSON, fileSize, modTime FROM mediaProbe WHERE connectionID = ? AND filePath = ?'
    )
    .get<ProbeRow>(connectionID, filePath)
  if (!row) return null
  if (row.fileSize !== fileSize || row.modTime !== modTime) return null
  try {
    const parsed = JSON.parse(row.probeJSON) as MediaProbe
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.video)) return null
    return parsed
  } catch {
    return null
  }
}

export function writeProbe(
  db: SqlDatabase,
  connectionID: string,
  filePath: string,
  fileSize: number,
  modTime: number,
  probe: MediaProbe
): void {
  db.prepare(
    `INSERT INTO mediaProbe (connectionID, filePath, fileSize, modTime, probeJSON)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(connectionID, filePath) DO UPDATE SET
       fileSize = excluded.fileSize,
       modTime = excluded.modTime,
       probeJSON = excluded.probeJSON`
  ).run(connectionID, filePath, fileSize, modTime, JSON.stringify(probe))
}

export function deleteProbePath(db: SqlDatabase, connectionID: string, path: string): void {
  db.prepare('DELETE FROM mediaProbe WHERE connectionID = ? AND filePath = ?').run(
    connectionID,
    path
  )
  db.prepare(`DELETE FROM mediaProbe WHERE connectionID = ? AND filePath LIKE ? ESCAPE '\\'`).run(
    connectionID,
    `${path.replace(/[\\%_]/g, (token) => `\\${token}`)}/%`
  )
}

export interface PlayerProgressPayload {
  currentTime: number
  duration: number
  percent: number
  finished: boolean
}

interface ProgressRow {
  progressJSON: string
}

export function readPlayerProgress(
  db: SqlDatabase,
  connectionID: string,
  filePath: string
): PlayerProgressPayload | null {
  const row = db
    .prepare('SELECT progressJSON FROM readingProgress WHERE connectionID = ? AND filePath = ?')
    .get<ProgressRow>(connectionID, filePath)
  if (!row) return null
  try {
    const parsed = JSON.parse(row.progressJSON) as Partial<PlayerProgressPayload>
    const currentTime = Number(parsed.currentTime)
    const duration = Number(parsed.duration)
    if (!Number.isFinite(currentTime)) return null
    return {
      currentTime: Math.max(0, currentTime),
      duration: Number.isFinite(duration) ? Math.max(0, duration) : 0,
      percent: Number.isFinite(parsed.percent) ? Number(parsed.percent) : 0,
      finished: parsed.finished === true
    }
  } catch {
    return null
  }
}

export function writePlayerProgress(
  db: SqlDatabase,
  input: {
    connectionID: string
    filePath: string
    mediaType: string
    title: string
    cover: string | null
    fileSize: number
    modTime: number
    progress: PlayerProgressPayload
  }
): void {
  const now = Date.now()
  db.prepare(
    `INSERT INTO readingProgress
       (connectionID, filePath, mediaType, title, cover, progressJSON, percent, finished,
        updatedAt, fileSize, modTime)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(connectionID, filePath) DO UPDATE SET
       mediaType = excluded.mediaType,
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
    input.mediaType,
    input.title,
    input.cover,
    JSON.stringify(input.progress),
    input.progress.percent,
    input.progress.finished ? 1 : 0,
    now,
    input.fileSize,
    input.modTime
  )
}
