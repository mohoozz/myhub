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
  SubtitleReadResult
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
  BrowserBookmark,
  BrowserCapture,
  BrowserCommand,
  BrowserDownload,
  BrowserFindState,
  BrowserHistoryItem,
  BrowserLayout,
  BrowserShortcut,
  BrowserState
} from './browser'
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
  HtmlPreviewSession,
  ImagePreview,
  LogEntry,
  MediaType,
  ProgressSnapshot,
  ReadingProgressItem,
  SecurityStatus,
  SortPreference,
  StatResult,
  StorageMigrationProgress,
  StoragePathsChangeResult,
  TextChunk,
  TextEncoding,
  TransferState,
  TrashEntry
} from './types'
import type { DownloadAddResult, DownloadQueueSnapshot, DownloadTaskView } from './downloads'

/** 内容缓存七分区（PC-605 / 需求 §5.5） */
export type CachePartitionId =
  | 'mediaSegments'
  | 'mediaRemux'
  | 'comicPages'
  | 'thumbnails'
  | 'novelChapters'
  | 'novelIndexes'
  | 'directoryListings'

export type CachePartition = CachePartitionId | 'all'

export interface CachePartitionUsage {
  id: CachePartitionId
  label: string
  bytes: number
  files: number
  /** 该分区配额（字节），跨分区总量仍受统一上限兜底 */
  quotaBytes: number
}

export interface CacheMetric {
  id: CachePartitionId
  label: string
  hits: number
  misses: number
  /** 命中率 0~1；无访问时为 0 */
  hitRate: number
}

export interface CacheUsage {
  totalBytes: number
  limitBytes: number
  partitions: CachePartitionUsage[]
  metrics: CacheMetric[]
}

/** 数据目录 + 缓存目录占用（PC-507 关于页） */
export interface AppStorageUsage {
  dataBytes: number
  cacheBytes: number
  totalBytes: number
}

/** 可打开的第三方许可文件（PC-507） */
export interface LicenseFile {
  name: string
  path: string
  bytes: number
}

/** 检查更新结果（PC-507 / PC-606）：未配置更新源时优雅降级为 unsupported */
export interface UpdateCheckResult {
  status:
    'checking' | 'latest' | 'available' | 'downloading' | 'downloaded' | 'unsupported' | 'error'
  currentVersion: string
  latestVersion?: string
  /** 下载进度 0~1（仅 downloading 状态） */
  percent?: number
  /** 已下载完成，可重启安装 */
  canInstall?: boolean
  message: string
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
  /** 自绘窗口按钮：最小化 / 最大化切换 / 查询最大化状态 */
  'app:minimizeWindow': { req: void; res: void }
  /** 隐藏到系统托盘（后台继续播放，托盘图标点击恢复） */
  'app:minimizeToTray': { req: void; res: void }
  'app:toggleMaximizeWindow': { req: void; res: void }
  'app:windowState': { req: void; res: { maximized: boolean } }
  'app:pickDirectory': { req: void; res: string | null }
  /** 修改数据/缓存目录（写入 bootstrap.json，重启生效）；null 表示恢复默认 */
  'app:setStoragePaths': {
    req: { dataDir?: string | null; cacheDir?: string | null }
    res: StoragePathsChangeResult
  }
  /** 重启应用（使新的数据/缓存目录生效） */
  'app:relaunch': { req: void; res: void }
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
  'app:storageUsage': { req: void; res: AppStorageUsage }
  'app:licenses': { req: void; res: LicenseFile[] }
  'app:openLicense': { req: { path: string }; res: void }
  'app:checkUpdates': { req: void; res: UpdateCheckResult }
  'app:downloadUpdate': { req: void; res: UpdateCheckResult }
  'app:installUpdate': { req: void; res: void }
  /** 取走启动期积压的文件关联请求（取走即清空） */
  'app:takeOpenFiles': { req: void; res: string[] }

  /** 离线下载队列（PC-606） */
  'downloads:list': { req: void; res: DownloadQueueSnapshot }
  'downloads:add': { req: { connId: string; paths: string[] }; res: DownloadAddResult }
  'downloads:pause': { req: { id: string }; res: void }
  'downloads:resume': { req: { id: string }; res: void }
  'downloads:cancel': { req: { id: string }; res: void }
  'downloads:retry': { req: { id: string }; res: void }
  'downloads:redownload': { req: { id: string }; res: void }
  'downloads:remove': { req: { id: string }; res: void }
  'downloads:clearFinished': { req: void; res: { removed: number } }
  'downloads:reveal': { req: { id: string }; res: void }
  'downloads:open': { req: { id: string }; res: DownloadTaskView }

