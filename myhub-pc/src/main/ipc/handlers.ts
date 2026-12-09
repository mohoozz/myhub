import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { app, dialog, shell, type BrowserWindow } from 'electron'
import type {
  ConnectionDraft,
  ConnectionConfig,
  ConnectionType,
  MediaType,
  TextEncoding
} from '@shared/types'
import type { PlayerProgress, PlayerReport } from '@shared/player'
import type { NovelProgressReport } from '@shared/novel'
import type { ComicProgressReport } from '@shared/comic'
import { SUPPORTED_CONNECTION_TYPES } from '@shared/constants'
import { isSettingsKey } from '@shared/settings'
import { logger } from '../utils/logger'
import { settings } from '../settings/store'
import { getAppPaths } from '../app/paths'
import { connections } from '../services/connection-service'
import { directories } from '../services/directory-service'
import { cache } from '../services/cache-service'
import { fileOps } from '../services/file-ops-service'
import { textFiles } from '../services/text-service'
import { novels } from '../novel/novel-service'
import { comics } from '../comic/comic-service'
import { images } from '../services/image-service'
import { covers } from '../services/cover-service'
import { favorites } from '../services/favorite-service'
import { transfers } from '../utils/transfer'
import { broadcast } from './events'
import { players } from '../player/player-service'
import { enterFloatMode, exitFloatMode } from '../window/main-window'
import { setOverlayInteractive } from '../window/player-overlay'

interface ExportSnapshot {
  app: 'MyHub'
  version: 1
  exportedAt: number
  settings: Record<string, unknown>
  connections: Array<{
    name: string
    type: ConnectionType
    mountPoint: string
    enabled: boolean
    config: ConnectionConfig
  }>
}

export function buildExportSnapshot(): ExportSnapshot {
  return {
    app: 'MyHub',
    version: 1,
    exportedAt: Date.now(),
    settings: settings.exportSnapshot(),
    connections: connections.list().map((connection) => ({
      name: connection.name,
      type: connection.type,
      mountPoint: connection.mountPoint,
      enabled: connection.enabled,
      config: connection.config
    }))
  }
}

