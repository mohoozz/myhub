import Database from 'better-sqlite3'
import { beforeEach, describe, expect, it } from 'vitest'
import { migrate } from '@main/db/migrations'
import type { SqlDatabase, SqlValue } from '@main/db/driver'
import {
  deleteProgressPath,
  deleteProgressRecord,
  progressByDir,
  progressOf,
  recentProgress,
  renameProgressPath,
  restoreProgressSnapshots,
  snapshotProgressExact,
  updateProgressStat
} from '@main/db/records/progress'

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

function seedConnection(db: SqlDatabase): void {
  db.prepare(
    `INSERT INTO connection (id, name, type, configJSON, mountPoint, enabled, createdAt)
     VALUES ('c1', '本地', 'local', '{}', '/mnt/local', 1, 1)`
  ).run()
}

function writeProgress(
  db: SqlDatabase,
  filePath: string,
  percent: number,
  finished = false,
  updatedAt = 1000,
  connectionID = 'c1'
): void {
  db.prepare(
    `INSERT INTO readingProgress
      (connectionID, filePath, mediaType, title, cover, progressJSON, percent, finished, updatedAt, fileSize, modTime)
     VALUES (?, ?, 'video', ?, NULL, '{}', ?, ?, ?, 100, 200)`
  ).run(
    connectionID,
    filePath,
    filePath.split('/').pop() ?? '',
    percent,
    finished ? 1 : 0,
    updatedAt
  )
}

describe('progressByDir', () => {
  let db: SqlDatabase
  beforeEach(() => {
    db = openMemory()
    migrate(db)
    seedConnection(db)
  })

  it('只返回直接子项，不泄漏孙级进度', () => {
    writeProgress(db, '/videos/a.mp4', 0.2)
    writeProgress(db, '/videos/b.mkv', 1, true)
    writeProgress(db, '/videos/sub/c.mp4', 0.5)
    writeProgress(db, '/other/d.mp4', 0.9)

    const result = progressByDir(db, 'c1', '/videos')
    expect(Object.keys(result).sort()).toEqual(['/videos/a.mp4', '/videos/b.mkv'])
    expect(result['/videos/a.mp4']).toEqual({ percent: 0.2, finished: false })
    expect(result['/videos/b.mkv']).toEqual({ percent: 1, finished: true })
  })

  it('根目录按一级子项返回', () => {
    writeProgress(db, '/a.mp4', 0.3)
    writeProgress(db, '/dir/b.mp4', 0.4)
    expect(Object.keys(progressByDir(db, 'c1', '/'))).toEqual(['/a.mp4'])
  })

  it('路径中的 LIKE 元字符按字面匹配', () => {
    writeProgress(db, '/100%_done/a.mp4', 0.6)
    writeProgress(db, '/100x_done/a.mp4', 0.7)
    const result = progressByDir(db, 'c1', '/100%_done')
    expect(Object.keys(result)).toEqual(['/100%_done/a.mp4'])
  })
})

describe('阅读进度记录合并', () => {
  let db: SqlDatabase
  beforeEach(() => {
    db = openMemory()
    migrate(db)
    seedConnection(db)
  })

  it('删除/移动目录时前缀条目一并改写', () => {
    writeProgress(db, '/videos/a.mp4', 0.3)
    writeProgress(db, '/videos/sub/b.mp4', 0.4)
    writeProgress(db, '/videos2/c.mp4', 0.5)

    const changed = renameProgressPath(db, 'c1', '/videos', '/movies')
    expect(changed).toBe(2)
    expect(progressOf(db, 'c1', '/movies/a.mp4')?.percent).toBe(0.3)
    expect(progressOf(db, 'c1', '/movies/sub/b.mp4')?.percent).toBe(0.4)
    expect(progressOf(db, 'c1', '/videos2/c.mp4')?.percent).toBe(0.5)
    expect(progressOf(db, 'c1', '/videos/a.mp4')).toBeNull()
  })

  it('目标路径残留旧记录时先清理再迁移，避免唯一索引冲突', () => {
    writeProgress(db, '/videos/a.mp4', 0.6)
    writeProgress(db, '/movies/a.mp4', 0.1)

    const changed = renameProgressPath(db, 'c1', '/videos/a.mp4', '/movies/a.mp4')
    expect(changed).toBe(1)
    expect(progressOf(db, 'c1', '/movies/a.mp4')?.percent).toBe(0.6)
    expect(progressOf(db, 'c1', '/videos/a.mp4')).toBeNull()
  })

  it('删除目录时连同子项一起清理', () => {
    writeProgress(db, '/videos/a.mp4', 0.3)
    writeProgress(db, '/videos/sub/b.mp4', 0.4)
    writeProgress(db, '/videos2/c.mp4', 0.5)
    expect(deleteProgressPath(db, 'c1', '/videos')).toBe(2)
    expect(progressOf(db, 'c1', '/videos2/c.mp4')).not.toBeNull()
  })

  it('单条删除与外部改动刷新指纹', () => {
    writeProgress(db, '/videos/a.mp4', 0.3)
    expect(updateProgressStat(db, 'c1', '/videos/a.mp4', 999, 888)).toBe(1)
    const row = progressOf(db, 'c1', '/videos/a.mp4')
    expect(row).toMatchObject({ fileSize: 999, modTime: 888, percent: 0.3 })
    expect(deleteProgressRecord(db, 'c1', '/videos/a.mp4')).toBe(1)
    expect(deleteProgressRecord(db, 'c1', '/videos/a.mp4')).toBe(0)
  })

  it('「正在阅读」按更新时间倒序且字段完整', () => {
    writeProgress(db, '/videos/a.mp4', 0.3, false, 100)
    writeProgress(db, '/videos/b.mp4', 0.9, true, 300)
    const rows = recentProgress(db, 10)
    expect(rows.map((row) => row.filePath)).toEqual(['/videos/b.mp4', '/videos/a.mp4'])
    expect(rows[0]).toMatchObject({
      connectionID: 'c1',
      mediaType: 'video',
      title: 'b.mp4',
      finished: true,
      percent: 0.9
    })
  })

  it('单条删除快照只含精确路径，并可按原字段撤销回插', () => {
    writeProgress(db, '/videos/a.mp4', 0.3, false, 1234)
    writeProgress(db, '/videos/sub/a.mp4', 0.4, false, 2345)
    const snapshot = snapshotProgressExact(db, 'c1', '/videos/a.mp4')
    expect(snapshot).toHaveLength(1)
    expect(snapshot[0]).toMatchObject({
      connectionID: 'c1',
      filePath: '/videos/a.mp4',
      percent: 0.3,
      updatedAt: 1234
    })
    expect(deleteProgressRecord(db, 'c1', '/videos/a.mp4')).toBe(1)
    expect(progressOf(db, 'c1', '/videos/a.mp4')).toBeNull()
    expect(progressOf(db, 'c1', '/videos/sub/a.mp4')).not.toBeNull()

    expect(restoreProgressSnapshots(db, snapshot)).toBe(1)
    const restored = recentProgress(db, 10).find((row) => row.filePath === '/videos/a.mp4')
    expect(restored).toMatchObject({ percent: 0.3, updatedAt: 1234, fileSize: 100, modTime: 200 })
    expect(restoreProgressSnapshots(db, snapshot)).toBe(0)
  })
})
