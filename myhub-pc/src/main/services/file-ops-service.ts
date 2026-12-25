import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir as mkdirLocal, readdir, rename as renameLocal, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { dialog, shell, type BrowserWindow } from 'electron'
import type { DeleteResult, FileOpReceipt, TrashEntry } from '@shared/types'
import { mediaTypeOf } from '@shared/constants'
import { database } from '../db/database'
import {
  deleteProgressPath,
  renameProgressPath,
  snapshotProgressPath,
  restoreProgressSnapshots
} from '../db/records/progress'
import { insertFavoriteIfAbsent, listFavorites } from '../db/records/favorites'
import { getDownloadsDir } from '../app/paths'
import { StorageError, describeFailure, storageErrorShape } from '../storage/errors'
import { fileNameOf, joinPath, normalizeVirtualPath, parentPath } from '../storage/path'
import type { StorageAdapter } from '../storage/types'
import { withTransientRetry } from '../utils/async'
import { collectBytes, streamOf } from '../utils/bytes'
import { logger } from '../utils/logger'
import { transfers, type TransferTracker } from '../utils/transfer'
import { broadcast } from '../ipc/events'
import { players } from '../player/player-service'
import { connections } from './connection-service'
import { directories } from './directory-service'
import { favorites } from './favorite-service'
import { trash } from './trash-service'
import {
  stashSnapshot,
  takeSnapshot,
  dropSnapshot,
  clearSnapshots,
  type DeletedSnapshot
} from './undo-journal'

const INVALID_NAME = /[/\\:*?"<>|\0]/

/** 删除前快照：收藏（含子路径）+ 阅读进度（含子路径），用于撤销按原 id 回插 */
function buildSnapshot(connId: string, path: string): DeletedSnapshot {
  try {
    const favoritesOfPath = listFavorites(database.connection).filter(
      (item) => item.filePath === path || item.filePath.startsWith(`${path}/`)
    )
    return {
      favorites: favoritesOfPath,
      progress: snapshotProgressPath(database.connection, connId, path)
    }
  } catch {
    // 数据库不可用时只做文件删除，不影响主流程
    return { favorites: [], progress: [] }
  }
}

/** 失败时补齐具体原因与重试建议（占用/网络），业务错误原样保留 */
function present(error: unknown): StorageError {
  const shape = storageErrorShape(error)
  return new StorageError(shape.code, describeFailure(error), {
    status: shape.status,
    cause: error
  })
}

export function validateEntryName(raw: string): string {
  const name = raw.trim()
  if (!name) throw new StorageError('InvalidPath', '名称不能为空')
  if (name === '.' || name === '..') throw new StorageError('InvalidPath', '名称不合法')
  if (INVALID_NAME.test(name)) {
    throw new StorageError('InvalidPath', '名称不能包含 / \\ : * ? " < > | 等字符')
  }
  if (name.length > 200) throw new StorageError('InvalidPath', '名称不能超过 200 个字符')
  return name
}

function adapterOf(connId: string): StorageAdapter {
  return connections.factory.get(connections.requireEnabled(connId))
}

async function exists(adapter: StorageAdapter, path: string): Promise<boolean> {
  try {
    await adapter.stat(path)
    return true
  } catch (error) {
    if (storageErrorShape(error).code === 'NotFound') return false
    throw error
  }
}

/** 重试后的幂等兜底：源已消失且目标存在，说明上一次操作其实已成功 */
async function alreadyMoved(
  adapter: StorageAdapter,
  source: string,
  target: string
): Promise<boolean> {
  let sourceGone = false
  try {
    await adapter.stat(source)
  } catch (error) {
    sourceGone = storageErrorShape(error).code === 'NotFound'
  }
  if (!sourceGone) return false
  try {
    await adapter.stat(target)
    return true
  } catch {
    return false
  }
}

async function uniqueRemoteDest(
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
  while (await exists(adapter, candidate)) {
    candidate = joinPath(dir, `${stem} (${index})${ext}`)
    index += 1
    if (index > 999) break
  }
  return candidate
}

async function uniqueLocalDest(dir: string, name: string): Promise<string> {
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let candidate = join(dir, name)
  let index = 2
  while (true) {
    try {
      await stat(candidate)
      candidate = join(dir, `${stem} (${index})${ext}`)
      index += 1
      if (index > 999) return candidate
    } catch {
      return candidate
    }
  }
}

async function* countedChunks(
  source: AsyncIterable<Uint8Array>,
  tracker: TransferTracker
): AsyncGenerator<Uint8Array> {
  for await (const chunk of source) {
    if (tracker.cancelled()) throw new StorageError('Cancelled', '操作已取消')
    const bytes = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk)
    tracker.advance(bytes.byteLength)
    yield bytes
  }
}

