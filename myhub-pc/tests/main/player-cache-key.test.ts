import { describe, expect, it } from 'vitest'
import { CachedRangeReader } from '@main/player/cached-range-reader'
import type { SegmentCache } from '@main/player/segment-cache'
import type { StorageAdapter } from '@main/storage/types'

function readerOf(connId: string, path: string, fingerprint: string): CachedRangeReader {
  return new CachedRangeReader({
    adapter: {} as StorageAdapter,
    connId,
    path,
    size: 1024,
    fingerprint,
    cache: {} as SegmentCache
  })
}

describe('CachedRangeReader 缓存键', () => {
  it('WebDAV 路径含 Windows 非法字符时仍给出可做目录名的键', () => {
    const reader = readerOf(
      'mohoo',
      '/___/__Watchlater/Bili-爱吸猫的阿难-我树人大哥就是猛【神棍老师的日常1969】.mp4',
      '250153951:1796575027000'
    )
    expect(reader.cacheKey).toMatch(/^[0-9a-f]{24}$/)
    expect(reader.cacheKey).not.toMatch(/[|:*?"<>\\/]/)
  })

  it('连接 / 路径 / 指纹任一不同都不串号', () => {
    const base = readerOf('mohoo', '/film/a.mkv', '1:2')
    expect(readerOf('other', '/film/a.mkv', '1:2').cacheKey).not.toBe(base.cacheKey)
    expect(readerOf('mohoo', '/film/b.mkv', '1:2').cacheKey).not.toBe(base.cacheKey)
    expect(readerOf('mohoo', '/film/a.mkv', '1:3').cacheKey).not.toBe(base.cacheKey)
  })
})
