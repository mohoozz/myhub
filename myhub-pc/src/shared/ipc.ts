/**
 * IPC 契约单一真相（§5.7）：频道名 + 请求/响应 + 事件载荷。
 * `ipcMain.handle` 与 `window.myhub.*` 均从此表推导，禁止手写字符串调用。
 */
import type { SettingsKey, SettingsSnapshot } from './settings'
import type {
  PlayerProgress,
  PlayerReport,
  PlayerSession,
  PlayerState,
  PlayerSubtitleTrack,
  PlayerTier,
  SubtitleCue
} from './player'
import type {
  NovelChapterContent,
  NovelImageResult,
  NovelOpenResult,
  NovelProgressReport
} from './novel'
import type {
  ComicNextResult,
  ComicOpenResult,
  ComicPageResult,
  ComicProgressReport,
  ComicThumbResult
} from './comic'
import type {
  AppInfo,
  ConnectionDraft,
  ConnectionTestState,
  ConnectionView,
  CoverResult,
  DeleteResult,
  DirListing,
  FavoriteItem,
  FileEntry,
  FileOpReceipt,
  ImagePreview,
  LogEntry,
  MediaType,
  SortPreference,
  StatResult,
  TextChunk,
  TextEncoding,
  TransferState,
  TrashEntry
} from './types'

export type CachePartition = 'dirListings' | 'thumbnails' | 'all'

export interface CachePartitionUsage {
  id: CachePartition
  label: string
  bytes: number
  files: number
}

export interface CacheUsage {
  totalBytes: number
  partitions: CachePartitionUsage[]
}

export type IpcErrorCode =
  | 'InvalidPath'
  | 'InvalidConfig'
  | 'NotFound'
  | 'AuthFailed'
  | 'Http'
  | 'UnsupportedProtocol'
  | 'InvalidResponse'
  | 'Offline'
  | 'Busy'
  | 'Cancelled'
  | 'Underlying'
  | 'Unknown'

export interface IpcErrorPayload {
  code: IpcErrorCode
  message: string
  status?: number
  retryable?: boolean
}

export type IpcOutcome<T> = { ok: true; data: T } | { ok: false; error: IpcErrorPayload }

export interface IpcRequests {
  'app:getInfo': { req: void; res: AppInfo }
  'app:closeWindow': { req: void; res: void }
  'app:pickDirectory': { req: void; res: string | null }
  'app:revealPath': { req: { path: string }; res: void }
  'app:openLogsDir': { req: void; res: void }
  'app:openDataDir': { req: void; res: void }
  'app:cacheUsage': { req: void; res: CacheUsage }
  'app:clearCache': { req: { partition: CachePartition }; res: { freedBytes: number } }
  'app:setThemePreference': { req: { mode: 'system' | 'light' | 'dark' }; res: void }
  'app:exportConfig': { req: void; res: { path: string | null } }
  'app:importConfig': {
    req: void
    res: { added: number; updated: number; skipped: number } | null
  }

  'logs:tail': { req: { limit?: number }; res: { path: string; lines: string[] } }
  'logs:clear': { req: void; res: void }
  'logs:export': { req: void; res: { path: string | null } }
  'logs:report': {
    req: { level: 'info' | 'warn' | 'error'; message: string; stack?: string; source?: string }
    res: void
  }

  'settings:getAll': { req: void; res: SettingsSnapshot }
  'settings:set': { req: { key: SettingsKey; value: unknown }; res: void }

  'connections:list': { req: void; res: ConnectionView[] }
  'connections:save': { req: ConnectionDraft; res: ConnectionView }
  'connections:delete': { req: { id: string }; res: void }
  'connections:setEnabled': { req: { id: string; enabled: boolean }; res: ConnectionView }
  'connections:test': { req: { id: string }; res: ConnectionTestState }

