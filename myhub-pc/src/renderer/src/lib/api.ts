import type { IpcErrorCode, IpcErrorPayload, IpcOutcome, MyHubApi } from '@shared/ipc'

/** 渲染层 API 异常：携带业务错误码，供四态/提示条直接展示 */
export class ApiError extends Error {
  readonly code: IpcErrorCode
  readonly status?: number
  readonly retryable: boolean

  constructor(payload: IpcErrorPayload) {
    super(payload.message)
    this.name = 'ApiError'
    this.code = payload.code
    this.status = payload.status
    this.retryable = payload.retryable ?? false
  }
}

export function unwrap<T>(outcome: IpcOutcome<T>): T {
  if (outcome.ok) return outcome.data
  throw new ApiError(outcome.error)
}

function bridge(): MyHubApi {
  const api = window.myhub
  if (!api) {
    throw new Error('预加载桥不可用：请通过 Electron 启动应用（npm run dev）')
  }
  return api
}

export const api = {
  get app() {
    return bridge().app
  },
  get downloads() {
    return bridge().downloads
  },
  get logs() {
    return bridge().logs
  },
  get settings() {
    return bridge().settings
  },
  get security() {
    return bridge().security
  },
  get connections() {
    return bridge().connections
  },
  get files() {
    return bridge().files
  },
  get htmlPreview() {
    return bridge().htmlPreview
  },
  get favorites() {
    return bridge().favorites
  },
  get progress() {
    return bridge().progress
  },
  get novel() {
    return bridge().novel
  },
  get comic() {
    return bridge().comic
  },
  get player() {
    return bridge().player
  },
  get browser() {
    return bridge().browser
  },
  on: ((channel, listener) => bridge().on(channel, listener)) as MyHubApi['on'],
  get platform() {
    return bridge().platform
  }
}

export function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.message || error.code
  if (error instanceof Error) return error.message
  return String(error)
}

export function errorDetail(error: unknown): string {
  if (error instanceof ApiError) {
    return `错误码：${error.code}${error.status ? ` · HTTP ${error.status}` : ''}`
  }
  return ''
}
