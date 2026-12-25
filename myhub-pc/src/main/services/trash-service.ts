import { randomBytes } from 'node:crypto'
import type { DeleteFailureKind, DeleteResult, MediaType, TrashEntry } from '@shared/types'
import { TRASH_DIR_NAME, TRASH_META_SUFFIX } from '@shared/constants'
import { storageErrorShape, describeFailure } from '../storage/errors'
import { joinPath, fileNameOf, normalizeVirtualPath, parentPath } from '../storage/path'
import type { StorageAdapter } from '../storage/types'
import { withTransientRetry } from '../utils/async'
import { connections } from './connection-service'
import { settings } from '../settings/store'
import { collectBytes, streamOf } from '../utils/bytes'
import { logger } from '../utils/logger'

const TRASH_DIR = `/${TRASH_DIR_NAME}`

interface TrashMeta {
  originalPath: string
  deletedAt: number
  isDir: boolean
  mediaType: MediaType
  size: number
}

function adapterOf(connId: string): StorageAdapter {
  return connections.factory.get(connections.requireEnabled(connId))
}

async function statOrNull(adapter: StorageAdapter, path: string): Promise<boolean> {
  try {
    await adapter.stat(path)
    return true
  } catch {
    return false
  }
}

/** 重试后的幂等兜底：操作其实已生效但响应丢失时，不应误报失败 */
async function alreadyMoved(
  adapter: StorageAdapter,
  source: string,
  target: string
): Promise<boolean> {
  return !(await statOrNull(adapter, source)) && (await statOrNull(adapter, target))
}

/**
 * 删除类操作的占用重试窗口：刚播放完/其他客户端仍持有句柄时，服务端释放常需数秒，
 * 因此退避拉到 0.5s / 1s / 2s / 3s（总等待约 6.5s），避免刚等一小会儿就误判为「回收站不可用」。
 */
const DELETE_RETRY_DELAYS: readonly number[] = [500, 1000, 2000, 3000]

/**
 * 删除可重试错误：占用（Busy）/ 网络（Offline）/ 409 冲突 / 429 限流 / 5xx（501 不支持除外）/ 响应异常；
 * allowForbidden 时 403 也重试——部分 NAS 在文件仍被读取时会以 403 拒绝 MOVE/DELETE，句柄释放后即可成功。
 */
function isRetryableDeleteError(error: unknown, allowForbidden: boolean): boolean {
  const shape = storageErrorShape(error)
  if (shape.code === 'Busy' || shape.code === 'Offline' || shape.code === 'InvalidResponse') {
    return true
  }
  if (allowForbidden && shape.code === 'AuthFailed' && shape.status === 403) return true
  if (shape.code === 'Http' && typeof shape.status === 'number') {
    const status = shape.status
    if (status === 409 || status === 423 || status === 429 || status === 408) return true
    return status >= 500 && status !== 501
  }
  return false
}

async function withDeleteRetry<T>(
  run: () => Promise<T>,
  allowForbidden = true
): Promise<T> {
  let attempt = 0
  for (;;) {
    try {
      return await run()
    } catch (error) {
      const waitMs = DELETE_RETRY_DELAYS[attempt]
      if (waitMs === undefined || !isRetryableDeleteError(error, allowForbidden)) throw error
      attempt += 1
      await new Promise((resolve) => setTimeout(resolve, waitMs))
    }
  }
}

/**
 * 失败分类：只有「回收站能力缺失/被拒」才适合向用户提供彻底删除；
 * 占用/网络类瞬时错误稍后重试仍可正常移入回收站。
 */
function classifyDeleteFailure(error: unknown, context: 'trash-dir' | 'item'): DeleteFailureKind {
  const shape = storageErrorShape(error)
  if (shape.code === 'Busy' || shape.code === 'Offline' || shape.code === 'InvalidResponse') {
    return 'busy'
  }
  if (shape.code === 'Http') {
    const status = shape.status
    if (status === 409 || status === 423 || status === 429 || status === 408) return 'busy'
    if (typeof status === 'number' && status >= 500 && status !== 501 && status !== 507) return 'busy'
    if (status === 405 || status === 501 || status === 507) return 'trash-unavailable'
    if (context === 'trash-dir' && status === 403) return 'trash-unavailable'
    return 'permanent'
  }
  if (shape.code === 'AuthFailed') return context === 'trash-dir' ? 'trash-unavailable' : 'permanent'
  if (context === 'trash-dir' && shape.code === 'Underlying') return 'trash-unavailable'
  return 'permanent'
}

async function writeMeta(
  adapter: StorageAdapter,
  metaPath: string,
  meta: TrashMeta
): Promise<void> {
  const json = JSON.stringify(meta)
  await adapter.write(metaPath, streamOf(json), Buffer.byteLength(json))
}