  'files:list': { req: { connId: string; dir: string; refresh?: boolean }; res: DirListing }
  'files:stat': { req: { connId: string; path: string }; res: StatResult }
  'files:progress': {
    req: { connId: string; dir: string }
    res: Record<string, { percent: number; finished: boolean }>
  }
  'files:sortPreference': {
    req: { connId: string; dir: string }
    res: SortPreference
  }
  'files:rememberSort': {
    req: { connId: string; dir: string; preference: SortPreference }
    res: void
  }
  'files:rename': { req: { connId: string; path: string; name: string }; res: { path: string } }
  'files:mkdir': { req: { connId: string; dir: string; name: string }; res: { path: string } }
  'files:move': {
    req: { connId: string; sources: string[]; targetConnId: string; targetDir: string }
    res: FileOpReceipt
  }
  'files:copy': {
    req: { connId: string; sources: string[]; targetConnId: string; targetDir: string }
    res: FileOpReceipt
  }
  'files:delete': {
    req: { connId: string; paths: string[]; permanent?: boolean }
    res: DeleteResult
  }
  'files:trashList': { req: { connId: string }; res: TrashEntry[] }
  'files:restoreTrash': {
    req: { connId: string; ids: string[] }
    res: { restored: number; failed: Array<{ id: string; message: string }> }
  }
  'files:purgeTrash': { req: { connId: string; ids: string[] }; res: { count: number } }
  'files:emptyTrash': { req: { connId: string }; res: { count: number } }
  'files:autoCleanTrash': { req: { connId: string }; res: { count: number } }
  'files:pickUpload': {
    req: { connId: string; dir: string }
    res: { count: number } | null
  }
  'files:upload': {
    req: { connId: string; dir: string; localPaths: string[] }
    res: { count: number }
  }
  'files:download': {
    req: { connId: string; paths: string[]; saveAs?: boolean }
    res: { targets: string[] }
  }
  'files:cancelTransfer': { req: { id: string }; res: void }
  'files:cover': {
    req: { connId: string; path: string; size?: number; modTime?: number }
    res: CoverResult | null
  }
  'files:textChunk': {
    req: { connId: string; path: string; offset: number; length?: number }
    res: TextChunk
  }
  'files:textSave': {
    req: { connId: string; path: string; content: string; encoding: TextEncoding }
    res: void
  }
  'files:readImage': {
    req: { requestId: string; connId: string; path: string }
    res: ImagePreview
  }
  'files:cancelImage': { req: { requestId: string }; res: void }
  'files:copyImage': { req: { dataUrl: string }; res: void }
  'files:saveImage': {
    req: { dataUrl: string; defaultName: string }
    res: { path: string | null }
  }

  'novel:open': { req: { connId: string; path: string }; res: NovelOpenResult }
  'novel:rebuild': { req: { connId: string; path: string }; res: NovelOpenResult }
  'novel:chapter': {
    req: { connId: string; path: string; index: number }
    res: NovelChapterContent
  }
  'novel:image': {
    req: { connId: string; path: string; src: string }
    res: NovelImageResult
  }
  'novel:progress': { req: NovelProgressReport; res: void }

  'comic:open': { req: { connId: string; path: string }; res: ComicOpenResult }
  'comic:page': { req: { connId: string; path: string; index: number }; res: ComicPageResult }
  'comic:thumb': {
    req: { connId: string; path: string; index: number }
    res: ComicThumbResult | null
  }
  'comic:progress': { req: ComicProgressReport; res: void }
  'comic:next': { req: { connId: string; path: string }; res: ComicNextResult | null }
  'comic:close': { req: { connId: string; path: string }; res: void }