async function* localChunks(
  localPath: string,
  tracker: TransferTracker
): AsyncGenerator<Uint8Array> {
  const stream = createReadStream(localPath)
  try {
    for await (const chunk of stream) {
      if (tracker.cancelled()) throw new StorageError('Cancelled', '操作已取消')
      const bytes = chunk as Buffer
      tracker.advance(bytes.byteLength)
      yield bytes
    }
  } finally {
    stream.destroy()
  }
}

async function measureLocal(paths: string[]): Promise<{ bytes: number; files: number }> {
  let bytes = 0
  let files = 0
  const walk = async (target: string): Promise<void> => {
    const info = await stat(target)
    if (info.isDirectory()) {
      for (const name of await readdir(target)) await walk(join(target, name))
      return
    }
    bytes += info.size
    files += 1
  }
  for (const path of paths) await walk(path).catch(() => undefined)
  return { bytes, files }
}

async function copyAcross(
  src: StorageAdapter,
  srcPath: string,
  dest: StorageAdapter,
  destPath: string,
  tracker: TransferTracker
): Promise<number> {
  const info = await src.stat(srcPath)
  if (info.isDir) {
    await dest.mkdir(destPath)
    let count = 0
    for (const child of await src.list(srcPath)) {
      if (tracker.cancelled()) throw new StorageError('Cancelled', '操作已取消')
      count += await copyAcross(src, child.path, dest, joinPath(destPath, child.name), tracker)
    }
    return count
  }
  await dest.mkdir(parentPath(destPath))
  await dest.write(destPath, countedChunks(src.readRange(srcPath, {}), tracker), info.size)
  return 1
}

async function uploadRecursive(
  adapter: StorageAdapter,
  localPath: string,
  remoteDir: string,
  tracker: TransferTracker
): Promise<number> {
  if (tracker.cancelled()) throw new StorageError('Cancelled', '操作已取消')
  const info = await stat(localPath)
  if (info.isDirectory()) {
    const dest = await uniqueRemoteDest(adapter, remoteDir, basename(localPath), true)
    await adapter.mkdir(dest)
    let count = 0
    for (const name of await readdir(localPath)) {
      count += await uploadRecursive(adapter, join(localPath, name), dest, tracker)
    }
    return count
  }
  const dest = await uniqueRemoteDest(adapter, remoteDir, basename(localPath), false)
  await adapter.write(dest, localChunks(localPath, tracker), info.size)
  return 1
}

