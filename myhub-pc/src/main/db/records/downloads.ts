/** 离线下载队列仓储（PC-606）：downloadTask 表读写 */
import type { SqlDatabase } from '../driver'
import type { DownloadStatus, DownloadTaskView } from '@shared/downloads'

interface DownloadRow {
  id: string
  connectionID: string
  connectionName: string | null
  remotePath: string
  localPath: string
  name: string
  status: string
  progress: number
  bytesReceived: number
  bytesTotal: number
  error: string
  createdAt: number
  updatedAt: number
}

const STATUSES: readonly DownloadStatus[] = [
  'queued',
  'running',
  'paused',
  'done',
  'failed',
  'cancelled'
]

function toStatus(value: string): DownloadStatus {
  return (STATUSES as readonly string[]).includes(value) ? (value as DownloadStatus) : 'queued'
}

function toView(row: DownloadRow): DownloadTaskView {
  return {
    id: row.id,
    connId: row.connectionID,
    connectionName: row.connectionName ?? '',
    path: row.remotePath,
    name: row.name || row.remotePath.slice(row.remotePath.lastIndexOf('/') + 1),
    localPath: row.localPath,
    status: toStatus(row.status),
    received: Math.max(0, Number(row.bytesReceived) || 0),
    total: Math.max(0, Number(row.bytesTotal) || 0),
    ...(row.error ? { error: row.error } : {}),
    createdAt: Number(row.createdAt) || 0,
    updatedAt: Number(row.updatedAt) || 0
  }
}

const SELECT = `
  SELECT d.id, d.connectionID, c.name AS connectionName, d.remotePath, d.localPath,
         d.name, d.status, d.progress, d.bytesReceived, d.bytesTotal, d.error,
         d.createdAt, d.updatedAt
  FROM downloadTask d
  LEFT JOIN connection c ON c.id = d.connectionID
`

export function listDownloadTasks(db: SqlDatabase): DownloadTaskView[] {
  return db.prepare(`${SELECT} ORDER BY d.createdAt ASC`).all<DownloadRow>().map(toView)
}

export function readDownloadTask(db: SqlDatabase, id: string): DownloadTaskView | null {
  const row = db.prepare(`${SELECT} WHERE d.id = ?`).get<DownloadRow>(id)
  return row ? toView(row) : null
}

export function insertDownloadTask(
  db: SqlDatabase,
  task: {
    id: string
    connId: string
    path: string
    localPath: string
    name: string
    total: number
    createdAt: number
  }
): void {
  db.prepare(
    `INSERT INTO downloadTask
       (id, connectionID, remotePath, localPath, name, status, progress,
        bytesReceived, bytesTotal, error, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, 'queued', 0, 0, ?, '', ?, ?)`
  ).run(
    task.id,
    task.connId,
    task.path,
    task.localPath,
    task.name,
    Math.max(0, task.total),
    task.createdAt,
    task.createdAt
  )
}

export function updateDownloadTask(
  db: SqlDatabase,
  id: string,
  patch: {
    status?: DownloadStatus
    received?: number
    total?: number
    localPath?: string
    error?: string
  }
): void {
  const sets: string[] = ['updatedAt = ?']
  const params: Array<string | number> = [Date.now()]
  if (patch.status !== undefined) {
    sets.push('status = ?')
    params.push(patch.status)
  }
  if (patch.received !== undefined) {
    sets.push('bytesReceived = ?', 'progress = ?')
    params.push(Math.max(0, Math.round(patch.received)))
    const total = patch.total
    params.push(total && total > 0 ? Math.min(1, patch.received / total) : 0)
  }
  if (patch.total !== undefined) {
    sets.push('bytesTotal = ?')
    params.push(Math.max(0, Math.round(patch.total)))
  }
  if (patch.localPath !== undefined) {
    sets.push('localPath = ?')
    params.push(patch.localPath)
  }
  if (patch.error !== undefined) {
    sets.push('error = ?')
    params.push(patch.error)
  }
  params.push(id)
  db.prepare(`UPDATE downloadTask SET ${sets.join(', ')} WHERE id = ?`).run(...params)
}

export function deleteDownloadTask(db: SqlDatabase, id: string): void {
  db.prepare('DELETE FROM downloadTask WHERE id = ?').run(id)
}

export function deleteFinishedDownloadTasks(db: SqlDatabase): number {
  const result = db
    .prepare(`DELETE FROM downloadTask WHERE status IN ('done', 'cancelled', 'failed')`)
    .run()
  return result.changes
}

/** 启动时把上次异常退出遗留的 running 归队，避免任务永远卡在「下载中」 */
export function resetRunningDownloadTasks(db: SqlDatabase): void {
  db.prepare(
    `UPDATE downloadTask SET status = 'queued', updatedAt = ? WHERE status = 'running'`
  ).run(Date.now())
}