  'logs:tail': { req: { limit?: number }; res: { path: string; lines: string[] } }
  'logs:clear': { req: void; res: void }
  'logs:export': { req: void; res: { path: string | null } }
  'logs:report': {
    req: { level: 'info' | 'warn' | 'error'; message: string; stack?: string; source?: string }
    res: void
  }

  'settings:getAll': { req: void; res: SettingsSnapshot }
  'settings:set': { req: { key: SettingsKey; value: unknown }; res: void }

  'security:status': { req: void; res: SecurityStatus }
  /** 设置新 PIN 并启用应用锁（仅未启用时允许） */
  'security:setPin': { req: { pin: string }; res: SecurityStatus }
  /** 验证 PIN 后关闭应用锁并清除 PIN */
  'security:disable': { req: { pin: string }; res: SecurityStatus }
  /** 解锁验证：错误 PIN 返回 ok=false，不视为 IPC 异常 */
  'security:verify': { req: { pin: string }; res: { ok: boolean } }
  /** macOS Touch ID / Windows 未支持时返回 ok=false */
  'security:verifyBiometric': { req: void; res: { ok: boolean; message?: string } }
  /** 主动上锁（主进程广播 evt:app-lock） */
  'security:lock': { req: void; res: void }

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
  /** 网页预览：启动回环静态服务并返回 iframe 入口地址 */
  'htmlPreview:open': {
    req: { connId: string; path: string }
    res: HtmlPreviewSession
  }
  /** 关闭网页预览会话（仅匹配当前会话 id 时停掉监听） */
  'htmlPreview:close': { req: { id: string }; res: void }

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
  'player:readSubtitle': { req: { trackId: string }; res: SubtitleReadResult }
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
      /** 文件修改时间指纹：与浏览 / 阅读页共用封面缓存 */
      modTime?: number
    }
    res: { favorited: boolean }
  }
  'favorites:remove': { req: { id: string }; res: void }

  /** 「正在阅读」列表（PC-209）：指纹来自库内行，无需先 stat */
  'progress:list': { req: void; res: ReadingProgressItem[] }
  /** 删除阅读记录（只清进度，不动源文件）；返回被删快照供撤销 */
  'progress:remove': {
    req: { items: Array<{ connId: string; path: string }> }
    res: { removed: number; snapshot: ProgressSnapshot[] }
  }
  /** 撤销删除：按快照回插阅读记录 */
  'progress:restore': {
    req: { rows: ProgressSnapshot[] }
    res: { restored: number }
  }

  'browser:getState': { req: void; res: BrowserState }
  'browser:newTab': {
    req: { url?: string; incognito?: boolean; foreground?: boolean }
    res: BrowserState
  }
  'browser:closeTab': { req: { id: string }; res: BrowserState }
  'browser:activateTab': { req: { id: string }; res: BrowserState }
  'browser:reorderTabs': { req: { ids: string[] }; res: BrowserState }
  'browser:reopenTab': { req: void; res: BrowserState }
  'browser:navigate': { req: { id?: string; url: string }; res: void }
  'browser:back': { req: { id?: string }; res: void }
  'browser:forward': { req: { id?: string }; res: void }
  'browser:reload': { req: { id?: string; bypassCache?: boolean }; res: void }
  'browser:stop': { req: { id?: string }; res: void }
  /** 原生视图矩形同步（DIP）+ 整页可见/浮层遮挡开关 */
  'browser:setLayout': {
    req: { rect: BrowserLayout; pageVisible: boolean; overlay: boolean }
    res: void
  }
  /** 进入地址栏编辑态：先抓一帧快照再隐藏原生视图（10% 遮罩下的页面残影） */
  'browser:beginAddressEdit': { req: void; res: BrowserCapture | null }
  'browser:endAddressEdit': { req: void; res: void }
  /** 标签网格缩略图（无痕 / 起始页 / 未建视图返回 null） */
  'browser:capture': {
    req: { ids: string[] }
    res: Record<string, BrowserCapture | null>
  }
  'browser:find': { req: { text: string; forward?: boolean; findNext?: boolean }; res: void }
  'browser:stopFind': { req: void; res: void }
  'browser:zoom': { req: { action: 'in' | 'out' | 'reset' }; res: { factor: number } }
  'browser:openExternal': { req: { url?: string }; res: void }
  'browser:showMenu': { req: { x: number; y: number }; res: void }
  'browser:clearData': { req: { kind: 'cache' | 'cookies' | 'history' | 'all' }; res: void }

  'browser:bookmarks': { req: { query?: string }; res: BrowserBookmark[] }
  'browser:addBookmark': { req: void; res: BrowserBookmark }
  'browser:updateBookmark': {
    req: { id: string; title: string; url: string }
    res: void
  }
  'browser:removeBookmark': { req: { id: string }; res: void }
  'browser:history': { req: { query?: string; limit?: number }; res: BrowserHistoryItem[] }
  'browser:deleteHistory': { req: { ids: number[] }; res: void }
  'browser:clearHistory': { req: void; res: void }
  'browser:shortcuts': { req: void; res: BrowserShortcut[] }
  'browser:saveShortcut': {
    req: { id?: string; title: string; url: string }
    res: BrowserShortcut[]
  }
  'browser:removeShortcut': { req: { id: string }; res: BrowserShortcut[] }
  'browser:reorderShortcuts': { req: { ids: string[] }; res: BrowserShortcut[] }
  'browser:downloads': { req: void; res: BrowserDownload[] }
  'browser:downloadAction': {
    req: { id: string; action: 'cancel' | 'open' | 'reveal' | 'remove' }
    res: BrowserDownload[]
  }
}

