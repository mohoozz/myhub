/**
 * 「正在阅读」服务（PC-209）。
 *
 * 列表直接读 readingProgress 行（含 fileSize/modTime 指纹），返回即出封面与进度，
 * 不在首屏路径上 stat；随后在后台对最近的记录做一次静默校正：
 * - 文件已消失（NotFound）→ 删除记录；
 * - 文件指纹变化 → 刷新 fileSize/modTime（封面键随之更新）。
 * 任一处变化统一广播 `evt:progress-changed`，渲染层防抖重取。
 */
import type { MediaType, ProgressSnapshot, ReadingProgressItem } from '@shared/types'
import { database } from '../db/database'
import {
  deleteProgressRecord,
  recentProgress,
  restoreProgressSnapshots,
  snapshotProgressExact,
  updateProgressStat,
  type ProgressRowFull
} from '../db/records/progress'
import { storageErrorShape } from '../storage/errors'
import { broadcast } from '../ipc/events'
import { logger } from '../utils/logger'
import { connections } from './connection-service'
import { directories } from './directory-service'

/** 单轮静默校正最多核对多少条（远程源逐条 stat，避免打扰首屏） */
const VERIFY_LIMIT = 12
/** 本轮写入后 10 秒内的记录不校正（进度上报可能正在滚动） */
const VERIFY_SKIP_RECENT_MS = 10_000
/** 首次列表返回后延迟校正，让渲染层先出画面 */
const VERIFY_DELAY_MS = 1200
/** 静默校正节流：播放中列表每 10s 重取一次，不必每次都 stat */
const VERIFY_INTERVAL_MS = 5 * 60_000

function parseProgress(json: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(json) as unknown
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function toItem(row: ProgressRowFull, connectionName: string): ReadingProgressItem {
  const percent = Number.isFinite(row.percent) ? Math.max(0, Math.min(1, row.percent)) : 0
  const item: ReadingProgressItem = {
    connectionID: row.connectionID,
    connectionName,
    filePath: row.filePath,
    mediaType: row.mediaType as MediaType,
    title: row.title,
    cover: row.cover,
    percent,
    finished: row.finished,
    updatedAt: row.updatedAt,
    fileSize: row.fileSize,
    modTime: row.modTime
  }
  const payload = parseProgress(row.progressJSON)
  if (!payload) return item
  if (row.mediaType === 'video' || row.mediaType === 'audio') {
    const currentTime = Number(payload.currentTime)
    if (Number.isFinite(currentTime) && currentTime > 0) {
      item.resumeAt = Math.max(0, currentTime)
    }
  } else if (row.mediaType === 'novel') {
    const chapterIndex = Number(payload.chapterIndex)
    if (Number.isFinite(chapterIndex) && chapterIndex >= 0) {
      item.chapterIndex = Math.floor(chapterIndex)
    }
  } else if (row.mediaType === 'comic') {
    const pageIndex = Number(payload.pageIndex)
    if (Number.isFinite(pageIndex) && pageIndex >= 0) {
      item.pageIndex = Math.floor(pageIndex)
    }
  }
  return item
}

class ReadingService {
  private verifying = false
  private timer: NodeJS.Timeout | null = null
  private lastVerifyAt = 0

  /** 列表：库内行即刻返回，同时安排一次后台静默校正 */
  list(): ReadingProgressItem[] {
    if (!database.isOpen()) return []
    const rows = recentProgress(database.connection)
    const names = new Map(connections.list().map((connection) => [connection.id, connection.name]))
    this.scheduleVerify(rows)
    return rows.map((row) => toItem(row, names.get(row.connectionID) ?? '未知连接'))
  }

  /** 删除阅读记录（只清进度，源文件保留）；附带被删快照供撤销 */
  remove(items: Array<{ connId: string; path: string }>): {
    removed: number
    snapshot: ProgressSnapshot[]
  } {
    if (!database.isOpen()) return { removed: 0, snapshot: [] }
    let removed = 0
    const snapshot: ProgressSnapshot[] = []
    for (const item of items) {
      if (!item || typeof item.connId !== 'string' || typeof item.path !== 'string') continue
      if (!item.connId || !item.path) continue
      const rows = snapshotProgressExact(database.connection, item.connId, item.path)
      const changes = deleteProgressRecord(database.connection, item.connId, item.path)
      if (changes > 0) {
        removed += changes
        snapshot.push(...rows)
      }
    }
    if (removed > 0) broadcast('evt:progress-changed', {})
    return { removed, snapshot }
  }

  /** 撤销删除：按原 id / 更新时间回插（同路径已有新进度时丢弃，不覆盖） */
  restore(rows: ProgressSnapshot[]): { restored: number } {
    if (!database.isOpen()) return { restored: 0 }
    const restored = restoreProgressSnapshots(database.connection, rows)
    if (restored > 0) broadcast('evt:progress-changed', {})
    return { restored }
  }

  private scheduleVerify(rows: ProgressRowFull[]): void {
    if (this.verifying || this.timer || rows.length === 0) return
    if (Date.now() - this.lastVerifyAt < VERIFY_INTERVAL_MS) return
    const now = Date.now()
    const targets = rows
      .filter((row) => now - row.updatedAt >= VERIFY_SKIP_RECENT_MS)
      .slice(0, VERIFY_LIMIT)
      .map((row) => ({
        connectionID: row.connectionID,
        filePath: row.filePath,
        fileSize: row.fileSize,
        modTime: row.modTime
      }))
    if (targets.length === 0) return
    this.lastVerifyAt = now
    this.timer = setTimeout(() => {
      this.timer = null
      void this.verify(targets)
    }, VERIFY_DELAY_MS)
    this.timer.unref?.()
  }

  private async verify(
    targets: Array<{
      connectionID: string
      filePath: string
      fileSize: number
      modTime: number
    }>
  ): Promise<void> {
    if (this.verifying || !database.isOpen()) return
    this.verifying = true
    let changed = false
    try {
      for (const target of targets) {
        try {
          const info = await directories.stat(target.connectionID, target.filePath)
          if (info.size === target.fileSize && info.modTime === target.modTime) continue
          updateProgressStat(
            database.connection,
            target.connectionID,
            target.filePath,
            info.size,
            info.modTime
          )
          changed = true
        } catch (error) {
          const shape = storageErrorShape(error)
          if (shape.code === 'NotFound') {
            deleteProgressRecord(database.connection, target.connectionID, target.filePath)
            changed = true
          }
          // 离线 / 认证失败等无法判定，保留记录
        }
      }
    } catch (error) {
      logger.debug(
        'storage',
        `阅读记录静默校正失败：${error instanceof Error ? error.message : String(error)}`
      )
    } finally {
      this.verifying = false
      if (changed) broadcast('evt:progress-changed', {})
    }
  }
}

export const reading = new ReadingService()
