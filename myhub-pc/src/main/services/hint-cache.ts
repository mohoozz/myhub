/**
 * 目录层类型预判缓存（PC-207 / PC-111）。
 *
 * epub 图集判定、压缩包内容嗅探在图集打开时才算得出；结果按「连接+路径+指纹」
 * 落盘，浏览页下次列目录即可直接显示「漫画 / 图集」徽标，无需再次扫描。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ComicHintKind } from '@shared/comic'
import type { EntryHint, FileEntry } from '@shared/types'
import { getAppPaths } from '../app/paths'

interface HintRecord {
  kind: ComicHintKind
  size: number
  modTime: number
  at: number
}

const LIMIT = 4000
const DEBOUNCE_MS = 800

function hintOfKind(kind: ComicHintKind): EntryHint | undefined {
  if (kind === 'comic') return 'comic'
  if (kind === 'gallery') return 'gallery'
  if (kind === 'novel') return 'novel'
  return undefined
}

class HintCache {
  private map: Record<string, HintRecord> | null = null
  private timer: NodeJS.Timeout | null = null

  private get file(): string {
    return join(getAppPaths().cacheDir, 'comic-hints.json')
  }

  private load(): Record<string, HintRecord> {
    if (this.map) return this.map
    try {
      if (!existsSync(this.file)) {
        this.map = {}
        return this.map
      }
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as unknown
      this.map = parsed && typeof parsed === 'object' ? (parsed as Record<string, HintRecord>) : {}
    } catch {
      this.map = {}
    }
    return this.map
  }

  private key(connId: string, path: string): string {
    return `${connId}|${path}`
  }

  get(connId: string, path: string, size: number, modTime: number): ComicHintKind | null {
    const record = this.load()[this.key(connId, path)]
    if (!record) return null
    if (record.size !== size || record.modTime !== modTime) return null
    return record.kind
  }

  set(connId: string, path: string, size: number, modTime: number, kind: ComicHintKind): void {
    const map = this.load()
    map[this.key(connId, path)] = { kind, size, modTime, at: Date.now() }
    const keys = Object.keys(map)
    if (keys.length > LIMIT) {
      keys
        .sort((a, b) => (map[a]?.at ?? 0) - (map[b]?.at ?? 0))
        .slice(0, keys.length - LIMIT)
        .forEach((key) => delete map[key])
    }
    this.scheduleFlush()
  }

  /** 把缓存徽标合并到目录项上（指纹不匹配则忽略） */
  apply(connId: string, entries: FileEntry[]): FileEntry[] {
    const map = this.load()
    if (Object.keys(map).length === 0) return entries
    let changed = false
    const next = entries.map((entry) => {
      const record = map[this.key(connId, entry.path)]
      if (!record) return entry
      if (record.size !== entry.size || record.modTime !== entry.modTime) return entry
      const hint = hintOfKind(record.kind)
      if (hint === entry.hint) return entry
      changed = true
      return hint ? { ...entry, hint } : { ...entry, hint: undefined }
    })
    return changed ? next : entries
  }

  private scheduleFlush(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, DEBOUNCE_MS)
    this.timer.unref?.()
  }

  flush(): void {
    if (!this.map) return
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(this.file, JSON.stringify(this.map))
    } catch {
      // 缓存写入失败不影响阅读
    }
  }
}

export const comicHints = new HintCache()