  'player:open': {
    req: {
      connId: string
      path: string
      startAt?: number
      audioTrack?: number
      audioOnly?: boolean
      forceTier?: 'A' | 'B' | 'C'
    }
    res: PlayerSession
  }
  'player:close': { req: void; res: void }
  'player:seek': { req: { time: number }; res: { tier: 'A' | 'B' | 'C'; remuxUrl?: string } }
  'player:report': { req: PlayerReport; res: void }
  'player:progress': { req: PlayerProgress; res: void }
  'player:setVolume': { req: { volume: number }; res: void }
  'player:setSpeed': { req: { rate: number }; res: void }
  'player:setPaused': { req: { paused: boolean }; res: void }
  'player:setAudioTrack': { req: { index: number }; res: PlayerSession }
  'player:setAudioOnly': { req: { audioOnly: boolean }; res: PlayerSession }
  'player:readSubtitle': { req: { trackId: string }; res: SubtitleCue[] }
  'player:loadSubtitle': {
    req: { connId: string; path: string }
    res: PlayerSubtitleTrack
  }
  'player:loadSubtitleBytes': {
    req: { name: string; bytes: Uint8Array }
    res: PlayerSubtitleTrack
  }
  'player:fonts': { req: void; res: { url: string; fonts: string[] } }
  'player:next': { req: void; res: PlayerSession }
  'player:cacheUsage': {
    req: void
    res: { bytes: number; files: number; limitBytes: number }
  }
  'player:clearCache': { req: void; res: { freedBytes: number } }
  'player:enterFloat': { req: void; res: void }
  'player:exitFloat': { req: void; res: void }
  /** 渲染层解码失败后请求降级到下一层（A→B→C） */
  'player:fallback': { req: { tier: PlayerTier; at?: number }; res: PlayerSession }
  /** 回环代理探活失败时重建并刷新播放地址（换端口重试一次） */
  'player:retrySource': { req: void; res: PlayerSession | null }
  /** Tier C 截图（mpv screenshot-to-file → 另存为） */
  'player:screenshot': { req: { defaultName: string }; res: { path: string | null } }
  /** Tier C 全屏由主窗口承载（mpv/覆盖层跟随），返回结果经 evt:player-fullscreen 广播 */
  'player:setFullscreen': { req: { fullscreen: boolean }; res: void }
  /** 覆盖层控制窗鼠标穿透开关（悬停在控件上时关闭穿透） */
  'player:overlayInteractive': { req: { interactive: boolean }; res: void }

  'favorites:list': { req: void; res: FavoriteItem[] }
  'favorites:toggle': {
    req: {
      connId: string
      path: string
      mediaType: MediaType
      size: number
      isDir: boolean
    }
    res: { favorited: boolean }
  }
  'favorites:remove': { req: { id: string }; res: void }
}

export type IpcRequestChannel = keyof IpcRequests
export type IpcRequestOf<C extends IpcRequestChannel> = IpcRequests[C]['req']
export type IpcResponseOf<C extends IpcRequestChannel> = IpcRequests[C]['res']

export interface IpcEvents {
  'evt:theme-changed': { dark: boolean }
  'evt:settings-changed': { key: SettingsKey; value: unknown }
  'evt:connections-changed': ConnectionView[]
  'evt:connection-test': { id: string; state: ConnectionTestState }
  'evt:dir-updated': DirListing
  'evt:favorites-changed': FavoriteItem[]
  'evt:transfer': TransferState
  'evt:navigate': { page: string; payload?: unknown }
  'evt:command': { command: 'close-tab' | 'window-close' | 'browse-back' }
  'evt:open-files': { files: string[] }
  'evt:log': LogEntry
  'evt:player-session': PlayerSession | null
  'evt:player-state': PlayerState
  'evt:player-float': { floating: boolean }
  'evt:player-fullscreen': { fullscreen: boolean }
  /** 漫画归档远程下载 / 解包进度（弱网先出加载界面） */
  'evt:comic-progress': {
    connId: string
    path: string
    phase: 'download' | 'parse'
    /** 0~1；未知总量时为 -1 */
    percent: number
    message?: string
  }
}

export type IpcEventChannel = keyof IpcEvents
export type IpcEventOf<C extends IpcEventChannel> = IpcEvents[C]

