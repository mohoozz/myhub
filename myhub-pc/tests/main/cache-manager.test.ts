import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CacheManager } from '@main/cache/cache-manager'
import { recordCacheHit, resetCacheMetrics } from '@main/cache/metrics'

const MB = 1024 * 1024

function fileAt(path: string, size = 8): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, Buffer.alloc(size))
}

function sparseAt(path: string, size: number, mtime?: Date): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, '')
  truncateSync(path, size)
  if (mtime) utimesSync(path, mtime, mtime)
}

describe('CacheManager', () => {
  let root = ''
  let manager: CacheManager

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'myhub-cache-'))
    manager = new CacheManager({ root, limitBytes: () => 64 * MB })
    manager.init()
    resetCacheMetrics()
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('初始化落地七分区目录', () => {
    for (const id of [
      'mediaSegments',
      'mediaRemux',
      'comicPages',
      'thumbnails',
      'novelChapters',
      'novelIndexes',
      'directoryListings'
    ] as const) {
      expect(existsSync(join(root, id))).toBe(true)
    }
  })

  it('用量统计包含七分区、配额与命中率', () => {
    fileAt(join(root, 'thumbnails', 'a.jpg'))
    fileAt(join(root, 'comicPages', 'c1', 'f1', 'pages', '1.jpg'))
    recordCacheHit('thumbnails', true)
    recordCacheHit('thumbnails', false)

    const usage = manager.usage()
    expect(usage.partitions).toHaveLength(7)
    expect(usage.limitBytes).toBe(64 * MB)
    const thumbs = usage.partitions.find((item) => item.id === 'thumbnails')
    expect(thumbs?.files).toBe(1)
    expect(thumbs?.quotaBytes).toBe(64 * MB)

    const metric = usage.metrics.find((item) => item.id === 'thumbnails')
    expect(metric?.hits).toBe(1)
    expect(metric?.misses).toBe(1)
    expect(metric?.hitRate).toBeCloseTo(0.5)
  })

  it('分区配额淘汰最旧的媒体分片文件', () => {
    const segment = join(root, 'mediaSegments', 'key1', 'seg-0.bin')
    sparseAt(segment, 70 * MB)
    expect(manager.enforce('test')).toBeGreaterThan(0)
    expect(existsSync(segment)).toBe(false)
  })

  it('跨分区全局兜底优先淘汰最久未访问的单元', () => {
    const old = join(root, 'thumbnails', 'old.png')
    const fresh = join(root, 'mediaSegments', 'key2', 'seg-0.bin')
    sparseAt(old, 40 * MB, new Date('2000-01-01T00:00:00Z'))
    sparseAt(fresh, 40 * MB)

    manager.enforce('test')
    expect(existsSync(old)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(manager.usage().totalBytes).toBeLessThanOrEqual(64 * MB)
  })

  it('清理指定分区不影响其他分区', () => {
    fileAt(join(root, 'thumbnails', 'a.jpg'))
    fileAt(join(root, 'novelChapters', 'k', 'chapter-0.json'))

    const freed = manager.clear('thumbnails')
    expect(freed).toBeGreaterThan(0)
    expect(existsSync(join(root, 'thumbnails', 'a.jpg'))).toBe(false)
    expect(existsSync(join(root, 'novelChapters', 'k', 'chapter-0.json'))).toBe(true)
  })
})
