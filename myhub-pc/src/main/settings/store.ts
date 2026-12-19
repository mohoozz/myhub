import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  DEFAULT_SETTINGS,
  IOS_KEY_MIGRATION,
  SETTINGS_KEYS,
  isSettingsKey,
  type SettingsKey,
  type SettingsShape,
  type SettingsSnapshot
} from '@shared/settings'
import type { ConnectionTestState, SortPreference, WindowBounds } from '@shared/types'
import type { AppLogger } from '../utils/logger'

/** 已下线的偏好键：老配置文件里可能还留着，静默丢弃（不再提示「未知偏好键」） */
const RETIRED_KEYS = new Set<string>([])

const ENUMS: Partial<Record<SettingsKey, readonly string[]>> = {
  'app.themeMode': ['system', 'light', 'dark'],
  'browse.viewMode': ['grid', 'list'],
  'browse.sortKey': ['name', 'size', 'modTime'],
  'favorites.viewMode': ['grid', 'list'],
  'reading.viewMode': ['grid', 'list'],
  'reading.progressStyle': ['bar', 'ring'],
  'reader.theme': ['auto', 'day', 'night', 'sepia'],
  'reader.pageMode': ['paging', 'scroll'],
  'reader.comicDirection': ['auto', 'rtl', 'ltr'],
  'reader.comicMode': ['single', 'double', 'webtoon'],
  'player.lastMode': ['full', 'mini'],
  'player.tierPreference': ['auto', 'preferA', 'preferB', 'mpvOnly'],
  'player.playMode': ['listLoop', 'singleLoop', 'shuffle'],
  'player.embeddedSubtitleEncoding': ['auto', 'utf-8', 'gbk', 'big5', 'utf-16le'],
  'player.remuxAudioTranscode': ['never', 'aac'],
  'browser.searchEngine': ['google', 'bing', 'baidu', 'custom'],
  'browser.userAgent': ['platform', 'desktop', 'mobile']
}

const NUMBER_RANGES: Partial<Record<SettingsKey, [number, number, boolean?]>> = {
  'browse.fileNameLines': [1, 5, true],
  'reader.fontSize': [10, 40],
  'reader.lineSpacing': [1, 3],
  'reader.brightness': [-1, 1],
  'player.defaultSpeed': [0.25, 4],
  'player.preloadSeconds': [0, 300, true],
  'player.volume': [0, 1],
  'player.volumeStep': [0.01, 1],
  'player.subtitleFontSize': [8, 64],
  'player.subtitleDelay': [-60, 60],
  'player.seekStepSeconds': [1, 120],
  'player.chromeAutoHideSeconds': [0, 60, true],
  'browser.maxTabs': [1, 50, true],
  'cache.totalLimitMB': [64, 1_048_576, true],
  'trash.retentionDays': [1, 90, true]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validateBounds(value: unknown): WindowBounds | null {
  if (!isPlainObject(value)) return null
  const width = Number(value.width)
  const height = Number(value.height)
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 200 || height < 200)
    return null
  const bounds: WindowBounds = { width, height }
  const x = Number(value.x)
  const y = Number(value.y)
  if (Number.isFinite(x)) bounds.x = x
  if (Number.isFinite(y)) bounds.y = y
  return bounds
}

function validateSortPreferences(value: unknown): Record<string, SortPreference> {
  if (!isPlainObject(value)) return {}
  const result: Record<string, SortPreference> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (!isPlainObject(raw)) continue
    const sortKey = raw.key
    if (sortKey !== 'name' && sortKey !== 'size' && sortKey !== 'modTime') continue
    result[key] = { key: sortKey, ascending: raw.ascending !== false }
  }
  return result
}

function validateTestStates(value: unknown): Record<string, ConnectionTestState> {
  if (!isPlainObject(value)) return {}
  const result: Record<string, ConnectionTestState> = {}
  for (const [key, raw] of Object.entries(value)) {
    if (!isPlainObject(raw)) continue
    result[key] = {
      ok: raw.ok === true,
      latencyMs: Number(raw.latencyMs) || 0,
      testedAt: Number(raw.testedAt) || 0,
      ...(typeof raw.route === 'string'
        ? { route: raw.route as ConnectionTestState['route'] }
        : {}),
      ...(typeof raw.message === 'string' ? { message: raw.message } : {}),
      ...(typeof raw.errorCode === 'string'
        ? { errorCode: raw.errorCode as ConnectionTestState['errorCode'] }
        : {})
    }
  }
  return result
}

/** 单键校验：不合法返回 `undefined`，调用方保持原值并记 warn */
export function coerceSetting<K extends SettingsKey>(
  key: K,
  value: unknown
): SettingsShape[K] | undefined {
  if (value === undefined) return undefined
  const allowed = ENUMS[key]
  if (allowed) {
    return typeof value === 'string' && allowed.includes(value)
      ? (value as SettingsShape[K])
      : undefined
  }
  const range = NUMBER_RANGES[key]
  if (range) {
    const num = Number(value)
    if (!Number.isFinite(num)) return undefined
    if (num < range[0] || num > range[1]) return undefined
    return (range[2] ? Math.round(num) : num) as SettingsShape[K]
  }
  switch (key) {
    case 'browse.sortPreferences.v1':
      return validateSortPreferences(value) as SettingsShape[K]
    case 'connectionTestStates.v1':
      return validateTestStates(value) as SettingsShape[K]
    case 'window.bounds':
    case 'window.miniBounds':
      return validateBounds(value) as SettingsShape[K]
    case 'browser.session.tabs':
      return (Array.isArray(value) ? value : null) as SettingsShape[K]
    case 'browser.session.activeTabID':
      return (typeof value === 'string' ? value : null) as SettingsShape[K]
    default:
      break
  }
  const expected = typeof DEFAULT_SETTINGS[key]
  if (typeof value !== expected) return undefined
  return value as SettingsShape[K]
}