export type IpcRequestChannel = keyof IpcRequests
export type IpcRequestOf<C extends IpcRequestChannel> = IpcRequests[C]['req']
export type IpcResponseOf<C extends IpcRequestChannel> = IpcRequests[C]['res']

export interface IpcEvents {
  'evt:theme-changed': { dark: boolean }
  /** 最大化 / 还原：自绘窗口按钮据此切换图标 */
  'evt:window-state': { maximized: boolean }
  'evt:settings-changed': { key: SettingsKey; value: unknown }
  /** 应用锁上锁（最小化 / 锁屏 / 手动） */
  'evt:app-lock': { locked: boolean }
  'evt:connections-changed': ConnectionView[]
  'evt:connection-test': { id: string; state: ConnectionTestState }
  'evt:dir-updated': DirListing
  'evt:favorites-changed': FavoriteItem[]
  /** 阅读进度写入 / 记录删除 / 文件改名移动后的统一通知（渲染层防抖重取列表） */
  'evt:progress-changed': { connId?: string; path?: string }
  'evt:transfer': TransferState
  'evt:navigate': { page: string; payload?: unknown }
  'evt:command': {
    command:
      'close-tab' | 'window-close' | 'browse-back' | 'player-toggle' | 'player-next' | 'html-close'
  }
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
  /** 内置浏览器标签状态（标题 / URL / 加载 / 前进后退可用性） */
  'evt:browser-state': BrowserState
  'evt:browser-find': BrowserFindState
  /** 网页内滚动（由浏览器页专用 preload 上报，驱动工具栏收起） */
  'evt:browser-scroll': { id: string; dy: number }
  'evt:browser-downloads': BrowserDownload[]
  /** 网页内快捷键 / 原生菜单需要渲染层配合的动作 */
  'evt:browser-command': { command: BrowserCommand }
  /** 离线下载队列变化（进度节流广播） */
  'evt:downloads': DownloadQueueSnapshot
  /** 跨显示器拖动 / DPI 变化：渲染层据此调整封面解码尺寸与重排 */
  'evt:display-changed': {
    displayId: number
    scaleFactor: number
    width: number
    height: number
  }
  /** 自动更新状态（检查 / 下载进度 / 可安装） */
  'evt:update-status': UpdateCheckResult
  /** 数据/缓存目录迁移进度（阻断式进度框） */
  'evt:storage-migration': StorageMigrationProgress
}

export type IpcEventChannel = keyof IpcEvents
export type IpcEventOf<C extends IpcEventChannel> = IpcEvents[C]

