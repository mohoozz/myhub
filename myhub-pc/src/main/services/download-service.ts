/**
 * 离线下载队列（PC-606）：右键「离线下载」→ 完整文件落下载目录。
 * - 持久化 `downloadTask`，应用重启后排队任务继续、支持断点续传（`.myhub-part`）；
 * - 同一时间只跑一个任务，避免占满连接池；
 * - 与边下边播的分片缓存互不复用；
 * - 完成 / 失败通过桌面通知与 `evt:downloads` 广播。
 */
import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { shell } from 'electron'
import type {
  DownloadAddResult,
  DownloadQueueSnapshot,
  DownloadStatus,
  DownloadTaskView
} from '@shared/downloads'
import type { FileEntry } from '@shared/types'
import { database } from '../db/database'
import {
  deleteDownloadTask,
  deleteFinishedDownloadTasks,
  insertDownloadTask,
  listDownloadTasks,
  readDownloadTask,
  resetRunningDownloadTasks,
  updateDownloadTask
} from '../db/records/downloads'
import { getDownloadsDir } from '../app/paths'
import { connections } from './connection-service'
import { broadcast } from '../ipc/events'
import { describeFailure } from '../storage/errors'
import { fileNameOf, normalizeVirtualPath } from '../storage/path'
import { logger } from '../utils/logger'
import { notify } from './notification-service'

const MAX_EXPAND_FILES = 5000
const PROGRESS_EMIT_MS = 350

interface RuntimeTask {
  view: DownloadTaskView
  controller: AbortController | null
  intent: 'pause' | 'cancel' | 'remove' | 'dispose' | null
  lastEmit: number
  lastPersist: number
}

function partPathOf(localPath: string): string {
  return `${localPath}.myhub-part`
}