async function downloadFile(
  adapter: StorageAdapter,
  remotePath: string,
  localPath: string,
  tracker: TransferTracker
): Promise<void> {
  const temp = `${localPath}.myhub-tmp`
  try {
    await pipeline(
      countedChunks(adapter.readRange(remotePath, {}), tracker),
      createWriteStream(temp)
    )
    await renameLocal(temp, localPath)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

async function downloadRecursive(
  adapter: StorageAdapter,
  remotePath: string,
  localPath: string,
  tracker: TransferTracker
): Promise<string[]> {
  const info = await adapter.stat(remotePath)
  if (info.isDir) {
    const root = await uniqueLocalDest(parentPath(localPath), fileNameOf(localPath))
    await mkdirLocal(root, { recursive: true })
    const targets: string[] = []
    for (const child of await adapter.list(remotePath)) {
      if (tracker.cancelled()) throw new StorageError('Cancelled', '操作已取消')
      targets.push(
        ...(await downloadRecursive(adapter, child.path, join(root, child.name), tracker))
      )
    }
    return targets
  }
  await mkdirLocal(parentPath(localPath), { recursive: true })
  const target = await uniqueLocalDest(parentPath(localPath), fileNameOf(localPath))
  await downloadFile(adapter, remotePath, target, tracker)
  return [target]
}

/**
 * 文件操作（PC-103 ~ PC-105）：同源走适配器原语，跨源流式中转不落大临时文件。
 * 成功后刷新受影响目录并同步阅读记录。
 */
class FileOpsService {
  private refresh(connId: string, dir: string): void {
    void directories
      .list(connId, normalizeVirtualPath(dir), true)
      .catch((error) =>
        logger.warn(
          'storage',
          `操作后刷新目录失败 ${dir}：${error instanceof Error ? error.message : String(error)}`
        )
      )
  }

  async rename(connId: string, path: string, rawName: string): Promise<{ path: string }> {
    const adapter = adapterOf(connId)
    const source = normalizeVirtualPath(path)
    const name = validateEntryName(rawName)
    if (name === fileNameOf(source)) return { path: source }

    const info = await adapter.stat(source)
    const dir = parentPath(source)
    const target = joinPath(dir, name)
    if (await exists(adapter, target)) {
      throw new StorageError('InvalidPath', `「${name}」已存在`)
    }
    try {
      await withTransientRetry(() => adapter.move(source, target))
    } catch (error) {
      if (!(await alreadyMoved(adapter, source, target))) throw present(error)
    }
    renameProgressPath(database.connection, connId, source, target)
    favorites.renamePath(connId, source, target)
    players.remapPath(connId, source, target)
    broadcast('evt:progress-changed', { connId, path: target })
    this.refresh(connId, dir)
    if (info.isDir) this.refresh(connId, source)
    logger.info('storage', `重命名 ${source} → ${target}`)
    return { path: target }
  }

  async mkdir(connId: string, dir: string, rawName: string): Promise<{ path: string }> {
    const adapter = adapterOf(connId)
    const name = validateEntryName(rawName)
    const target = joinPath(dir, name)
    if (await exists(adapter, target)) {
      throw new StorageError('InvalidPath', `「${name}」已存在`)
    }
    try {
      await withTransientRetry(() => adapter.mkdir(target))
    } catch (error) {
      throw present(error)
    }
    this.refresh(connId, dir)
    return { path: target }
  }

  async move(
    connId: string,
    sources: string[],
    targetConnId: string,
    targetDir: string
  ): Promise<FileOpReceipt> {
    return this.transfer('move', connId, sources, targetConnId, targetDir)
  }

  async copy(
    connId: string,
    sources: string[],
    targetConnId: string,
    targetDir: string
  ): Promise<FileOpReceipt> {
    return this.transfer('copy', connId, sources, targetConnId, targetDir)
  }

  private async transfer(
    kind: 'move' | 'copy',
    connId: string,
    sources: string[],
    targetConnId: string,
    targetDir: string
  ): Promise<FileOpReceipt> {
    if (sources.length === 0) return { connId: targetConnId, dir: targetDir, count: 0 }
    const srcAdapter = adapterOf(connId)
    const destAdapter = adapterOf(targetConnId)
    const destDir = normalizeVirtualPath(targetDir)
    const sameSource = connId === targetConnId

    const tracker = transfers.begin(
      kind,
      `${kind === 'move' ? '移动' : '复制'} ${sources.length} 项`,
      sameSource ? 0 : sources.length
    )
    let count = 0
    let progressChanged = false
    const affectedSourceDirs = new Set<string>()

    try {
      for (const raw of sources) {
        if (tracker.cancelled()) throw new StorageError('Cancelled', '操作已取消')
        const source = normalizeVirtualPath(raw)
        affectedSourceDirs.add(parentPath(source))
        const info = await srcAdapter.stat(source)
        const name = fileNameOf(source)

        if (sameSource && parentPath(source) === destDir) continue
        const dest = await uniqueRemoteDest(destAdapter, destDir, name, info.isDir)

        if (sameSource) {
          if (kind === 'move') {
            // 移动前先释放播放占用（正在读取时部分 NAS 会对 MOVE 返回 403/423）
            await players.releaseIfTouches(connId, [source])
            try {
              await withTransientRetry(() => srcAdapter.move(source, dest))
            } catch (error) {
              if (!(await alreadyMoved(srcAdapter, source, dest))) throw error
            }
            // 移动与删除一致：清理源路径阅读记录（含目录子项），
            // 并关闭指向被移动文件的播放会话，避免关闭时的进度上报在新路径重新生成记录
            deleteProgressPath(database.connection, connId, source)
            favorites.renamePath(connId, source, dest)
            players.closeIfRemoved(connId, [source])
            progressChanged = true
          } else {
            await withTransientRetry(() => srcAdapter.copy(source, dest))
          }
          count += 1
        } else {
          await copyAcross(srcAdapter, source, destAdapter, dest, tracker)
          if (kind === 'move') {
            await players.releaseIfTouches(connId, [source])
            await withTransientRetry(() => srcAdapter.remove(source))
            deleteProgressPath(database.connection, connId, source)
            favorites.removePath(connId, source)
            players.closeIfRemoved(connId, [source])
            progressChanged = true
          }
          count += 1
        }
      }
      tracker.done()
    } catch (error) {
      const shape = storageErrorShape(error)
      if (shape.code === 'Cancelled') tracker.cancel()
      else tracker.fail(describeFailure(error))
      throw present(error)
    }

    for (const dir of affectedSourceDirs) this.refresh(connId, dir)
    this.refresh(targetConnId, destDir)
    if (progressChanged) broadcast('evt:progress-changed', { connId })
    logger.info(
      'storage',
      `${kind === 'move' ? '移动' : '复制'}完成 ${count} 项 → ${destDir}（跨源：${!sameSource}）`
    )
    return { connId: targetConnId, dir: destDir, count }
  }

  async remove(connId: string, paths: string[], permanent = false): Promise<DeleteResult> {
    const singleName = paths.length === 1 ? fileNameOf(normalizeVirtualPath(paths[0])) : ''
    const tracker = transfers.begin(
      'delete',
      paths.length === 1 && singleName ? singleName : `${paths.length} 项`,
      paths.length
    )
    // §14.25：删除前留快照（收藏 + 阅读进度，含原 id），撤销时按原 id 回插
    const snapshots = new Map<string, DeletedSnapshot>()
    if (!permanent) {
      for (const rawPath of paths) {
        const path = normalizeVirtualPath(rawPath)
        snapshots.set(path, buildSnapshot(connId, path))
      }
    }
    // 删除前释放播放占用：被删文件正在播放（含其所在目录下的文件）时先停会话，
    // 避免服务端因读句柄仍打开而拒绝 MOVE/DELETE（WebDAV 常表现为 403）
    await players.releaseIfTouches(connId, paths)
    const bump = (): void => tracker.advance(1)
    let result: DeleteResult
    try {
      result = permanent
        ? await trash.permanentRemove(connId, paths, bump)
        : await trash.remove(connId, paths, bump)
      tracker.done()
    } catch (error) {
      tracker.cancel()
      throw error
    }
    let progressRemoved = 0
    for (const item of result.trashed) {
      if (!permanent && item.id) {
        const snapshot = snapshots.get(item.originalPath)
        if (snapshot && (snapshot.favorites.length > 0 || snapshot.progress.length > 0)) {
          stashSnapshot(connId, item.id, snapshot)
        }
      }
      favorites.removePath(connId, item.originalPath)
      // 删除（含移入回收站）即同步阅读记录：重新出现的文件不会有旧进度
      progressRemoved += deleteProgressPath(database.connection, connId, item.originalPath)
    }
    if (result.trashed.length > 0) {
      players.closeIfRemoved(
        connId,
        result.trashed.map((item) => item.originalPath)
      )
    }
    if (progressRemoved > 0) broadcast('evt:progress-changed', { connId })
    const dirs = new Set(paths.map((path) => parentPath(normalizeVirtualPath(path))))
    for (const dir of dirs) this.refresh(connId, dir)
    if (result.trashed.length > 0) this.refresh(connId, '/')
    return result
  }

  async trashList(connId: string): Promise<TrashEntry[]> {
    return trash.list(connId)
  }

  async restoreTrash(
    connId: string,
    ids: string[]
  ): Promise<{ restored: number; failed: Array<{ id: string; message: string }> }> {
    const result = await trash.restore(connId, ids)
    // §14.25：文件落回原位（或重名序号路径）后，按原 id 回插收藏与阅读进度；
    // 冲突（同 id / 同路径已有新记录）直接丢弃，不覆盖现有数据。
    let progressRestored = 0
    let favoritesRestored = 0
    for (const item of result.items) {
      const snapshot = takeSnapshot(connId, item.id)
      if (!snapshot) continue
      const remap = (filePath: string): string =>
        filePath.startsWith(item.originalPath)
          ? `${item.restoredPath}${filePath.slice(item.originalPath.length)}`
          : filePath
      if (snapshot.favorites.length > 0) {
        for (const favorite of snapshot.favorites) {
          const nextPath = remap(favorite.filePath)
          if (
            insertFavoriteIfAbsent(database.connection, {
              ...favorite,
              filePath: nextPath,
              name: favorite.isDir ? fileNameOf(nextPath) : favorite.name
            })
          ) {
            favoritesRestored += 1
          }
        }
      }
      progressRestored += restoreProgressSnapshots(
        database.connection,
        snapshot.progress.map((row) => ({ ...row, filePath: remap(row.filePath) }))
      )
    }
    if (progressRestored > 0) broadcast('evt:progress-changed', { connId })
    if (favoritesRestored > 0) favorites.refresh()
    this.refresh(connId, '/')
    return result
  }

  async purgeTrash(connId: string, ids: string[]): Promise<{ count: number }> {
    const result = await trash.purge(connId, ids)
    for (const id of ids) dropSnapshot(connId, id.replace(/[/\\]/g, ''))
    this.refresh(connId, '/')
    return result
  }

  async emptyTrash(connId: string): Promise<{ count: number }> {
    const result = await trash.empty(connId)
    clearSnapshots(connId)
    this.refresh(connId, '/')
    return result
  }

  async autoCleanTrash(connId: string): Promise<{ count: number }> {
    const result = await trash.autoClean(connId)
    clearSnapshots(connId)
    if (result.count > 0) this.refresh(connId, '/')
    return result
  }

  async pickUpload(
    getWindow: () => BrowserWindow | null,
    connId: string,
    dir: string
  ): Promise<{ count: number } | null> {
    const window = getWindow()
    const options = {
      title: '选择要上传的文件',
      properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'>
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    return this.upload(connId, dir, result.filePaths)
  }

  async upload(connId: string, dir: string, localPaths: string[]): Promise<{ count: number }> {
    if (localPaths.length === 0) return { count: 0 }
    const adapter = adapterOf(connId)
    const targetDir = normalizeVirtualPath(dir)
    const measured = await measureLocal(localPaths)
    const tracker = transfers.begin(
      'upload',
      `上传 ${localPaths.length} 项（${measured.files} 个文件）`,
      measured.bytes
    )
    let count = 0
    try {
      await withTransientRetry(() => adapter.mkdir(targetDir))
      for (const localPath of localPaths) {
        if (tracker.cancelled()) throw new StorageError('Cancelled', '操作已取消')
        count += await uploadRecursive(adapter, localPath, targetDir, tracker)
      }
      tracker.done()
    } catch (error) {
      const shape = storageErrorShape(error)
      if (shape.code === 'Cancelled') tracker.cancel()
      else tracker.fail(describeFailure(error))
      throw present(error)
    }
    this.refresh(connId, targetDir)
    logger.info('storage', `上传完成 ${count} 个文件 → ${targetDir}`)
    return { count }
  }

  async download(
    getWindow: () => BrowserWindow | null,
    connId: string,
    paths: string[],
    saveAs = false
  ): Promise<{ targets: string[] }> {
    if (paths.length === 0) return { targets: [] }
    const adapter = adapterOf(connId)
    const window = getWindow()
    const downloadsDir = getDownloadsDir()

    let root = downloadsDir
    if (saveAs && paths.length === 1) {
      const info = await adapter.stat(paths[0])
      if (!info.isDir) {
        const options = { title: '另存为', defaultPath: join(downloadsDir, fileNameOf(paths[0])) }
        const result = window
          ? await dialog.showSaveDialog(window, options)
          : await dialog.showSaveDialog(options)
        if (result.canceled || !result.filePath) return { targets: [] }
        const tracker = transfers.begin('download', `下载 ${fileNameOf(paths[0])}`, info.size)
        try {
          await downloadFile(adapter, normalizeVirtualPath(paths[0]), result.filePath, tracker)
          tracker.done()
        } catch (error) {
          const shape = storageErrorShape(error)
          if (shape.code === 'Cancelled') tracker.cancel()
          else tracker.fail(describeFailure(error))
          throw present(error)
        }
        shell.showItemInFolder(result.filePath)
        return { targets: [result.filePath] }
      }
    }
    if (saveAs) {
      const options = {
        title: '选择下载位置',
        properties: ['openDirectory', 'createDirectory'] as Array<
          'openDirectory' | 'createDirectory'
        >
      }
      const result = window
        ? await dialog.showOpenDialog(window, options)
        : await dialog.showOpenDialog(options)
      if (result.canceled || !result.filePaths[0]) return { targets: [] }
      root = result.filePaths[0]
    }

    const tracker = transfers.begin('download', `下载 ${paths.length} 项`, 0)
    const targets: string[] = []
    try {
      for (const raw of paths) {
        if (tracker.cancelled()) throw new StorageError('Cancelled', '操作已取消')
        const source = normalizeVirtualPath(raw)
        targets.push(
          ...(await downloadRecursive(adapter, source, join(root, fileNameOf(source)), tracker))
        )
      }
      tracker.done()
    } catch (error) {
      const shape = storageErrorShape(error)
      if (shape.code === 'Cancelled') tracker.cancel()
      else tracker.fail(describeFailure(error))
      throw present(error)
    }
    if (targets[0]) shell.showItemInFolder(targets[0])
    logger.info('storage', `下载完成 ${targets.length} 项 → ${root}`)
    return { targets }
  }

  /** 从远端整块读取（文本 / 图片预览共用，带上限保护） */
  async readBytes(
    connId: string,
    path: string,
    limit: number,
    signal?: AbortSignal
  ): Promise<Buffer> {
    const adapter = adapterOf(connId)
    return collectBytes(adapter.readRange(normalizeVirtualPath(path), { signal }), limit)
  }

  async stat(connId: string, path: string): Promise<ReturnType<StorageAdapter['stat']>> {
    return adapterOf(connId).stat(normalizeVirtualPath(path))
  }

  /** 新建空文本以外的纯字节写入（文本保存复用） */
  async writeBytes(connId: string, path: string, bytes: Uint8Array): Promise<void> {
    const adapter = adapterOf(connId)
    await adapter.write(normalizeVirtualPath(path), streamOf(bytes), bytes.byteLength)
    this.refresh(connId, parentPath(normalizeVirtualPath(path)))
  }

  mediaTypeOfPath(path: string, isDir = false): ReturnType<typeof mediaTypeOf> {
    return mediaTypeOf(fileNameOf(path), isDir)
  }
}

export const fileOps = new FileOpsService()