export class SettingsStore {
  private data: SettingsShape = { ...DEFAULT_SETTINGS }
  private file = ''
  private logger: AppLogger | null = null
  private readonly listeners = new Set<(key: SettingsKey, value: unknown) => void>()
  private flushTimer: NodeJS.Timeout | null = null

  load(file: string, logger: AppLogger): void {
    this.file = file
    this.logger = logger
    this.data = { ...DEFAULT_SETTINGS }

    if (!existsSync(file)) {
      this.persist()
      return
    }
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
      for (const [rawKey, rawValue] of Object.entries(raw)) {
        const mapped = IOS_KEY_MIGRATION[rawKey]
        if (mapped === null) {
          logger.warn('settings', `丢弃不适用于桌面端的偏好键 ${rawKey}`)
          continue
        }
        const key = mapped ?? rawKey
        if (RETIRED_KEYS.has(key)) continue
        if (!isSettingsKey(key)) {
          logger.warn('settings', `忽略未知偏好键 ${rawKey}`)
          continue
        }
        const coerced = coerceSetting(key, rawValue)
        if (coerced === undefined) {
          logger.warn('settings', `偏好值不合法，使用默认值：${key}`)
          continue
        }
        this.assign(key, coerced)
      }
    } catch (error) {
      logger.warn(
        'settings',
        `settings.json 解析失败，使用默认值：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  getAll(): SettingsSnapshot {
    return JSON.parse(JSON.stringify(this.data)) as SettingsSnapshot
  }

  /** 数据目录切换后更新落盘位置（配置内容已迁移到新目录） */
  relocate(file: string): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.file = file
  }

  get<K extends SettingsKey>(key: K): SettingsShape[K] {
    return this.data[key]
  }

  set<K extends SettingsKey>(key: K, value: unknown): void {
    if (!isSettingsKey(key)) {
      throw new Error(`未知偏好键：${String(key)}`)
    }
    const coerced = coerceSetting(key, value)
    if (coerced === undefined) {
      this.logger?.warn('settings', `拒绝写入不合法偏好值：${key}`)
      throw new Error(`偏好值不合法：${key}`)
    }
    this.assign(key, coerced)
    this.persist()
    for (const listener of this.listeners) listener(key, coerced)
  }

  /** 批量写入（一次性落盘，用于窗口状态等高频场景） */
  setMany(patch: Partial<SettingsShape>): void {
    let changed = false
    for (const [key, value] of Object.entries(patch)) {
      if (!isSettingsKey(key)) continue
      const coerced = coerceSetting(key, value)
      if (coerced === undefined) continue
      this.assign(key, coerced)
      changed = true
    }
    if (changed) {
      this.persist()
    }
  }

  onChange(listener: (key: SettingsKey, value: unknown) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** 延迟落盘（窗口 resize 期间避免每帧写盘） */
  scheduleFlush(delayMs = 400): void {
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.persist()
    }, delayMs)
    this.flushTimer.unref?.()
  }

  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    this.persist()
  }

  private assign<K extends SettingsKey>(key: K, value: SettingsShape[K]): void {
    this.data[key] = value
  }

  private persist(): void {
    if (!this.file) return
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8')
      renameSync(tmp, this.file)
    } catch (error) {
      this.logger?.error('settings', 'settings.json 写入失败', error)
    }
  }

  /** 供配置导出使用：剔除运行时缓存型状态与不可迁移的本机安全/路径配置 */
  exportSnapshot(): Record<string, unknown> {
    const snapshot = this.getAll() as unknown as Record<string, unknown>
    delete snapshot['browser.session.tabs']
    delete snapshot['browser.session.activeTabID']
    delete snapshot['window.bounds']
    delete snapshot['window.miniBounds']
    delete snapshot['window.maximized']
    delete snapshot['downloads.directory']
    for (const key of Object.keys(snapshot)) {
      // 应用锁状态与 PIN 不随配置迁移，避免导入后被无 PIN 的锁挡在门外
      if (key.startsWith('security.')) delete snapshot[key]
    }
    return snapshot
  }

  /** 配置导入：返回「新增 N / 更新 N」 */
  importSnapshot(raw: Record<string, unknown>): {
    added: number
    updated: number
    skipped: number
  } {
    let added = 0
    let updated = 0
    let skipped = 0
    for (const [rawKey, rawValue] of Object.entries(raw)) {
      const mapped = IOS_KEY_MIGRATION[rawKey]
      if (mapped === null) {
        skipped += 1
        continue
      }
      const key = mapped ?? rawKey
      if (key.startsWith('security.') || key === 'downloads.directory') {
        skipped += 1
        continue
      }
      if (!isSettingsKey(key)) {
        skipped += 1
        continue
      }
      const coerced = coerceSetting(key, rawValue)
      if (coerced === undefined) {
        skipped += 1
        continue
      }
      const existed = JSON.stringify(this.data[key]) !== JSON.stringify(DEFAULT_SETTINGS[key])
      this.assign(key, coerced)
      if (existed) updated += 1
      else added += 1
    }
    this.persist()
    return { added, updated, skipped }
  }

  keys(): SettingsKey[] {
    return SETTINGS_KEYS
  }
}

export const settings = new SettingsStore()
