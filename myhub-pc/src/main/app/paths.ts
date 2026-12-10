import { app } from 'electron'
import { mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { settings } from '../settings/store'
export interface AppPaths {
  dataDir: string
  cacheDir: string
  logsDir: string
  downloadsDir: string
  resourcesDir: string
  databaseFile: string
  settingsFile: string
  crashLogFile: string
  backupDir: string
  thumbnailsDir: string
  dirListingsDir: string
}

let cached: AppPaths | null = null

/**
 * 数据目录约定（§1.4）：
 * - Win：`%APPDATA%\MyHub` + `%LOCALAPPDATA%\MyHub\Cache`
 * - mac：`~/Library/Application Support/MyHub` + `~/Library/Caches/MyHub`
 * 均由 `app.getPath` 派生，不硬编码盘符。
 */
export function getAppPaths(): AppPaths {
  if (cached) return cached

  const dataDir = app.getPath('userData')
  const cacheDir = resolveCacheDir()
  const downloadsDir = app.getPath('downloads')
  const logsDir = join(dataDir, 'Logs')
  const resourcesDir = app.isPackaged
    ? join(process.resourcesPath, 'resources')
    : join(app.getAppPath(), 'resources')

  cached = {
    dataDir,
    cacheDir,
    logsDir,
    downloadsDir,
    resourcesDir,
    databaseFile: join(dataDir, 'myhub.sqlite'),
    settingsFile: join(dataDir, 'settings.json'),
    crashLogFile: join(dataDir, 'crash.log'),
    backupDir: join(dataDir, 'backup'),
    thumbnailsDir: join(cacheDir, 'thumbnails'),
    dirListingsDir: join(cacheDir, 'directoryListings')
  }

  for (const dir of [
    cached.dataDir,
    cached.cacheDir,
    cached.logsDir,
    cached.downloadsDir,
    cached.backupDir,
    cached.thumbnailsDir,
    cached.dirListingsDir
  ]) {
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      // 目录创建失败会在实际使用时暴露为明确错误
    }
  }
  return cached
}

function resolveCacheDir(): string {
  // Electron 不再提供 'cache' 路径类型：Win 用 LOCALAPPDATA、mac 用 ~/Library/Caches
  try {
    if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
      return join(process.env.LOCALAPPDATA, 'MyHub', 'Cache')
    }
    if (process.platform === 'darwin') {
      return join(app.getPath('home'), 'Library', 'Caches', 'MyHub')
    }
    return join(app.getPath('userData'), 'Cache')
  } catch {
    return join(app.getPath('temp'), 'MyHub')
  }
}

/**
 * 下载落盘目录（PC-504）：优先用户配置的自定义目录，失效时回退系统下载目录。
 * 每次调用重新读取，设置改动无需重启即生效。
 */
export function getDownloadsDir(): string {
  const custom = settings.get('downloads.directory')
  if (custom) {
    try {
      if (statSync(custom).isDirectory()) return custom
    } catch {
      // 目录已被删除或无权限，回退默认目录
    }
  }
  return app.getPath('downloads')
}
