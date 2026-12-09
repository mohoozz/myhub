import { createReadStream, createWriteStream } from 'node:fs'
import { copyFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { LocalConfig, FileEntry, StatResult } from '@shared/types'
import { extOf, kindHintOf, mediaTypeOf } from '@shared/constants'
import type { ReadRangeOptions, StorageAdapter, TestResult, WriteSource } from './types'
import { StorageError, mapFsError } from './errors'
import { fileNameOf, normalizeVirtualPath, segmentsOf } from './path'
import { mapWithConcurrency } from '../utils/async'

const LOCAL_CONCURRENCY = 32

/** 本地磁盘适配器（`node:fs/promises`，含路径穿越防护） */
export class LocalAdapter implements StorageAdapter {
  readonly kind = 'local' as const
  private readonly root: string

  constructor(config: LocalConfig) {
    if (!config.path) throw new StorageError('InvalidConfig', '本地连接源缺少目录路径')
    this.root = resolve(config.path)
  }

  list(dir: string, signal?: AbortSignal): Promise<FileEntry[]> {
    return this.listInternal(dir, signal)
  }

  stat(path: string, _signal?: AbortSignal): Promise<StatResult> {
    return this.statInternal(path)
  }

  async *readRange(path: string, options: ReadRangeOptions): AsyncGenerator<Uint8Array> {
    const absolute = this.toAbsolute(path)
    const stream = createReadStream(absolute, {
      start: options.start ?? 0,
      ...(options.end !== undefined ? { end: options.end } : {})
    })

    let received = 0
    const onAbort = (): void => {
      stream.destroy(new StorageError('Cancelled', '操作已取消'))
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      for await (const chunk of stream) {
        if (options.signal?.aborted) throw new StorageError('Cancelled', '操作已取消')
        const bytes = chunk as Buffer
        received += bytes.byteLength
        options.onProgress?.(received)
        yield bytes
      }
    } catch (error) {
      if (error instanceof StorageError) throw error
      throw mapFsError(error, path)
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      stream.destroy()
    }
  }

  async testConnection(): Promise<TestResult> {
    const startedAt = Date.now()
    try {
      const stats = await stat(this.root)
      if (!stats.isDirectory()) {
        return { ok: false, latencyMs: Date.now() - startedAt, error: '目标不是文件夹' }
      }
      return {
        ok: true,
        route: 'local',
        latencyMs: Date.now() - startedAt,
        message: `本地路径可用 · ${this.root}`
      }
    } catch (error) {
      const mapped = mapFsError(error, this.root)
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: mapped.message,
        errorCode: mapped.code
      }
    }
  }

  /** 先写同目录临时文件再 rename，避免中断留下半截目标文件 */
  async write(path: string, source: WriteSource, _length?: number): Promise<void> {
    const absolute = this.toAbsolute(path)
    const temp = join(
      dirname(absolute),
      `.${basename(absolute)}.${randomBytes(4).toString('hex')}.myhub-tmp`
    )
    try {
      const input = source instanceof Readable ? source : Readable.from(source)
      await pipeline(input, createWriteStream(temp))
      await rename(temp, absolute)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      throw mapFsError(error, path)
    }
  }

  async move(src: string, dest: string): Promise<void> {
    const source = this.toAbsolute(src)
    const target = this.toAbsolute(dest)
    try {
      await rename(source, target)
    } catch (error) {
      // 跨磁盘/分区 rename 失败时退化为复制后删除
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw mapFsError(error, src)
      try {
        await copyFile(source, target)
        await rm(source, { force: true })
      } catch (fallbackError) {
        throw mapFsError(fallbackError, src)
      }
    }
  }

  async copy(src: string, dest: string): Promise<void> {
    try {
      await copyFile(this.toAbsolute(src), this.toAbsolute(dest))
    } catch (error) {
      throw mapFsError(error, src)
    }
  }

  async remove(path: string): Promise<void> {
    try {
      await rm(this.toAbsolute(path), { recursive: true, force: false })
    } catch (error) {
      throw mapFsError(error, path)
    }
  }

  async mkdir(path: string): Promise<void> {
    try {
      await mkdir(this.toAbsolute(path), { recursive: true })
    } catch (error) {
      throw mapFsError(error, path)
    }
  }

  dispose(): void {
    // 无长连接
  }

  private async listInternal(dir: string, signal?: AbortSignal): Promise<FileEntry[]> {
    const absolute = this.toAbsolute(dir)
    try {
      const dirents = await readdir(absolute, { withFileTypes: true })
      if (signal?.aborted) throw new StorageError('Cancelled', '操作已取消')
      const virtualDir = normalizeVirtualPath(dir)

      const entries = await mapWithConcurrency(dirents, LOCAL_CONCURRENCY, async (dirent) => {
        const virtualPath = virtualDir === '/' ? `/${dirent.name}` : `${virtualDir}/${dirent.name}`
        try {
          const stats = await stat(join(absolute, dirent.name))
          return toEntry(dirent.name, virtualPath, stats.isDirectory(), stats.size, stats.mtimeMs)
        } catch {
          // 单个条目无权限/已消失：用 dirent 兜底，避免整目录失败
          return toEntry(dirent.name, virtualPath, dirent.isDirectory(), 0, 0)
        }
      })
      return entries
    } catch (error) {
      throw mapFsError(error, dir)
    }
  }

  private async statInternal(path: string): Promise<StatResult> {
    const absolute = this.toAbsolute(path)
    try {
      const stats = await stat(absolute)
      const base = toEntry(
        fileNameOf(path),
        normalizeVirtualPath(path),
        stats.isDirectory(),
        stats.size,
        stats.mtimeMs
      )
      return { ...base, fingerprint: `${stats.size}:${Math.round(stats.mtimeMs)}` }
    } catch (error) {
      throw mapFsError(error, path)
    }
  }

  /** 虚拟路径 → 本地绝对路径，越界直接拒绝（防目录穿越） */
  private toAbsolute(virtualPath: string): string {
    const normalized = normalizeVirtualPath(virtualPath)
    const absolute = join(this.root, ...segmentsOf(normalized))
    const rel = relative(this.root, absolute)
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new StorageError('InvalidPath', `路径越界：${virtualPath}`)
    }
    return absolute
  }
}

export function toEntry(
  name: string,
  path: string,
  isDir: boolean,
  size: number,
  modTime: number
): FileEntry {
  const ext = isDir ? '' : extOf(name)
  const hint = kindHintOf(name, isDir)
  const entry: FileEntry = {
    name,
    path,
    isDir,
    size: Number.isFinite(size) ? size : 0,
    modTime: Number.isFinite(modTime) ? Math.round(modTime) : 0,
    ext,
    mediaType: mediaTypeOf(name, isDir)
  }
  if (hint) entry.hint = hint
  return entry
}
