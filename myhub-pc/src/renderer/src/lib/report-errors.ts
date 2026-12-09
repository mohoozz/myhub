import { api } from './api'

type ReportLevel = 'info' | 'warn' | 'error'

function send(
  level: ReportLevel,
  message: string,
  stack: string | undefined,
  source: string
): void {
  try {
    void api.logs.report({ level, message, stack, source }).catch(() => {
      // 日志上报失败不得影响 UI
    })
  } catch {
    // 预加载桥不可用时静默降级
  }
}

/** 渲染进程错误统一上报主进程日志体系（§1.5） */
export function installRendererErrorReporting(): void {
  window.addEventListener('error', (event) => {
    const error = event.error
    send(
      'error',
      event.message || (error instanceof Error ? error.message : '未知脚本错误'),
      error instanceof Error ? error.stack : undefined,
      event.filename ? `${event.filename}:${event.lineno}:${event.colno}` : 'window.onerror'
    )
  })

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason
    send(
      'error',
      reason instanceof Error ? reason.message : String(reason ?? '未处理的 Promise 拒绝'),
      reason instanceof Error ? reason.stack : undefined,
      'unhandledrejection'
    )
  })
}
