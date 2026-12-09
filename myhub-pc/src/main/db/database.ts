import { copyFileSync, existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase, type SqlDatabase } from './driver'
import { migrate } from './migrations'
import type { AppLogger } from '../utils/logger'

const BACKUP_KEEP = 7

export class DatabaseService {
  private db: SqlDatabase | null = null

  open(file: string, logger: AppLogger): void {
    this.db = openDatabase(file, logger)
    const version = migrate(this.db, logger)
    logger.info(
      'db',
      `SQLite 就绪（driver=${this.db.driver}, user_version=${version}, file=${file}）`
    )
  }

  get connection(): SqlDatabase {
    if (!this.db) throw new Error('数据库尚未初始化')
    return this.db
  }

  isOpen(): boolean {
    return this.db !== null
  }

  /** 每日备份到 `backup/`，保留最近 7 份（§2.3） */
  backup(dir: string, logger: AppLogger): string | null {
    if (!this.db) return null
    try {
      const day = new Date().toISOString().slice(0, 10)
      const target = join(dir, `myhub-${day}.sqlite`)
      if (!existsSync(target)) {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        copyFileSync(this.sourceFile, target)
        logger.info('db', `已创建每日备份 ${target}`)
      }
      const files = readdirSync(dir)
        .filter((name) => /^myhub-\d{4}-\d{2}-\d{2}\.sqlite$/.test(name))
        .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime)
      for (const stale of files.slice(BACKUP_KEEP)) {
        unlinkSync(join(dir, stale.name))
      }
      return target
    } catch (error) {
      logger.warn('db', `数据库备份失败：${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  private sourceFile = ''

  setSourceFile(file: string): void {
    this.sourceFile = file
  }

  close(): void {
    if (!this.db) return
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // 关闭前的 checkpoint 失败可忽略
    }
    this.db.close()
    this.db = null
  }
}

export const database = new DatabaseService()
