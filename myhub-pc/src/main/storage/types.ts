import type { ConnectionRouteKind, FileEntry, StatResult, StorageErrorCode } from '@shared/types'

export interface ReadRangeOptions {
  /** 起始字节，省略表示 0 */
  start?: number
  /** 结束字节（含端点），省略表示到 EOF */
  end?: number
  signal?: AbortSignal
  onProgress?: (received: number, total?: number) => void
  /** 停滞超时（默认 15s，收到数据即重置计时） */
  stallTimeoutMs?: number
}

export interface TestResult {
  ok: boolean
  route?: ConnectionRouteKind
  latencyMs: number
  message?: string
  error?: string
  errorCode?: StorageErrorCode
}

/** 写入源：增量字节流或 Node 可读流（上传 / 跨源中转复用） */
export type WriteSource = AsyncIterable<Uint8Array> | NodeJS.ReadableStream

/**
 * 存储适配器接口（§4.4）。读写与目录操作全量定义；
 * 实现：LocalAdapter / WebDAVAdapter / SMBAdapter，预留 FTP/SFTP/NFS 由工厂抛「暂不支持」。
 */
export interface StorageAdapter {
  readonly kind: 'local' | 'webdav' | 'smb'
  list(dir: string, signal?: AbortSignal): Promise<FileEntry[]>
  stat(path: string, signal?: AbortSignal): Promise<StatResult>
  /** 增量流式读取：每收到一块立即产出，支持 Range / 取消 / 断点续传 */
  readRange(path: string, options: ReadRangeOptions): AsyncIterable<Uint8Array>
  write(path: string, source: WriteSource, length?: number): Promise<void>
  move(src: string, dest: string): Promise<void>
  copy(src: string, dest: string): Promise<void>
  remove(path: string): Promise<void>
  mkdir(path: string): Promise<void>
  testConnection(): Promise<TestResult>
  /** 内外网地址锁定自愈（仅 WebDAV 实现） */
  invalidateRoute?(): void
  invalidateAllLocks?(): void
  dispose(): void
}
