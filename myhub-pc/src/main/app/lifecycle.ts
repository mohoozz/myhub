import { app, globalShortcut, nativeTheme, powerMonitor } from 'electron'
import { existsSync, statSync } from 'node:fs'
import { APP_ID, APP_NAME } from '@shared/constants'
import type { SettingsKey } from '@shared/settings'
import { getAppPaths } from './paths'
import { logger } from '../utils/logger'
import { installCrashHandlers, registerProcessGoneLogging } from '../utils/crash'
import { database } from '../db/database'
import { settings } from '../settings/store'
import { vault } from '../credentials/vault'
import { appLock } from '../security/app-lock'
import { connections } from '../services/connection-service'
import { createHandlers } from '../ipc/handlers'
import { registerHandlers } from '../ipc/with-invoke'
import { broadcast } from '../ipc/events'
import { createMainWindow, focusMainWindow, getMainWindow } from '../window/main-window'
import { closeLoadingWindow, createLoadingWindow } from '../window/loading-window'
import { registerAppProtocol } from './protocol'
import { players } from '../player/player-service'
import { browsers } from '../browser/browser-service'

let quitting = false
let lastFocusProbeAt = 0

/** 从第二实例命令行提取真实存在的文件参数（M0 仅转发，打开能力随 M1 落地） */
function fileArgsFrom(argv: string[]): string[] {
  const start = app.isPackaged ? 1 : 2
  return argv.slice(start).filter((arg) => {
    if (!arg || arg.startsWith('-')) return false
    try {
      return existsSync(arg) && statSync(arg).isFile()
    } catch {
      return false
    }
  })
}

function watchSettings(): void {
  settings.onChange((key: SettingsKey, value: unknown) => {
    broadcast('evt:settings-changed', { key, value })
    if (key === 'app.themeMode') {
      nativeTheme.themeSource = value as 'system' | 'light' | 'dark'
      broadcast('evt:theme-changed', { dark: nativeTheme.shouldUseDarkColors })
    }
  })
}

/** 应用启动装配（单实例锁 → 日志/崩溃 → 数据库/偏好/凭据 → IPC → 窗口） */
export async function bootstrap(): Promise<void> {
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  app.setName(APP_NAME)
  if (process.platform === 'win32') app.setAppUserModelId(APP_ID)

  app.on('second-instance', (_event, argv) => {
    focusMainWindow()
    const files = fileArgsFrom(argv)
    if (files.length > 0) broadcast('evt:open-files', { files })
  })

  const paths = getAppPaths()
  logger.init({
    dir: paths.logsDir,
    minLevel: app.isPackaged ? 'info' : 'debug',
    console: !app.isPackaged,
    archivePreviousBuild: true
  })
  installCrashHandlers({ crashLogPath: paths.crashLogFile, version: app.getVersion() })
  registerProcessGoneLogging(
    {
      onRenderGone: (handler) =>
        app.on('render-process-gone', (_event, _contents, details) => handler(details)),
      onChildGone: (handler) => app.on('child-process-gone', (_event, details) => handler(details))
    },
    paths.crashLogFile
  )
  logger.info(
    'lifecycle',
    `${APP_NAME} ${app.getVersion()} 启动（Electron ${process.versions.electron}）`
  )

  // 渲染进程错误上报统一落到同一日志体系（§1.5）
  logger.onEntry((entry) => broadcast('evt:log', entry))

  await app.whenReady()

  // 启动窗先于业务初始化显示，避免数据库迁移等耗时造成长白屏
  createLoadingWindow()
  const loadingFallback = setTimeout(() => closeLoadingWindow(), 15_000)
  loadingFallback.unref?.()

  registerAppProtocol()

  settings.load(paths.settingsFile, logger)
  nativeTheme.themeSource = settings.get('app.themeMode')

  database.setSourceFile(paths.databaseFile)
  database.open(paths.databaseFile, logger)
  database.backup(paths.backupDir, logger)
  vault.init(database.connection, logger)
  appLock.normalize()
  connections.init(paths.dirListingsDir)

  watchSettings()
  registerHandlers(createHandlers(getMainWindow))

  createMainWindow()
  players.bindWindow(getMainWindow)
  // 浏览器内核在数据库就绪后启动：会话懒恢复 + 首次预置快捷入口
  browsers.bindWindow(getMainWindow)
  browsers.init()

  // 重启重判连接状态（浏览过程中不自动改判，见 PC-101）
  void connections.retestAll().catch((error) => {
    logger.warn(
      'network-route',
      `启动连接重判异常：${error instanceof Error ? error.message : String(error)}`
    )
  })

  powerMonitor.on('resume', () => {
    logger.info('lifecycle', '系统从休眠唤醒，清除所有连接源的路由锁定')
    connections.invalidateRoutes()
  })

  // 锁屏即上锁（PC-505）：仅在启用应用锁且开启「锁定时上锁」时生效
  powerMonitor.on('lock-screen', () => {
    if (settings.get('security.appLockEnabled') && settings.get('security.lockOnMinimize')) {
      broadcast('evt:app-lock', { locked: true })
    }
  })

  app.on('browser-window-focus', () => {
    // 窗口重新聚焦时探活：超过 5 分钟才清锁，避免频繁聚焦反复竞速
    const now = Date.now()
    if (now - lastFocusProbeAt > 5 * 60_000) {
      lastFocusProbeAt = now
      connections.invalidateRoutes()
    }
  })

  app.on('activate', () => {
    if (getMainWindow() === null) createMainWindow()
    else focusMainWindow()
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('before-quit', () => {
    if (quitting) return
    quitting = true
    logger.info('lifecycle', '应用退出，开始清理')
    globalShortcut.unregisterAll()
    // 播放会话终止彻底：杀子进程 + 掐请求 + 注销代理会话（§4.1）
    void players.dispose()
    browsers.flushSession()
    settings.flush()
    connections.dispose()
    database.close()
  })
}
