import type { StorageErrorCode, StorageErrorShape } from '@shared/types'
import { STORAGE_ERROR_TEXT } from '@shared/constants'

export interface StorageErrorOptions {
  status?: number
  retryable?: boolean
  cause?: unknown
}

/** 与 iOS 端 StorageError 枚举一一对应（§4.4） */
export class StorageError extends Error implements StorageErrorShape {
  readonly code: StorageErrorCode
  readonly status?: number
  readonly retryable: boolean

  constructor(code: StorageErrorCode, message?: string, options: StorageErrorOptions = {}) {
    super(message || STORAGE_ERROR_TEXT[code] || code)
    this.name = 'StorageError'
    this.code = code
    this.status = options.status
    this.retryable = options.retryable ?? isRetryableCode(code)
    if (options.cause !== undefined) {
      Object.defineProperty(this, 'cause', { value: options.cause, enumerable: false })
    }
  }

  toShape(): StorageErrorShape {
    return {
      code: this.code,
      message: this.message,
      status: this.status,
      retryable: this.retryable
    }
  }
}

function isRetryableCode(code: StorageErrorCode): boolean {
  // 业务型错误（404/409/鉴权/非法配置）不重试；连接类与占用类可重试
  return code === 'Offline' || code === 'Busy' || code === 'Http' || code === 'Underlying'
}

export function isStorageError(value: unknown): value is StorageError {
  return value instanceof StorageError
}

export function toStorageError(error: unknown, fallbackMessage?: string): StorageError {
  if (isStorageError(error)) return error
  if (error instanceof Error) {
    return new StorageError('Underlying', fallbackMessage || error.message, { cause: error })
  }
  return new StorageError('Underlying', fallbackMessage || String(error))
}

export function storageErrorShape(error: unknown): StorageErrorShape {
  return toStorageError(error).toShape()
}

/** 面向用户的失败描述：保留具体原因，可重试时附上建议（PC-106 占用处理） */
export function describeFailure(error: unknown): string {
  const shape = storageErrorShape(error)
  if (shape.code === 'Busy') {
    return `${shape.message}；可能被播放器或其他程序占用，请关闭后重试`
  }
  if (shape.code === 'Offline') {
    return `${shape.message}；请检查网络或连接源后重试`
  }
  if (shape.code === 'Http' && shape.retryable) {
    return `${shape.message}；服务端暂时不可用，请稍后重试`
  }
  return shape.message
}

/** 仅连接类错误才允许切换内外网地址（§PC-708） */
export function isConnectionError(error: unknown): boolean {
  if (!isStorageError(error)) {
    const message = error instanceof Error ? error.message : String(error)
    return /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ECONNRESET|socket hang up|network/i.test(
      message
    )
  }
  if (error.code === 'Offline' || error.code === 'InvalidResponse') return true
  if (error.code === 'Http') return typeof error.status === 'number' && error.status >= 500
  return false
}

/** Node 文件系统错误 → 业务错误码 */
export function mapFsError(error: unknown, path: string): StorageError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  const message = error instanceof Error ? error.message : String(error)
  switch (code) {
    case 'ENOENT':
      return new StorageError('NotFound', `不存在：${path}`, { cause: error })
    case 'EACCES':
    case 'EPERM':
      return new StorageError('AuthFailed', `没有权限访问：${path}`, { cause: error })
    case 'EBUSY':
    case 'EPIPE':
      return new StorageError('Busy', `文件被占用：${path}`, { cause: error })
    case 'ENOTDIR':
    case 'EISDIR':
      return new StorageError('InvalidPath', `路径类型不符：${path}`, { cause: error })
    case 'ENAMETOOLONG':
    case 'EINVAL':
      return new StorageError('InvalidPath', `路径不合法：${path}`, { cause: error })
    default:
      return new StorageError('Underlying', message, { cause: error })
  }
}
