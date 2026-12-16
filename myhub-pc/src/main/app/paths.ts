import { app } from 'electron'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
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

export interface BootstrapConfig {
  dataDir?: string
  cacheDir?: string
  /** 下次启动时把旧数据目录迁移到新目录（移动，成功后清理旧文件） */
  migrateDataFrom?: string
  /** 下次启动时把旧缓存目录迁移到新目录（移动，成功后清理旧文件） */
  migrateCacheFrom?: string
  /** 下次启动时清理已迁移完成的旧数据目录 */
  cleanupDataFrom?: string
  /** 下次启动时清理已迁移完成的旧缓存目录 */
  cleanupCacheFrom?: string
}

export interface StoragePathsState {
  bootstrapFile: string
  /** 已配置的数据目录（空表示默认） */
  dataDir: string
  /** 已配置的缓存目录（空表示默认） */
  cacheDir: string
}

export interface StoragePathsPatch {
  /** undefined 不修改；null/空字符串恢复默认 */
  dataDir?: string | null
  cacheDir?: string | null
}

let cached: AppPaths | null = null
let bootstrapApplied = false
let defaultDataDir = ''
let bootstrapFile = ''
let activeDataDir = ''
let activeCacheDir = ''
let configuredDataDir = ''
let configuredCacheDir = ''

function normalizeDir(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed || !isAbsolute(trimmed)) return ''
  return trimmed
}

function readBootstrap(file: string): BootstrapConfig {
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    return parsed as BootstrapConfig
  } catch (error) {
    console.warn(
      `[myhub] 启动配置文件解析失败，使用默认路径：${error instanceof Error ? error.message : String(error)}`
    )
    return {}
  }
}

