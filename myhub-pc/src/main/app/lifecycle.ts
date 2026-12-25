import { app, globalShortcut, nativeTheme, powerMonitor } from 'electron'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { APP_ID, APP_NAME } from '@shared/constants'
import type { SettingsKey, ThemeMode } from '@shared/settings'
import { getAppPaths, readBootstrapConfig, runStorageMigration } from './paths'
import { markQuitting } from './quit-state'
import { queueOpenFiles } from './open-files'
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
import {
  applyTaskbarVisibility,
  createMainWindow,
  focusMainWindow,
  getMainWindow
} from '../window/main-window'
import { closeLoadingWindow, createLoadingWindow } from '../window/loading-window'
import { createTray, destroyTray, refreshTray } from '../window/tray'
import { watchDisplays } from '../window/display'
import { registerAppProtocol } from './protocol'
import { players } from '../player/player-service'
import { covers } from '../services/cover-service'
import { browsers } from '../browser/browser-service'
import { htmlPreviews } from '../html-preview/service'
import { cacheManager } from '../cache/cache-runtime'
import { mediaIndex } from '../cache/media-index'
import { downloads } from '../services/download-service'
import { updates } from '../services/update-service'

let quitting = false
let lastFocusProbeAt = 0
/** 进程启动时间：用于首屏就绪基线日志（<2.5s 目标） */
const bootStartedAt = Date.now()

/**
 * 启动窗显示前预读主题模式：settings.load 在迁移与数据库初始化之后，
 * 若不预读则「暗色模式 + 浅色系统」会先出现浅色启动窗再切黑。
 */
function peekThemeMode(settingsFile: string): ThemeMode {
  try {
    let file = settingsFile
    const migrateFrom = readBootstrapConfig().migrateDataFrom
    if (migrateFrom) {
      const legacy = join(migrateFrom, 'settings.json')
      if (existsSync(legacy)) file = legacy
    }
    if (!existsSync(file)) return 'system'
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    const mode = raw['app.themeMode']
    return mode === 'light' || mode === 'dark' ? mode : 'system'
  } catch {
    return 'system'
  }
}

/** 从命令行提取真实存在的文件参数（文件关联 / 拖到图标上打开） */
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
    if (key === 'window.hideFromTaskbar') applyTaskbarVisibility()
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
    queueOpenFiles(fileArgsFrom(argv))
  })

  // macOS 文件关联：Finder 双击文件在 ready 前后都可能触发，统一排队到窗口可接收
  app.on('open-file', (event, path) => {
    event.preventDefault()
    queueOpenFiles([path])
  })
  queueOpenFiles(fileArgsFrom(process.argv))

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

  // 启动窗先解析已保存主题，避免暗色模式先闪浅色启动窗
  nativeTheme.themeSource = peekThemeMode(paths.settingsFile)
  // 启动窗先于业务初始化显示，避免数据库迁移等耗时造成长白屏
  createLoadingWindow()
  const loadingFallback = setTimeout(() => closeLoadingWindow(), 15_000)
  loadingFallback.unref?.()

  // 数据/缓存目录变更后的自动迁移：在加载窗显示后、打开数据库前执行
  runStorageMigration()
  logger.info('lifecycle', '存储目录迁移检查完成')

  registerAppProtocol()

  settings.load(paths.settingsFile, logger)
  nativeTheme.themeSource = settings.get('app.themeMode')

  database.setSourceFile(paths.databaseFile)
  database.open(paths.databaseFile, logger)
  database.backup(paths.backupDir, logger)
  vault.init(database.connection, logger)
  appLock.normalize()
  // 七分区缓存：建目录 + 迁移旧目录，随后异步跑一次全局兜底淘汰（PC-605）
  cacheManager.warmup()
  connections.init(paths.dirListingsDir)

  watchSettings()
  registerHandlers(createHandlers(getMainWindow))

  const mainWin = createMainWindow()
  mainWin.once('ready-to-show', () => {
    logger.info('lifecycle', `首屏就绪耗时 ${Date.now() - bootStartedAt}ms（目标 ≤2500ms）`)
  })
  players.bindWindow(getMainWindow)
  // 系统托盘（PC-601）：常驻，点击切换显示；关闭到托盘由 window.closeToTray 控制
  createTray()
  mainWin.on('show', () => refreshTray())
  mainWin.on('hide', () => refreshTray())
  watchDisplays()
  // 浏览器内核在数据库就绪后启动：会话懒恢复 + 首次预置快捷入口
  browsers.bindWindow(getMainWindow)
  browsers.init()
  // 离线下载队列：恢复上次排队/续传（PC-606）
  downloads.init()
  // 自动更新：打包后延迟检查，未配置更新源时静默降级
  updates.init()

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
    // 回环代理监听可能被系统回收：必须真实探活，重建并换端口复用 reader/分片
    void players.revalidateProxy()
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
    // 播放会话存在时聚焦必探活回环代理（PC-709）
    void players.revalidateProxy()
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
    markQuitting()
    logger.info('lifecycle', '应用退出，开始清理')
    globalShortcut.unregisterAll()
    // 播放会话终止彻底：杀子进程 + 掐请求 + 注销代理会话（§4.1）
    void players.dispose()
    void covers.dispose()
    void htmlPreviews.dispose()
    downloads.dispose()
    browsers.flushSession()
    mediaIndex.flush()
    settings.flush()
    connections.dispose()
    destroyTray()
    database.close()
  })
}
