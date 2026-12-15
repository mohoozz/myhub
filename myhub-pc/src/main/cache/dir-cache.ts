import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { extOf, mediaTypeOf } from '@shared/constants'
import type { FileEntry } from '@shared/types'
import type { AppLogger } from '../utils/logger'
import { recordCacheHit } from './metrics'

export interface CachedListing {
  connId: string
  dir: string
  entries: FileEntry[]
  cachedAt: number
}

const DEFAULT_LIMIT_BYTES = 16 * 1024 * 1024

function hashKey(connId: string, dir: string): string {
  return createHash('sha1').update(`${connId}|${dir}`).digest('hex')
}

function safeDirName(connId: string): string {
  return connId.replace(/[^A-Za-z0-9_-]/g, '_')
}

/**
 * 目录列表本地缓存（stale-while-revalidate）。
 * 按连接源分目录存放，便于删除连接源时整体清理。
 */
export class DirCache {
  private writesSincePrune = 0

  constructor(
    private readonly root: string,
    private readonly logger: AppLogger,
    private readonly limitBytes = DEFAULT_LIMIT_BYTES
  ) {
    mkdirSync(this.root, { recursive: true })
  }

  read(connId: string, dir: string): CachedListing | null {
    const file = this.fileFor(connId, dir)
    if (!existsSync(file)) {
      recordCacheHit('directoryListings', false)
      return null
    }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as CachedListing
      if (!Array.isArray(parsed.entries)) {
        recordCacheHit('directoryListings', false)
        return null
      }
      // 扩展名判定规则升级后，旧缓存里的 ext / mediaType 可能过期，读取时按文件名重算
      parsed.entries = parsed.entries.map((item) => ({
        ...item,
        ext: item.isDir ? '' : extOf(item.name),
        mediaType: mediaTypeOf(item.name, item.isDir)
      }))
      recordCacheHit('directoryListings', true)
      return parsed
    } catch {
      recordCacheHit('directoryListings', false)
      return null
    }
  }

  write(connId: string, dir: string, entries: FileEntry[]): void {
    const file = this.fileFor(connId, dir)
    try {
      mkdirSync(join(this.root, safeDirName(connId)), { recursive: true })
      const payload: CachedListing = { connId, dir, entries, cachedAt: Date.now() }
      writeFileSync(file, JSON.stringify(payload), 'utf8')
      this.writesSincePrune += 1
      if (this.writesSincePrune >= 20) {
        this.writesSincePrune = 0
        this.enforceLimit()
      }
    } catch (error) {
      this.logger.warn(
        'cache',
        `目录缓存写入失败：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  removeConnection(connId: string): void {
    const dir = join(this.root, safeDirName(connId))
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch (error) {
      this.logger.warn('cache', `清理连接目录缓存失败：${String(error)}`)
    }
  }

  clearAll(): number {
    let freed = 0
    for (const file of this.listFiles()) {
      try {
        freed += statSync(file.path).size
        unlinkSync(file.path)
      } catch {
        // 忽略单个失败
      }
    }
    return freed
  }

  usage(): { bytes: number; files: number } {
    let bytes = 0
    const files = this.listFiles()
    for (const file of files) {
      try {
        bytes += statSync(file.path).size
      } catch {
        // 忽略
      }
    }
    return { bytes, files: files.length }
  }

  private fileFor(connId: string, dir: string): string {
    return join(this.root, safeDirName(connId), `${hashKey(connId, dir)}.json`)
  }

  private listFiles(): Array<{ path: string; mtimeMs: number }> {
    const result: Array<{ path: string; mtimeMs: number }> = []
    if (!existsSync(this.root)) return result
    for (const connDir of safeReadDir(this.root)) {
      const connPath = join(this.root, connDir)
      let isDir = false
      try {
        isDir = statSync(connPath).isDirectory()
      } catch {
        continue
      }
      if (!isDir) continue
      for (const name of safeReadDir(connPath)) {
        if (!name.endsWith('.json')) continue
        const path = join(connPath, name)
        try {
          result.push({ path, mtimeMs: statSync(path).mtimeMs })
        } catch {
          // 忽略
        }
      }
    }
    return result
  }

  /** 容量兜底：按 mtime 淘汰最旧文件 */
  private enforceLimit(): void {
    const files = this.listFiles().map((file) => ({
      ...file,
      size: safeSize(file.path)
    }))
    let total = files.reduce((sum, file) => sum + file.size, 0)
    if (total <= this.limitBytes) return
    files.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const file of files) {
      if (total <= this.limitBytes) break
      try {
        unlinkSync(file.path)
        total -= file.size
      } catch {
        // 忽略
      }
    }
    this.logger.info('cache', `目录缓存超出上限，已淘汰至 ${Math.round(total / 1024)} KB`)
  }
}

function safeReadDir(path: string): string[] {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

function safeSize(path: string): number {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}
