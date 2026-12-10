/**
 * 应用锁（PC-505）：Windows 本地 PIN / macOS Touch ID。
 *
 * PIN 只以 `scrypt` 派生值 + 随机盐的形式存在，且经 `safeStorage` 加密后写入
 * `credential` 表（复用凭据保管）；settings.json 不出现任何凭据材料。
 * 系统加密不可用时降级为进程内存，重启后应用锁自动关闭。
 */
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { systemPreferences } from 'electron'
import type { SecurityStatus } from '@shared/types'
import { settings } from '../settings/store'
import { vault } from '../credentials/vault'
import { logger } from '../utils/logger'

const VAULT_KEY = '__app-lock__'
const KEY_LENGTH = 64
const PIN_PATTERN = /^\d{4,12}$/

interface PinRecord {
  salt: string
  hash: string
}

class AppLockService {
  private readRecord(): PinRecord | null {
    const raw = vault.read(VAULT_KEY)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as Partial<PinRecord>
      if (typeof parsed.salt !== 'string' || typeof parsed.hash !== 'string') return null
      return { salt: parsed.salt, hash: parsed.hash }
    } catch {
      return null
    }
  }

  private derive(pin: string, salt: Buffer): Buffer {
    return scryptSync(pin, salt, KEY_LENGTH)
  }

  /** 启动时校正：开了锁却没有可用 PIN（如凭据被清理）则自动关闭 */
  normalize(): void {
    if (settings.get('security.appLockEnabled') && !this.readRecord()) {
      settings.set('security.appLockEnabled', false)
      settings.set('security.lockOnMinimize', false)
      logger.warn('security', '应用锁缺少 PIN 记录，已自动关闭')
    }
  }

  status(): SecurityStatus {
    const hasPin = this.readRecord() !== null
    return {
      appLockEnabled: settings.get('security.appLockEnabled') && hasPin,
      hasPin,
      encryptionAvailable: vault.isEncryptionAvailable(),
      biometricAvailable: this.biometricAvailable()
    }
  }

  private biometricAvailable(): boolean {
    if (process.platform !== 'darwin') return false
    try {
      return systemPreferences.canPromptTouchID() === true
    } catch {
      return false
    }
  }

  /** 设置新 PIN 并启用应用锁；已启用时需先关闭，避免绕过原 PIN */
  setPin(pin: string): SecurityStatus {
    if (settings.get('security.appLockEnabled') && this.readRecord()) {
      throw new Error('应用锁已启用，请先关闭后再设置新 PIN')
    }
    if (!PIN_PATTERN.test(pin)) throw new Error('PIN 需为 4~12 位数字')
    const salt = randomBytes(16)
    const hash = this.derive(pin, salt)
    vault.save(
      VAULT_KEY,
      JSON.stringify({ salt: salt.toString('base64'), hash: hash.toString('base64') })
    )
    settings.set('security.appLockEnabled', true)
    logger.info('security', '应用锁已启用')
    return this.status()
  }

  verify(pin: string): boolean {
    const record = this.readRecord()
    if (!record) return false
    try {
      const expected = Buffer.from(record.hash, 'base64')
      const actual = this.derive(pin, Buffer.from(record.salt, 'base64'))
      return expected.length === actual.length && timingSafeEqual(expected, actual)
    } catch {
      return false
    }
  }

  /** 验证通过后关闭应用锁并清除 PIN */
  disable(pin: string): SecurityStatus {
    if (!this.verify(pin)) throw new Error('PIN 不正确')
    vault.remove(VAULT_KEY)
    settings.set('security.appLockEnabled', false)
    settings.set('security.lockOnMinimize', false)
    logger.info('security', '应用锁已关闭')
    return this.status()
  }

  /** macOS Touch ID 验证；其他平台明确返回不支持 */
  async verifyBiometric(): Promise<{ ok: boolean; message?: string }> {
    if (process.platform !== 'darwin') {
      return { ok: false, message: '当前平台仅支持 PIN 解锁' }
    }
    const record = this.readRecord()
    if (!record) {
      return { ok: false, message: '尚未设置 PIN，无法使用生物识别' }
    }
    try {
      await systemPreferences.promptTouchID('解锁 MyHub')
      return { ok: true }
    } catch (error) {
      logger.warn(
        'security',
        `Touch ID 验证失败：${error instanceof Error ? error.message : String(error)}`
      )
      return { ok: false, message: 'Touch ID 不可用，请使用 PIN' }
    }
  }
}

export const appLock = new AppLockService()
