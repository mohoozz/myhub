import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FileEntry } from '@shared/types'
import { sortEntries } from '@shared/sort'
import { LocalAdapter } from '@main/storage/local'
import { collectCandidates, selectBestRule } from '@main/novel/chapter-rules'
import { migrate } from '@main/db/migrations'
import type { SqlDatabase, SqlValue } from '@main/db/driver'
import { readPlayerProgress, writePlayerProgress } from '@main/db/records/player'
import { deleteProgressPath, progressByDir } from '@main/db/records/progress'

/**
 * 端到端冒烟（§13「连 SMB → 浏览 → 播放 → 续播 → 进 mini → 删除源文件」的可脚本化等价物）：
 * 用本地磁盘适配器跑通「列举 → stat → 分片读取（模拟起播）→ 进度落库（续播）→
 * 排序取下一个（mini 条）→ 删除源文件并清理进度」全链路；小说分支再验证分章。
 * SMB/WebDAV 共用同一 StorageAdapter 契约，真机联调步骤见 TODO §13 说明。
 */
const tempDirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'myhub-smoke-'))
  tempDirs.push(dir)
  return dir
}

function openMemory(): SqlDatabase {
  const db = new Database(':memory:')
  return {
    driver: 'better-sqlite3',
    exec: (sql) => db.exec(sql),
    prepare: (sql) => {
      const statement = db.prepare(sql)
      return {
        run: (...params: SqlValue[]) => {
          const result = statement.run(...params)
          return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) }
        },
        get: <T>(...params: SqlValue[]) => statement.get(...params) as T | undefined,
        all: <T>(...params: SqlValue[]) => statement.all(...params) as T[]
      }
    },
    close: () => db.close()
  }
}

async function collect(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of source) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

describe('端到端冒烟：浏览 → 播放 → 续播 → mini → 删除', () => {
  let root = ''
  let adapter: LocalAdapter
  let db: SqlDatabase
  const videoBytes = Buffer.alloc(64 * 1024, 7)

  beforeAll(() => {
    root = tempDir()
    mkdirSync(join(root, 'videos'), { recursive: true })
    writeFileSync(join(root, 'videos', 'ep01.mkv'), videoBytes)
    writeFileSync(join(root, 'videos', 'ep02.mkv'), videoBytes)
    writeFileSync(join(root, 'videos', 'ep10.mkv'), videoBytes)

    const novel = [
      '第一章 起',
      '正文一'.repeat(40),
      '第二章 承',
      '正文二'.repeat(40),
      '第三章 转',
      '正文三'.repeat(40)
    ].join('\n')
    writeFileSync(join(root, 'book.txt'), novel, 'utf8')

    adapter = new LocalAdapter({ path: root })
    db = openMemory()
    migrate(db)
    db.prepare(
      `INSERT INTO connection (id, name, type, configJSON, mountPoint, enabled, createdAt)
       VALUES ('c1', '本地', 'local', '{}', '/local', 1, 1)`
    ).run()
  })

  it('浏览：列举目录并识别媒体类型', async () => {
    const listing = await adapter.list('/videos')
    expect(listing.map((entry) => entry.name).sort()).toEqual(['ep01.mkv', 'ep02.mkv', 'ep10.mkv'])
    expect(listing.every((entry) => entry.mediaType === 'video')).toBe(true)
    const rootListing = await adapter.list('/')
    expect(rootListing.find((entry) => entry.name === 'book.txt')?.mediaType).toBe('text')
  })

  it('播放：stat 指纹 + 分片 Range 读取还原字节', async () => {
    const stat = await adapter.stat('/videos/ep01.mkv')
    expect(stat.fingerprint).toBe(`${stat.size}:${stat.modTime}`)

    const head = await collect(adapter.readRange('/videos/ep01.mkv', { start: 0, end: 4095 }))
    expect(head).toHaveLength(4096)
    expect(head.equals(videoBytes.subarray(0, 4096))).toBe(true)

    const middle = await collect(adapter.readRange('/videos/ep01.mkv', { start: 100, end: 199 }))
    expect(middle.equals(videoBytes.subarray(100, 200))).toBe(true)
  })

  it('续播：进度落库后可直接读回播放位置', async () => {
    const stat = await adapter.stat('/videos/ep01.mkv')
    writePlayerProgress(db, {
      connectionID: 'c1',
      filePath: '/videos/ep01.mkv',
      mediaType: 'video',
      title: 'ep01.mkv',
      cover: null,
      fileSize: stat.size,
      modTime: stat.modTime,
      progress: { currentTime: 42, duration: 100, percent: 0.42, finished: false }
    })
    const resume = readPlayerProgress(db, 'c1', '/videos/ep01.mkv')
    expect(resume).toEqual({ currentTime: 42, duration: 100, percent: 0.42, finished: false })
    expect(progressByDir(db, 'c1', '/videos')).toMatchObject({
      '/videos/ep01.mkv': { percent: 0.42, finished: false }
    })
  })

  it('mini：按目录排序偏好取下一个同类型视频', async () => {
    const listing = await adapter.list('/videos')
    const sorted = sortEntries(listing, { key: 'name', ascending: true, dirsFirst: true })
    const names = sorted.map((entry: FileEntry) => entry.name)
    expect(names).toEqual(['ep01.mkv', 'ep02.mkv', 'ep10.mkv'])
    const currentIndex = names.indexOf('ep01.mkv')
    expect(names[currentIndex + 1]).toBe('ep02.mkv')
  })

  it('删除源文件：列表消失、读取报 NotFound、进度一并清理', async () => {
    await adapter.remove('/videos/ep10.mkv')
    const listing = await adapter.list('/videos')
    expect(listing.some((entry) => entry.name === 'ep10.mkv')).toBe(false)
    await expect(adapter.stat('/videos/ep10.mkv')).rejects.toMatchObject({ code: 'NotFound' })

    writePlayerProgress(db, {
      connectionID: 'c1',
      filePath: '/videos/ep10.mkv',
      mediaType: 'video',
      title: 'ep10.mkv',
      cover: null,
      fileSize: 1,
      modTime: 1,
      progress: { currentTime: 1, duration: 1, percent: 1, finished: true }
    })
    expect(deleteProgressPath(db, 'c1', '/videos/ep10.mkv')).toBe(1)
    expect(readPlayerProgress(db, 'c1', '/videos/ep10.mkv')).toBeNull()
  })

  it('小说：读取全文 → 分章规则识别三章', async () => {
    const bytes = await collect(adapter.readRange('/book.txt', {}))
    const text = bytes.toString('utf8')
    const lines: Array<{ text: string; startByte: number }> = []
    let byteOffset = 0
    for (const line of text.split('\n')) {
      lines.push({ text: line, startByte: byteOffset })
      byteOffset += Buffer.byteLength(line, 'utf8') + 1
    }
    const detected = selectBestRule(collectCandidates(lines), bytes.length, 0)
    expect(detected?.chapters.map((chapter) => chapter.title)).toEqual([
      '第一章 起',
      '第二章 承',
      '第三章 转'
    ])
  })
})