function uniqueName(name: string, index: number): string {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return `${name} (${index})`
  return `${name.slice(0, dot)} (${index})${name.slice(dot)}`
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

class DownloadService {
  private tasks = new Map<string, RuntimeTask>()
  private activeId: string | null = null
  private disposed = false
  private started = false

  init(): void {
    if (this.started) return
    this.started = true
    resetRunningDownloadTasks(database.connection)
    for (const view of listDownloadTasks(database.connection)) {
      this.tasks.set(view.id, { view, controller: null, intent: null, lastEmit: 0, lastPersist: 0 })
    }
    this.emit()
    // 让连接源与缓存预热先完成，再启动续传
    setTimeout(() => this.pump(), 1500).unref?.()
  }

  private snapshot(): DownloadQueueSnapshot {
    return {
      tasks: Array.from(this.tasks.values())
        .map((task) => task.view)
        .sort((a, b) => a.createdAt - b.createdAt),
      activeId: this.activeId
    }
  }

  private emit(): void {
    broadcast('evt:downloads', this.snapshot())
  }

  private persist(view: DownloadTaskView, patch: Parameters<typeof updateDownloadTask>[2]): void {
    try {
      updateDownloadTask(database.connection, view.id, patch)
    } catch (error) {
      logger.warn(
        'storage',
        `下载任务落库失败：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }

  private requireTask(id: string): RuntimeTask {
    const task = this.tasks.get(id)
    if (!task) throw new Error('下载任务不存在')
    return task
  }

  async list(): Promise<DownloadQueueSnapshot> {
    for (const task of this.tasks.values()) {
      if (task.view.status !== 'done') {
        task.view.fileMissing = undefined
        continue
      }
      task.view.fileMissing = !(await exists(task.view.localPath))
    }
    return this.snapshot()
  }

  async add(connId: string, paths: string[]): Promise<DownloadAddResult> {
    if (paths.length === 0) return { added: 0, skipped: 0 }
    const adapter = connections.factory.get(connections.requireEnabled(connId))
    const reserved = new Set(Array.from(this.tasks.values()).map((task) => task.view.localPath))
    const names = new Map(connections.list().map((item) => [item.id, item.name]))
    const connectionName = names.get(connId) ?? ''
    const root = getDownloadsDir()
    const files: FileEntry[] = []
    let skipped = 0

    const walk = async (path: string): Promise<void> => {
      if (files.length >= MAX_EXPAND_FILES) {
        skipped += 1
        return
      }
      const info = await adapter.stat(path)
      if (!info.isDir) {
        files.push(info)
        return
      }
      const children = await adapter.list(path)
      for (const child of children) await walk(child.path)
    }

    for (const raw of paths) {
      try {
        await walk(normalizeVirtualPath(raw))
      } catch (error) {
        skipped += 1
        logger.warn(
          'storage',
          `离线下载展开失败 ${raw}：${error instanceof Error ? error.message : String(error)}`
        )
      }
    }

    let added = 0
    const now = Date.now()
    for (const file of files) {
      const active = Array.from(this.tasks.values()).some(
        (task) =>
          task.view.connId === connId &&
          task.view.path === file.path &&
          (task.view.status === 'queued' ||
            task.view.status === 'running' ||
            task.view.status === 'paused')
      )
      if (active) {
        skipped += 1
        continue
      }
      const name = fileNameOf(file.path)
      let localPath = join(root, name)
      let index = 2
      while (
        reserved.has(localPath) ||
        (await exists(localPath)) ||
        (await exists(partPathOf(localPath)))
      ) {
        localPath = join(root, uniqueName(name, index))
        index += 1
        if (index > 999) break
      }
      reserved.add(localPath)
      const id = randomUUID()
      insertDownloadTask(database.connection, {
        id,
        connId,
        path: file.path,
        localPath,
        name,
        total: file.size,
        createdAt: now + added
      })
      const view: DownloadTaskView = {
        id,
        connId,
        connectionName,
        path: file.path,
        name,
        localPath,
        status: 'queued',
        received: 0,
        total: file.size,
        createdAt: now + added,
        updatedAt: now + added
      }
      this.tasks.set(id, {
        view,
        controller: null,
        intent: null,
        lastEmit: 0,
        lastPersist: 0
      })
      added += 1
    }

    this.persistConnectionsNames()
    this.emit()
    this.pump()
    logger.info('storage', `离线下载入队 ${added} 项（跳过 ${skipped}）`)
    return { added, skipped }
  }

  /** 连接源改名后任务列表的 display name 需要跟随（轻量重载） */
  private persistConnectionsNames(): void {
    const names = new Map(connections.list().map((item) => [item.id, item.name]))
    for (const task of this.tasks.values()) {
      task.view.connectionName = names.get(task.view.connId) ?? task.view.connectionName
    }
  }

  async pause(id: string): Promise<void> {
    const task = this.requireTask(id)
    if (task.view.status === 'running') {
      task.intent = 'pause'
      task.controller?.abort()
      return
    }
    if (task.view.status === 'queued') {
      this.setStatus(task, 'paused')
    }
  }

  async resume(id: string): Promise<void> {
    const task = this.requireTask(id)
    if (task.view.status === 'running' || task.view.status === 'done') return
    task.view.error = undefined
    this.setStatus(task, 'queued')
    this.pump()
  }

  async retry(id: string): Promise<void> {
    const task = this.requireTask(id)
    if (task.view.status === 'running' || task.view.status === 'done') return
    task.view.error = undefined
    this.setStatus(task, 'queued')
    this.pump()
  }

  /** 已完成但本地文件丢失：重置同一任务重新下载 */
  async redownload(id: string): Promise<void> {
    const task = this.requireTask(id)
    if (task.view.status === 'running') return
    await this.discardPart(task)
    task.view.received = 0
    task.view.error = undefined
    task.view.fileMissing = false
    this.persist(task.view, { received: 0, error: '' })
    this.setStatus(task, 'queued')
    this.pump()
  }

  async cancel(id: string): Promise<void> {
    const task = this.requireTask(id)
    if (task.view.status === 'running') {
      task.intent = 'cancel'
      task.controller?.abort()
      return
    }
    if (task.view.status === 'queued' || task.view.status === 'paused') {
      await this.discardPart(task)
      this.setStatus(task, 'cancelled')
    }
  }

  async remove(id: string): Promise<void> {
    const task = this.requireTask(id)
    if (task.view.status === 'running') {
      task.intent = 'remove'
      task.controller?.abort()
      return
    }
    await this.discardPart(task)
    deleteDownloadTask(database.connection, id)
    this.tasks.delete(id)
    this.emit()
  }

  async clearFinished(): Promise<{ removed: number }> {
    const ids = Array.from(this.tasks.values())
      .filter(
        (task) =>
          task.view.status === 'done' ||
          task.view.status === 'cancelled' ||
          task.view.status === 'failed'
      )
      .map((task) => task.view.id)
    for (const id of ids) this.tasks.delete(id)
    let removed = 0
    try {
      removed = deleteFinishedDownloadTasks(database.connection)
    } catch {
      removed = ids.length
    }
    this.emit()
    return { removed }
  }

  async reveal(id: string): Promise<void> {
    const task = this.requireTask(id)
    if (await exists(task.view.localPath)) {
      if (task.view.fileMissing) {
        task.view.fileMissing = false
        this.emit()
      }
      shell.showItemInFolder(task.view.localPath)
    } else {
      this.markMissing(task)
      throw new Error('本地文件不存在或已被移动')
    }
  }

  async open(id: string): Promise<DownloadTaskView> {
    const task = this.requireTask(id)
    if (task.view.status !== 'done') throw new Error('下载尚未完成')
    if (!(await exists(task.view.localPath))) {
      this.markMissing(task)
      throw new Error('本地文件不存在或已被移动')
    }
    if (task.view.fileMissing) {
      task.view.fileMissing = false
      this.emit()
    }
    const message = await shell.openPath(task.view.localPath)
    if (message) throw new Error(message)
    return task.view
  }

  private markMissing(task: RuntimeTask): void {
    if (task.view.fileMissing) return
    task.view.fileMissing = true
    this.emit()
  }

  private setStatus(task: RuntimeTask, status: DownloadStatus): void {
    task.view.status = status
    task.view.updatedAt = Date.now()
    this.persist(task.view, { status })
    this.emit()
  }

  private async discardPart(task: RuntimeTask): Promise<void> {
    await rm(partPathOf(task.view.localPath), { force: true }).catch(() => undefined)
  }

  private pump(): void {
    if (this.disposed || this.activeId) return
    const next = Array.from(this.tasks.values()).find((task) => task.view.status === 'queued')
    if (!next) return
    this.activeId = next.view.id
    void this.run(next)
  }

  private async run(task: RuntimeTask): Promise<void> {
    const controller = new AbortController()
    task.controller = controller
    task.intent = null
    task.view.status = 'running'
    task.view.error = undefined
    task.view.updatedAt = Date.now()
    this.persist(task.view, { status: 'running', error: '' })
    this.emit()

    const part = partPathOf(task.view.localPath)
    let received = 0
    try {
      const adapter = connections.factory.get(connections.requireEnabled(task.view.connId))
      const info = await adapter.stat(task.view.path)
      const total = info.size > 0 ? info.size : task.view.total
      await mkdir(dirname(part), { recursive: true })
      const existing = await stat(part)
        .then((value) => value.size)
        .catch(() => 0)
      received = total > 0 && existing > total ? 0 : existing
      if (received !== existing) await rm(part, { force: true }).catch(() => undefined)

      task.view.total = total
      task.view.received = received
      await pipeline(
        this.chunksOf(adapter, task, received, total, controller.signal, (bytes) => {
          received = bytes
        }),
        createWriteStream(part, { flags: received > 0 ? 'a' : 'w' })
      )

      if (controller.signal.aborted) throw new Error('aborted')

      let target = task.view.localPath
      if (await exists(target)) {
        const name = task.view.name
        let index = 2
        while (await exists(target)) {
          target = join(dirname(target), uniqueName(name, index))
          index += 1
          if (index > 999) break
        }
      }
      await rename(part, target)
      task.view.localPath = target
      task.view.status = 'done'
      task.view.fileMissing = false
      task.view.received = task.view.total > 0 ? task.view.total : received
      task.view.updatedAt = Date.now()
      this.persist(task.view, {
        status: 'done',
        received: task.view.received,
        total: task.view.total,
        localPath: target,
        error: ''
      })
      this.emit()
      notify({
        title: '下载完成',
        body: `${task.view.name} 已保存到下载目录`,
        page: 'settings',
        section: 'downloads'
      })
      logger.info('storage', `离线下载完成：${task.view.path} → ${target}`)
    } catch (error) {
      if (controller.signal.aborted) {
        const intent = task.intent
        task.intent = null
        if (intent === 'remove') {
          await this.discardPart(task)
          deleteDownloadTask(database.connection, task.view.id)
          this.tasks.delete(task.view.id)
        } else if (intent === 'cancel') {
          await this.discardPart(task)
          this.setStatus(task, 'cancelled')
        } else {
          // pause / dispose：保留分片，下次从这里续传
          this.setStatus(task, 'paused')
        }
      } else {
        const reason =
          describeFailure(error) || (error instanceof Error ? error.message : String(error))
        task.view.received = received
        task.view.error = reason
        this.setStatus(task, 'failed')
        notify({
          title: '下载失败',
          body: `${task.view.name}：${reason}`,
          page: 'settings',
          section: 'downloads'
        })
        logger.warn('storage', `离线下载失败 ${task.view.path}：${reason}`)
      }
    } finally {
      task.controller = null
      if (this.activeId === task.view.id) this.activeId = null
      this.persist(task.view, {
        status: task.view.status,
        received: task.view.received,
        total: task.view.total,
        ...(task.view.error !== undefined ? { error: task.view.error } : {})
      })
      this.emit()
      if (!this.disposed) {
        // 让出事件循环，避免同步递归把栈打爆
        setTimeout(() => this.pump(), 0).unref?.()
      }
    }
  }

  private async *chunksOf(
    adapter: ReturnType<typeof connections.factory.get>,
    task: RuntimeTask,
    start: number,
    total: number,
    signal: AbortSignal,
    onBytes: (bytes: number) => void
  ): AsyncGenerator<Uint8Array> {
    let received = start
    for await (const chunk of adapter.readRange(task.view.path, { start, signal })) {
      if (signal.aborted) throw new Error('aborted')
      const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk)
      received += bytes.byteLength
      onBytes(received)
      const now = Date.now()
      task.view.received = received
      task.view.total = total
      if (now - task.lastEmit >= PROGRESS_EMIT_MS) {
        task.lastEmit = now
        this.emit()
      }
      if (now - task.lastPersist >= 2000) {
        task.lastPersist = now
        this.persist(task.view, { received, total })
      }
      yield bytes
    }
  }

  /** 应用退出：保留分片并标记暂停，重启后可续传 */
  dispose(): void {
    this.disposed = true
    for (const task of this.tasks.values()) {
      if (task.view.status === 'running') {
        task.intent = 'dispose'
        task.controller?.abort()
      }
    }
    this.emit()
  }

  status(): DownloadStatus | null {
    return this.activeId ? (this.tasks.get(this.activeId)?.view.status ?? null) : null
  }

  /** 供测试/诊断：从数据库重新读取单条任务 */
  read(id: string): DownloadTaskView | null {
    return readDownloadTask(database.connection, id)
  }
}

export const downloads = new DownloadService()
