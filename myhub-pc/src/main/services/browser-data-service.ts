/**
 * 浏览器数据（PC-403 / PC-402）：书签、历史、起始页快捷入口。
 * 所有入口都先确认数据库就绪，避免冷启动读到空表后表现为「功能没生效」。
 */
import { DEFAULT_BROWSER_SHORTCUTS } from '@shared/browser'
import type { BrowserBookmark, BrowserHistoryItem, BrowserShortcut } from '@shared/browser'
import { database } from '../db/database'
import {
  bookmarkByUrl,
  clearHistory,
  countShortcuts,
  deleteBookmark,
  deleteHistory,
  deleteShortcut,
  insertHistory,
  insertShortcut,
  listBookmarks,
  listHistory,
  listShortcuts,
  reorderShortcuts,
  seedShortcuts,
  trimHistory,
  updateBookmark,
  updateShortcut,
  upsertBookmark,
  updateHistoryMeta
} from '../db/records/browser'
import { logger } from '../utils/logger'
import { settings } from '../settings/store'
import { storedFavicon } from '../browser/favicon-cache'

function ensureDb() {
  if (!database.isOpen()) throw new Error('数据库尚未就绪，浏览器数据暂不可用')
  return database.connection
}

/** 库里可能残留旧版本的远端图标 URL：统一换成渲染层可加载的本地地址 */
function withLocalFavicon<T extends { favicon: string | null }>(item: T): T {
  return { ...item, favicon: storedFavicon(item.favicon) }
}

function matches(query: string | undefined, ...fields: Array<string | null>): boolean {
  const needle = (query ?? '').trim().toLowerCase()
  if (!needle) return true
  return fields.some((field) => (field ?? '').toLowerCase().includes(needle))
}

export class BrowserDataService {
  bookmarks(query?: string): BrowserBookmark[] {
    return listBookmarks(ensureDb())
      .map((item) => withLocalFavicon(item))
      .filter((item) => matches(query, item.title, item.url))
  }

  isBookmarked(url: string): boolean {
    if (!url) return false
    try {
      return bookmarkByUrl(ensureDb(), url) !== null
    } catch {
      return false
    }
  }

  addBookmark(input: { title: string; url: string; favicon?: string | null }): BrowserBookmark {
    const record = upsertBookmark(ensureDb(), {
      title: input.title || input.url,
      url: input.url,
      favicon: input.favicon ?? null
    })
    return record
  }

  updateBookmark(id: string, title: string, url: string): void {
    updateBookmark(ensureDb(), id, title || url, url)
  }

  removeBookmark(id: string): void {
    deleteBookmark(ensureDb(), id)
  }

  history(query?: string, limit = 800): BrowserHistoryItem[] {
    return listHistory(ensureDb(), Math.min(Math.max(limit, 1), 5000))
      .map((item) => withLocalFavicon(item))
      .filter((item) => matches(query, item.title, item.url))
  }

  recordHistory(input: { title: string; url: string; favicon?: string | null }): number {
    const db = ensureDb()
    const id = insertHistory(db, input)
    try {
      trimHistory(db)
    } catch {
      // 清理失败不影响本次记录
    }
    return id
  }

  updateHistoryMeta(id: number, title: string, favicon?: string | null): void {
    try {
      updateHistoryMeta(ensureDb(), id, title, favicon ?? null)
    } catch {
      // 历史行可能已被用户删除
    }
  }

  deleteHistory(ids: number[]): void {
    deleteHistory(ensureDb(), ids)
  }

  clearHistory(): void {
    clearHistory(ensureDb())
  }

  shortcuts(): BrowserShortcut[] {
    return listShortcuts(ensureDb())
  }

  saveShortcut(input: { id?: string; title: string; url: string }): BrowserShortcut[] {
    const db = ensureDb()
    if (input.id) updateShortcut(db, { id: input.id, title: input.title, url: input.url })
    else insertShortcut(db, { title: input.title, url: input.url })
    return listShortcuts(db)
  }

  removeShortcut(id: string): BrowserShortcut[] {
    const db = ensureDb()
    deleteShortcut(db, id)
    return listShortcuts(db)
  }

  reorderShortcuts(ids: string[]): BrowserShortcut[] {
    const db = ensureDb()
    reorderShortcuts(db, ids)
    return listShortcuts(db)
  }

  /**
   * 首次预置默认快捷入口（PC-402）。
   * 必须在数据库就绪后执行；写入失败不设置 `browser.shortcuts.seeded`，
   * 避免数据库未就绪时永久跳过预置。
   */
  seedShortcuts(): void {
    if (!database.isOpen()) return
    if (settings.get('browser.shortcuts.seeded')) return
    try {
      const db = database.connection
      if (countShortcuts(db) === 0) {
        seedShortcuts(db, DEFAULT_BROWSER_SHORTCUTS)
      }
      settings.set('browser.shortcuts.seeded', true)
      logger.info('browser', '起始页快捷入口已预置')
    } catch (error) {
      logger.warn(
        'browser',
        `快捷入口预置失败：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
}

export const browserData = new BrowserDataService()
