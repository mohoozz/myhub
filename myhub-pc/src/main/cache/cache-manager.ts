/**
 * 内容缓存七分区管理（PC-605 / 需求 §5.5）。
 *
 * - 分区配额：按统一上限 T 计算，每个分区独立上限；
 * - 淘汰粒度：媒体分片 / 缩略图 / 目录列表按文件，漫画页 / 小说缓存按目录；
 * - 跨分区兜底：分区配额之和可能大于 T（小容量时存在最低配额），
 *   因此每次启动预热与写入后都会再按全局上限淘汰最久未访问的单元。
 *
 * 本模块不直接依赖 Electron，便于单测注入临时目录与容量。
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  type Stats
} from 'node:fs'
import { basename, join } from 'node:path'
import type { CacheMetric, CachePartitionId, CachePartitionUsage, CacheUsage } from '@shared/ipc'
import { logger } from '../utils/logger'
import { cacheCounter } from './metrics'

const MB = 1024 * 1024

export interface CacheManagerOptions {
  /** 缓存根目录；测试可传临时目录 */
  root: string | (() => string)
  /** 统一容量上限（字节） */
  limitBytes?: () => number
  /** 清理媒体分片前让离线索引失效（运行时注入） */
  onClearMedia?: () => void
}

type Granularity = 'file' | 'dir'

interface PartitionDef {
  id: CachePartitionId
  label: string
  subdir: string
  granularity: Granularity
  /** 目录粒度时的层级：1 = 根下第一层目录，2 = 第二层目录 */
  depth: number
  quota: (total: number) => number
}

interface CacheUnit {
  path: string
  size: number
  files: number
  mtimeMs: number
  partition: CachePartitionId
}

const PARTITIONS: PartitionDef[] = [
  {
    id: 'mediaSegments',
    label: '媒体分片',
    subdir: 'mediaSegments',
    granularity: 'file',
    depth: 0,
    quota: (total) => total
  },
  {
    // Tier B 目前以管道流式喂给回环代理，预留该分区给可选的临时段落盘
    id: 'mediaRemux',
    label: '重封装临时段',
    subdir: 'mediaRemux',
    granularity: 'file',
    depth: 0,
    quota: (total) => Math.max(256 * MB, Math.floor(total / 8))
  },
  {
    id: 'comicPages',
    label: '漫画页',
    subdir: 'comicPages',
    granularity: 'dir',
    depth: 2,
    quota: (total) => Math.max(256 * MB, Math.floor(total / 4))
  },
  {
    id: 'thumbnails',
    label: '封面缩略图',
    subdir: 'thumbnails',
    granularity: 'file',
    depth: 0,
    quota: (total) => Math.max(64 * MB, Math.floor(total / 8))
  },
  {
    id: 'novelChapters',
    label: '小说章节',
    subdir: 'novelChapters',
    granularity: 'dir',
    depth: 1,
    quota: (total) => Math.max(32 * MB, Math.floor(total / 16))
  },
  {
    id: 'novelIndexes',
    label: '小说索引',
    subdir: 'novelIndexes',
    granularity: 'dir',
    depth: 1,
    quota: (total) => Math.max(16 * MB, Math.floor(total / 64))
  },
  {
    id: 'directoryListings',
    label: '目录列表',
    subdir: 'directoryListings',
    granularity: 'file',
    depth: 0,
    quota: (total) => Math.max(16 * MB, Math.floor(total / 64))
  }
]

const PARTITION_MAP = new Map(PARTITIONS.map((partition) => [partition.id, partition]))

const DEFAULT_LIMIT_BYTES = 2048 * MB
const ENFORCE_DEBOUNCE_MS = 4000

function isProtected(unit: CacheUnit): boolean {
  // 媒体离线索引与分片同目录，不能被 LRU 误删
  return unit.partition === 'mediaSegments' && basename(unit.path) === 'media-index.json'
}

function safeStat(path: string): Stats | null {
  try {
    return statSync(path)
  } catch {
    return null
  }
}