async function readMeta(adapter: StorageAdapter, metaPath: string): Promise<TrashMeta | null> {
  try {
    const bytes = await collectBytes(adapter.readRange(metaPath, {}), 256 * 1024)
    const parsed = JSON.parse(bytes.toString('utf8')) as Partial<TrashMeta>
    if (!parsed || typeof parsed.originalPath !== 'string') return null
    return {
      originalPath: normalizeVirtualPath(parsed.originalPath),
      deletedAt: Number(parsed.deletedAt) || 0,
      isDir: parsed.isDir === true,
      mediaType: (parsed.mediaType as MediaType) ?? 'other',
      size: Number(parsed.size) || 0
    }
  } catch {
    return null
  }
}

/** 目标重名时追加序号（还原 / 跨源中转共用） */
async function uniqueDest(
  adapter: StorageAdapter,
  dir: string,
  name: string,
  isDir: boolean
): Promise<string> {
  const dot = name.lastIndexOf('.')
  const stem = !isDir && dot > 0 ? name.slice(0, dot) : name
  const ext = !isDir && dot > 0 ? name.slice(dot) : ''
  let candidate = joinPath(dir, name)
  let index = 2
  while (await statOrNull(adapter, candidate)) {
    candidate = joinPath(dir, `${stem} (${index})${ext}`)
    index += 1
    if (index > 999) break
  }
  return candidate
}

function displayNameOf(storedName: string): string {
  const sep = storedName.indexOf('__')
  return sep >= 0 ? storedName.slice(sep + 2) : storedName
}

/**
 * 回收站（PC-106）：挂载点根目录 `.trash` + `<name>.meta.json` 元数据。
 * 移动失败时不吞错，返回具体原因交由渲染层决定是否降级为彻底删除。
 */