export const IPC_REQUEST_CHANNELS: readonly IpcRequestChannel[] = [
  'app:getInfo',
  'app:closeWindow',
  'app:pickDirectory',
  'app:revealPath',
  'app:openLogsDir',
  'app:openDataDir',
  'app:cacheUsage',
  'app:clearCache',
  'app:setThemePreference',
  'app:exportConfig',
  'app:importConfig',
  'logs:tail',
  'logs:clear',
  'logs:export',
  'logs:report',
  'settings:getAll',
  'settings:set',
  'connections:list',
  'connections:save',
  'connections:delete',
  'connections:setEnabled',
  'connections:test',
  'files:list',
  'files:stat',
  'files:progress',
  'files:sortPreference',
  'files:rememberSort',
  'files:rename',
  'files:mkdir',
  'files:move',
  'files:copy',
  'files:delete',
  'files:trashList',
  'files:restoreTrash',
  'files:purgeTrash',
  'files:emptyTrash',
  'files:autoCleanTrash',
  'files:pickUpload',
  'files:upload',
  'files:download',
  'files:cancelTransfer',
  'files:cover',
  'files:textChunk',
  'files:textSave',
  'files:readImage',
  'files:cancelImage',
  'files:copyImage',
  'files:saveImage',
  'novel:open',
  'novel:rebuild',
  'novel:chapter',
  'novel:image',
  'novel:progress',
  'comic:open',
  'comic:page',
  'comic:thumb',
  'comic:progress',
  'comic:next',
  'comic:close',
  'player:open',
  'player:close',
  'player:seek',
  'player:report',
  'player:progress',
  'player:setVolume',
  'player:setSpeed',
  'player:setPaused',
  'player:setAudioTrack',
  'player:setAudioOnly',
  'player:readSubtitle',
  'player:loadSubtitle',
  'player:loadSubtitleBytes',
  'player:fonts',
  'player:next',
  'player:cacheUsage',
  'player:clearCache',
  'player:enterFloat',
  'player:exitFloat',
  'player:fallback',
  'player:retrySource',
  'player:screenshot',
  'player:setFullscreen',
  'player:overlayInteractive',
  'favorites:list',
  'favorites:toggle',
  'favorites:remove'
]

export const IPC_EVENT_CHANNELS: readonly IpcEventChannel[] = [
  'evt:theme-changed',
  'evt:settings-changed',
  'evt:connections-changed',
  'evt:connection-test',
  'evt:dir-updated',
  'evt:favorites-changed',
  'evt:transfer',
  'evt:navigate',
  'evt:command',
  'evt:open-files',
  'evt:log',
  'evt:player-session',
  'evt:player-state',
  'evt:player-float',
  'evt:player-fullscreen',
  'evt:comic-progress'
]

/** main 侧处理器签名：请求 → 业务结果（抛错由 withInvoke 统一转 IpcOutcome） */
export type IpcHandlers = {
  [C in IpcRequestChannel]: (
    payload: IpcRequestOf<C>
  ) => Promise<IpcResponseOf<C>> | IpcResponseOf<C>
}