function writeBootstrap(file: string, config: BootstrapConfig): void {
  const clean: BootstrapConfig = {}
  if (config.dataDir) clean.dataDir = config.dataDir
  if (config.cacheDir) clean.cacheDir = config.cacheDir
  if (config.migrateDataFrom) clean.migrateDataFrom = config.migrateDataFrom
  if (config.migrateCacheFrom) clean.migrateCacheFrom = config.migrateCacheFrom
  if (config.cleanupDataFrom) clean.cleanupDataFrom = config.cleanupDataFrom
  if (config.cleanupCacheFrom) clean.cleanupCacheFrom = config.cleanupCacheFrom
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(clean, null, 2)}\n`, 'utf8')
  } catch (error) {
    console.warn(
      `[myhub] 启动配置写入失败：${error instanceof Error ? error.message : String(error)}`
    )
  }
}

/** 供迁移模块读写启动配置 */
export function readBootstrapConfig(): BootstrapConfig {
  applyBootstrapPaths()
  return readBootstrap(bootstrapFile)
}

export function writeBootstrapConfig(config: BootstrapConfig): void {
  applyBootstrapPaths()
  writeBootstrap(bootstrapFile, config)
}

export function getBootstrapFilePath(): string {
  applyBootstrapPaths()
  return bootstrapFile
}

export function normalizeStorePath(value: unknown): string {
  return normalizeDir(value)
}

function pathKey(value: string): string {
  const resolved = resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b)
}

function isSubPath(parent: string, child: string): boolean {
  const rel = relative(pathKey(parent), pathKey(child))
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * 把旧目录内容移动到新目录：
 * - 同卷直接 rename（瞬间完成）；跨卷退化为复制后删除；
 * - 目标已存在的同名文件跳过并保留在旧目录，不覆盖也不丢失；
 * - 跳过启动配置文件本身（默认数据目录里还有 bootstrap.json）。
 * 返回是否完整执行（失败时保留迁移标记，下次启动重试）。
 */
function moveDirContents(from: string, to: string, label: string): boolean {
  const srcRoot = resolve(from)
  const dstRoot = resolve(to)
  if (samePath(srcRoot, dstRoot)) return true
  if (isSubPath(srcRoot, dstRoot)) {
    console.warn(`[myhub] ${label}迁移跳过：目标目录位于源目录内部（${dstRoot}）`)
    return false
  }
  if (!existsSync(srcRoot)) return true
  try {
    if (!statSync(srcRoot).isDirectory()) return true
    mkdirSync(dstRoot, { recursive: true })
    const skipFile = bootstrapFile ? resolve(bootstrapFile) : ''

    const moveEntry = (src: string, dest: string): void => {
      if (skipFile && resolve(src) === skipFile) return
      if (existsSync(dest)) {
        let srcIsDir = false
        let destIsDir = false
        try {
          srcIsDir = statSync(src).isDirectory()
          destIsDir = statSync(dest).isDirectory()
        } catch {
          return
        }
        if (srcIsDir && destIsDir) {
          for (const name of readdirSync(src)) moveEntry(join(src, name), join(dest, name))
          try {
            if (readdirSync(src).length === 0) rmSync(src, { recursive: true, force: true })
          } catch {
            // 旧目录清理失败不影响迁移结果
          }
          return
        }
        console.warn(`[myhub] ${label}迁移跳过同名项：${src}`)
        return
      }
      mkdirSync(dirname(dest), { recursive: true })
      try {
        renameSync(src, dest)
      } catch {
        // 跨卷或占用时回退为复制 + 删除
        cpSync(src, dest, { recursive: true, force: false, errorOnExist: false })
        rmSync(src, { recursive: true, force: true })
      }
    }

    for (const name of readdirSync(srcRoot)) moveEntry(join(srcRoot, name), join(dstRoot, name))
    try {
      if (readdirSync(srcRoot).length === 0) rmSync(srcRoot, { recursive: true, force: true })
    } catch {
      // 保留残留旧目录
    }
    console.info(`[myhub] ${label}已自动迁移：${srcRoot} → ${dstRoot}`)
    return true
  } catch (error) {
    console.warn(
      `[myhub] ${label}迁移失败（将在下次启动重试）：${error instanceof Error ? error.message : String(error)}`
    )
    return false
  }
}

/**
 * 清理已迁移完成的旧目录（跳过 bootstrap.json、当前生效的数据/缓存目录，以及
 * 这些生效目录的祖先条目，避免误删其父级目录下正在使用的 data/cache 子目录）。
 * 逐项容错：被占用的文件保留下来并返回 false，由调用方决定是否留待下次启动重试。
 */
export function cleanupMigratedDir(from: string, label: string): boolean {
  applyBootstrapPaths()
  const dir = normalizeDir(from)
  if (!dir) return true
  if (samePath(dir, activeDataDir) || samePath(dir, activeCacheDir)) return true
  if (!existsSync(dir)) return true
  try {
    if (!statSync(dir).isDirectory()) return true
  } catch {
    return false
  }
  const activeDirs = [activeDataDir, activeCacheDir].filter(Boolean)
  const isProtectedEntry = (entry: string): boolean => {
    if (bootstrapFile && samePath(entry, bootstrapFile)) return true
    return activeDirs.some((active) => samePath(entry, active) || isSubPath(entry, active))
  }
  let failed = 0
  try {
    for (const name of readdirSync(dir)) {
      const entry = join(dir, name)
      if (isProtectedEntry(entry)) continue
      try {
        rmSync(entry, { recursive: true, force: true })
      } catch (error) {
        failed += 1
        console.warn(
          `[myhub] 清理旧${label}时跳过被占用项：${entry}（${
            error instanceof Error ? error.message : String(error)
          }）`
        )
      }
    }
    try {
      if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true })
    } catch {
      // 保留目录
    }
    if (failed === 0) console.info(`[myhub] 已清理旧${label}：${dir}`)
  } catch (error) {
    console.warn(
      `[myhub] 清理旧${label}失败：${error instanceof Error ? error.message : String(error)}`
    )
    return false
  }
  return failed === 0
}

/** 启动时执行数据/缓存目录的自动迁移（在加载窗显示后、数据库打开前调用） */
export function runStorageMigration(): void {
  applyBootstrapPaths()
  const raw = readBootstrap(bootstrapFile)
  let changed = false
  const effectiveDataDir = activeDataDir
  const effectiveCacheDir = activeCacheDir

  const fromData = normalizeDir(raw.migrateDataFrom)
  if (fromData) {
    if (
      samePath(fromData, effectiveDataDir) ||
      moveDirContents(fromData, effectiveDataDir, '数据目录')
    ) {
      delete raw.migrateDataFrom
      changed = true
    }
  }
  const fromCache = normalizeDir(raw.migrateCacheFrom)
  if (fromCache) {
    if (
      samePath(fromCache, effectiveCacheDir) ||
      moveDirContents(fromCache, effectiveCacheDir, '缓存目录')
    ) {
      delete raw.migrateCacheFrom
      changed = true
    }
  }
  if (changed) writeBootstrap(bootstrapFile, raw)

  // 清理上次迁移遗留的旧目录；被占用而清理失败的项目保留标记，下次启动继续尝试
  let cleanupChanged = false
  const legacyDataCleanup = normalizeDir(raw.cleanupDataFrom)
  if (legacyDataCleanup) {
    if (cleanupMigratedDir(legacyDataCleanup, '数据目录')) {
      delete raw.cleanupDataFrom
      cleanupChanged = true
    }
  }
  const legacyCacheCleanup = normalizeDir(raw.cleanupCacheFrom)
  if (legacyCacheCleanup) {
    if (cleanupMigratedDir(legacyCacheCleanup, '缓存目录')) {
      delete raw.cleanupCacheFrom
      cleanupChanged = true
    }
  }
  if (cleanupChanged) writeBootstrap(bootstrapFile, raw)
}

function defaultCacheDir(): string {
  try {
    if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
      return join(process.env.LOCALAPPDATA, 'MyHub', 'Cache')
    }
    if (process.platform === 'darwin') {
      return join(app.getPath('home'), 'Library', 'Caches', 'MyHub')
    }
    return join(defaultDataDir || app.getPath('userData'), 'Cache')
  } catch {
    return join(app.getPath('temp'), 'MyHub')
  }
}

/**
 * 启动引导路径配置：只读取默认 userData 下的极小 bootstrap.json，
 * 再决定最终的数据目录 / 缓存目录（必须在 logger、数据库初始化前执行）。
 */
function applyBootstrapPaths(): void {
  if (bootstrapApplied) return
  bootstrapApplied = true
  defaultDataDir = app.getPath('userData')
  bootstrapFile = join(defaultDataDir, 'bootstrap.json')
  const raw = readBootstrap(bootstrapFile)
  configuredDataDir = normalizeDir(raw.dataDir)
  configuredCacheDir = normalizeDir(raw.cacheDir)
  activeDataDir = defaultDataDir
  activeCacheDir = defaultCacheDir()

  if (configuredDataDir && !samePath(configuredDataDir, defaultDataDir)) {
    try {
      mkdirSync(configuredDataDir, { recursive: true })
      app.setPath('userData', configuredDataDir)
      activeDataDir = configuredDataDir
    } catch (error) {
      console.warn(
        `[myhub] 自定义数据目录不可用，回退默认目录：${error instanceof Error ? error.message : String(error)}`
      )
      configuredDataDir = ''
    }
  }

  if (configuredCacheDir) {
    try {
      mkdirSync(configuredCacheDir, { recursive: true })
      if (!statSync(configuredCacheDir).isDirectory()) throw new Error('不是目录')
      activeCacheDir = configuredCacheDir
    } catch (error) {
      console.warn(
        `[myhub] 自定义缓存目录不可用，回退默认目录：${error instanceof Error ? error.message : String(error)}`
      )
      configuredCacheDir = ''
    }
  }
}

function createAppPaths(dataDir: string, cacheDir: string): AppPaths {
  const downloadsDir = app.getPath('downloads')
  const logsDir = join(dataDir, 'Logs')
  const resourcesDir = app.isPackaged
    ? join(process.resourcesPath, 'resources')
    : join(app.getAppPath(), 'resources')

  return {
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
}

function ensureAppDirs(paths: AppPaths): void {
  for (const dir of [
    paths.dataDir,
    paths.cacheDir,
    paths.logsDir,
    paths.downloadsDir,
    paths.backupDir,
    paths.thumbnailsDir,
    paths.dirListingsDir
  ]) {
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      // 目录创建失败会在实际使用时暴露为明确错误
    }
  }
}

export function getAppPaths(): AppPaths {
  if (cached) return cached
  applyBootstrapPaths()
  cached = createAppPaths(activeDataDir, activeCacheDir)
  ensureAppDirs(cached)
  return cached
}

/**
 * 运行时切换生效目录（迁移完成后调用）：
 * 原地更新 AppPaths 单例（保持引用不变），让已缓存的调用方立即读到新路径，
 * 并尽力同步 Electron 的 userData 目录。
 */
export function switchActiveStoragePaths(input: {
  dataDir?: string
  cacheDir?: string
}): AppPaths {
  applyBootstrapPaths()
  const nextDataDir =
    input.dataDir !== undefined ? normalizeDir(input.dataDir) || defaultDataDir : activeDataDir
  const nextCacheDir =
    input.cacheDir !== undefined ? normalizeDir(input.cacheDir) || defaultCacheDir() : activeCacheDir

  for (const [dir, label] of [
    [nextDataDir, '数据目录'],
    [nextCacheDir, '缓存目录']
  ] as const) {
    try {
      mkdirSync(dir, { recursive: true })
      if (!statSync(dir).isDirectory()) throw new Error('不是目录')
    } catch (error) {
      throw new Error(
        `${label}不可用：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  const dataChanged = !samePath(nextDataDir, activeDataDir)
  activeDataDir = nextDataDir
  activeCacheDir = nextCacheDir
  if (dataChanged) {
    try {
      app.setPath('userData', nextDataDir)
    } catch (error) {
      console.warn(
        `[myhub] 运行时更新 userData 失败（下次启动仍会生效）：${
          error instanceof Error ? error.message : String(error)
        }`
      )
    }
  }
  if (cached) {
    Object.assign(cached, createAppPaths(activeDataDir, activeCacheDir))
    ensureAppDirs(cached)
  }
  return getAppPaths()
}

/** 迁移完成后同步已配置目录状态（供设置页立即刷新显示） */
export function updateConfiguredStorageState(
  dataDir: string,
  cacheDir: string
): StoragePathsState {
  applyBootstrapPaths()
  configuredDataDir = normalizeDir(dataDir)
  configuredCacheDir = normalizeDir(cacheDir)
  return { bootstrapFile, dataDir: configuredDataDir, cacheDir: configuredCacheDir }
}

/** 当前已配置（下次启动生效）的数据/缓存目录与配置文件位置 */
export function getStoragePathsState(): StoragePathsState {
  applyBootstrapPaths()
  return {
    bootstrapFile,
    dataDir: configuredDataDir,
    cacheDir: configuredCacheDir
  }
}

/** 默认数据/缓存目录（用于设置页判断是否处于「待重启生效」状态） */
export function getDefaultStoragePaths(): { dataDir: string; cacheDir: string } {
  applyBootstrapPaths()
  return { dataDir: defaultDataDir, cacheDir: defaultCacheDir() }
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
