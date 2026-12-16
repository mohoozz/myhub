/**
 * 数据/缓存目录即时迁移：
 * 用户在设置页选择新目录后立即执行（阻断式进度框），完成后写入 bootstrap.json 并自动重启应用。
 * - 数据目录：数据库用 SQLite VACUUM INTO 导出快照，其余文件复制到新目录；旧目录在下次启动时清理；
 * - 缓存目录：逐文件移动到新目录（同卷 rename，跨卷复制后删除）；残余空目录在下次启动时清理。
 */
import { copyFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { existsSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, isAbsolute, resolve } from 'node:path'
import type { StorageMigrationProgress } from '@shared/types'
import { database } from '../db/database'
import { logger } from '../utils/logger'
import { setCrashLogPath } from '../utils/crash'
import { settings } from '../settings/store'
import { vault } from '../credentials/vault'
import { connections } from '../services/connection-service'
import { cacheManager } from '../cache/cache-runtime'
import { mediaIndex } from '../cache/media-index'
import { comicHints } from '../services/hint-cache'
import { subtitleFonts } from '../player/font-registry'
import {
  cleanupMigratedDir,
  getAppPaths,
  getBootstrapFilePath,
  getDefaultStoragePaths,
  getStoragePathsState,
  normalizeStorePath,
  readBootstrapConfig,
  switchActiveStoragePaths,
  updateConfiguredStorageState,
  writeBootstrapConfig,
  type BootstrapConfig,
  type StoragePathsPatch
} from './paths'

interface MigrationJob {
  kind: 'data' | 'cache'
  label: string
  from: string
  to: string
  /** 收集文件时跳过的目录（如嵌套的新目标目录、另一个生效目录） */
  skipPaths?: string[]
  /** 续传上次中断的迁移：目标目录内已有文件时覆盖 */
  overwrite?: boolean
}

interface FileTask {
  src: string
  dest: string
  size: number
}

interface CollectedFiles {
  files: FileTask[]
  totalBytes: number
}

const DB_FILES = new Set(['myhub.sqlite', 'myhub.sqlite-wal', 'myhub.sqlite-shm'])
const MIGRATION_MARKER = '.myhub-migration'

function isBusyError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES'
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

/** 用户选择的目录始终作为上级目录：数据放 data\，缓存放 cache\ */
function withStorageSubdir(dir: string, kind: 'data' | 'cache'): string {
  return join(dir, kind)
}

async function ensureDirectory(dir: string, label: string): Promise<void> {
  try {
    await mkdir(dir, { recursive: true })
    const info = await stat(dir)
    if (!info.isDirectory()) throw new Error('不是目录')
  } catch (error) {
    throw new Error(`${label}不可用：${error instanceof Error ? error.message : String(error)}`)
  }
}

async function collectFiles(
  fromDir: string,
  toDir: string,
  skipFile: string,
  skipDb: boolean,
  skipPaths: string[] = []
): Promise<CollectedFiles> {
  const files: FileTask[] = []
  let totalBytes = 0

  const walk = async (dir: string): Promise<void> => {
    let entries: string[]
    try {
      entries = await readdir(dir)
    } catch {
      return
    }
    for (const name of entries) {
      const full = join(dir, name)
      if (skipFile && samePath(full, skipFile)) continue
      if (skipPaths.some((skip) => samePath(full, skip) || isSubPath(skip, full))) continue
      let info: Awaited<ReturnType<typeof stat>>
      try {
        info = await stat(full)
      } catch {
        continue
      }
      if (info.isDirectory()) {
        await walk(full)
        continue
      }
      if (!info.isFile()) continue
      if (skipDb && samePath(dir, fromDir) && DB_FILES.has(name)) continue
      const rel = relative(fromDir, full)
      files.push({ src: full, dest: join(toDir, rel), size: info.size })
      totalBytes += info.size
    }
  }

  await walk(fromDir)
  return { files, totalBytes }
}

async function snapshotDatabase(destDb: string, sourceDb: string): Promise<void> {
  if (database.isOpen()) {
    try {
      database.connection.prepare('VACUUM INTO ?').run(destDb)
      return
    } catch {
      // 某些 SQLite 构建不支持绑定参数，回退到 checkpoint + 复制
      try {
        database.connection.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } catch {
        // 忽略 checkpoint 失败
      }
    }
  }
  if (existsSync(destDb)) await rm(destDb, { force: true })
  await copyFile(sourceDb, destDb)
}

async function migrateDataJob(
  job: MigrationJob,
  bootstrapFile: string,
  emit: (progress: StorageMigrationProgress, force?: boolean) => void
): Promise<void> {
  const sourceDb = join(job.from, 'myhub.sqlite')
  const destDb = join(job.to, 'myhub.sqlite')
  const hasDb = existsSync(sourceDb)
  const collected = await collectFiles(job.from, job.to, bootstrapFile, true, job.skipPaths)
  const dbSize = hasDb ? (await stat(sourceDb)).size : 0
  const totalFiles = collected.files.length + (hasDb ? 1 : 0)
  const totalBytes = collected.totalBytes + dbSize
  let doneFiles = 0
  let doneBytes = 0

  emit(
    {
      kind: job.kind,
      label: job.label,
      phase: 'copying',
      current: 0,
      total: totalFiles,
      percent: totalBytes > 0 ? 0 : 100,
      message: '正在复制数据文件…'
    },
    true
  )

  if (hasDb) {
    await snapshotDatabase(destDb, sourceDb)
    doneFiles += 1
    doneBytes += dbSize
    emit({
      kind: job.kind,
      label: job.label,
      phase: 'copying',
      current: doneFiles,
      total: totalFiles,
      percent: totalBytes > 0 ? Math.min(100, Math.round((doneBytes / totalBytes) * 100)) : 100,
      message: '正在复制数据文件…'
    })
  }

  let skipped = 0
  for (const file of collected.files) {
    await mkdir(dirname(file.dest), { recursive: true })
    if (job.overwrite || !existsSync(file.dest)) {
      try {
        await copyFile(file.src, file.dest)
      } catch (error) {
        if (existsSync(file.dest)) {
          await rm(file.dest, { force: true }).catch(() => undefined)
        }
        if (isBusyError(error)) {
          // 数据目录里的 Chromium 会话/配置文件（如 Network\Cookies）可能被内核锁定，跳过并交由下次启动清理旧目录
          skipped += 1
          console.warn(
            `[myhub] 数据文件被占用，跳过迁移：${file.src}（${
              (error as NodeJS.ErrnoException).code ?? ''
            }）`
          )
          doneFiles += 1
          doneBytes += file.size
          emit({
            kind: job.kind,
            label: job.label,
            phase: 'copying',
            current: doneFiles,
            total: totalFiles,
            percent: totalBytes > 0 ? Math.min(100, Math.round((doneBytes / totalBytes) * 100)) : 100,
            message: '正在复制数据文件…'
          })
          continue
        }
        throw error
      }
    }
    doneFiles += 1
    doneBytes += file.size
    emit({
      kind: job.kind,
      label: job.label,
      phase: 'copying',
      current: doneFiles,
      total: totalFiles,
      percent: totalBytes > 0 ? Math.min(100, Math.round((doneBytes / totalBytes) * 100)) : 100,
      message: '正在复制数据文件…'
    })
  }

  if (skipped > 0) {
    console.warn(`[myhub] 数据目录迁移完成，跳过 ${skipped} 个被占用的文件`)
  }
}

async function migrateCacheJob(
  job: MigrationJob,
  emit: (progress: StorageMigrationProgress, force?: boolean) => void
): Promise<void> {
  const collected = await collectFiles(job.from, job.to, '', false, job.skipPaths)
  const totalFiles = collected.files.length
  const totalBytes = collected.totalBytes
  let doneFiles = 0
  let doneBytes = 0
  let crossDevice = false
  let skipped = 0

  emit(
    {
      kind: job.kind,
      label: job.label,
      phase: 'copying',
      current: 0,
      total: totalFiles,
      percent: totalBytes > 0 ? 0 : 100,
      message: '正在移动缓存文件…'
    },
    true
  )

  for (const file of collected.files) {
    await mkdir(dirname(file.dest), { recursive: true })
    if (existsSync(file.dest)) {
      console.warn(`[myhub] 缓存目录迁移跳过同名项：${file.src}`)
    } else {
      let moved = false
      if (!crossDevice) {
        try {
          await rename(file.src, file.dest)
          moved = true
        } catch {
          // 跨卷或源文件被占用，回退为复制后删除
          crossDevice = true
        }
      }
      if (!moved) {
        try {
          await copyFile(file.src, file.dest)
          try {
            await rm(file.src, { force: true })
          } catch {
            // 源文件仍被应用占用，留待下次启动清理旧目录
            console.warn(`[myhub] 缓存源文件暂被占用，将在重启时清理：${file.src}`)
          }
        } catch (error) {
          if (existsSync(file.dest)) {
            await rm(file.dest, { force: true }).catch(() => undefined)
          }
          const code = (error as NodeJS.ErrnoException).code ?? ''
          if (isBusyError(error)) {
            // 缓存文件（如 Chromium 会话缓存 journal）可能被内核锁定，跳过并交由下次启动清理
            skipped += 1
            console.warn(`[myhub] 缓存文件被占用，跳过迁移：${file.src}（${code}）`)
          } else {
            throw error
          }
        }
      }
    }
    doneFiles += 1
    doneBytes += file.size
    emit({
      kind: job.kind,
      label: job.label,
      phase: 'copying',
      current: doneFiles,
      total: totalFiles,
      percent: totalBytes > 0 ? Math.min(100, Math.round((doneBytes / totalBytes) * 100)) : 100,
      message: '正在移动缓存文件…'
    })
  }

  if (skipped > 0) {
    console.warn(`[myhub] 缓存目录迁移完成，跳过 ${skipped} 个被占用的缓存文件`)
  }
}

/**
 * 立即执行目录迁移、切换生效目录并写入启动配置。
 * 用户选择的目录作为上级目录：数据固定放到 <选择目录>\data，缓存固定放到 <选择目录>\cache。
 * 迁移失败不写配置，抛出错误由进度框展示。
 */
export async function migrateStoragePaths(
  patch: StoragePathsPatch,
  onProgress: (progress: StorageMigrationProgress) => void
): Promise<{ state: ReturnType<typeof getStoragePathsState>; migrated: boolean }> {
  const paths = getAppPaths()
  const oldDataDir = paths.dataDir
  const oldCacheDir = paths.cacheDir
  const oldDatabaseFile = paths.databaseFile
  const oldSettingsFile = paths.settingsFile
  const oldLogsDir = paths.logsDir
  const oldCrashLogFile = paths.crashLogFile
  const oldDirListingsDir = paths.dirListingsDir
  const defaults = getDefaultStoragePaths()
  const bootstrapFile = getBootstrapFilePath()
  const next: BootstrapConfig = { ...readBootstrapConfig() }
  const jobs: MigrationJob[] = []

  let dataTarget: string | null = null
  let dataIsDefault = false
  if (patch.dataDir !== undefined) {
    const value = normalizeStorePath(patch.dataDir)
    if (patch.dataDir !== null && patch.dataDir.trim() && !value) {
      throw new Error('数据目录必须为绝对路径')
    }
    dataIsDefault = !value || samePath(value, defaults.dataDir)
    dataTarget = dataIsDefault ? defaults.dataDir : withStorageSubdir(value, 'data')
  }

  let cacheTarget: string | null = null
  let cacheIsDefault = false
  if (patch.cacheDir !== undefined) {
    const value = normalizeStorePath(patch.cacheDir)
    if (patch.cacheDir !== null && patch.cacheDir.trim() && !value) {
      throw new Error('缓存目录必须为绝对路径')
    }
    cacheIsDefault = !value || samePath(value, defaults.cacheDir)
    cacheTarget = cacheIsDefault ? defaults.cacheDir : withStorageSubdir(value, 'cache')
  }

  if (patch.dataDir !== undefined && dataTarget) {
    if (dataIsDefault) delete next.dataDir
    else next.dataDir = dataTarget
    if (!samePath(dataTarget, paths.dataDir)) {
      await ensureDirectory(dataTarget, '数据目录')
      const markerFile = join(dataTarget, MIGRATION_MARKER)
      const resuming = existsSync(markerFile)
      if (
        existsSync(join(dataTarget, 'myhub.sqlite')) &&
        !isSubPath(paths.dataDir, dataTarget) &&
        !resuming
      ) {
        throw new Error('目标数据目录已包含 MyHub 数据（myhub.sqlite），请选择空目录')
      }
      if (isSubPath(dataTarget, paths.dataDir)) {
        throw new Error('数据目录不能选择当前目录的上级目录，请选择其他目录')
      }
      try {
        // 标记该目录为迁移暂存目标，便于中断后重试时识别并覆盖
        writeFileSync(markerFile, `${Date.now()}\n`, 'utf8')
      } catch {
        // 写入标记失败不阻断迁移（例如只读边缘情况会在复制阶段报错）
      }
      const skipPaths: string[] = []
      if (isSubPath(paths.dataDir, dataTarget)) skipPaths.push(dataTarget)
      if (isSubPath(paths.dataDir, paths.cacheDir)) skipPaths.push(paths.cacheDir)
      if (cacheTarget && isSubPath(paths.dataDir, cacheTarget)) skipPaths.push(cacheTarget)
      jobs.push({
        kind: 'data',
        label: '数据目录',
        from: paths.dataDir,
        to: dataTarget,
        skipPaths,
        overwrite: resuming
      })
    }
  }

  if (patch.cacheDir !== undefined && cacheTarget) {
    if (cacheIsDefault) delete next.cacheDir
    else next.cacheDir = cacheTarget
    if (!samePath(cacheTarget, paths.cacheDir)) {
      await ensureDirectory(cacheTarget, '缓存目录')
      if (isSubPath(cacheTarget, paths.cacheDir)) {
        throw new Error('缓存目录不能选择当前目录的上级目录，请选择其他目录')
      }
      const skipPaths: string[] = []
      if (isSubPath(paths.cacheDir, cacheTarget)) skipPaths.push(cacheTarget)
      if (isSubPath(paths.cacheDir, paths.dataDir)) skipPaths.push(paths.dataDir)
      if (dataTarget && isSubPath(paths.cacheDir, dataTarget)) skipPaths.push(dataTarget)
      jobs.push({
        kind: 'cache',
        label: '缓存目录',
        from: paths.cacheDir,
        to: cacheTarget,
        skipPaths
      })
    }
  }

  if (jobs.length === 0) {
    delete next.migrateDataFrom
    delete next.migrateCacheFrom
    writeBootstrapConfig(next)
    const state = updateConfiguredStorageState(next.dataDir ?? '', next.cacheDir ?? '')
    return { state, migrated: false }
  }

  let lastEmit = 0
  const emit = (progress: StorageMigrationProgress, force = false): void => {
    const now = Date.now()
    if (!force && now - lastEmit < 80) return
    lastEmit = now
    onProgress(progress)
  }

  // 先把内存里的缓存索引落盘，确保迁移复制的是最新内容
  if (jobs.some((job) => job.kind === 'cache')) {
    try {
      mediaIndex.flush()
    } catch {
      // 忽略
    }
    try {
      comicHints.flush()
    } catch {
      // 忽略
    }
  }

  for (const job of jobs) {
    emit(
      {
        kind: job.kind,
        label: job.label,
        phase: 'scanning',
        current: 0,
        total: 0,
        percent: 0,
        message: '正在统计需要迁移的文件…'
      },
      true
    )
    try {
      if (job.kind === 'data') await migrateDataJob(job, bootstrapFile, emit)
      else await migrateCacheJob(job, emit)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`${job.label}迁移失败：${reason}`)
    }
  }

  const dataJob = jobs.find((job) => job.kind === 'data')
  const cacheJob = jobs.find((job) => job.kind === 'cache')
  let switched = false

  try {
    if (dataJob) {
      // 关闭旧库后重新拷贝一份最终一致的数据库文件（包含迁移期间的写入）
      const sourceDb = join(dataJob.from, 'myhub.sqlite')
      const destDb = join(dataJob.to, 'myhub.sqlite')
      if (database.isOpen()) database.close()
      if (existsSync(sourceDb)) {
        await rm(destDb, { force: true })
        await copyFile(sourceDb, destDb)
        await rm(`${destDb}-wal`, { force: true }).catch(() => undefined)
        await rm(`${destDb}-shm`, { force: true }).catch(() => undefined)
      }

      // 迁移期间设置可能落过盘，切换前再同步一次最新设置文件
      settings.flush()
      const sourceSettings = join(dataJob.from, 'settings.json')
      if (existsSync(sourceSettings)) {
        await copyFile(sourceSettings, join(dataJob.to, 'settings.json'))
      }
    }

    // 原地切换生效目录与 AppPaths 单例，后续所有模块立即使用新路径
    const nextPaths = switchActiveStoragePaths({
      ...(dataJob ? { dataDir: dataJob.to } : {}),
      ...(cacheJob ? { cacheDir: cacheJob.to } : {})
    })
    switched = true

    if (dataJob) {
      logger.relocateDir(nextPaths.logsDir)
      settings.relocate(nextPaths.settingsFile)
      setCrashLogPath(nextPaths.crashLogFile)
      database.setSourceFile(nextPaths.databaseFile)
      database.open(nextPaths.databaseFile, logger)
      vault.init(database.connection, logger)
      database.backup(nextPaths.backupDir, logger)
      subtitleFonts.invalidate()
    }

    if (cacheJob) {
      cacheManager.init()
      mediaIndex.reload()
      comicHints.reload()
      connections.init(nextPaths.dirListingsDir)
      subtitleFonts.invalidate()
    }

    // 写入新路径配置；旧目录立即清理，仍被占用的项登记到下次启动继续清理
    delete next.migrateDataFrom
    delete next.migrateCacheFrom
    delete next.cleanupDataFrom
    delete next.cleanupCacheFrom
    for (const job of jobs) {
      const cleaned = cleanupMigratedDir(job.from, job.label)
      if (!cleaned) {
        if (job.kind === 'data') next.cleanupDataFrom = job.from
        else next.cleanupCacheFrom = job.from
      }
    }
    writeBootstrapConfig(next)
    if (dataJob) {
      await rm(join(dataJob.to, MIGRATION_MARKER), { force: true }).catch(() => undefined)
    }
    const state = updateConfiguredStorageState(next.dataDir ?? '', next.cacheDir ?? '')

    const lastJob = jobs[jobs.length - 1]
    emit(
      {
        kind: lastJob.kind,
        label: lastJob.label,
        phase: 'done',
        current: 1,
        total: 1,
        percent: 100,
        message: '迁移完成'
      },
      true
    )
    return { state, migrated: true }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)

    // 回滚：恢复旧路径、旧数据库与各服务落盘位置
    if (dataJob) {
      try {
        database.close()
      } catch {
        // 忽略
      }
    }
    if (switched) {
      try {
        switchActiveStoragePaths({ dataDir: oldDataDir, cacheDir: oldCacheDir })
      } catch {
        // 忽略回滚路径失败
      }
      try {
        logger.relocateDir(oldLogsDir)
      } catch {
        // 忽略
      }
      try {
        settings.relocate(oldSettingsFile)
      } catch {
        // 忽略
      }
      try {
        setCrashLogPath(oldCrashLogFile)
      } catch {
        // 忽略
      }
      try {
        cacheManager.init()
      } catch {
        // 忽略
      }
      try {
        mediaIndex.reload()
      } catch {
        // 忽略
      }
      try {
        comicHints.reload()
      } catch {
        // 忽略
      }
      try {
        connections.init(oldDirListingsDir)
      } catch {
        // 忽略
      }
      try {
        subtitleFonts.invalidate()
      } catch {
        // 忽略
      }
    }
    if (dataJob) {
      try {
        database.setSourceFile(oldDatabaseFile)
        database.open(oldDatabaseFile, logger)
        vault.init(database.connection, logger)
      } catch (rollbackError) {
        logger.error('storage', '回滚旧数据库失败', rollbackError)
      }
      // 若目标目录尚未生成数据库，则移除迁移标记；已生成则保留以允许下次重试续传
      if (!existsSync(join(dataJob.to, 'myhub.sqlite'))) {
        await rm(join(dataJob.to, MIGRATION_MARKER), { force: true }).catch(() => undefined)
      }
    }
    throw new Error(`${dataJob ? '数据目录' : '缓存目录'}切换失败：${reason}`)
  }
}