function safeReadDir(path: string): string[] {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

/** 递归统计目录体积、文件数与最近访问时间（取内部文件 mtime 最大值） */
function measure(path: string): { bytes: number; files: number; mtimeMs: number } {
  const stat = safeStat(path)
  if (!stat) return { bytes: 0, files: 0, mtimeMs: 0 }
  if (!stat.isDirectory()) {
    return { bytes: stat.size, files: 1, mtimeMs: stat.mtimeMs }
  }
  let bytes = 0
  let files = 0
  let mtimeMs = stat.mtimeMs
  for (const name of safeReadDir(path)) {
    const child = measure(join(path, name))
    bytes += child.bytes
    files += child.files
    if (child.mtimeMs > mtimeMs) mtimeMs = child.mtimeMs
  }
  return { bytes, files, mtimeMs }
}

function removePath(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch {
    // 并发删除 / 权限问题：跳过，下次再试
  }
}

function moveChildren(source: string, target: string): void {
  if (!existsSync(source)) return
  for (const name of safeReadDir(source)) {
    const from = join(source, name)
    const to = join(target, name)
    if (existsSync(to)) {
      removePath(from)
      continue
    }
    try {
      mkdirSync(target, { recursive: true })
      // rename 同卷瞬时；跨卷失败时退化为删除旧目录，避免旧数据继续占空间
      renameSync(from, to)
    } catch {
      removePath(from)
    }
  }
  removePath(source)
}

export class CacheManager {
  private readonly rootOption: string | (() => string)
  private readonly limitOption?: () => number
  private readonly onClearMedia?: () => void
  private enforceTimer: NodeJS.Timeout | null = null
  private enforcing = false
  private readonly pendingPartitions = new Set<CachePartitionId>()

  constructor(options: CacheManagerOptions) {
    this.rootOption = options.root
    this.limitOption = options.limitBytes
    this.onClearMedia = options.onClearMedia
  }

  root(): string {
    return typeof this.rootOption === 'function' ? this.rootOption() : this.rootOption
  }

  limitBytes(): number {
    const raw = this.limitOption ? this.limitOption() : DEFAULT_LIMIT_BYTES
    return Math.max(64 * MB, Math.floor(Number(raw) || DEFAULT_LIMIT_BYTES))
  }

  dirOf(id: CachePartitionId): string {
    const def = PARTITION_MAP.get(id)
    return join(this.root(), def?.subdir ?? id)
  }

  /** 同步建目录 + 迁移旧版缓存目录（启动时调用一次） */
  init(): void {
    mkdirSync(this.root(), { recursive: true })
    for (const partition of PARTITIONS) {
      try {
        mkdirSync(this.dirOf(partition.id), { recursive: true })
      } catch {
        // 目录创建失败会在使用时暴露
      }
    }
    this.migrateLegacy()
  }

  /** 启动预热：先跑一次容量兜底淘汰（异步不阻塞首屏） */
  warmup(): void {
    this.init()
    const timer = setTimeout(() => this.enforce('startup'), 0)
    timer.unref?.()
  }

  usage(): CacheUsage {
    const partitions: CachePartitionUsage[] = PARTITIONS.map((partition) => {
      const measured = measure(this.dirOf(partition.id))
      return {
        id: partition.id,
        label: partition.label,
        bytes: measured.bytes,
        files: measured.files,
        quotaBytes: partition.quota(this.limitBytes())
      }
    })
    const metrics: CacheMetric[] = PARTITIONS.map((partition) => {
      const counter = cacheCounter(partition.id)
      const total = counter.hits + counter.misses
      return {
        id: partition.id,
        label: partition.label,
        hits: counter.hits,
        misses: counter.misses,
        hitRate: total > 0 ? counter.hits / total : 0
      }
    })
    return {
      totalBytes: partitions.reduce((sum, partition) => sum + partition.bytes, 0),
      limitBytes: this.limitBytes(),
      partitions,
      metrics
    }
  }

  /** 分区配额 + 跨分区全局兜底（启动预热 / 手动）；返回释放字节数 */
  enforce(reason = 'manual'): number {
    if (this.enforcing) return 0
    this.enforcing = true
    const before = PARTITIONS.reduce(
      (sum, partition) => sum + measure(this.dirOf(partition.id)).bytes,
      0
    )
    try {
      const limit = this.limitBytes()
      for (const partition of PARTITIONS) {
        this.enforcePartition(partition, partition.quota(limit))
      }
      this.enforceGlobal(limit)
    } finally {
      this.enforcing = false
    }
    const after = PARTITIONS.reduce(
      (sum, partition) => sum + measure(this.dirOf(partition.id)).bytes,
      0
    )
    const freed = Math.max(0, before - after)
    if (freed > 0) {
      logger.info(
        'cache',
        `缓存淘汰（${reason}）：释放 ${Math.round(freed / 1024)} KB，当前 ${Math.round(
          after / 1024
        )} KB`
      )
    }
    return freed
  }

  /** 写入后按分区去抖淘汰，避免每写一页就全量扫描 */
  scheduleEnforce(id: CachePartitionId): void {
    this.pendingPartitions.add(id)
    if (this.enforceTimer) return
    const timer = setTimeout(() => {
      this.enforceTimer = null
      const ids = [...this.pendingPartitions]
      this.pendingPartitions.clear()
      this.enforceScoped(ids)
    }, ENFORCE_DEBOUNCE_MS)
    timer.unref?.()
    this.enforceTimer = timer
  }

  private enforceScoped(ids: CachePartitionId[]): void {
    for (const id of ids) {
      const partition = PARTITION_MAP.get(id)
      if (partition) this.enforcePartition(partition, partition.quota(this.limitBytes()))
    }
  }

  /** 清理分区；`all` 清理全部。返回释放字节数 */
  clear(partition: CachePartitionId | 'all'): number {
    const ids: CachePartitionId[] =
      partition === 'all' ? PARTITIONS.map((item) => item.id) : [partition]
    let freed = 0
    for (const id of ids) {
      const dir = this.dirOf(id)
      freed += measure(dir).bytes
      if (id === 'mediaSegments') this.onClearMedia?.()
      for (const name of safeReadDir(dir)) removePath(join(dir, name))
      try {
        mkdirSync(dir, { recursive: true })
      } catch {
        // 忽略
      }
    }
    return freed
  }

  private unitsOf(partition: PartitionDef): CacheUnit[] {
    const root = this.dirOf(partition.id)
    if (!existsSync(root)) return []
    if (partition.granularity === 'file') {
      const units: CacheUnit[] = []
      const walk = (dir: string): void => {
        for (const name of safeReadDir(dir)) {
          const path = join(dir, name)
          const stat = safeStat(path)
          if (!stat) continue
          if (stat.isDirectory()) {
            walk(path)
            continue
          }
          units.push({
            path,
            size: stat.size,
            files: 1,
            mtimeMs: stat.mtimeMs,
            partition: partition.id
          })
        }
      }
      walk(root)
      return units
    }

    const units: CacheUnit[] = []
    const collect = (dir: string, level: number): void => {
      for (const name of safeReadDir(dir)) {
        const path = join(dir, name)
        const stat = safeStat(path)
        if (!stat?.isDirectory()) continue
        if (level >= partition.depth) {
          const measured = measure(path)
          units.push({
            path,
            size: measured.bytes,
            files: measured.files,
            mtimeMs: measured.mtimeMs,
            partition: partition.id
          })
        } else {
          collect(path, level + 1)
        }
      }
    }
    collect(root, 1)
    return units
  }

  private enforcePartition(partition: PartitionDef, quota: number): void {
    const units = this.unitsOf(partition).sort((a, b) => a.mtimeMs - b.mtimeMs)
    let total = units.reduce((sum, unit) => sum + unit.size, 0)
    if (total <= quota) return
    for (const unit of units) {
      if (total <= quota) break
      if (isProtected(unit)) continue
      removePath(unit.path)
      total -= unit.size
    }
  }

  /** 跨分区全局兜底：所有分区配额之和可能超过统一上限 */
  private enforceGlobal(limit: number): void {
    const units: CacheUnit[] = []
    for (const partition of PARTITIONS) units.push(...this.unitsOf(partition))
    let total = units.reduce((sum, unit) => sum + unit.size, 0)
    if (total <= limit) return
    units.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const unit of units) {
      if (total <= limit) break
      if (isProtected(unit)) continue
      removePath(unit.path)
      total -= unit.size
    }
  }

  /** 旧版本目录迁移：comics → comicPages；novels → novelIndexes + novelChapters */
  private migrateLegacy(): void {
    const root = this.root()
    const legacyComics = join(root, 'comics')
    if (existsSync(legacyComics)) moveChildren(legacyComics, join(root, 'comicPages'))

    const legacyNovels = join(root, 'novels')
    if (!existsSync(legacyNovels)) return
    for (const key of safeReadDir(legacyNovels)) {
      const source = join(legacyNovels, key)
      const stat = safeStat(source)
      if (!stat?.isDirectory()) continue
      const indexDir = join(root, 'novelIndexes', key)
      const chapterDir = join(root, 'novelChapters', key)
      for (const name of safeReadDir(source)) {
        const target =
          name === 'meta.json' ? indexDir : name.startsWith('chapter-') ? chapterDir : null
        if (!target) continue
        try {
          mkdirSync(target, { recursive: true })
          const to = join(target, name)
          if (existsSync(to)) {
            removePath(join(source, name))
            continue
          }
          renameSync(join(source, name), to)
        } catch {
          // 忽略单个文件迁移失败，旧目录仍可由读取路径兜底
        }
      }
      removePath(source)
    }
    removePath(legacyNovels)
  }
}

/** 暴露分区顺序给清理入口 / 诊断页使用 */
export const CACHE_PARTITION_IDS: CachePartitionId[] = PARTITIONS.map((item) => item.id)