/** preload 暴露的 API 形态（渲染层经 lib/api.ts 解包后使用） */
export interface MyHubApi {
  app: {
    getInfo(): Promise<IpcOutcome<AppInfo>>
    closeWindow(): Promise<IpcOutcome<void>>
    /** 拖拽上传取本地绝对路径（preload 内 `webUtils.getPathForFile`，渲染层不接触 Node） */
    pathForFile(file: unknown): string
    pickDirectory(): Promise<IpcOutcome<string | null>>
    revealPath(path: string): Promise<IpcOutcome<void>>
    openLogsDir(): Promise<IpcOutcome<void>>
    openDataDir(): Promise<IpcOutcome<void>>
    cacheUsage(): Promise<IpcOutcome<CacheUsage>>
    clearCache(partition: CachePartition): Promise<IpcOutcome<{ freedBytes: number }>>
    setThemePreference(mode: 'system' | 'light' | 'dark'): Promise<IpcOutcome<void>>
    exportConfig(): Promise<IpcOutcome<{ path: string | null }>>
    importConfig(): Promise<IpcOutcome<{ added: number; updated: number; skipped: number } | null>>
  }
  logs: {
    tail(limit?: number): Promise<IpcOutcome<{ path: string; lines: string[] }>>
    clear(): Promise<IpcOutcome<void>>
    exportFile(): Promise<IpcOutcome<{ path: string | null }>>
    report(report: {
      level: 'info' | 'warn' | 'error'
      message: string
      stack?: string
      source?: string
    }): Promise<IpcOutcome<void>>
  }
  settings: {
    getAll(): Promise<IpcOutcome<SettingsSnapshot>>
    set(key: SettingsKey, value: unknown): Promise<IpcOutcome<void>>
  }
  connections: {
    list(): Promise<IpcOutcome<ConnectionView[]>>
    save(draft: ConnectionDraft): Promise<IpcOutcome<ConnectionView>>
    remove(id: string): Promise<IpcOutcome<void>>
    setEnabled(id: string, enabled: boolean): Promise<IpcOutcome<ConnectionView>>
    test(id: string): Promise<IpcOutcome<ConnectionTestState>>
  }
  files: {
    list(connId: string, dir: string, refresh?: boolean): Promise<IpcOutcome<DirListing>>
    stat(connId: string, path: string): Promise<IpcOutcome<StatResult>>
    progress(
      connId: string,
      dir: string
    ): Promise<IpcOutcome<Record<string, { percent: number; finished: boolean }>>>
    sortPreference(connId: string, dir: string): Promise<IpcOutcome<SortPreference>>
    rememberSort(connId: string, dir: string, preference: SortPreference): Promise<IpcOutcome<void>>
    rename(connId: string, path: string, name: string): Promise<IpcOutcome<{ path: string }>>
    mkdir(connId: string, dir: string, name: string): Promise<IpcOutcome<{ path: string }>>
    move(
      connId: string,
      sources: string[],
      targetConnId: string,
      targetDir: string
    ): Promise<IpcOutcome<FileOpReceipt>>
    copy(
      connId: string,
      sources: string[],
      targetConnId: string,
      targetDir: string
    ): Promise<IpcOutcome<FileOpReceipt>>
    remove(connId: string, paths: string[], permanent?: boolean): Promise<IpcOutcome<DeleteResult>>
    trashList(connId: string): Promise<IpcOutcome<TrashEntry[]>>
    restoreTrash(
      connId: string,
      ids: string[]
    ): Promise<IpcOutcome<{ restored: number; failed: Array<{ id: string; message: string }> }>>
    purgeTrash(connId: string, ids: string[]): Promise<IpcOutcome<{ count: number }>>
    emptyTrash(connId: string): Promise<IpcOutcome<{ count: number }>>
    autoCleanTrash(connId: string): Promise<IpcOutcome<{ count: number }>>
    pickUpload(connId: string, dir: string): Promise<IpcOutcome<{ count: number } | null>>
    upload(
      connId: string,
      dir: string,
      localPaths: string[]
    ): Promise<IpcOutcome<{ count: number }>>
    download(
      connId: string,
      paths: string[],
      saveAs?: boolean
    ): Promise<IpcOutcome<{ targets: string[] }>>
    cancelTransfer(id: string): Promise<IpcOutcome<void>>
    cover(
      connId: string,
      path: string,
      size?: number,
      modTime?: number
    ): Promise<IpcOutcome<CoverResult | null>>
    textChunk(
      connId: string,
      path: string,
      offset: number,
      length?: number
    ): Promise<IpcOutcome<TextChunk>>
    textSave(
      connId: string,
      path: string,
      content: string,
      encoding: TextEncoding
    ): Promise<IpcOutcome<void>>
    readImage(requestId: string, connId: string, path: string): Promise<IpcOutcome<ImagePreview>>
    cancelImage(requestId: string): Promise<IpcOutcome<void>>
    copyImage(dataUrl: string): Promise<IpcOutcome<void>>
    saveImage(dataUrl: string, defaultName: string): Promise<IpcOutcome<{ path: string | null }>>
  }
  novel: {
    open(connId: string, path: string): Promise<IpcOutcome<NovelOpenResult>>
    rebuild(connId: string, path: string): Promise<IpcOutcome<NovelOpenResult>>
    chapter(connId: string, path: string, index: number): Promise<IpcOutcome<NovelChapterContent>>
    image(connId: string, path: string, src: string): Promise<IpcOutcome<NovelImageResult>>
    progress(report: NovelProgressReport): Promise<IpcOutcome<void>>
  }
  comic: {
    open(connId: string, path: string): Promise<IpcOutcome<ComicOpenResult>>
    page(connId: string, path: string, index: number): Promise<IpcOutcome<ComicPageResult>>
    thumb(connId: string, path: string, index: number): Promise<IpcOutcome<ComicThumbResult | null>>
    progress(report: ComicProgressReport): Promise<IpcOutcome<void>>
    next(connId: string, path: string): Promise<IpcOutcome<ComicNextResult | null>>
    close(connId: string, path: string): Promise<IpcOutcome<void>>
  }
  player: {
    open(request: {
      connId: string
      path: string
      startAt?: number
      audioTrack?: number
      audioOnly?: boolean
      forceTier?: 'A' | 'B' | 'C'
    }): Promise<IpcOutcome<PlayerSession>>
    close(): Promise<IpcOutcome<void>>
    seek(time: number): Promise<IpcOutcome<{ tier: 'A' | 'B' | 'C'; remuxUrl?: string }>>
    report(report: PlayerReport): Promise<IpcOutcome<void>>
    progress(progress: PlayerProgress): Promise<IpcOutcome<void>>
    setVolume(volume: number): Promise<IpcOutcome<void>>
    setSpeed(rate: number): Promise<IpcOutcome<void>>
    setPaused(paused: boolean): Promise<IpcOutcome<void>>
    setAudioTrack(index: number): Promise<IpcOutcome<PlayerSession>>
    setAudioOnly(audioOnly: boolean): Promise<IpcOutcome<PlayerSession>>
    readSubtitle(trackId: string): Promise<IpcOutcome<SubtitleCue[]>>
    loadSubtitle(connId: string, path: string): Promise<IpcOutcome<PlayerSubtitleTrack>>
    loadSubtitleBytes(name: string, bytes: Uint8Array): Promise<IpcOutcome<PlayerSubtitleTrack>>
    fonts(): Promise<IpcOutcome<{ url: string; fonts: string[] }>>
    next(): Promise<IpcOutcome<PlayerSession>>
    cacheUsage(): Promise<IpcOutcome<{ bytes: number; files: number; limitBytes: number }>>
    clearCache(): Promise<IpcOutcome<{ freedBytes: number }>>
    enterFloat(): Promise<IpcOutcome<void>>
    exitFloat(): Promise<IpcOutcome<void>>
    fallback(tier: PlayerTier, at?: number): Promise<IpcOutcome<PlayerSession>>
    retrySource(): Promise<IpcOutcome<PlayerSession | null>>
    screenshot(defaultName: string): Promise<IpcOutcome<{ path: string | null }>>
    setFullscreen(fullscreen: boolean): Promise<IpcOutcome<void>>
    overlayInteractive(interactive: boolean): Promise<IpcOutcome<void>>
  }
  favorites: {
    list(): Promise<IpcOutcome<FavoriteItem[]>>
    toggle(
      connId: string,
      path: string,
      mediaType: MediaType,
      size: number,
      isDir: boolean
    ): Promise<IpcOutcome<{ favorited: boolean }>>
    remove(id: string): Promise<IpcOutcome<void>>
  }
  on<C extends IpcEventChannel>(channel: C, listener: (payload: IpcEventOf<C>) => void): () => void
  platform: {
    os: NodeJS.Platform
    isMac: boolean
    isWindows: boolean
  }
}