/** 按挂载点（即连接源名称）upsert 连接源（密码不导出、不覆盖已有凭据） */
export function importSnapshot(raw: unknown): { added: number; updated: number; skipped: number } {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('配置文件格式不正确')
  }
  const snapshot = raw as Partial<ExportSnapshot>
  if (snapshot.app !== 'MyHub') {
    throw new Error('不是 MyHub 配置文件')
  }

  let added = 0
  let updated = 0
  let skipped = 0

  if (snapshot.settings && typeof snapshot.settings === 'object') {
    const result = settings.importSnapshot(snapshot.settings as Record<string, unknown>)
    added += result.added
    updated += result.updated
    skipped += result.skipped
  }

  const existing = connections.list()
  for (const item of snapshot.connections ?? []) {
    if (!item || !SUPPORTED_CONNECTION_TYPES.includes(item.type) || !item.mountPoint) {
      skipped += 1
      continue
    }
    const match = existing.find(
      (connection) => connection.mountPoint.toLowerCase() === String(item.mountPoint).toLowerCase()
    )
    const draft: ConnectionDraft = {
      ...(match ? { id: match.id } : {}),
      name: String(item.name || item.mountPoint),
      type: item.type,
      mountPoint: String(item.mountPoint),
      enabled: item.enabled !== false,
      config: item.config as ConnectionConfig
    }
    try {
      connections.save(draft)
      if (match) updated += 1
      else added += 1
    } catch (error) {
      skipped += 1
      logger.warn(
        'storage',
        `导入连接源失败 ${draft.name}：${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  return { added, updated, skipped }
}

function timestamp(): string {
  return new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
}

export function createHandlers(getWindow: () => BrowserWindow | null) {
  const paths = getAppPaths()

  const requireString = (value: unknown, field: string): string => {
    if (typeof value !== 'string' || !value) throw new Error(`参数缺失：${field}`)
    return value
  }

  return {
    'app:getInfo': () => ({
      version: app.getVersion(),
      electron: process.versions.electron ?? '',
      node: process.versions.node ?? '',
      chrome: process.versions.chrome ?? '',
      platform: process.platform,
      arch: process.arch,
      dataDir: paths.dataDir,
      cacheDir: paths.cacheDir,
      logsDir: paths.logsDir,
      downloadsDir: paths.downloadsDir
    }),

    'app:closeWindow': () => {
      getWindow()?.close()
    },

    'app:pickDirectory': async () => {
      const window = getWindow()
      const result = window
        ? await dialog.showOpenDialog(window, {
            title: '选择本地目录',
            properties: ['openDirectory', 'createDirectory']
          })
        : await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] })
      return result.canceled ? null : (result.filePaths[0] ?? null)
    },

    'app:revealPath': async ({ path }: { path: string }) => {
      const target = requireString(path, 'path')
      if (!existsSync(target)) {
        throw new Error('路径不存在或已被移动')
      }
      shell.showItemInFolder(target)
    },

    'app:openLogsDir': async () => {
      const message = await shell.openPath(paths.logsDir)
      if (message) throw new Error(message)
    },

    'app:openDataDir': async () => {
      const message = await shell.openPath(paths.dataDir)
      if (message) throw new Error(message)
    },

    'app:cacheUsage': () => cache.usage(),

    'app:clearCache': ({ partition }: { partition: 'dirListings' | 'thumbnails' | 'all' }) => {
      if (partition !== 'dirListings' && partition !== 'thumbnails' && partition !== 'all') {
        throw new Error('未知缓存分区')
      }
      return cache.clear(partition)
    },

    'app:setThemePreference': ({ mode }: { mode: 'system' | 'light' | 'dark' }) => {
      if (mode !== 'system' && mode !== 'light' && mode !== 'dark') {
        throw new Error('未知主题模式')
      }
      settings.set('app.themeMode', mode)
    },

    'app:exportConfig': async () => {
      const window = getWindow()
      const options = {
        title: '导出配置',
        defaultPath: `myhub-config-${timestamp()}.json`,
        filters: [{ name: 'JSON', extensions: ['json'] }]
      }
      const result = window
        ? await dialog.showSaveDialog(window, options)
        : await dialog.showSaveDialog(options)
      if (result.canceled || !result.filePath) return { path: null }
      const snapshot = buildExportSnapshot()
      writeFileSync(result.filePath, JSON.stringify(snapshot, null, 2), 'utf8')
      logger.info('settings', `配置已导出：${result.filePath}`)
      return { path: result.filePath }
    },

    'app:importConfig': async () => {
      const window = getWindow()
      const options = {
        title: '导入配置',
        properties: ['openFile' as const],
        filters: [{ name: 'JSON', extensions: ['json'] }]
      }
      const result = window
        ? await dialog.showOpenDialog(window, options)
        : await dialog.showOpenDialog(options)
      const file = result.filePaths[0]
      if (result.canceled || !file) return null
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
      const counts = importSnapshot(raw)
      logger.info(
        'settings',
        `配置导入完成：新增 ${counts.added} / 更新 ${counts.updated} / 跳过 ${counts.skipped}`
      )
      return counts
    },

    'logs:tail': ({ limit }: { limit?: number } = {}) => {
      const safeLimit = Math.min(Math.max(Number(limit) || 400, 1), 5000)
      return logger.tail(safeLimit)
    },

    'logs:clear': () => {
      logger.clear()
      logger.info('app', '日志已清空')
    },

    'logs:report': (report: {
      level: 'info' | 'warn' | 'error'
      message: string
      stack?: string
      source?: string
    }) => {
      const level = report.level === 'info' || report.level === 'warn' ? report.level : 'error'
      const source = report.source ? `[renderer:${report.source}]` : '[renderer]'
      const detail = report.stack ? `${report.message}\n${report.stack}` : report.message
      logger.write(level, 'app', `${source} ${detail}`)
    },

    'logs:export': async () => {
      const window = getWindow()
      const tail = logger.tail(1)
      const options = {
        title: '导出日志',
        defaultPath: `myhub-log-${timestamp()}.log`,
        filters: [{ name: '日志', extensions: ['log', 'txt'] }]
      }
      const result = window
        ? await dialog.showSaveDialog(window, options)
        : await dialog.showSaveDialog(options)
      if (result.canceled || !result.filePath) return { path: null }
      if (!tail.path || !existsSync(tail.path)) return { path: null }
      copyFileSync(tail.path, result.filePath)
      return { path: result.filePath }
    },

    'settings:getAll': () => settings.getAll(),

    'settings:set': ({ key, value }: { key: string; value: unknown }) => {
      if (!isSettingsKey(key)) throw new Error(`未知偏好键：${key}`)
      settings.set(key, value)
    },

    'connections:list': () => connections.list(),

    'connections:save': (draft: ConnectionDraft) => connections.save(draft),

    'connections:delete': ({ id }: { id: string }) => {
      connections.remove(requireString(id, 'id'))
    },

    'connections:setEnabled': ({ id, enabled }: { id: string; enabled: boolean }) =>
      connections.setEnabled(requireString(id, 'id'), enabled === true),

    'connections:test': ({ id }: { id: string }) => connections.test(requireString(id, 'id')),

    'files:list': ({ connId, dir, refresh }: { connId: string; dir: string; refresh?: boolean }) =>
      directories.list(
        requireString(connId, 'connId'),
        requireString(dir, 'dir'),
        refresh === true
      ),

    'files:stat': ({ connId, path }: { connId: string; path: string }) =>
      directories.stat(requireString(connId, 'connId'), requireString(path, 'path')),

    'files:progress': ({ connId, dir }: { connId: string; dir: string }) =>
      directories.progress(requireString(connId, 'connId'), requireString(dir, 'dir')),

    'files:sortPreference': ({ connId, dir }: { connId: string; dir: string }) =>
      directories.sortPreference(requireString(connId, 'connId'), requireString(dir, 'dir')),

    'files:rememberSort': ({
      connId,
      dir,
      preference
    }: {
      connId: string
      dir: string
      preference: { key: 'name' | 'size' | 'modTime'; ascending: boolean }
    }) => {
      directories.rememberSort(
        requireString(connId, 'connId'),
        requireString(dir, 'dir'),
        preference
      )
    },

    'files:rename': ({ connId, path, name }: { connId: string; path: string; name: string }) =>
      fileOps.rename(
        requireString(connId, 'connId'),
        requireString(path, 'path'),
        requireString(name, 'name')
      ),

    'files:mkdir': ({ connId, dir, name }: { connId: string; dir: string; name: string }) =>
      fileOps.mkdir(
        requireString(connId, 'connId'),
        requireString(dir, 'dir'),
        requireString(name, 'name')
      ),

    'files:move': ({
      connId,
      sources,
      targetConnId,
      targetDir
    }: {
      connId: string
      sources: string[]
      targetConnId: string
      targetDir: string
    }) =>
      fileOps.move(
        requireString(connId, 'connId'),
        requireStringArray(sources, 'sources'),
        requireString(targetConnId, 'targetConnId'),
        requireString(targetDir, 'targetDir')
      ),

    'files:copy': ({
      connId,
      sources,
      targetConnId,
      targetDir
    }: {
      connId: string
      sources: string[]
      targetConnId: string
      targetDir: string
    }) =>
      fileOps.copy(
        requireString(connId, 'connId'),
        requireStringArray(sources, 'sources'),
        requireString(targetConnId, 'targetConnId'),
        requireString(targetDir, 'targetDir')
      ),

    'files:delete': ({
      connId,
      paths,
      permanent
    }: {
      connId: string
      paths: string[]
      permanent?: boolean
    }) =>
      fileOps.remove(
        requireString(connId, 'connId'),
        requireStringArray(paths, 'paths'),
        permanent === true
      ),

    'files:trashList': ({ connId }: { connId: string }) =>
      fileOps.trashList(requireString(connId, 'connId')),

    'files:restoreTrash': ({ connId, ids }: { connId: string; ids: string[] }) =>
      fileOps.restoreTrash(requireString(connId, 'connId'), requireStringArray(ids, 'ids')),

    'files:purgeTrash': ({ connId, ids }: { connId: string; ids: string[] }) =>
      fileOps.purgeTrash(requireString(connId, 'connId'), requireStringArray(ids, 'ids')),

    'files:emptyTrash': ({ connId }: { connId: string }) =>
      fileOps.emptyTrash(requireString(connId, 'connId')),

    'files:autoCleanTrash': ({ connId }: { connId: string }) =>
      fileOps.autoCleanTrash(requireString(connId, 'connId')),

    'files:pickUpload': ({ connId, dir }: { connId: string; dir: string }) =>
      fileOps.pickUpload(getWindow, requireString(connId, 'connId'), requireString(dir, 'dir')),

    'files:upload': ({
      connId,
      dir,
      localPaths
    }: {
      connId: string
      dir: string
      localPaths: string[]
    }) =>
      fileOps.upload(
        requireString(connId, 'connId'),
        requireString(dir, 'dir'),
        requireStringArray(localPaths, 'localPaths')
      ),

    'files:download': ({
      connId,
      paths,
      saveAs
    }: {
      connId: string
      paths: string[]
      saveAs?: boolean
    }) =>
      fileOps.download(
        getWindow,
        requireString(connId, 'connId'),
        requireStringArray(paths, 'paths'),
        saveAs === true
      ),

    'files:cancelTransfer': ({ id }: { id: string }) => {
      transfers.cancel(requireString(id, 'id'))
    },

    'files:cover': ({
      connId,
      path,
      size,
      modTime
    }: {
      connId: string
      path: string
      size?: number
      modTime?: number
    }) =>
      covers.ensure(
        requireString(connId, 'connId'),
        requireString(path, 'path'),
        Number(size) || 0,
        Number(modTime) || 0
      ),

    'files:textChunk': ({
      connId,
      path,
      offset,
      length
    }: {
      connId: string
      path: string
      offset: number
      length?: number
    }) =>
      textFiles.chunk(
        requireString(connId, 'connId'),
        requireString(path, 'path'),
        Number(offset) || 0,
        length === undefined ? undefined : Number(length)
      ),

    'files:textSave': ({
      connId,
      path,
      content,
      encoding
    }: {
      connId: string
      path: string
      content: string
      encoding: TextEncoding
    }) =>
      textFiles.save(
        requireString(connId, 'connId'),
        requireString(path, 'path'),
        String(content ?? ''),
        encoding ?? 'utf-8'
      ),

    'files:readImage': ({
      requestId,
      connId,
      path
    }: {
      requestId: string
      connId: string
      path: string
    }) =>
      images.read(
        requireString(requestId, 'requestId'),
        requireString(connId, 'connId'),
        requireString(path, 'path')
      ),

    'files:cancelImage': ({ requestId }: { requestId: string }) => {
      images.cancel(requireString(requestId, 'requestId'))
    },

    'files:copyImage': ({ dataUrl }: { dataUrl: string }) => {
      images.copy(requireString(dataUrl, 'dataUrl'))
    },

    'files:saveImage': ({ dataUrl, defaultName }: { dataUrl: string; defaultName: string }) =>
      images.saveAs(
        getWindow,
        requireString(dataUrl, 'dataUrl'),
        typeof defaultName === 'string' ? defaultName : 'image.png'
      ),

    'novel:open': ({ connId, path }: { connId: string; path: string }) =>
      novels.open(requireString(connId, 'connId'), requireString(path, 'path')),

    'novel:rebuild': ({ connId, path }: { connId: string; path: string }) =>
      novels.open(requireString(connId, 'connId'), requireString(path, 'path'), true),

    'novel:chapter': ({ connId, path, index }: { connId: string; path: string; index: number }) =>
      novels.chapter(
        requireString(connId, 'connId'),
        requireString(path, 'path'),
        Number(index) || 0
      ),

    'novel:image': ({ connId, path, src }: { connId: string; path: string; src: string }) =>
      novels.image(
        requireString(connId, 'connId'),
        requireString(path, 'path'),
        requireString(src, 'src')
      ),

    'novel:progress': (report: NovelProgressReport) => novels.report(report),

    'comic:open': ({ connId, path }: { connId: string; path: string }) =>
      comics.open(requireString(connId, 'connId'), requireString(path, 'path')),

    'comic:page': ({ connId, path, index }: { connId: string; path: string; index: number }) =>
      comics.page(requireString(connId, 'connId'), requireString(path, 'path'), Number(index) || 0),

    'comic:thumb': ({ connId, path, index }: { connId: string; path: string; index: number }) =>
      comics.thumb(
        requireString(connId, 'connId'),
        requireString(path, 'path'),
        Number(index) || 0
      ),

    'comic:progress': (report: ComicProgressReport) => comics.report(report),

    'comic:next': ({ connId, path }: { connId: string; path: string }) =>
      comics.next(requireString(connId, 'connId'), requireString(path, 'path')),

    'comic:close': ({ connId, path }: { connId: string; path: string }) => {
      comics.close(requireString(connId, 'connId'), requireString(path, 'path'))
    },

    'player:open': (request: {
      connId: string
      path: string
      startAt?: number
      audioTrack?: number
      audioOnly?: boolean
      forceTier?: 'A' | 'B' | 'C'
    }) =>
      players.open({
        connId: requireString(request?.connId, 'connId'),
        path: requireString(request?.path, 'path'),
        ...(request?.startAt === undefined ? {} : { startAt: Number(request.startAt) || 0 }),
        ...(request?.audioTrack === undefined
          ? {}
          : { audioTrack: Number(request.audioTrack) || 0 }),
        audioOnly: request?.audioOnly === true,
        ...(request?.forceTier ? { forceTier: request.forceTier } : {})
      }),

    'player:close': () => players.close(),

    'player:seek': ({ time }: { time: number }) => players.seek(Number(time) || 0),

    'player:report': (report: PlayerReport) => {
      players.report(report)
    },

    'player:progress': (progress: PlayerProgress) => {
      players.saveProgress(progress)
    },

    'player:setVolume': ({ volume }: { volume: number }) => {
      players.setVolume(Number(volume))
    },

    'player:setSpeed': ({ rate }: { rate: number }) => {
      players.setSpeed(Number(rate))
    },

    'player:setPaused': ({ paused }: { paused: boolean }) => {
      players.setPaused(paused === true)
    },

    'player:setAudioTrack': ({ index }: { index: number }) =>
      players.setAudioTrack(Number(index) || 0),

    'player:setAudioOnly': ({ audioOnly }: { audioOnly: boolean }) =>
      players.setAudioOnly(audioOnly === true),

    'player:readSubtitle': ({ trackId }: { trackId: string }) =>
      players.readSubtitle(requireString(trackId, 'trackId')),

    'player:loadSubtitle': ({ connId, path }: { connId: string; path: string }) =>
      players.loadExternalSubtitle(requireString(connId, 'connId'), requireString(path, 'path')),

    'player:loadSubtitleBytes': ({ name, bytes }: { name: string; bytes: Uint8Array }) =>
      players.loadSubtitleBytes(
        requireString(name, 'name'),
        bytes instanceof Uint8Array ? bytes : new Uint8Array()
      ),

    'player:fonts': () => players.subtitleFonts(),

    'player:next': () => players.next(),

    'player:cacheUsage': () => players.cacheUsage(),

    'player:clearCache': async () => ({ freedBytes: await players.clearCache() }),

    'player:enterFloat': () => {
      enterFloatMode()
    },

    'player:exitFloat': () => {
      exitFloatMode()
    },

    'player:fallback': ({ tier, at }: { tier: 'A' | 'B' | 'C'; at?: number }) =>
      players.fallback(tier, at === undefined ? undefined : Number(at) || 0),

    'player:retrySource': () => players.retrySource(),

    'player:screenshot': ({ defaultName }: { defaultName: string }) =>
      players.screenshot(requireString(defaultName, 'defaultName')),

    'player:setFullscreen': ({ fullscreen }: { fullscreen: boolean }) => {
      const window = getWindow()
      if (!window || window.isDestroyed()) return
      if (window.isFullScreen() !== (fullscreen === true)) window.setFullScreen(fullscreen === true)
      broadcast('evt:player-fullscreen', { fullscreen: fullscreen === true })
    },

    'player:overlayInteractive': ({ interactive }: { interactive: boolean }) => {
      setOverlayInteractive(interactive === true)
    },

    'favorites:list': () => favorites.list(),

    'favorites:toggle': ({
      connId,
      path,
      mediaType,
      size,
      isDir
    }: {
      connId: string
      path: string
      mediaType: MediaType
      size: number
      isDir: boolean
    }) =>
      favorites.toggle(
        requireString(connId, 'connId'),
        requireString(path, 'path'),
        mediaType,
        Number(size) || 0,
        isDir === true
      ),

    'favorites:remove': ({ id }: { id: string }) => favorites.remove(requireString(id, 'id'))
  }
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error(`参数缺失：${field}`)
  return value.map((item) => {
    if (typeof item !== 'string' || !item) throw new Error(`参数缺失：${field}`)
    return item
  })
}
