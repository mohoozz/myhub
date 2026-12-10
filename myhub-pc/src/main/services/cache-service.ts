import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AppStorageUsage, CachePartition, CacheUsage } from '@shared/ipc'
import { getAppPaths } from '../app/paths'
import { logger } from '../utils/logger'
import { connections } from './connection-service'

function usageOf(dir: string): { bytes: number; files: number } {
  if (!existsSync(dir)) return { bytes: 0, files: 0 }
  let bytes = 0
  let files = 0
  const walk = (current: string): void => {
    let names: string[] = []
    try {
      names = readdirSync(current)
    } catch {
      return
    }
    for (const name of names) {
      const path = join(current, name)
      try {
        const stat = statSync(path)
        if (stat.isDirectory()) walk(path)
        else {
          bytes += stat.size
          files += 1
        }
      } catch {
        // 并发清理时条目可能已消失
      }
    }
  }
  walk(dir)
  return { bytes, files }
}

function removeContents(dir: string): number {
  if (!existsSync(dir)) return 0
  let freed = 0
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return 0
  }
  for (const name of names) {
    const path = join(dir, name)
    try {
      freed += usageOf(path).bytes
      rmSync(path, { recursive: true, force: true })
    } catch (error) {
      logger.warn('cache', `清空缓存项失败 ${path}：${String(error)}`)
    }
  }
  return freed
}

/** 缓存统计与清理（PC-504）：目录列表 / 缩略图 / 漫画页 / 小说缓存 / 全部 */
class CacheService {
  usage(): CacheUsage {
    const paths = getAppPaths()
    const listings = connections.dirCache.usage()
    const thumbs = usageOf(paths.thumbnailsDir)
    const comics = usageOf(join(paths.cacheDir, 'comics'))
    const novels = usageOf(join(paths.cacheDir, 'novels'))
    const partitions = [
      {
        id: 'dirListings' as const,
        label: '目录列表',
        bytes: listings.bytes,
        files: listings.files
      },
      { id: 'thumbnails' as const, label: '封面缩略图', bytes: thumbs.bytes, files: thumbs.files },
      { id: 'comics' as const, label: '漫画页', bytes: comics.bytes, files: comics.files },
      { id: 'novels' as const, label: '小说缓存', bytes: novels.bytes, files: novels.files }
    ]
    return {
      totalBytes: partitions.reduce((sum, part) => sum + part.bytes, 0),
      partitions
    }
  }

  clear(partition: CachePartition): { freedBytes: number } {
    const paths = getAppPaths()
    let freed = 0
    if (partition === 'dirListings' || partition === 'all') {
      freed += connections.dirCache.clearAll()
    }
    if (partition === 'thumbnails' || partition === 'all') {
      freed += removeContents(paths.thumbnailsDir)
    }
    if (partition === 'comics' || partition === 'all') {
      freed += removeContents(join(paths.cacheDir, 'comics'))
    }
    if (partition === 'novels' || partition === 'all') {
      freed += removeContents(join(paths.cacheDir, 'novels'))
    }
    logger.info('cache', `清理缓存 ${partition}，释放 ${Math.round(freed / 1024)} KB`)
    return { freedBytes: freed }
  }

  /** 数据目录 + 缓存目录总量（PC-507 关于页） */
  storageUsage(): AppStorageUsage {
    const paths = getAppPaths()
    const dataBytes = usageOf(paths.dataDir).bytes
    const cacheBytes = usageOf(paths.cacheDir).bytes
    return { dataBytes, cacheBytes, totalBytes: dataBytes + cacheBytes }
  }
}

export const cache = new CacheService()