export const IPC_REQUEST_CHANNELS: readonly IpcRequestChannel[] = [
  'app:getInfo',
  'app:closeWindow',
  'app:minimizeWindow',
  'app:minimizeToTray',
  'app:toggleMaximizeWindow',
  'app:windowState',
  'app:pickDirectory',
  'app:setStoragePaths',
  'app:relaunch',
  'app:revealPath',
  'app:openLogsDir',
  'app:openDataDir',
  'app:cacheUsage',
  'app:clearCache',
  'app:setThemePreference',
  'app:exportConfig',
  'app:importConfig',
  'app:storageUsage',
  'app:licenses',
  'app:openLicense',
  'app:checkUpdates',
  'app:downloadUpdate',
  'app:installUpdate',
  'app:takeOpenFiles',
  'downloads:list',
  'downloads:add',
  'downloads:pause',
  'downloads:resume',
  'downloads:cancel',
  'downloads:retry',
  'downloads:redownload',
  'downloads:remove',
  'downloads:clearFinished',
  'downloads:reveal',
  'downloads:open',
  'logs:tail',
  'logs:clear',
  'logs:export',
  'logs:report',
  'settings:getAll',
  'settings:set',
  'security:status',
  'security:setPin',
  'security:disable',
  'security:verify',
  'security:verifyBiometric',
  'security:lock',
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
  'htmlPreview:open',
  'htmlPreview:close',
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
  'favorites:remove',
  'progress:list',
  'progress:remove',
  'progress:restore',
  'browser:getState',
  'browser:newTab',
  'browser:closeTab',
  'browser:activateTab',
  'browser:reorderTabs',
  'browser:reopenTab',
  'browser:navigate',
  'browser:back',
  'browser:forward',
  'browser:reload',
  'browser:stop',
  'browser:setLayout',
  'browser:beginAddressEdit',
  'browser:endAddressEdit',
  'browser:capture',
  'browser:find',
  'browser:stopFind',
  'browser:zoom',
  'browser:openExternal',
  'browser:showMenu',
  'browser:clearData',
  'browser:bookmarks',
  'browser:addBookmark',
  'browser:updateBookmark',
  'browser:removeBookmark',
  'browser:history',
  'browser:deleteHistory',
  'browser:clearHistory',
  'browser:shortcuts',
  'browser:saveShortcut',
  'browser:removeShortcut',
  'browser:reorderShortcuts',
  'browser:downloads',
  'browser:downloadAction'
]

