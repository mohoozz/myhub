import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, describe, expect, it } from 'vitest'
import type { FileEntry } from '@shared/types'
import { sortEntries } from '@shared/sort'
import { blockAtOffset, textStreamOf } from '@shared/novel'
import type { NovelBlock } from '@shared/novel'
import { DirCache } from '@main/cache/dir-cache'
import { AppLogger } from '@main/utils/logger'
import { migrate } from '@main/db/migrations'
import { progressByDir } from '@main/db/records/progress'
import type { SqlDatabase, SqlValue } from '@main/db/driver'

/**
 * 性能基线（需求 §3 / §13）：只覆盖可在 Node 侧稳定复现的纯计算与缓存路径。
 * UI 帧率 / 起播 / seek 需真机测量，见 TODO §13 实现说明。
 */
const tempDirs: string[] = []

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function entries(count: number): FileEntry[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `第${count - index}集 视频-${index}.mkv`,
    path: `/videos/第${count - index}集 视频-${index}.mkv`,
    isDir: false,
    size: 1024 * 1024 + index,
    modTime: 1_700_000_000_000 + index,
    ext: 'mkv',
    mediaType: 'video' as const
  }))
}

function openMemory(): SqlDatabase {
  const db = new Database(':memory:')
  return {
    driver: 'better-sqlite3',
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const statement = db.prepare(sql)
      return {
        run: (...params: SqlValue[]) => {
          const result = statement.run(...params)
          return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) }
        },
        get: <T>(...params: SqlValue[]) => statement.get(...params) as T | undefined,
        all: <T>(...params: SqlValue[]) => statement.all(...params) as T[]
      }
    },
    close: () => db.close()
  }
}

describe('性能基线', () => {
  it('万级条目自然排序 < 1500ms（首屏/滚动数据准备）', () => {
    const list = entries(10_000)
    const startedAt = performance.now()
    const sorted = sortEntries(list, { key: 'name', ascending: true, dirsFirst: true })
    const elapsed = performance.now() - startedAt
    console.info(`[perf] sort 10000 entries: ${elapsed.toFixed(1)}ms`)
    expect(sorted).toHaveLength(10_000)
    expect(elapsed).toBeLessThan(1500)
  })

  it('目录缓存首屏读取（2000 项）< 200ms', () => {
    const dir = tempDir('myhub-perf-cache-')
    const logger = new AppLogger()
    logger.init({ dir: join(dir, 'logs'), minLevel: 'error' })
    const cache = new DirCache(join(dir, 'listings'), logger)
    cache.write('c1', '/videos', entries(2000))

    const startedAt = performance.now()
    const hit = cache.read('c1', '/videos')
    const elapsed = performance.now() - startedAt
    console.info(`[perf] cached listing read (2000): ${elapsed.toFixed(1)}ms`)
    expect(hit?.entries).toHaveLength(2000)
    expect(elapsed).toBeLessThan(200)
  })

  it('锚点换算 2000 次往返 < 200ms（重排 <200ms 的计算侧）', () => {
    const blocks: NovelBlock[] = Array.from({ length: 400 }, (_, index) => ({
      type: 'paragraph',
      text: `第${index}段：${'正文内容'.repeat(20)}`
    }))
    const stream = textStreamOf(blocks)
    const startedAt = performance.now()
    for (let index = 0; index < 2000; index += 1) {
      const offset = Math.floor((((index * 7919) % 1000) / 1000) * (stream.total - 1))
      const located = blockAtOffset(stream, offset)
      if (!located) throw new Error('锚点定位失败')
    }
    const elapsed = performance.now() - startedAt
    console.info(`[perf] anchor round-trip x2000: ${elapsed.toFixed(1)}ms`)
    expect(elapsed).toBeLessThan(200)
  })

  it('万级进度摘要查询 < 200ms（带封面目录首屏）', () => {
    const db = openMemory()
    migrate(db)
    db.prepare(
      `INSERT INTO connection (id, name, type, configJSON, mountPoint, enabled, createdAt)
       VALUES ('c1', '本地', 'local', '{}', '/mnt/local', 1, 1)`
    ).run()
    const insert = db.prepare(
      `INSERT INTO readingProgress
        (connectionID, filePath, mediaType, title, cover, progressJSON, percent, finished, updatedAt, fileSize, modTime)
       VALUES ('c1', ?, 'video', ?, NULL, '{}', ?, 0, ?, 1, 2)`
    )
    db.exec('BEGIN')
    for (let index = 0; index < 10_000; index += 1) {
      insert.run(`/videos/v-${index}.mkv`, `v-${index}.mkv`, index / 10_000, index)
    }
    db.exec('COMMIT')
    const startedAt = performance.now()
    const result = progressByDir(db, 'c1', '/videos')
    const elapsed = performance.now() - startedAt
    console.info(`[perf] progressByDir (10000 rows): ${elapsed.toFixed(1)}ms`)
    expect(Object.keys(result)).toHaveLength(10_000)
    expect(elapsed).toBeLessThan(200)
    db.close()
  })
})
