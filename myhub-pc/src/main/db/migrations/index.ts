import type { SqlDatabase } from '../driver'
import type { AppLogger } from '../../utils/logger'

export interface Migration {
  version: number
  name: string
  up: (db: SqlDatabase) => void
}

/**
 * v1_initial：§5.3 全量表结构（不含 musicTrack —— 音乐模块暂缓，v1.0 不建表）。
 * 字段命名与 iOS GRDB Schema 对齐。
 */
const v1Initial: Migration = {
  version: 1,
  name: 'v1_initial',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS connection (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        configJSON TEXT NOT NULL,
        mountPoint TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        createdAt INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_connection_mount ON connection(mountPoint);

      CREATE TABLE IF NOT EXISTS credential (
        connectionID TEXT PRIMARY KEY,
        cipherText TEXT NOT NULL,
        updatedAt INTEGER NOT NULL,
        FOREIGN KEY (connectionID) REFERENCES connection(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS favorite (
        id TEXT PRIMARY KEY,
        connectionID TEXT NOT NULL,
        filePath TEXT NOT NULL,
        mediaType TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        createdAt INTEGER NOT NULL,
        FOREIGN KEY (connectionID) REFERENCES connection(id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_favorite_unique ON favorite(connectionID, filePath);

      CREATE TABLE IF NOT EXISTS readingProgress (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connectionID TEXT NOT NULL,
        filePath TEXT NOT NULL,
        mediaType TEXT NOT NULL,
        title TEXT NOT NULL,
        cover TEXT,
        progressJSON TEXT NOT NULL,
        percent REAL NOT NULL DEFAULT 0,
        finished INTEGER NOT NULL DEFAULT 0,
        updatedAt INTEGER NOT NULL,
        fileSize INTEGER NOT NULL DEFAULT 0,
        modTime INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (connectionID) REFERENCES connection(id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_progress_unique ON readingProgress(connectionID, filePath);
      CREATE INDEX IF NOT EXISTS idx_progress_updated ON readingProgress(updatedAt);

      CREATE TABLE IF NOT EXISTS novelIndex (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connectionID TEXT NOT NULL,
        filePath TEXT NOT NULL,
        encoding TEXT NOT NULL,
        chaptersJSON TEXT NOT NULL,
        fileSize INTEGER NOT NULL DEFAULT 0,
        modTime INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (connectionID) REFERENCES connection(id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_novel_unique ON novelIndex(connectionID, filePath);

      CREATE TABLE IF NOT EXISTS mediaProbe (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        connectionID TEXT NOT NULL,
        filePath TEXT NOT NULL,
        fileSize INTEGER NOT NULL DEFAULT 0,
        modTime INTEGER NOT NULL DEFAULT 0,
        probeJSON TEXT NOT NULL,
        FOREIGN KEY (connectionID) REFERENCES connection(id) ON DELETE CASCADE
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_probe_unique ON mediaProbe(connectionID, filePath);

      CREATE TABLE IF NOT EXISTS bookmark (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        favicon TEXT,
        createdAt INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bookmark_url ON bookmark(url);

      CREATE TABLE IF NOT EXISTS browserHistory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        favicon TEXT,
        visitedAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_history_visited ON browserHistory(visitedAt);

      CREATE TABLE IF NOT EXISTS browserShortcut (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        sortOrder INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS downloadTask (
        id TEXT PRIMARY KEY,
        connectionID TEXT NOT NULL,
        remotePath TEXT NOT NULL,
        localPath TEXT NOT NULL,
        status TEXT NOT NULL,
        progress REAL NOT NULL DEFAULT 0,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS feedItem (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        platform TEXT NOT NULL,
        contentID TEXT NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        cover TEXT,
        url TEXT NOT NULL,
        publishedAt INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_feed_unique ON feedItem(platform, contentID);
    `)
  }
}

/**
 * v2_favorite_meta：收藏表补充 `name` / `isDir`，
 * 使收藏页无需回源列目录即可展示名称与类型（M1 PC-107）。
 */
const v2FavoriteMeta: Migration = {
  version: 2,
  name: 'v2_favorite_meta',
  up: (db) => {
    if (!hasColumn(db, 'favorite', 'name')) {
      db.exec(`ALTER TABLE favorite ADD COLUMN name TEXT NOT NULL DEFAULT ''`)
    }
    if (!hasColumn(db, 'favorite', 'isDir')) {
      db.exec('ALTER TABLE favorite ADD COLUMN isDir INTEGER NOT NULL DEFAULT 0')
    }
  }
}

export const MIGRATIONS: readonly Migration[] = [v1Initial, v2FavoriteMeta]

const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0

/** 本端代码实际依赖的表；缺失即视为结构不可用 */
const REQUIRED_TABLES = [
  'connection',
  'credential',
  'favorite',
  'readingProgress',
  'novelIndex',
  'mediaProbe',
  'bookmark',
  'browserHistory',
  'browserShortcut',
  'downloadTask',
  'feedItem'
] as const

/** 本端代码实际依赖的列（由后续迁移补上的字段） */
const REQUIRED_COLUMNS: readonly (readonly [string, string])[] = [
  ['favorite', 'name'],
  ['favorite', 'isDir']
]

function tableExists(db: SqlDatabase, table: string): boolean {
  return Boolean(
    db.prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table)
  )
}

function hasColumn(db: SqlDatabase, table: string, column: string): boolean {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all<{ name: string }>()
    .some((row) => row.name === column)
}

/** 结构自检：`user_version` 可能来自其他客户端或历史版本，编号相同但表结构不同 */
function schemaGaps(db: SqlDatabase): string[] {
  const gaps: string[] = []
  for (const table of REQUIRED_TABLES) {
    if (!tableExists(db, table)) gaps.push(`表 ${table}`)
  }
  for (const [table, column] of REQUIRED_COLUMNS) {
    if (tableExists(db, table) && !hasColumn(db, table, column)) gaps.push(`列 ${table}.${column}`)
  }
  return gaps
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function applyMigration(db: SqlDatabase, migration: Migration): void {
  db.exec('BEGIN')
  try {
    migration.up(db)
    db.exec(`PRAGMA user_version = ${migration.version}`)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // 保留原始错误
    }
    throw new Error(`数据库迁移 ${migration.name} 失败：${toMessage(error)}`)
  }
}

/**
 * `PRAGMA user_version` 驱动的版本化迁移器。
 * 版本号之外再做一次结构自检：旧版本（或从其他客户端带来的）数据库可能已有更高的
 * `user_version` 却缺少本端依赖的表列，此时按幂等迁移整段重放修复，不做删库。
 */
export function migrate(db: SqlDatabase, logger?: AppLogger): number {
  let current = db.prepare('PRAGMA user_version').get<{ user_version: number }>()?.user_version ?? 0

  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue
    applyMigration(db, migration)
    current = migration.version
  }

  const gaps = schemaGaps(db)
  if (gaps.length === 0) return current

  logger?.warn('db', `数据库结构缺少 ${gaps.join('、')}，按基线迁移重建`)
  db.exec('BEGIN')
  try {
    for (const migration of MIGRATIONS) migration.up(db)
    db.exec(`PRAGMA user_version = ${LATEST_VERSION}`)
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      // 保留原始错误
    }
    throw new Error(`数据库结构修复失败：${toMessage(error)}`)
  }
  logger?.warn('db', `数据库结构已修复（user_version=${LATEST_VERSION}）`)
  return LATEST_VERSION
}
