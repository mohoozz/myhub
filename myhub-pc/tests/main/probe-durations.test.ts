import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { migrate } from '@main/db/migrations'
import type { SqlDatabase, SqlValue } from '@main/db/driver'
import { probeDurations, writeProbe } from '@main/db/records/player'
import { restoreProgressSnapshots, snapshotProgressPath } from '@main/db/records/progress'
import type { MediaProbe } from '@shared/player'

function wrapDb(db: Database.Database): SqlDatabase {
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

function openMemory(): SqlDatabase {
  const db = wrapDb(new Database(':memory:'))
  migrate(db)
  const insert = db.prepare(
    `INSERT INTO connection (id, name, type, configJSON, mountPoint, enabled, createdAt)
     VALUES (?, ?, 'local', '{}', ?, 1, 0)`
  )
  insert.run('c1', 'c1', '/mnt/c1')
  insert.run('c2', 'c2', '/mnt/c2')
  return db
}

const probe: MediaProbe = {
  container: 'mp4',
  duration: 754.5,
  size: 1000,
  fingerprint: '1000:7',
  video: [],
  audio: [],
  subtitles: [],
  source: 'ffprobe',
  createdAt: Date.now()
}

describe('列表时长回填（§14.3）', () => {
  it('按连接 + 路径批量取时长，并带上指纹供调用方比对', () => {
    const db = openMemory()
    writeProbe(db, 'c1', '/a.mp4', 1000, 7, probe)
    writeProbe(db, 'c1', '/b.mp4', 2000, 9, { ...probe, duration: 30, fingerprint: '2000:9' })
    writeProbe(db, 'c2', '/a.mp4', 1000, 7, probe)

    const found = probeDurations(db, 'c1', ['/a.mp4', '/b.mp4', '/missing.mp4'])
    expect(found.get('/a.mp4')).toEqual({ fileSize: 1000, modTime: 7, duration: 754.5 })
    expect(found.get('/b.mp4')?.duration).toBe(30)
    expect(found.has('/missing.mp4')).toBe(false)

    // 其他连接的同名路径互不串味
    expect(probeDurations(db, 'c2', ['/a.mp4']).size).toBe(1)
    db.close()
  })

  it('时长为 0 / 无 JSON 的行被忽略', () => {
    const db = openMemory()
    writeProbe(db, 'c1', '/zero.mp4', 10, 1, { ...probe, duration: 0 })
    expect(probeDurations(db, 'c1', ['/zero.mp4']).size).toBe(0)
    db.close()
  })

  it('空路径列表直接返回空表', () => {
    const db = openMemory()
    expect(probeDurations(db, 'c1', []).size).toBe(0)
    db.close()
  })
})

describe('撤销回插阅读进度（§14.25）', () => {
  it('快照含子路径，回插保留原 id；冲突行丢弃', () => {
    const db = openMemory()
    const insert = db.prepare(
      `INSERT INTO readingProgress
        (id, connectionID, filePath, mediaType, title, cover, progressJSON, percent, finished,
         updatedAt, fileSize, modTime)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    insert.run(11, 'c1', '/book/ch1.txt', 'novel', 'ch1', null, '{}', 0.5, 0, 1000, 10, 2)
    insert.run(12, 'c1', '/book/ch2.txt', 'novel', 'ch2', null, '{}', 0.2, 0, 2000, 10, 2)
    insert.run(13, 'c1', '/other.txt', 'novel', 'other', null, '{}', 0.1, 0, 3000, 10, 2)

    const snapshot = snapshotProgressPath(db, 'c1', '/book')
    expect(snapshot.map((row) => row.id)).toEqual([11, 12])

    db.prepare('DELETE FROM readingProgress WHERE filePath LIKE ?').run('/book/%')
    // 文件还原到重名序号路径：(2) 后缀由调用方 remap
    const restored = restoreProgressSnapshots(
      db,
      snapshot.map((row) => ({ ...row, filePath: row.filePath.replace('/book/', '/book (2)/') }))
    )
    expect(restored).toBe(2)
    const rows = db
      .prepare('SELECT id, filePath FROM readingProgress ORDER BY id')
      .all<{ id: number; filePath: string }>()
    expect(rows.map((row) => row.id)).toEqual([11, 12, 13])
    expect(rows[0].filePath).toBe('/book (2)/ch1.txt')

    // 同 id / 同路径已存在时丢弃，不覆盖
    expect(restoreProgressSnapshots(db, snapshot)).toBe(0)
    db.close()
  })
})
