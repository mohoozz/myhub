import { safeStorage } from 'electron'
import { deleteCipher, getCipher, hasCredential, setCipher } from '../db/records/credentials'
import type { SqlDatabase } from '../db/driver'
import type { AppLogger } from '../utils/logger'

/**
 * 凭据保管（§2.3）：`safeStorage` 加密后存 `credential` 表。
 * 平台不支持加密时降级为「仅内存会话」，并明示风险（下次启动需重新输入）。
 */
export class CredentialVault {
  private db: SqlDatabase | null = null
  private logger: AppLogger | null = null
  /** 加密不可用时的会话级兜底，进程退出即丢失 */
  private readonly session = new Map<string, string>()

  init(db: SqlDatabase, logger: AppLogger): void {
    this.db = db
    this.logger = logger
    if (!this.isEncryptionAvailable()) {
      logger.warn(
        'credential',
        '系统加密不可用（safeStorage），凭据仅保存在内存会话中，重启后需重新输入'
      )
    }
  }

  isEncryptionAvailable(): boolean {
    try {
      return safeStorage.isEncryptionAvailable()
    } catch {
      return false
    }
  }

  save(connectionID: string, password: string): void {
    if (!password) {
      this.remove(connectionID)
      return
    }
    if (!this.isEncryptionAvailable()) {
      this.session.set(connectionID, password)
      this.logger?.warn('credential', `加密不可用，密码仅存于本次会话：${connectionID}`)
      return
    }
    try {
      const cipher = safeStorage.encryptString(password).toString('base64')
      setCipher(this.requireDb(), connectionID, cipher)
    } catch (error) {
      this.session.set(connectionID, password)
      this.logger?.error('credential', '凭据加密写入失败，降级为内存会话', error)
    }
  }

  read(connectionID: string): string | null {
    const session = this.session.get(connectionID)
    if (session !== undefined) return session
    if (!this.isEncryptionAvailable()) return null
    const cipher = getCipher(this.requireDb(), connectionID)
    if (!cipher) return null
    try {
      return safeStorage.decryptString(Buffer.from(cipher, 'base64'))
    } catch (error) {
      this.logger?.error('credential', `凭据解密失败：${connectionID}`, error)
      return null
    }
  }

  has(connectionID: string): boolean {
    if (this.session.has(connectionID)) return true
    if (!this.isEncryptionAvailable() || !this.db) return false
    return hasCredential(this.db, connectionID)
  }

  remove(connectionID: string): void {
    this.session.delete(connectionID)
    if (this.db) deleteCipher(this.db, connectionID)
  }

  private requireDb(): SqlDatabase {
    if (!this.db) throw new Error('凭据模块尚未初始化')
    return this.db
  }
}

export const vault = new CredentialVault()
