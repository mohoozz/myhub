import { createRequire } from 'node:module'
import type { AppLogger } from '../utils/logger'

/** SQLite 访问层（§4.2 决策：better-sqlite3 为主，node:sqlite 为原生模块不可用时的兜底） */
export type SqlValue = string | number | bigint | null | Uint8Array

export interface RunResult {
  changes: number
  lastInsertRowid: number
}

export interface SqlStatement {
  run(...params: SqlValue[]): RunResult
  get<T = unknown>(...params: SqlValue[]): T | undefined
  all<T = unknown>(...params: SqlValue[]): T[]
}

export interface SqlDatabase {
  readonly driver: 'better-sqlite3' | 'node:sqlite'
  exec(sql: string): void
  prepare(sql: string): SqlStatement
  close(): void
}

interface NodeSqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint }
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

interface NodeSqliteDb {
  exec(sql: string): void
  prepare(sql: string): NodeSqliteStatement
  close(): void
}

interface NodeSqliteModule {
  DatabaseSync: new (path: string) => NodeSqliteDb
}

const req = createRequire(__filename)

function toNumber(value: number | bigint): number {
  return typeof value === 'bigint' ? Number(value) : value
}

function openBetterSqlite(file: string): SqlDatabase {
  const BetterSqlite3 = req('better-sqlite3') as typeof import('better-sqlite3')
  const db = new BetterSqlite3(file)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  return {
    driver: 'better-sqlite3',
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const statement = db.prepare(sql)
      return {
        run: (...params) => {
          const result = statement.run(...(params as never[]))
          return { changes: result.changes, lastInsertRowid: toNumber(result.lastInsertRowid) }
        },
        get: <T>(...params: SqlValue[]) => statement.get(...(params as never[])) as T | undefined,
        all: <T>(...params: SqlValue[]) => statement.all(...(params as never[])) as T[]
      }
    },
    close: () => db.close()
  }
}

function openNodeSqlite(file: string): SqlDatabase {
  const mod = req('node:sqlite') as NodeSqliteModule
  const db = new mod.DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec('PRAGMA busy_timeout = 5000')
  return {
    driver: 'node:sqlite',
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const statement = db.prepare(sql)
      return {
        run: (...params) => {
          const result = statement.run(...params)
          return {
            changes: toNumber(result.changes),
            lastInsertRowid: toNumber(result.lastInsertRowid)
          }
        },
        get: <T>(...params: SqlValue[]) => statement.get(...params) as T | undefined,
        all: <T>(...params: SqlValue[]) => statement.all(...params) as T[]
      }
    },
    close: () => db.close()
  }
}

export function openDatabase(file: string, logger?: AppLogger): SqlDatabase {
  try {
    return openBetterSqlite(file)
  } catch (error) {
    logger?.warn(
      'db',
      `better-sqlite3 不可用，回退 node:sqlite（${error instanceof Error ? error.message : String(error)}）`
    )
  }
  try {
    const db = openNodeSqlite(file)
    logger?.warn('db', '正在使用 node:sqlite 兜底驱动，请执行 npm run rebuild 修复原生模块')
    return db
  } catch (error) {
    throw new Error(
      `无法初始化 SQLite（better-sqlite3 与 node:sqlite 均不可用）：${
        error instanceof Error ? error.message : String(error)
      }`
    )
  }
}

/** 事务封装：异常回滚，成功后提交 */
export function withTransaction<T>(db: SqlDatabase, fn: () => T): T {
  db.exec('BEGIN')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // 回滚失败时保留原始错误
    }
    throw error
  }
}