export const IPC_EVENT_CHANNELS: readonly IpcEventChannel[] = [
  'evt:theme-changed',
  'evt:window-state',
  'evt:settings-changed',
  'evt:app-lock',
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
  'evt:comic-progress',
  'evt:progress-changed',
  'evt:browser-state',
  'evt:browser-find',
  'evt:browser-scroll',
  'evt:browser-downloads',
  'evt:browser-command',
  'evt:downloads',
  'evt:display-changed',
  'evt:update-status',
  'evt:storage-migration'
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
    minimizeWindow(): Promise<IpcOutcome<void>>
    minimizeToTray(): Promise<IpcOutcome<void>>
    toggleMaximizeWindow(): Promise<IpcOutcome<void>>
    windowState(): Promise<IpcOutcome<{ maximized: boolean }>>
    /** 拖拽上传取本地绝对路径（preload 内 `webUtils.getPathForFile`，渲染层不接触 Node） */
    pathForFile(file: unknown): string
    pickDirectory(): Promise<IpcOutcome<string | null>>
    setStoragePaths(patch: {
      dataDir?: string | null
      cacheDir?: string | null
    }): Promise<IpcOutcome<StoragePathsChangeResult>>
    relaunch(): Promise<IpcOutcome<void>>
    revealPath(path: string): Promise<IpcOutcome<void>>
    openLogsDir(): Promise<IpcOutcome<void>>
    openDataDir(): Promise<IpcOutcome<void>>
    cacheUsage(): Promise<IpcOutcome<CacheUsage>>
    clearCache(partition: CachePartition): Promise<IpcOutcome<{ freedBytes: number }>>
    setThemePreference(mode: 'system' | 'light' | 'dark'): Promise<IpcOutcome<void>>
    exportConfig(): Promise<IpcOutcome<{ path: string | null }>>
    importConfig(): Promise<IpcOutcome<{ added: number; updated: number; skipped: number } | null>>
    storageUsage(): Promise<IpcOutcome<AppStorageUsage>>
    licenses(): Promise<IpcOutcome<LicenseFile[]>>
    openLicense(path: string): Promise<IpcOutcome<void>>
    checkUpdates(): Promise<IpcOutcome<UpdateCheckResult>>
    downloadUpdate(): Promise<IpcOutcome<UpdateCheckResult>>
    installUpdate(): Promise<IpcOutcome<void>>
    takeOpenFiles(): Promise<IpcOutcome<string[]>>
  }
  downloads: {
    list(): Promise<IpcOutcome<DownloadQueueSnapshot>>
    add(connId: string, paths: string[]): Promise<IpcOutcome<DownloadAddResult>>
    pause(id: string): Promise<IpcOutcome<void>>
    resume(id: string): Promise<IpcOutcome<void>>
    cancel(id: string): Promise<IpcOutcome<void>>
    retry(id: string): Promise<IpcOutcome<void>>
    redownload(id: string): Promise<IpcOutcome<void>>
    remove(id: string): Promise<IpcOutcome<void>>
    clearFinished(): Promise<IpcOutcome<{ removed: number }>>
    reveal(id: string): Promise<IpcOutcome<void>>
    open(id: string): Promise<IpcOutcome<DownloadTaskView>>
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
  security: {
    status(): Promise<IpcOutcome<SecurityStatus>>
    setPin(pin: string): Promise<IpcOutcome<SecurityStatus>>
    disable(pin: string): Promise<IpcOutcome<SecurityStatus>>
    verify(pin: string): Promise<IpcOutcome<{ ok: boolean }>>
    verifyBiometric(): Promise<IpcOutcome<{ ok: boolean; message?: string }>>
    lock(): Promise<IpcOutcome<void>>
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
  htmlPreview: {
    open(connId: string, path: string): Promise<IpcOutcome<HtmlPreviewSession>>
    close(id: string): Promise<IpcOutcome<void>>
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
    readSubtitle(trackId: string): Promise<IpcOutcome<SubtitleReadResult>>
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
      isDir: boolean,
      modTime?: number
    ): Promise<IpcOutcome<{ favorited: boolean }>>
    remove(id: string): Promise<IpcOutcome<void>>
  }
  progress: {
    list(): Promise<IpcOutcome<ReadingProgressItem[]>>
    remove(
      items: Array<{ connId: string; path: string }>
    ): Promise<IpcOutcome<{ removed: number; snapshot: ProgressSnapshot[] }>>
    restore(rows: ProgressSnapshot[]): Promise<IpcOutcome<{ restored: number }>>
  }
  browser: {
    getState(): Promise<IpcOutcome<BrowserState>>
    newTab(options?: {
      url?: string
      incognito?: boolean
      foreground?: boolean
    }): Promise<IpcOutcome<BrowserState>>
    closeTab(id: string): Promise<IpcOutcome<BrowserState>>
    activateTab(id: string): Promise<IpcOutcome<BrowserState>>
    reorderTabs(ids: string[]): Promise<IpcOutcome<BrowserState>>
    reopenTab(): Promise<IpcOutcome<BrowserState>>
    navigate(url: string, id?: string): Promise<IpcOutcome<void>>
    back(id?: string): Promise<IpcOutcome<void>>
    forward(id?: string): Promise<IpcOutcome<void>>
    reload(id?: string, bypassCache?: boolean): Promise<IpcOutcome<void>>
    stop(id?: string): Promise<IpcOutcome<void>>
    setLayout(
      rect: BrowserLayout,
      pageVisible: boolean,
      overlay: boolean
    ): Promise<IpcOutcome<void>>
    beginAddressEdit(): Promise<IpcOutcome<BrowserCapture | null>>
    endAddressEdit(): Promise<IpcOutcome<void>>
    capture(ids: string[]): Promise<IpcOutcome<Record<string, BrowserCapture | null>>>
    find(text: string, forward?: boolean, findNext?: boolean): Promise<IpcOutcome<void>>
    stopFind(): Promise<IpcOutcome<void>>
    zoom(action: 'in' | 'out' | 'reset'): Promise<IpcOutcome<{ factor: number }>>
    openExternal(url?: string): Promise<IpcOutcome<void>>
    showMenu(x: number, y: number): Promise<IpcOutcome<void>>
    clearData(kind: 'cache' | 'cookies' | 'history' | 'all'): Promise<IpcOutcome<void>>
    bookmarks(query?: string): Promise<IpcOutcome<BrowserBookmark[]>>
    addBookmark(): Promise<IpcOutcome<BrowserBookmark>>
    updateBookmark(id: string, title: string, url: string): Promise<IpcOutcome<void>>
    removeBookmark(id: string): Promise<IpcOutcome<void>>
    history(query?: string, limit?: number): Promise<IpcOutcome<BrowserHistoryItem[]>>
    deleteHistory(ids: number[]): Promise<IpcOutcome<void>>
    clearHistory(): Promise<IpcOutcome<void>>
    shortcuts(): Promise<IpcOutcome<BrowserShortcut[]>>
    saveShortcut(input: {
      id?: string
      title: string
      url: string
    }): Promise<IpcOutcome<BrowserShortcut[]>>
    removeShortcut(id: string): Promise<IpcOutcome<BrowserShortcut[]>>
    reorderShortcuts(ids: string[]): Promise<IpcOutcome<BrowserShortcut[]>>
    downloads(): Promise<IpcOutcome<BrowserDownload[]>>
    downloadAction(
      id: string,
      action: 'cancel' | 'open' | 'reveal' | 'remove'
    ): Promise<IpcOutcome<BrowserDownload[]>>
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
