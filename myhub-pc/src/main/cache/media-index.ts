/**
 * 媒体离线索引（PC-605）：
 * 记录曾成功打开过的媒体大小 / 指纹 / 类型，供断网时定位 `mediaSegments` 分片。
 * 索引与分片同目录落盘；清理「媒体分片」分区时一并失效。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getAppPaths } from '../app/paths'
import { logger } from '../utils/logger'

export const MEDIA_SEGMENT_SIZE = 1024 * 1024
const MAX_ENTRIES = 500
const SAVE_DEBOUNCE_MS = 800

export interface MediaIndexEntry {
  connId: string
  path: string
  name: string
  size: number
  modTime: number
  fingerprint: string
  ext: string
  mediaType: 'video' | 'audio'
  /** mediaSegments 下的目录名 */
  key: string
  updatedAt: number
}

interface IndexFile {
  version: 1
  entries: Record<string, MediaIndexEntry>
}

class MediaIndex {
  private entries: Record<string, MediaIndexEntry> | null = null
  private timer: NodeJS.Timeout | null = null
  private dirty = false

  private file(): string {
    return join(getAppPaths().cacheDir, 'mediaSegments', 'media-index.json')
  }

  private keyOf(connId: string, path: string): string {
    return `${connId}|${path}`
  }

  private load(): Record<string, MediaIndexEntry> {
    if (this.entries) return this.entries
    this.entries = {}
    const file = this.file()
    if (!existsSync(file)) return this.entries
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as IndexFile
      if (parsed && parsed.version === 1 && parsed.entries) this.entries = parsed.entries
    } catch {
      this.entries = {}
    }
    return this.entries
  }

  /** 打开成功后登记（同步内存 + 去抖落盘） */
  remember(entry: Omit<MediaIndexEntry, 'updatedAt'>): void {
    const entries = this.load()
    entries[this.keyOf(entry.connId, entry.path)] = { ...entry, updatedAt: Date.now() }
    this.prune(entries)
    this.dirty = true
    if (this.timer) return
    const timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, SAVE_DEBOUNCE_MS)
    timer.unref?.()
    this.timer = timer
  }

  recall(connId: string, path: string): MediaIndexEntry | null {
    return this.load()[this.keyOf(connId, path)] ?? null
  }

  /** 索引命中且分片文件齐全才允许离线播放 */
  complete(entry: MediaIndexEntry): boolean {
    if (!entry.key || entry.size <= 0) return false
    const dir = join(getAppPaths().cacheDir, 'mediaSegments', entry.key)
    const count = Math.ceil(entry.size / MEDIA_SEGMENT_SIZE)
    for (let index = 0; index < count; index += 1) {
      if (!existsSync(join(dir, `seg-${index}.bin`))) return false
    }
    return true
  }

  flush(): void {
    if (!this.dirty || !this.entries) return
    this.dirty = false
    try {
      const dir = join(getAppPaths().cacheDir, 'mediaSegments')
      mkdirSync(dir, { recursive: true })
      const payload: IndexFile = { version: 1, entries: this.entries }
      writeFileSync(this.file(), JSON.stringify(payload))
    } catch (error) {
      logger.debug(
        'cache',
        `媒体离线索引写入失败：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  /** 清空媒体分片时同步失效（磁盘由缓存管理器删除） */
  reset(): void {
    this.entries = {}
    this.dirty = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  /** 缓存目录切换后丢弃内存副本，后续按新目录重新加载 */
  reload(): void {
    this.dirty = false
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.entries = null
  }

  private prune(entries: Record<string, MediaIndexEntry>): void {
    const keys = Object.keys(entries)
    if (keys.length <= MAX_ENTRIES) return
    keys
      .sort((a, b) => (entries[a].updatedAt ?? 0) - (entries[b].updatedAt ?? 0))
      .slice(0, keys.length - MAX_ENTRIES)
      .forEach((key) => delete entries[key])
  }
}

export const mediaIndex = new MediaIndex()
