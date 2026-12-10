import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearSnapshots,
  dropSnapshot,
  stashSnapshot,
  takeSnapshot
} from '@main/services/undo-journal'
import type { DeletedSnapshot } from '@main/services/undo-journal'
import type { ProgressSnapshotRow } from '@main/db/records/progress'
import type { FavoriteItem } from '@shared/types'

function favorite(id: string, connectionID: string, filePath: string): FavoriteItem {
  return {
    id,
    connectionID,
    connectionName: connectionID,
    filePath,
    name: filePath.split('/').pop() ?? filePath,
    isDir: false,
    mediaType: 'video',
    size: 1000,
    modTime: 7,
    createdAt: 1
  }
}

function progress(id: number, connectionID: string, filePath: string): ProgressSnapshotRow {
  return {
    id,
    connectionID,
    filePath,
    mediaType: 'video',
    title: filePath,
    cover: null,
    progressJSON: '{}',
    percent: 0.5,
    finished: 0,
    updatedAt: 1,
    fileSize: 1000,
    modTime: 7
  }
}

function snapshot(id: string): DeletedSnapshot {
  return {
    favorites: [favorite(`f-${id}`, 'c1', `/a/${id}.mp4`)],
    progress: [progress(1, 'c1', `/a/${id}.mp4`)]
  }
}

describe('撤销快照（§14.25）', () => {
  beforeEach(() => {
    clearSnapshots()
  })

  it('取出即移除，避免重复还原写入重复行', () => {
    stashSnapshot('c1', 'trash-1', snapshot('1'))
    expect(takeSnapshot('c1', 'trash-1')?.favorites[0].id).toBe('f-1')
    expect(takeSnapshot('c1', 'trash-1')).toBeNull()
  })

  it('同一回收站 id 重复暂存时以最后一次为准', () => {
    stashSnapshot('c1', 'trash-1', snapshot('1'))
    stashSnapshot('c1', 'trash-1', snapshot('2'))
    expect(takeSnapshot('c1', 'trash-1')?.favorites[0].id).toBe('f-2')
  })

  it('连接之间互不串味', () => {
    stashSnapshot('c1', 'trash-1', snapshot('1'))
    stashSnapshot('c2', 'trash-1', snapshot('2'))
    expect(takeSnapshot('c2', 'trash-1')?.favorites[0].id).toBe('f-2')
    expect(takeSnapshot('c1', 'trash-1')?.favorites[0].id).toBe('f-1')
  })

  it('回收站 id 中的路径分隔符不影响键的稳定性', () => {
    stashSnapshot('c1', '\\Trash\\a.mp4', snapshot('1'))
    expect(takeSnapshot('c1', '/Trash/a.mp4')?.favorites[0].id).toBe('f-1')
  })

  it('彻底删除后丢弃快照', () => {
    stashSnapshot('c1', 'trash-1', snapshot('1'))
    dropSnapshot('c1', 'trash-1')
    expect(takeSnapshot('c1', 'trash-1')).toBeNull()
  })

  it('按连接清理，只删该连接的快照', () => {
    stashSnapshot('c1', 'trash-1', snapshot('1'))
    stashSnapshot('c2', 'trash-2', snapshot('2'))
    clearSnapshots('c1')
    expect(takeSnapshot('c1', 'trash-1')).toBeNull()
    expect(takeSnapshot('c2', 'trash-2')).not.toBeNull()
  })

  it('空回收站 id 不暂存', () => {
    stashSnapshot('c1', '', snapshot('1'))
    expect(takeSnapshot('c1', '')).toBeNull()
  })

  it('超过上限时淘汰最早一条', () => {
    for (let i = 0; i < 205; i += 1) {
      stashSnapshot('c1', `trash-${i}`, snapshot(String(i)))
    }
    expect(takeSnapshot('c1', 'trash-0')).toBeNull()
    expect(takeSnapshot('c1', 'trash-4')).toBeNull()
    expect(takeSnapshot('c1', 'trash-5')).not.toBeNull()
    expect(takeSnapshot('c1', 'trash-204')).not.toBeNull()
  })
})