class TrashService {
  async remove(
    connId: string,
    paths: string[],
    onProgress?: (completed: number) => void
  ): Promise<DeleteResult> {
    const adapter = adapterOf(connId)
    const result: DeleteResult = { trashed: [], failed: [] }
    let completed = 0

    try {
      await withDeleteRetry(() => adapter.mkdir(TRASH_DIR), false)
    } catch (error) {
      const shape = storageErrorShape(error)
      const message = describeFailure(error)
      const kind = classifyDeleteFailure(error, 'trash-dir')
      for (const path of paths) {
        result.failed.push({ path, message, code: shape.code, kind })
      }
      logger.warn('storage', `回收站不可用（${kind}）：${shape.message}`)
      return result
    }

    for (const rawPath of paths) {
      const path = normalizeVirtualPath(rawPath)
      const name = fileNameOf(path)
      try {
        const stat = await adapter.stat(path)
        const id = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}__${name}`
        const storedPath = joinPath(TRASH_DIR, id)
        try {
          await withDeleteRetry(() => adapter.move(path, storedPath))
        } catch (error) {
          if (!(await alreadyMoved(adapter, path, storedPath))) throw error
        }
        const meta: TrashMeta = {
          originalPath: path,
          deletedAt: Date.now(),
          isDir: stat.isDir,
          mediaType: stat.mediaType,
          size: stat.size
        }
        try {
          await writeMeta(adapter, `${storedPath}${TRASH_META_SUFFIX}`, meta)
        } catch (metaError) {
          // 元数据写入失败：回滚文件位置，避免出现无法还原的孤儿项
          await withDeleteRetry(() => adapter.move(storedPath, path)).catch(() => undefined)
          throw metaError
        }
        result.trashed.push({ id, name, originalPath: path })
      } catch (error) {
        const shape = storageErrorShape(error)
        result.failed.push({
          path,
          message: describeFailure(error),
          code: shape.code,
          kind: classifyDeleteFailure(error, 'item')
        })
      }
      completed += 1
      onProgress?.(completed)
    }

    if (result.trashed.length > 0) {
      logger.info('storage', `已移入回收站 ${result.trashed.length} 项（${connId}）`)
    }
    return result
  }

  async permanentRemove(
    connId: string,
    paths: string[],
    onProgress?: (completed: number) => void
  ): Promise<DeleteResult> {
    const adapter = adapterOf(connId)
    const result: DeleteResult = { trashed: [], failed: [] }
    let completed = 0
    for (const rawPath of paths) {
      const path = normalizeVirtualPath(rawPath)
      try {
        try {
          await withDeleteRetry(() => adapter.remove(path))
        } catch (error) {
          // 已不存在说明上一次删除实际成功
          if (await statOrNull(adapter, path)) throw error
        }
        result.trashed.push({ id: '', name: fileNameOf(path), originalPath: path })
      } catch (error) {
        const shape = storageErrorShape(error)
        result.failed.push({
          path,
          message: describeFailure(error),
          code: shape.code,
          kind: classifyDeleteFailure(error, 'item')
        })
      }
      completed += 1
      onProgress?.(completed)
    }
    return result
  }

  async list(connId: string): Promise<TrashEntry[]> {
    const adapter = adapterOf(connId)
    let entries: Awaited<ReturnType<StorageAdapter['list']>>
    try {
      entries = await adapter.list(TRASH_DIR)
    } catch (error) {
      const shape = storageErrorShape(error)
      if (shape.code === 'NotFound') return []
      throw error
    }

    const items = entries.filter((entry) => !entry.name.endsWith(TRASH_META_SUFFIX))
    const result: TrashEntry[] = []
    for (const item of items) {
      const meta = await readMeta(adapter, joinPath(TRASH_DIR, `${item.name}${TRASH_META_SUFFIX}`))
      result.push({
        id: item.name,
        connectionID: connId,
        name: meta ? fileNameOf(meta.originalPath) : displayNameOf(item.name),
        originalPath: meta?.originalPath ?? '',
        isDir: meta?.isDir ?? item.isDir,
        mediaType: meta?.mediaType ?? item.mediaType,
        size: meta?.size ?? item.size,
        deletedAt: meta?.deletedAt ?? item.modTime,
        broken: meta === null
      })
    }
    result.sort((a, b) => b.deletedAt - a.deletedAt)
    return result
  }

  async restore(
    connId: string,
    ids: string[]
  ): Promise<{
    restored: number
    failed: Array<{ id: string; message: string }>
    /** 还原落点：撤销日志据此回插收藏/进度（§14.25） */
    items: Array<{ id: string; originalPath: string; restoredPath: string; isDir: boolean }>
  }> {
    const adapter = adapterOf(connId)
    let restored = 0
    const failed: Array<{ id: string; message: string }> = []
    const items: Array<{ id: string; originalPath: string; restoredPath: string; isDir: boolean }> =
      []

    for (const rawId of ids) {
      const id = rawId.replace(/[/\\]/g, '')
      const storedPath = joinPath(TRASH_DIR, id)
      const metaPath = `${storedPath}${TRASH_META_SUFFIX}`
      try {
        const meta = await readMeta(adapter, metaPath)
        if (!meta) throw new Error('回收站元数据缺失，无法还原')
        const dest = await uniqueDest(
          adapter,
          parentPath(meta.originalPath),
          fileNameOf(meta.originalPath),
          meta.isDir
        )
        await adapter.mkdir(parentPath(dest))
        try {
          await withTransientRetry(() => adapter.move(storedPath, dest))
        } catch (error) {
          if (!(await alreadyMoved(adapter, storedPath, dest))) throw error
        }
        await adapter.remove(metaPath).catch(() => undefined)
        items.push({
          id,
          originalPath: meta.originalPath,
          restoredPath: dest,
          isDir: meta.isDir
        })
        restored += 1
      } catch (error) {
        failed.push({ id, message: describeFailure(error) })
      }
    }
    if (restored > 0) logger.info('storage', `从回收站还原 ${restored} 项（${connId}）`)
    return { restored, failed, items }
  }

  async purge(connId: string, ids: string[]): Promise<{ count: number }> {
    const adapter = adapterOf(connId)
    let count = 0
    for (const rawId of ids) {
      const id = rawId.replace(/[/\\]/g, '')
      const storedPath = joinPath(TRASH_DIR, id)
      await withTransientRetry(() => adapter.remove(storedPath)).catch(() => undefined)
      await withTransientRetry(() => adapter.remove(`${storedPath}${TRASH_META_SUFFIX}`)).catch(
        () => undefined
      )
      count += 1
    }
    if (count > 0) logger.info('storage', `彻底删除回收站 ${count} 项（${connId}）`)
    return { count }
  }

  async empty(connId: string): Promise<{ count: number }> {
    const entries = await this.list(connId)
    if (entries.length === 0) return { count: 0 }
    return this.purge(
      connId,
      entries.map((entry) => entry.id)
    )
  }

  /** 进入回收站页时静默清理过期项（保留天数取设置，默认 30 天） */
  async autoClean(connId: string): Promise<{ count: number }> {
    const days = Math.max(1, Number(settings.get('trash.retentionDays')) || 30)
    const threshold = Date.now() - days * 24 * 60 * 60 * 1000
    const entries = await this.list(connId)
    const stale = entries.filter((entry) => !entry.broken && entry.deletedAt < threshold)
    if (stale.length === 0) return { count: 0 }
    return this.purge(
      connId,
      stale.map((entry) => entry.id)
    )
  }
}

export const trash = new TrashService()
