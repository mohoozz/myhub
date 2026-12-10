import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { AppStorageUsage, CachePartition, CacheUsage } from '@shared/ipc'
import { getAppPaths } from '../app/paths'
import { cacheManager } from '../cache/cache-runtime'
import { logger } from '../utils/logger'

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

/** 缓存统计与清理（PC-504 / PC-605）：七分区用量、命中率、分区清理 */
class CacheService {
  usage(): CacheUsage {
    return cacheManager.usage()
  }

  clear(partition: CachePartition): { freedBytes: number } {
    const freed = cacheManager.clear(partition)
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
