import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { migrate } from '@main/db/migrations'
import type { SqlDatabase, SqlValue } from '@main/db/driver'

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

function tableNames(db: SqlDatabase): string[] {
  return db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .all<{ name: string }>()
    .map((row) => row.name)
}

function columnsOf(db: SqlDatabase, table: string): string[] {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all<{ name: string }>()
    .map((row) => row.name)
}

function userVersion(db: SqlDatabase): number {
  return db.prepare('PRAGMA user_version').get<{ user_version: number }>()?.user_version ?? 0
}

describe('migrate', () => {
  it('空库一次建到最新版本', () => {
    const db = openMemory()
    expect(migrate(db)).toBe(5)
    expect(userVersion(db)).toBe(5)
    const tables = tableNames(db)
    for (const table of ['connection', 'credential', 'favorite', 'mediaProbe', 'novelIndex']) {
      expect(tables).toContain(table)
    }
    expect(columnsOf(db, 'favorite')).toEqual(expect.arrayContaining(['name', 'isDir', 'modTime']))
    expect(columnsOf(db, 'downloadTask')).toEqual(
      expect.arrayContaining([
        'name',
        'bytesReceived',
        'bytesTotal',
        'error',
        'createdAt',
        'updatedAt'
      ])
    )
    db.close()
  })

  it('user_version 更高但结构不同（旧版本留下的库）按基线补齐且保留数据', () => {
    const db = openMemory()
    db.exec(`
      CREATE TABLE connection (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        configJSON TEXT NOT NULL,
        mountPoint TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        createdAt INTEGER NOT NULL
      );
      CREATE TABLE favorite (
        id TEXT PRIMARY KEY,
        connectionID TEXT NOT NULL,
        filePath TEXT NOT NULL,
        mediaType TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        createdAt INTEGER NOT NULL
      );
      INSERT INTO connection (id, name, type, configJSON, mountPoint, enabled, createdAt)
        VALUES ('c1', 'PC', 'webdav', '{"baseURL":"http://example.com"}', '/PC', 1, 1);
      INSERT INTO favorite (id, connectionID, filePath, mediaType, size, createdAt)
        VALUES ('f1', 'c1', '/PC/a.txt', 'text', 12, 2);
      PRAGMA user_version = 6;
    `)

    expect(migrate(db)).toBe(5)
    expect(userVersion(db)).toBe(5)
    expect(tableNames(db)).toEqual(expect.arrayContaining(['credential', 'mediaProbe', 'feedItem']))
    expect(columnsOf(db, 'favorite')).toEqual(expect.arrayContaining(['name', 'isDir', 'modTime']))

    const favorite = db
      .prepare('SELECT name, isDir, filePath FROM favorite WHERE id = ?')
      .get<{ name: string; isDir: number; filePath: string }>('f1')
    expect(favorite).toEqual({ name: '', isDir: 0, filePath: '/PC/a.txt' })
    expect(
      db.prepare('SELECT name FROM connection WHERE id = ?').get<{ name: string }>('c1')?.name
    ).toBe('PC')
    db.close()
  })

  it('重复迁移幂等，已有的 name 列不会重复添加', () => {
    const db = openMemory()
    migrate(db)
    expect(() => migrate(db)).not.toThrow()
    expect(columnsOf(db, 'favorite').filter((name) => name === 'name')).toHaveLength(1)
    db.close()
  })

  it('v1 库正常升级到最新版本', () => {
    const db = openMemory()
    db.exec(`
      CREATE TABLE favorite (
        id TEXT PRIMARY KEY,
        connectionID TEXT NOT NULL,
        filePath TEXT NOT NULL,
        mediaType TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        createdAt INTEGER NOT NULL
      );
      PRAGMA user_version = 1;
    `)
    expect(migrate(db)).toBe(5)
    expect(columnsOf(db, 'favorite')).toEqual(expect.arrayContaining(['name', 'isDir', 'modTime']))
    expect(columnsOf(db, 'downloadTask')).toEqual(
      expect.arrayContaining([
        'name',
        'bytesReceived',
        'bytesTotal',
        'error',
        'createdAt',
        'updatedAt'
      ])
    )
    db.close()
  })

  it('user_version 已到 4 但 downloadTask 缺时间戳时补列，旧任务保留', () => {
    const db = openMemory()
    db.exec(`
      CREATE TABLE downloadTask (
        id           TEXT PRIMARY KEY,
        connectionID TEXT NOT NULL,
        remotePath   TEXT NOT NULL,
        localPath    TEXT NOT NULL DEFAULT '',
        status       TEXT NOT NULL DEFAULT 'pending',
        progress     REAL NOT NULL DEFAULT 0,
        name TEXT NOT NULL DEFAULT '',
        bytesReceived INTEGER NOT NULL DEFAULT 0,
        bytesTotal INTEGER NOT NULL DEFAULT 0,
        error TEXT NOT NULL DEFAULT ''
      );
      INSERT INTO downloadTask (id, connectionID, remotePath, status)
        VALUES ('t1', 'c1', '/PC/a.bin', 'running');
      PRAGMA user_version = 4;
    `)

    expect(migrate(db)).toBe(5)
    expect(columnsOf(db, 'downloadTask')).toEqual(
      expect.arrayContaining(['createdAt', 'updatedAt'])
    )
    expect(
      db.prepare('SELECT status FROM downloadTask WHERE id = ?').get<{ status: string }>('t1')
        ?.status
    ).toBe('running')
    expect(() =>
      db
        .prepare(
          `UPDATE downloadTask SET status = 'queued', updatedAt = ? WHERE status = 'running'`
        )
        .run(1)
    ).not.toThrow()
    db.close()
  })
})
