import { describe, expect, it } from 'vitest'
import {
  formatBytes,
  formatDate,
  formatDateTime,
  formatDuration,
  formatPercent,
  formatRelativeTime
} from '@shared/format'

describe('formatBytes', () => {
  it('按单位换算并保留合适位数', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(1023)).toBe('1023 B')
    expect(formatBytes(1024)).toBe('1.0 KB')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(200 * 1024 * 1024)).toBe('200 MB')
  })

  it('非法输入返回占位', () => {
    expect(formatBytes(-1)).toBe('—')
    expect(formatBytes(Number.NaN)).toBe('—')
  })
})

describe('formatDuration', () => {
  it('分秒与时分秒', () => {
    expect(formatDuration(0)).toBe('00:00')
    expect(formatDuration(75)).toBe('01:15')
    expect(formatDuration(3675)).toBe('1:01:15')
  })
})

describe('formatPercent', () => {
  it('钳制到 0~1 并取整', () => {
    expect(formatPercent(0.333)).toBe('33%')
    expect(formatPercent(2)).toBe('100%')
    expect(formatPercent(-1)).toBe('0%')
  })
})

describe('formatRelativeTime', () => {
  it('常见相对时间', () => {
    const now = Date.now()
    expect(formatRelativeTime(now - 30_000, now)).toBe('刚刚')
    expect(formatRelativeTime(now - 2 * 3600 * 1000, now)).toContain('小时')
    expect(formatRelativeTime(0, now)).toBe('—')
  })
})

describe('formatDateTime', () => {
  it('0 返回占位', () => {
    expect(formatDateTime(0)).toBe('—')
  })
})

describe('formatDate', () => {
  it('仅输出日期，不含时分秒', () => {
    expect(formatDate(0)).toBe('—')
    const formatted = formatDate(new Date(2026, 11, 15, 18, 30, 40).getTime())
    expect(formatted).not.toMatch(/\d{1,2}:\d{2}/)
    expect(formatted).toContain('2026')
    expect(formatted).toContain('15')
  })
})
