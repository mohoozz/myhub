/**
 * SegmentCache（§4.2 / PC-203）：1MB 分片磁盘 LRU。
 * 目录：`<cache>/mediaSegments/<sha1>`；键含文件指纹（size+modTime），源文件变化自动失效。
 * 总上限取 `cache.totalLimitMB`，单文件上限为总上限的 1/4。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { recordCacheHit } from '../cache/metrics'

export interface SegmentCacheOptions {
  root: string
  /** 总容量上限（字节） */
  totalLimitBytes: number
  /** 单文件上限（默认 total / 4） */
  perFileLimitBytes?: number
  /** 内容缓存本地化开关关闭时只读不写（PC-504） */
  enabled?: boolean
}

interface Entry {
  size: number
  at: number
}

export function cacheKeyOf(connId: string, path: string, fingerprint: string): string {
  return createHash('sha1').update(`${connId}|${path}|${fingerprint}`).digest('hex').slice(0, 24)
}

export class SegmentCache {
  private readonly root: string
  private readonly totalLimit: number
  private readonly perFileLimit: number
  private readonly enabled: boolean
  private readonly entries = new Map<string, Entry>()
  private loaded = false
  private loading: Promise<void> | null = null
  private totalBytes = 0
  private writeChain: Promise<void> = Promise.resolve()

  constructor(options: SegmentCacheOptions) {
    this.root = options.root
    this.totalLimit = Math.max(64 * 1024 * 1024, options.totalLimitBytes)
    this.perFileLimit = Math.max(
      16 * 1024 * 1024,
      options.perFileLimitBytes ?? Math.floor(this.totalLimit / 4)
    )
    const enabled = options.enabled !== false
    this.enabled = enabled
    if (enabled) mkdirSync(this.root, { recursive: true })
  }

  private fileOf(key: string, index: number): string {
    return join(this.root, key, `seg-${index}.bin`)
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    if (this.loading) return this.loading
    this.loading = (async () => {
      try {
        const keys = await readdir(this.root, { withFileTypes: true })
        for (const dirent of keys) {
          if (!dirent.isDirectory()) continue
          const dir = join(this.root, dirent.name)
          const files = await readdir(dir)
          for (const file of files) {
            if (!file.endsWith('.bin')) continue
            try {
              const info = await stat(join(dir, file))
              this.entries.set(join(dirent.name, file), { size: info.size, at: info.mtimeMs })
              this.totalBytes += info.size
            } catch {
              // 扫描期间被删除的段忽略
            }
          }
        }
      } catch {
        // 目录不存在等情况按空缓存处理
      }
      this.loaded = true
    })()
    try {
      await this.loading
    } finally {
      this.loading = null
    }
  }

  async get(key: string, index: number): Promise<Buffer | null> {
    if (!this.enabled) return null
    await this.ensureLoaded()
    const file = this.fileOf(key, index)
    const entry = this.entries.get(join(key, `seg-${index}.bin`))
    if (!entry) {
      recordCacheHit('mediaSegments', false)
      return null
    }
    try {
      const bytes = await readFile(file)
      entry.at = Date.now()
      recordCacheHit('mediaSegments', true)
      return bytes
    } catch {
      this.forget(join(key, `seg-${index}.bin`), entry.size)
      recordCacheHit('mediaSegments', false)
      return null
    }
  }

  has(key: string, index: number): boolean {
    return this.enabled && existsSync(this.fileOf(key, index))
  }

  async put(key: string, index: number, bytes: Uint8Array): Promise<void> {
    if (!this.enabled) return
    await this.ensureLoaded()
    const relative = join(key, `seg-${index}.bin`)
    const size = bytes.byteLength
    const existing = this.entries.get(relative)
    if (existing) {
      this.totalBytes -= existing.size
      this.entries.delete(relative)
    }
    // 串行写入，避免并发 put 时 LRU 记账错乱
    this.writeChain = this.writeChain.then(async () => {
      const dir = join(this.root, key)
      mkdirSync(dir, { recursive: true })
      await writeFile(this.fileOf(key, index), bytes)
      this.entries.set(relative, { size, at: Date.now() })
      this.totalBytes += size
      await this.evict(key)
    })
    await this.writeChain
  }

  private forget(relative: string, size: number): void {
    if (this.entries.delete(relative)) this.totalBytes -= size
  }

  private async evict(keepKey: string): Promise<void> {
    const fileTotals = new Map<string, number>()
    for (const [relative, entry] of this.entries) {
      const key = relative.split(/[\\/]/)[0] ?? ''
      fileTotals.set(key, (fileTotals.get(key) ?? 0) + entry.size)
    }

    // 单文件上限：优先淘汰该文件最久未访问的分片
    for (const [key, total] of fileTotals) {
      if (total <= this.perFileLimit) continue
      const candidates = [...this.entries.entries()]
        .filter(([relative]) => (relative.split(/[\\/]/)[0] ?? '') === key)
        .sort((a, b) => a[1].at - b[1].at)
      for (const [relative, entry] of candidates) {
        if ((fileTotals.get(key) ?? 0) <= this.perFileLimit) break
        await rm(join(this.root, relative), { force: true })
        this.forget(relative, entry.size)
        fileTotals.set(key, (fileTotals.get(key) ?? 0) - entry.size)
      }
    }

    // 总上限：跨文件 LRU（保留刚写入的分片）
    const keep = keepKey
    while (this.totalBytes > this.totalLimit) {
      let oldestRelative: string | null = null
      let oldestAt = Number.POSITIVE_INFINITY
      let oldestSize = 0
      for (const [relative, entry] of this.entries) {
        const key = relative.split(/[\\/]/)[0] ?? ''
        if (key === keep) continue
        if (entry.at < oldestAt) {
          oldestAt = entry.at
          oldestRelative = relative
          oldestSize = entry.size
        }
      }
      if (!oldestRelative) break
      await rm(join(this.root, oldestRelative), { force: true })
      this.forget(oldestRelative, oldestSize)
    }
  }

  async usage(): Promise<{ bytes: number; files: number }> {
    if (!this.enabled) return { bytes: 0, files: 0 }
    await this.ensureLoaded()
    return { bytes: this.totalBytes, files: this.entries.size }
  }

  /** 源文件切换 / 会话注销时只清理对应文件的分片 */
  async drop(key: string): Promise<void> {
    await this.ensureLoaded()
    await rm(join(this.root, key), { recursive: true, force: true })
    for (const relative of [...this.entries.keys()]) {
      if ((relative.split(/[\\/]/)[0] ?? '') !== key) continue
      const entry = this.entries.get(relative)
      if (entry) this.forget(relative, entry.size)
    }
  }

  async clear(): Promise<number> {
    const before = this.totalBytes
    this.entries.clear()
    this.totalBytes = 0
    await rm(this.root, { recursive: true, force: true })
    mkdirSync(this.root, { recursive: true })
    this.loaded = true
    return before
  }
}
