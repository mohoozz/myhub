import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { crashReporter } from 'electron'
import { logger } from './logger'

export interface CrashContext {
  /** crash.log 的绝对路径 */
  crashLogPath: string
  version: string
}

let activeCrashLogPath = ''

/** 数据目录切换后更新崩溃日志落盘路径 */
export function setCrashLogPath(path: string): void {
  activeCrashLogPath = path
}

function writeCrashLog(path: string, title: string, detail: unknown): void {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const text =
      detail instanceof Error
        ? `${detail.name}: ${detail.message}\n${detail.stack ?? ''}`
        : typeof detail === 'string'
          ? detail
          : JSON.stringify(detail)
    appendFileSync(path, `\n===== ${new Date().toISOString()} ${title} =====\n${text}\n`, 'utf8')
  } catch {
    // 崩溃日志自身失败时不再递归
  }
}

/**
 * 崩溃捕获（PC-707 脚手架）：主进程异常 / 未处理 Promise / 渲染进程消失 / 子进程消失。
 * 崩溃上报只落本地文件，默认不联网。
 */
export function installCrashHandlers(context: CrashContext): void {
  activeCrashLogPath = context.crashLogPath
  crashReporter.start({
    productName: 'MyHub',
    companyName: 'MyHub',
    submitURL: '',
    uploadToServer: false,
    compress: false
  })

  process.on('uncaughtException', (error) => {
    logger.error('app', 'uncaughtException', error)
    writeCrashLog(activeCrashLogPath, 'uncaughtException', error)
  })

  process.on('unhandledRejection', (reason) => {
    logger.error('app', 'unhandledRejection', reason)
    writeCrashLog(activeCrashLogPath, 'unhandledRejection', reason)
  })

  logger.info('app', `crashReporter started (v${context.version})`)
}

/** 由 lifecycle 绑定 app 事件后调用 */
export function registerProcessGoneLogging(
  events: {
    onRenderGone(handler: (details: unknown) => void): void
    onChildGone(handler: (details: unknown) => void): void
  },
  crashLogPath: string
): void {
  activeCrashLogPath = crashLogPath
  events.onRenderGone((details) => {
    logger.error('app', `render-process-gone ${JSON.stringify(details)}`)
    writeCrashLog(activeCrashLogPath, 'render-process-gone', details)
  })
  events.onChildGone((details) => {
    logger.error('app', `child-process-gone ${JSON.stringify(details)}`)
    writeCrashLog(activeCrashLogPath, 'child-process-gone', details)
  })
}
