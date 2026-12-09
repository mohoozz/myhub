import { describe, expect, it } from 'vitest'
import {
  StorageError,
  describeFailure,
  isConnectionError,
  mapFsError,
  storageErrorShape,
  toStorageError
} from '@main/storage/errors'

function fsError(code: string): NodeJS.ErrnoException {
  const error = new Error(`fs ${code}`) as NodeJS.ErrnoException
  error.code = code
  return error
}

describe('mapFsError', () => {
  it('常见文件系统错误映射为业务错误码', () => {
    expect(mapFsError(fsError('ENOENT'), '/a').code).toBe('NotFound')
    expect(mapFsError(fsError('EACCES'), '/a').code).toBe('AuthFailed')
    expect(mapFsError(fsError('EBUSY'), '/a').code).toBe('Busy')
    expect(mapFsError(fsError('ENOTDIR'), '/a').code).toBe('InvalidPath')
    expect(mapFsError(fsError('UNKNOWN'), '/a').code).toBe('Underlying')
  })

  it('错误消息包含路径', () => {
    expect(mapFsError(fsError('ENOENT'), '/missing').message).toContain('/missing')
  })
})

describe('storageErrorShape', () => {
  it('保留状态码与可重试标记', () => {
    const error = new StorageError('Http', 'boom', { status: 503 })
    const shape = storageErrorShape(error)
    expect(shape).toEqual({ code: 'Http', message: 'boom', status: 503, retryable: true })
  })

  it('非业务错误折叠为 Underlying', () => {
    expect(toStorageError('oops').code).toBe('Underlying')
  })
})

describe('isConnectionError', () => {
  it('连接类错误才允许切换地址', () => {
    expect(isConnectionError(new StorageError('Offline'))).toBe(true)
    expect(isConnectionError(new StorageError('InvalidResponse'))).toBe(true)
    expect(isConnectionError(new StorageError('Http', 'x', { status: 502 }))).toBe(true)
    expect(isConnectionError(new StorageError('Http', 'x', { status: 404 }))).toBe(false)
    expect(isConnectionError(new StorageError('NotFound'))).toBe(false)
  })

  it('未包装的网络异常按消息判定', () => {
    expect(isConnectionError(new Error('connect ECONNREFUSED'))).toBe(true)
    expect(isConnectionError(new Error('bad request'))).toBe(false)
  })
})

describe('describeFailure', () => {
  it('占用错误附带关闭占用程序的建议', () => {
    const text = describeFailure(new StorageError('Busy', '文件被占用：/a.mp4'))
    expect(text).toContain('文件被占用：/a.mp4')
    expect(text).toContain('请关闭后重试')
  })

  it('业务错误只保留具体原因', () => {
    expect(describeFailure(new StorageError('NotFound', '不存在：/a'))).toBe('不存在：/a')
    expect(describeFailure(new StorageError('InvalidPath', '名称不合法'))).toBe('名称不合法')
  })

  it('连接类错误附带网络建议', () => {
    expect(describeFailure(new StorageError('Offline', '连接超时'))).toContain('检查网络')
  })
})