export const IPC_CHANNEL_PREFIX = 'myhub'
export function requestChannel(channel: IpcRequestChannel): string {
  return `${IPC_CHANNEL_PREFIX}:req:${channel}`
}
export function eventChannel(channel: IpcEventChannel): string {
  return `${IPC_CHANNEL_PREFIX}:evt:${channel}`
}

/** 渲染层错误类型（由 lib/api.ts 在解包失败时抛出） */
export class IpcError extends Error {
  readonly code: IpcErrorCode
  readonly status?: number
  readonly retryable: boolean

  constructor(payload: IpcErrorPayload) {
    super(payload.message)
    this.name = 'IpcError'
    this.code = payload.code
    this.status = payload.status
    this.retryable = payload.retryable ?? false
  }
}

export function isIpcError(value: unknown): value is IpcError {
  return value instanceof Error && typeof (value as IpcError).code === 'string'
}

export function toIpcErrorPayload(error: unknown): IpcErrorPayload {
  if (error instanceof IpcError) {
    return {
      code: error.code,
      message: error.message,
      status: error.status,
      retryable: error.retryable
    }
  }
  if (error instanceof Error) {
    return { code: 'Underlying', message: error.message }
  }
  return { code: 'Unknown', message: String(error) }
}

export type { FileEntry, StatResult }
