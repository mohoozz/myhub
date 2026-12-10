import SMB2 from '@marsaud/smb2'
import { Readable, type Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { FileEntry, SMBConfig, StatResult } from '@shared/types'
import { SMB_CHUNK_SIZE, STALL_TIMEOUT_MS } from '@shared/constants'
import type { ReadRangeOptions, StorageAdapter, TestResult, WriteSource } from './types'
import { StorageError, isConnectionError } from './errors'
import { fileNameOf, normalizeVirtualPath, segmentsOf } from './path'
import { rechunk } from '../utils/async'
import { toEntry } from './local'
import { readRangeWithResume } from './read-range'

interface SmbStats {
  name: string
  birthtime: Date
  mtime: Date
  atime: Date
  ctime: Date
  /** readdir(stats:true) 运行时包含，类型定义未声明 */
  size?: number
  isDirectory(): boolean
}

interface SmbReadable extends Readable {
  fileSize?: number
}

/** 官方类型把 promise 重载写在回调重载之前，`ReturnType` 会退化为 void，这里显式收窄 */
interface SmbClient {
  readdir(path: string, options: { stats: true }): Promise<SmbStats[]>
  stat(path: string): Promise<SmbStats>
  createReadStream(path: string, options: { start: number; end?: number }): Promise<SmbReadable>
  createWriteStream(path: string, options?: { start?: number; flags?: string }): Promise<Writable>
  rename(oldPath: string, newPath: string, options?: { replace: boolean }): Promise<void>
  mkdir(path: string): Promise<void>
  rmdir(path: string): Promise<void>
  unlink(path: string): Promise<void>
  disconnect(): void
}

function toSMB2Error(error: unknown): StorageError {
  const raw = error as { code?: string; message?: string } | undefined
  const code = raw?.code ?? ''
  const message = raw?.message ?? String(error)
  if (/LOGON_FAILURE|ACCESS_DENIED|BAD_NETWORK_NAME|ACCOUNT_DISABLED/i.test(code)) {
    return new StorageError('AuthFailed', 'SMB 认证失败，请检查账号或共享名', { cause: error })
  }
  if (/OBJECT_NAME_NOT_FOUND|OBJECT_PATH_NOT_FOUND|NO_SUCH_FILE/i.test(code)) {
    return new StorageError('NotFound', '共享路径不存在', { cause: error })
  }
  if (/SHARING_VIOLATION|FILE_LOCK_CONFLICT|DELETE_PENDING/i.test(code)) {
    return new StorageError('Busy', '文件被占用', { cause: error })
  }
  if (/ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|ECONNRESET|EPIPE/i.test(code)) {
    return new StorageError('Offline', '无法连接 SMB 服务器', { cause: error })
  }
  return new StorageError('Underlying', message, { cause: error })
}

/** SMB2/3 适配器（`@marsaud/smb2`：readdir(stats) / stat / createReadStream Range / 写流） */
export class SMBAdapter implements StorageAdapter {
  readonly kind = 'smb' as const
  /**
   * 按用途拆三组 client（PC-709 / §14.20）：封面抽帧与目录列举不再占住播放连接。
   * `@marsaud/smb2` 单个 client 上并发请求会互相排队，拆开后互不阻塞。
   */
  private readonly clients: { dir: SmbClient; media: SmbClient; cover: SmbClient }

  constructor(config: SMBConfig, password: string | null) {
    if (!config.host || !config.share) {
      throw new StorageError('InvalidConfig', 'SMB 连接源缺少服务器地址或共享名')
    }
    const open = (): SmbClient =>
      new SMB2({
        share: `\\\\${config.host}\\${config.share}`,
        domain: config.domain ?? '',
        username: config.guest ? '' : (config.username ?? ''),
        password: config.guest ? '' : (password ?? ''),
        port: config.port ?? 445,
        autoCloseTimeout: 20_000
      }) as unknown as SmbClient
    this.clients = { dir: open(), media: open(), cover: open() }
  }

  private clientOf(purpose: 'media' | 'cover' = 'media'): SmbClient {
    return purpose === 'cover' ? this.clients.cover : this.clients.media
  }

  async list(dir: string, _signal?: AbortSignal): Promise<FileEntry[]> {
    const virtualDir = normalizeVirtualPath(dir)
    try {
      const items = (await this.clients.dir.readdir(this.smbPath(virtualDir), {
        stats: true
      })) as unknown as SmbStats[]
      return items.map((item) => {
        const path = virtualDir === '/' ? `/${item.name}` : `${virtualDir}/${item.name}`
        return toEntry(
          item.name,
          path,
          item.isDirectory(),
          Number(item.size ?? 0),
          item.mtime ? item.mtime.getTime() : 0
        )
      })
    } catch (error) {
      throw toSMB2Error(error)
    }
  }

  async stat(path: string, _signal?: AbortSignal): Promise<StatResult> {
    const virtualPath = normalizeVirtualPath(path)
    try {
      const stats = await this.clients.dir.stat(this.smbPath(virtualPath))
      const entry = toEntry(
        fileNameOf(virtualPath),
        virtualPath,
        stats.isDirectory(),
        Number((stats as SmbStats).size ?? 0),
        stats.mtime ? stats.mtime.getTime() : 0
      )
      return { ...entry, fingerprint: `${entry.size}:${entry.modTime}` }
    } catch (error) {
      throw toSMB2Error(error)
    }
  }

  async *readRange(path: string, options: ReadRangeOptions): AsyncGenerator<Uint8Array> {
    const virtualPath = normalizeVirtualPath(path)
    const client = this.clientOf(options.purpose)
    yield* readRangeWithResume({
      start: options.start ?? 0,
      ...(options.end !== undefined ? { end: options.end } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      stallTimeoutMs: options.stallTimeoutMs ?? STALL_TIMEOUT_MS,
      canRetry: (error) => isConnectionError(error),
      open: (offset, signal) => this.openRange(client, virtualPath, offset, options.end, signal)
    })
  }

  /** 按 256KB 分块产出；每次重试从当前偏移续读 */
  private async openRange(
    client: SmbClient,
    virtualPath: string,
    offset: number,
    end: number | undefined,
    signal: AbortSignal
  ): Promise<{ stream: AsyncIterable<unknown>; total?: number; destroy: () => void }> {
    let stream: SmbReadable
    try {
      stream = await client.createReadStream(this.smbPath(virtualPath), {
        start: offset,
        ...(end !== undefined ? { end } : {})
      })
    } catch (error) {
      throw toSMB2Error(error)
    }

    const total = Number(stream.fileSize ?? 0) || undefined
    const onAbort = (): void => {
      stream.destroy(new StorageError('Cancelled', '操作已取消'))
    }
    signal.addEventListener('abort', onAbort, { once: true })

    const mapped = (async function* (): AsyncGenerator<Uint8Array> {
      try {
        for await (const chunk of stream) yield chunk as Uint8Array
      } catch (error) {
        throw toSMB2Error(error)
      } finally {
        signal.removeEventListener('abort', onAbort)
      }
    })()

    return {
      stream: rechunk(mapped, SMB_CHUNK_SIZE),
      ...(total !== undefined ? { total } : {}),
      destroy: () => stream.destroy()
    }
  }

  async write(path: string, source: WriteSource, _length?: number): Promise<void> {
    try {
      const stream = await this.clients.dir.createWriteStream(
        this.smbPath(normalizeVirtualPath(path)),
        {
          start: 0,
          flags: 'w'
        }
      )
      const input = source instanceof Readable ? source : Readable.from(source)
      await pipeline(input, stream)
    } catch (error) {
      throw toSMB2Error(error)
    }
  }

  async move(src: string, dest: string): Promise<void> {
    try {
      await this.clients.dir.rename(
        this.smbPath(normalizeVirtualPath(src)),
        this.smbPath(normalizeVirtualPath(dest)),
        { replace: true }
      )
    } catch (error) {
      throw toSMB2Error(error)
    }
  }

  /** SMB 无服务端复制原语：读流 → 写流中转，不落本地临时文件 */
  async copy(src: string, dest: string): Promise<void> {
    try {
      const from = await this.clients.dir.createReadStream(
        this.smbPath(normalizeVirtualPath(src)),
        {
          start: 0
        }
      )
      const to = await this.clients.dir.createWriteStream(
        this.smbPath(normalizeVirtualPath(dest)),
        {
          start: 0,
          flags: 'w'
        }
      )
      await pipeline(from, to)
    } catch (error) {
      throw toSMB2Error(error)
    }
  }

  async remove(path: string): Promise<void> {
    const virtualPath = normalizeVirtualPath(path)
    try {
      const stats = await this.clients.dir.stat(this.smbPath(virtualPath))
      if (stats.isDirectory()) await this.removeDirectory(virtualPath)
      else await this.clients.dir.unlink(this.smbPath(virtualPath))
    } catch (error) {
      throw toSMB2Error(error)
    }
  }

  async mkdir(path: string): Promise<void> {
    try {
      await this.clients.dir.mkdir(this.smbPath(normalizeVirtualPath(path)))
    } catch (error) {
      // 已存在时 SMB 返回 OBJECT_NAME_COLLISION：按幂等成功处理
      if (/OBJECT_NAME_COLLISION/i.test((error as { code?: string }).code ?? '')) return
      throw toSMB2Error(error)
    }
  }

  async testConnection(): Promise<TestResult> {
    const startedAt = Date.now()
    try {
      await this.clients.dir.readdir(this.smbPath('/'), { stats: true })
      return {
        ok: true,
        route: 'local',
        latencyMs: Date.now() - startedAt,
        message: 'SMB 共享可达'
      }
    } catch (error) {
      const mapped = toSMB2Error(error)
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: mapped.message,
        errorCode: mapped.code
      }
    }
  }

  dispose(): void {
    for (const client of [this.clients.dir, this.clients.media, this.clients.cover]) {
      try {
        client.disconnect()
      } catch {
        // 连接已关闭
      }
    }
  }

  private async removeDirectory(virtualPath: string): Promise<void> {
    const items = await this.clients.dir.readdir(this.smbPath(virtualPath), { stats: true })
    for (const item of items) {
      const child = virtualPath === '/' ? `/${item.name}` : `${virtualPath}/${item.name}`
      if (item.isDirectory()) await this.removeDirectory(child)
      else await this.clients.dir.unlink(this.smbPath(child))
    }
    await this.clients.dir.rmdir(this.smbPath(virtualPath))
  }

  private smbPath(virtualPath: string): string {
    return segmentsOf(virtualPath).join('\\')
  }
}
