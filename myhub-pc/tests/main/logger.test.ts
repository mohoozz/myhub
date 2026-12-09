import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppLogger, redact } from '@main/utils/logger'

describe('redact', () => {
  it('脱敏密码 / token / URL 认证信息', () => {
    expect(redact('password=abc123')).toBe('password=***')
    expect(redact('token: xyz')).toBe('token: ***')
    expect(redact('https://user:secret@host/dav')).toBe('https://user:***@host/dav')
    expect(redact('{"password":"pw","a":1}')).toBe('{"password":"***","a":1}')
  })
})

describe('AppLogger', () => {
  let dir = ''
  let logger: AppLogger

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'myhub-logger-'))
    logger = new AppLogger()
    logger.init({ dir: join(dir, 'logs'), minLevel: 'debug' })
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('写入后可读取尾部', () => {
    logger.info('app', 'hello')
    logger.warn('storage', 'careful')
    const tail = logger.tail(10)
    expect(tail.path).toContain('myhub-')
    expect(tail.lines.some((line) => line.includes('hello'))).toBe(true)
    expect(tail.lines.some((line) => line.includes('[warn] [storage] careful'))).toBe(true)
  })

  it('级别过滤：低于 minLevel 不落盘', () => {
    const quiet = new AppLogger()
    quiet.init({ dir: join(dir, 'quiet'), minLevel: 'warn' })
    quiet.debug('app', 'ignored')
    quiet.info('app', 'ignored')
    quiet.error('app', 'kept')
    const lines = quiet.tail(10).lines
    expect(lines.some((line) => line.includes('ignored'))).toBe(false)
    expect(lines.some((line) => line.includes('kept'))).toBe(true)
  })

  it('清空日志', () => {
    logger.info('app', 'will vanish')
    logger.clear()
    expect(logger.tail(10).lines).toHaveLength(0)
  })

  it('导出到指定目录', () => {
    logger.info('app', 'export me')
    const target = logger.exportTo(dir)
    expect(target).toBeTruthy()
    expect(existsSync(target as string)).toBe(true)
    expect(readFileSync(target as string, 'utf8')).toContain('export me')
  })

  it('监听器收到条目', () => {
    const seen: string[] = []
    const off = logger.onEntry((entry) => seen.push(`${entry.tag}:${entry.message}`))
    logger.info('ipc', 'ping')
    off()
    logger.info('ipc', 'pong')
    expect(seen).toEqual(['ipc:ping'])
    expect(readdirSync(join(dir, 'logs')).some((name) => name.endsWith('.log'))).toBe(true)
  })

  it('未初始化时 tail 返回空路径', () => {
    const fresh = new AppLogger()
    expect(fresh.tail(5)).toEqual({ path: '', lines: [] })
    expect(fresh.exportTo(dir)).toBeNull()
    expect(fresh.isInitialized()).toBe(false)
  })
})
