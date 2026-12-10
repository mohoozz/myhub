/**
 * 删除撤销日志（§14.25）：移入回收站时暂存被清理的收藏 / 阅读进度，
 * 5s 撤销或回收站还原时按**原 id** 回插。只驻留内存——回收站文件本身仍在，
 * 进程重启后按「文件还原、记录不恢复」的老行为处理。
 */
import type { FavoriteItem } from '@shared/types'
import type { ProgressSnapshotRow } from '../db/records/progress'

export interface DeletedSnapshot {
  /** 目录场景可能有多条（自身 + 子项） */
  favorites: FavoriteItem[]
  progress: ProgressSnapshotRow[]
}

/** 上限防止长时间运行累积（每条几 KB，200 条足够覆盖撤销窗口） */
const LIMIT = 200
const entries = new Map<string, DeletedSnapshot>()

function keyOf(connId: string, trashId: string): string {
  return `${connId}|${trashId.replace(/[/\\]/g, '')}`
}

export function stashSnapshot(connId: string, trashId: string, snapshot: DeletedSnapshot): void {
  if (!trashId) return
  const key = keyOf(connId, trashId)
  entries.delete(key)
  entries.set(key, snapshot)
  while (entries.size > LIMIT) {
    const oldest = entries.keys().next()
    if (oldest.done) break
    entries.delete(oldest.value)
  }
}

/** 取出并移除：一次撤销只回插一次，避免重复还原时写入重复行 */
export function takeSnapshot(connId: string, trashId: string): DeletedSnapshot | null {
  const key = keyOf(connId, trashId)
  const snapshot = entries.get(key)
  if (!snapshot) return null
  entries.delete(key)
  return snapshot
}

/** 彻底删除 / 回收站清空后不再有还原机会，丢弃对应快照 */
export function dropSnapshot(connId: string, trashId: string): void {
  entries.delete(keyOf(connId, trashId))
}

export function clearSnapshots(connId?: string): void {
  if (!connId) {
    entries.clear()
    return
  }
  const prefix = `${connId}|`
  for (const key of [...entries.keys()]) {
    if (key.startsWith(prefix)) entries.delete(key)
  }
}
