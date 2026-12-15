import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SettingsStore, coerceSetting } from '@main/settings/store'
import { AppLogger } from '@main/utils/logger'
import { DEFAULT_SETTINGS } from '@shared/settings'

describe('coerceSetting', () => {
  it('枚举值过滤', () => {
    expect(coerceSetting('app.themeMode', 'dark')).toBe('dark')
    expect(coerceSetting('app.themeMode', 'neon')).toBeUndefined()
    expect(coerceSetting('browse.viewMode', 'list')).toBe('list')
    expect(coerceSetting('reading.progressStyle', 'bar')).toBe('bar')
    expect(coerceSetting('reading.progressStyle', 'ring')).toBe('ring')
    expect(coerceSetting('reading.progressStyle', 'pie')).toBeUndefined()
    expect(coerceSetting('player.lastMode', 'mini')).toBe('mini')
    expect(coerceSetting('player.lastMode', 'pip')).toBeUndefined()
  })

  it('数值范围与取整', () => {
    expect(coerceSetting('browse.fileNameLines', 3.6)).toBe(4)
    expect(coerceSetting('browse.fileNameLines', 9)).toBeUndefined()
    expect(coerceSetting('reader.fontSize', 'bad')).toBeUndefined()
    expect(coerceSetting('player.volume', 0.7)).toBe(0.7)
    expect(coerceSetting('player.volume', 0)).toBe(0)
    expect(coerceSetting('player.volume', 1.2)).toBeUndefined()
    expect(coerceSetting('player.volume', -0.1)).toBeUndefined()
  })

  it('布尔值类型校验', () => {
    expect(coerceSetting('browse.showFeedEntry', true)).toBe(true)
    expect(coerceSetting('browse.showFeedEntry', 'yes')).toBeUndefined()
    expect(coerceSetting('browse.openOnSingleClick', false)).toBe(false)
    expect(coerceSetting('browse.openOnSingleClick', 1)).toBeUndefined()
    expect(coerceSetting('browse.loadCovers', true)).toBe(true)
    expect(coerceSetting('browse.loadCovers', 'yes')).toBeUndefined()
    expect(coerceSetting('player.muted', true)).toBe(true)
    expect(coerceSetting('player.muted', 'no')).toBeUndefined()
  })

  it('下载目录只接受字符串', () => {
    expect(coerceSetting('downloads.directory', 'D:/Downloads')).toBe('D:/Downloads')
    expect(coerceSetting('downloads.directory', 42)).toBeUndefined()
  })

  it('窗口 bounds 非法回落 null', () => {
    expect(coerceSetting('window.bounds', { width: 1000, height: 700, x: 10, y: 20 })).toEqual({
      width: 1000,
      height: 700,
      x: 10,
      y: 20
    })
    expect(coerceSetting('window.bounds', { width: 10, height: 10 })).toBeNull()
  })

  it('排序偏好与连接状态过滤非法项', () => {
    const sorts = coerceSetting('browse.sortPreferences.v1', {
      'c|/': { key: 'size', ascending: false },
      bad: { key: 'nope' }
    })
    expect(sorts).toEqual({ 'c|/': { key: 'size', ascending: false } })

    const states = coerceSetting('connectionTestStates.v1', {
      c1: { ok: true, latencyMs: 12, testedAt: 1, route: 'internal' },
      c2: 'nope'
    })
    expect(Object.keys(states ?? {})).toEqual(['c1'])
  })
})

describe('SettingsStore', () => {
  let dir = ''
  let store: SettingsStore

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'myhub-settings-'))
    const logger = new AppLogger()
    logger.init({ dir: join(dir, 'logs'), minLevel: 'error' })
    store = new SettingsStore()
    store.load(join(dir, 'settings.json'), logger)
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('首次加载写入默认值', () => {
    expect(store.get('app.themeMode')).toBe(DEFAULT_SETTINGS['app.themeMode'])
    expect(store.getAll()['browse.viewMode']).toBe('grid')
    expect(store.get('browse.loadCovers')).toBe(false)
    expect(store.get('player.lastMode')).toBe('full')
  })

  it('set 校验并广播变更', () => {
    const seen: Array<[string, unknown]> = []
    store.onChange((key, value) => seen.push([key, value]))
    store.set('browse.viewMode', 'list')
    expect(store.get('browse.viewMode')).toBe('list')
    expect(seen).toEqual([['browse.viewMode', 'list']])
  })

  it('非法值抛错且保持原值', () => {
    expect(() => store.set('browse.viewMode', 'magazine')).toThrow()
    expect(store.get('browse.viewMode')).toBe('grid')
  })

  it('导入导出快照剔除运行时键', () => {
    store.set('window.bounds', { width: 900, height: 600 })
    store.set('security.appLockEnabled', true)
    store.set('downloads.directory', 'D:/Downloads')
    const snapshot = store.exportSnapshot()
    expect('window.bounds' in snapshot).toBe(false)
    expect('security.appLockEnabled' in snapshot).toBe(false)
    expect('downloads.directory' in snapshot).toBe(false)
    expect(snapshot['browse.viewMode']).toBe('grid')

    const result = store.importSnapshot({
      'browse.viewMode': 'list',
      'security.appLockEnabled': true,
      'downloads.directory': 'E:/Other',
      'player.landscapePreferred': true,
      unknownKey: 1
    })
    expect(result.skipped).toBe(4)
    expect(store.get('browse.viewMode')).toBe('list')
    expect(store.get('security.appLockEnabled')).toBe(true)
    expect(store.get('downloads.directory')).toBe('D:/Downloads')
  })
})
