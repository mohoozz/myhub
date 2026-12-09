import { ipcMain } from 'electron'
import {
  IPC_REQUEST_CHANNELS,
  requestChannel,
  type IpcErrorPayload,
  type IpcHandlers,
  type IpcOutcome,
  type IpcRequestChannel
} from '@shared/ipc'
import { isStorageError } from '../storage/errors'
import { logger } from '../utils/logger'

/** 业务异常 → 渲染层错误载荷（错误码与 iOS StorageError 一一对应） */
export function toIpcErrorPayload(error: unknown): IpcErrorPayload {
  if (isStorageError(error)) {
    return {
      code: error.code,
      message: error.message,
      ...(error.status !== undefined ? { status: error.status } : {}),
      retryable: error.retryable
    }
  }
  if (error instanceof Error) {
    return { code: 'Underlying', message: error.message }
  }
  return { code: 'Unknown', message: String(error) }
}

/**
 * `ipcMain.handle` 统一包装（§5.7）：任何异常都折叠为 `IpcOutcome`，
 * 渲染层只需判断 `ok`，绝不出现未捕获 rejection。
 */
export function registerInvoke<C extends IpcRequestChannel>(
  channel: C,
  handler: IpcHandlers[C]
): void {
  ipcMain.handle(
    requestChannel(channel),
    async (_event, payload: unknown): Promise<IpcOutcome<unknown>> => {
      try {
        const data = await (handler as (value: unknown) => Promise<unknown>)(payload)
        return { ok: true, data }
      } catch (error) {
        const mapped = toIpcErrorPayload(error)
        if (mapped.code === 'Underlying' || mapped.code === 'Unknown') {
          logger.error('ipc', `处理 ${channel} 失败`, error)
        } else {
          logger.warn('ipc', `处理 ${channel} 失败：${mapped.code} ${mapped.message}`)
        }
        return { ok: false, error: mapped }
      }
    }
  )
}

export function registerHandlers(handlers: IpcHandlers): void {
  for (const channel of IPC_REQUEST_CHANNELS) {
    registerInvoke(channel, handlers[channel])
  }
  logger.info('ipc', `已注册 ${IPC_REQUEST_CHANNELS.length} 个 IPC 频道`)
}
