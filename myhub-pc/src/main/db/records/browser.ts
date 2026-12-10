import { randomUUID } from 'node:crypto'
import type { SqlDatabase } from '../driver'
import type { BrowserBookmark, BrowserHistoryItem, BrowserShortcut } from '@shared/browser'

interface BookmarkRow {
  id: string
  title: string
  url: string
  favicon: string | null
  createdAt: number
}

interface HistoryRow {
  id: number
  title: string
  url: string
  favicon: string | null
  visitedAt: number
}

interface ShortcutRow {
  id: string
  title: string
  url: string
  sortOrder: number
}

function toBookmark(row: BookmarkRow): BrowserBookmark {
  return {
    id: row.id,
    title: row.title,
    url: row.url,
    favicon: row.favicon,
    createdAt: row.createdAt
  }
}

function toShortcut(row: ShortcutRow): BrowserShortcut {
  return { id: row.id, title: row.title, url: row.url, sortOrder: row.sortOrder }
}

export function listBookmarks(db: SqlDatabase): BrowserBookmark[] {
  return db
    .prepare('SELECT id, title, url, favicon, createdAt FROM bookmark ORDER BY createdAt DESC')
    .all<BookmarkRow>()
    .map(toBookmark)
}

export function bookmarkByUrl(db: SqlDatabase, url: string): BrowserBookmark | null {
  const row = db
    .prepare('SELECT id, title, url, favicon, createdAt FROM bookmark WHERE url = ?')
    .get<BookmarkRow>(url)
  return row ? toBookmark(row) : null
}

/** 同 URL 收藏已存在时更新标题与图标（不新增重复项） */
export function upsertBookmark(
  db: SqlDatabase,
  input: { title: string; url: string; favicon?: string | null }
): BrowserBookmark {
  const existing = bookmarkByUrl(db, input.url)
  if (existing) {
    db.prepare('UPDATE bookmark SET title = ?, favicon = ? WHERE id = ?').run(
      input.title,
      input.favicon ?? existing.favicon,
      existing.id
    )
    return { ...existing, title: input.title, favicon: input.favicon ?? existing.favicon }
  }
  const record: BrowserBookmark = {
    id: randomUUID(),
    title: input.title,
    url: input.url,
    favicon: input.favicon ?? null,
    createdAt: Date.now()
  }
  db.prepare(
    'INSERT INTO bookmark (id, title, url, favicon, createdAt) VALUES (?, ?, ?, ?, ?)'
  ).run(record.id, record.title, record.url, record.favicon, record.createdAt)
  return record
}

export function updateBookmark(db: SqlDatabase, id: string, title: string, url: string): number {
  return db.prepare('UPDATE bookmark SET title = ?, url = ? WHERE id = ?').run(title, url, id)
    .changes
}

export function deleteBookmark(db: SqlDatabase, id: string): number {
  return db.prepare('DELETE FROM bookmark WHERE id = ?').run(id).changes
}

export function listHistory(db: SqlDatabase, limit = 800): BrowserHistoryItem[] {
  return db
    .prepare(
      'SELECT id, title, url, favicon, visitedAt FROM browserHistory ORDER BY visitedAt DESC LIMIT ?'
    )
    .all<HistoryRow>(limit)
    .map((row) => ({
      id: row.id,
      title: row.title,
      url: row.url,
      favicon: row.favicon,
      visitedAt: row.visitedAt
    }))
}

export function insertHistory(
  db: SqlDatabase,
  input: { title: string; url: string; favicon?: string | null; visitedAt?: number }
): number {
  return db
    .prepare('INSERT INTO browserHistory (title, url, favicon, visitedAt) VALUES (?, ?, ?, ?)')
    .run(input.title, input.url, input.favicon ?? null, input.visitedAt ?? Date.now())
    .lastInsertRowid
}

export function deleteHistory(db: SqlDatabase, ids: number[]): number {
  if (ids.length === 0) return 0
  const statement = db.prepare('DELETE FROM browserHistory WHERE id = ?')
  let changes = 0
  for (const id of ids) changes += statement.run(id).changes
  return changes
}

export function clearHistory(db: SqlDatabase): number {
  return db.prepare('DELETE FROM browserHistory').run().changes
}

/** 页面标题/图标晚于导航到达：回填最近一条历史记录 */
export function updateHistoryMeta(
  db: SqlDatabase,
  id: number,
  title: string,
  favicon: string | null
): number {
  return db
    .prepare('UPDATE browserHistory SET title = ?, favicon = COALESCE(?, favicon) WHERE id = ?')
    .run(title, favicon, id).changes
}

/** 清理过早历史，避免无限增长（保留最近 5000 条） */
export function trimHistory(db: SqlDatabase, keep = 5000): number {
  return db
    .prepare(
      `DELETE FROM browserHistory WHERE id NOT IN (
         SELECT id FROM browserHistory ORDER BY visitedAt DESC LIMIT ?
       )`
    )
    .run(keep).changes
}

export function listShortcuts(db: SqlDatabase): BrowserShortcut[] {
  return db
    .prepare('SELECT id, title, url, sortOrder FROM browserShortcut ORDER BY sortOrder ASC')
    .all<ShortcutRow>()
    .map(toShortcut)
}

export function countShortcuts(db: SqlDatabase): number {
  return (
    db.prepare('SELECT COUNT(*) AS count FROM browserShortcut').get<{ count: number }>()?.count ?? 0
  )
}

export function insertShortcut(
  db: SqlDatabase,
  input: { title: string; url: string; sortOrder?: number }
): BrowserShortcut {
  const record: BrowserShortcut = {
    id: randomUUID(),
    title: input.title,
    url: input.url,
    sortOrder:
      input.sortOrder ??
      (db
        .prepare('SELECT COALESCE(MAX(sortOrder), -1) AS max FROM browserShortcut')
        .get<{ max: number }>()?.max ?? -1) + 1
  }
  db.prepare('INSERT INTO browserShortcut (id, title, url, sortOrder) VALUES (?, ?, ?, ?)').run(
    record.id,
    record.title,
    record.url,
    record.sortOrder
  )
  return record
}

export function updateShortcut(
  db: SqlDatabase,
  input: { id: string; title: string; url: string }
): number {
  return db
    .prepare('UPDATE browserShortcut SET title = ?, url = ? WHERE id = ?')
    .run(input.title, input.url, input.id).changes
}

export function deleteShortcut(db: SqlDatabase, id: string): number {
  return db.prepare('DELETE FROM browserShortcut WHERE id = ?').run(id).changes
}

/** 拖拽排序：按给定顺序重写 sortOrder（缺失项保持原相对顺序追加） */
export function reorderShortcuts(db: SqlDatabase, ids: string[]): void {
  const statement = db.prepare('UPDATE browserShortcut SET sortOrder = ? WHERE id = ?')
  ids.forEach((id, index) => statement.run(index, id))
}

export function seedShortcuts(
  db: SqlDatabase,
  items: ReadonlyArray<{ title: string; url: string }>
): number {
  const statement = db.prepare(
    'INSERT INTO browserShortcut (id, title, url, sortOrder) VALUES (?, ?, ?, ?)'
  )
  items.forEach((item, index) => statement.run(randomUUID(), item.title, item.url, index))
  return items.length
}
