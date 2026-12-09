import { describe, expect, it } from 'vitest'
import {
  filterEntries,
  naturalCompare,
  rememberSortPreference,
  sortEntries,
  sortPreferenceKey
} from '@shared/sort'
import type { FileEntry, SortPreference } from '@shared/types'

function entry(name: string, overrides: Partial<FileEntry> = {}): FileEntry {
  return {
    name,
    path: `/${name}`,
    isDir: false,
    size: 0,
    modTime: 0,
    ext: '',
    mediaType: 'other',
    ...overrides
  }
}

describe('naturalCompare', () => {
  it('数字按数值比较', () => {
    expect(naturalCompare('第2话', '第10话')).toBeLessThan(0)
    expect(naturalCompare('a2', 'a2')).toBe(0)
  })
})

describe('sortEntries', () => {
  const items = [
    entry('b.mkv', { size: 20, modTime: 2 }),
    entry('A.mkv', { size: 10, modTime: 3 }),
    entry('folder-b', { isDir: true, size: 0, modTime: 1 }),
    entry('folder-a', { isDir: true, size: 0, modTime: 4 })
  ]

  it('目录恒在前，组内按名称自然序', () => {
    const sorted = sortEntries(items, { key: 'name', ascending: true })
    expect(sorted.map((item) => item.name)).toEqual(['folder-a', 'folder-b', 'A.mkv', 'b.mkv'])
  })

  it('按大小 / 时间排序并支持降序', () => {
    const bySize = sortEntries(items, { key: 'size', ascending: false })
    expect(bySize.slice(2).map((item) => item.name)).toEqual(['b.mkv', 'A.mkv'])
    const byTime = sortEntries(items, { key: 'modTime', ascending: false })
    expect(byTime[0].name).toBe('folder-a')
  })

  it('关闭 dirsFirst 后纯按 key 排序', () => {
    const sorted = sortEntries(items, { key: 'size', ascending: false, dirsFirst: false })
    expect(sorted[0].name).toBe('b.mkv')
  })
})

describe('rememberSortPreference', () => {
  it('同键覆盖不去重', () => {
    const store: Record<string, SortPreference> = {}
    const first = rememberSortPreference(store, 'c|/', { key: 'name', ascending: true })
    const second = rememberSortPreference(first, 'c|/', { key: 'size', ascending: false })
    expect(Object.keys(second)).toEqual(['c|/'])
    expect(second['c|/']).toEqual({ key: 'size', ascending: false })
  })

  it('超过上限淘汰最旧条目', () => {
    let store: Record<string, SortPreference> = {}
    for (let i = 0; i < 5; i += 1) {
      store = rememberSortPreference(store, `k${i}`, { key: 'name', ascending: true }, 3)
    }
    expect(Object.keys(store)).toEqual(['k2', 'k3', 'k4'])
  })
})

describe('filterEntries', () => {
  const items = [entry('Big.Buck.Bunny.mkv'), entry('notes.txt')]

  it('忽略大小写包含匹配', () => {
    expect(filterEntries(items, 'buck')).toHaveLength(1)
    expect(filterEntries(items, 'BUCK')).toHaveLength(1)
  })

  it('空查询返回全部副本', () => {
    const result = filterEntries(items, '   ')
    expect(result).toHaveLength(2)
    expect(result).not.toBe(items)
  })
})

describe('sortPreferenceKey', () => {
  it('连接与目录联合键', () => {
    expect(sortPreferenceKey('c1', '/Movies')).toBe('c1|/Movies')
  })
})
