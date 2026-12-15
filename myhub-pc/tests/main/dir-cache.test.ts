import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DirCache } from '@main/cache/dir-cache'
import { AppLogger } from '@main/utils/logger'
import type { FileEntry } from '@shared/types'

function entry(name: string): FileEntry {
  return {
    name,
    path: `/${name}`,
    isDir: false,
    size: 1,
    modTime: 1,
    ext: '',
    mediaType: 'other'
  }
}

describe('DirCache', () => {
  let dir = ''
  let cache: DirCache

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'myhub-dircache-'))
    const logger = new AppLogger()
    logger.init({ dir: join(dir, 'logs'), minLevel: 'error' })
    cache = new DirCache(join(dir, 'cache'), logger)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('写入后可读回并带缓存时间', () => {
    expect(cache.read('c1', '/')).toBeNull()
    cache.write('c1', '/', [entry('a.mkv')])
    const cached = cache.read('c1', '/')
    expect(cached?.entries.map((item) => item.name)).toEqual(['a.mkv'])
    expect(cached?.cachedAt).toBeGreaterThan(0)
  })

  it('不同目录互不干扰', () => {
    cache.write('c1', '/a', [entry('a.mkv')])
    cache.write('c1', '/b', [entry('b.mkv')])
    expect(cache.read('c1', '/a')?.entries[0].name).toBe('a.mkv')
    expect(cache.read('c1', '/b')?.entries[0].name).toBe('b.mkv')
  })

  it('统计与清理', () => {
    cache.write('c1', '/', [entry('a.mkv')])
    cache.write('c2', '/', [entry('b.mkv')])
    const usage = cache.usage()
    expect(usage.files).toBe(2)
    expect(usage.bytes).toBeGreaterThan(0)

    const freed = cache.clearAll()
    expect(freed).toBeGreaterThan(0)
    expect(cache.usage().files).toBe(0)
  })

  it('读取旧缓存时按当前规则重算 ext 与 mediaType', () => {
    cache.write('c1', '/', [entry('page.html'), entry('book.txt')])
    const cached = cache.read('c1', '/')
    expect(cached?.entries[0]).toMatchObject({ ext: 'html', mediaType: 'html' })
    expect(cached?.entries[1]).toMatchObject({ ext: 'txt', mediaType: 'text' })
  })

  it('删除单连接缓存', () => {
    cache.write('c1', '/', [entry('a.mkv')])
    cache.removeConnection('c1')
    expect(cache.read('c1', '/')).toBeNull()
  })
})
