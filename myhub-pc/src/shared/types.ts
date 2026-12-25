/**
 * 领域类型（main / preload / renderer 共享，纯类型无副作用）
 * 字段命名与 iOS 版保持一致，便于配置与数据互导。
 */

export type ConnectionType = 'local' | 'webdav' | 'smb'

/** 预留协议（适配器工厂抛出「暂不支持」） */
export type ReservedConnectionType = 'ftp' | 'sftp' | 'nfs'

export type MediaType = 'video' | 'audio' | 'novel' | 'comic' | 'image' | 'text' | 'html' | 'other'

export type StorageErrorCode =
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

export interface StorageErrorShape {
  code: StorageErrorCode
  message: string
  /** HTTP 状态码（WebDAV 场景） */
  status?: number
  retryable: boolean
}

export interface FileEntry {
  name: string
  /** 连接内虚拟绝对路径，统一 `/` 分隔 */
  path: string
  isDir: boolean
  size: number
  /** epoch ms */
  modTime: number
  /** 小写扩展名，不含点；目录为空串 */
  ext: string
  mediaType: MediaType
  /** 音视频时长（秒）；仅当 mediaProbe 已有匹配指纹的探测结果时回填（§14.3） */
  duration?: number
}

export interface StatResult extends FileEntry {
  /** `${size}:${modTime}` */
  fingerprint: string
}

export interface LocalConfig {
  path: string
}

export interface WebDAVConfig {
  baseURL: string
  /** 内网地址（可选）：配置后参与内外网竞速路由 */
  internalBaseURL?: string
  username: string
  rootPath: string
  /** 按连接源粒度信任自签证书 */
  allowInsecureTLS: boolean
}

export interface SMBConfig {
  host: string
  port?: number
  share: string
  username?: string
  domain?: string
  guest: boolean
}

export type ConnectionConfig = LocalConfig | WebDAVConfig | SMBConfig

export type ConnectionRouteKind = 'local' | 'internal' | 'external'

export interface Connection {
  id: string
  name: string
  type: ConnectionType
  /** 内部唯一键，由名称派生（`/` + 名称），不再由用户填写 */
  mountPoint: string
  enabled: boolean
  config: ConnectionConfig
  createdAt: number
}

export interface ConnectionTestState {
  ok: boolean
  route?: ConnectionRouteKind
  latencyMs: number
  /** 面向用户的结果文案（区分内网可达 / 外网可达） */
  message?: string
  errorCode?: StorageErrorCode
  testedAt: number
}

export interface ConnectionView extends Connection {
  testState?: ConnectionTestState
  hasCredential: boolean
}

/** 新增/编辑连接源的提交载荷；密码只单向传入，永不回传 */
export interface ConnectionDraft {
  id?: string
  name: string
  type: ConnectionType
  /** 仅导入/兼容旧数据时携带；缺省时按名称自动生成（名称即路径前缀） */
  mountPoint?: string
  enabled: boolean
  config: ConnectionConfig
  password?: string
}

export interface DirListing {
  connId: string
  dir: string
  entries: FileEntry[]
  fromCache: boolean
  cachedAt: number
  error?: StorageErrorShape
}

export type ViewMode = 'grid' | 'list'
export type SortKey = 'name' | 'size' | 'modTime'

export interface SortPreference {
  key: SortKey
  ascending: boolean
}

export interface ReadingProgress {
  id: number
  connectionID: string
  filePath: string
  mediaType: MediaType
  title: string
  cover: string | null
  percent: number
  finished: boolean
  updatedAt: number
}

/**
 * 「正在阅读」列表项（PC-209）。
 * 直接来自 readingProgress 行（含 fileSize/modTime 指纹），
 * 渲染层无需再 stat 即可出封面与进度；后台静默校正由主进程负责。
 */
export interface ReadingProgressItem {
  connectionID: string
  connectionName: string
  filePath: string
  mediaType: MediaType
  title: string
  /** 已有封面地址（epub 等）；为 null 时由 files:cover 按指纹复用缩略图缓存 */
  cover: string | null
  percent: number
  finished: boolean
  updatedAt: number
  fileSize: number
  modTime: number
  /** 视频 / 音频续播秒数 */
  resumeAt?: number
  /** 小说章序（0 基） */
  chapterIndex?: number
  /** 漫画页码（0 基） */
  pageIndex?: number
}

/** 阅读记录删除快照（撤销用，字段与 readingProgress 行一致） */
export interface ProgressSnapshot {
  id: number
  connectionID: string
  filePath: string
  mediaType: MediaType
  title: string
  cover: string | null
  progressJSON: string
  percent: number
  /** 0 / 1 */
  finished: number
  updatedAt: number
  fileSize: number
  modTime: number
}

export interface WindowBounds {
  x?: number
  y?: number
  width: number
  height: number
}

/** 数据/缓存目录迁移进度（evt:storage-migration） */
export interface StorageMigrationProgress {
  kind: 'data' | 'cache'
  label: string
  phase: 'scanning' | 'copying' | 'done'
  current: number
  total: number
  percent: number
  message?: string
}

/** 修改数据/缓存目录后的结果 */
export interface StoragePathsChangeResult {
  bootstrapFile: string
  dataDir: string
  cacheDir: string
  /** 是否实际执行了迁移并切换生效 */
  migrated: boolean
}

export interface AppInfo {
  version: string
  electron: string
  node: string
  chrome: string
  platform: NodeJS.Platform
  arch: string
  dataDir: string
  cacheDir: string
  logsDir: string
  downloadsDir: string
  /** 启动配置文件（bootstrap.json）绝对路径 */
  bootstrapFile: string
  /** 已配置的数据目录，空表示默认（立即生效） */
  configuredDataDir: string
  /** 已配置的缓存目录，空表示默认（立即生效） */
  configuredCacheDir: string
  defaultDataDir: string
  defaultCacheDir: string
}

/** 安全设置状态（PC-505）：PIN 与生物识别能力只暴露布尔值，绝不回传凭据本身 */
export interface SecurityStatus {
  appLockEnabled: boolean
  hasPin: boolean
  encryptionAvailable: boolean
  biometricAvailable: boolean
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogEntry {
  time: number
  level: LogLevel
  tag: string
  message: string
}

/** 文件打开方式（右键「以…打开」与双击分发共用） */
export type OpenTarget = 'auto' | 'player' | 'novel' | 'comic' | 'text' | 'image'

/** 纯文本编码（检测结果与保存回源共用，§3.4 PC-108） */
export type TextEncoding = 'utf-8' | 'gbk' | 'gb18030' | 'big5' | 'utf-16le' | 'utf-16be'

/** 文本分块懒加载结果：`nextOffset` 对齐到字符边界，渲染层据此继续追加 */
export interface TextChunk {
  connId: string
  path: string
  offset: number
  nextOffset: number
  total: number
  encoding: TextEncoding
  text: string
  eof: boolean
}

/** HTML 网页预览会话：`url` 指向主进程 127.0.0.1 回环静态服务 */
export interface HtmlPreviewSession {
  id: string
  url: string
  name: string
}

/** 图片预览载荷（data URL，仅当前页与相邻页按需加载） */
export interface ImagePreview {
  connId: string
  path: string
  mime: string
  dataUrl: string
  size: number
}

/** 封面结果：`url` 指向 `app://cover/...`（磁盘缓存） */
export interface CoverResult {
  url: string
}

/** 回收站条目（PC-106） */
export interface TrashEntry {
  /** 回收站内唯一 id（`<name>.meta.json` 的 name 部分） */
  id: string
  connectionID: string
  name: string
  /** 删除前所在虚拟路径 */
  originalPath: string
  /** 删除前是否为目录 */
  isDir: boolean
  mediaType: MediaType
  size: number
  deletedAt: number
  /** 元数据缺失（仅剩文件本体） */
  broken: boolean
}

/** 收藏条目（PC-107） */
export interface FavoriteItem {
  id: string
  connectionID: string
  connectionName: string
  filePath: string
  name: string
  isDir: boolean
  mediaType: MediaType
  size: number
  /** epoch ms；收藏时的文件指纹，用于与浏览 / 阅读页共用封面缓存 */
  modTime: number
  createdAt: number
  /** 音视频时长（秒）；来自 mediaProbe，探测过后才有（§14.3） */
  duration?: number
}

export type TransferKind = 'upload' | 'download' | 'move' | 'copy' | 'delete'
export type TransferStatus = 'running' | 'done' | 'error' | 'cancelled'

/** 传输横幅状态（字节级进度，§3.2 PC-103） */
export interface TransferState {
  id: string
  kind: TransferKind
  label: string
  /** 已知总量；0 表示未知（不定进度） */
  total: number
  transferred: number
  status: TransferStatus
  error?: string
}

/**
 * 删除失败分类：
 * - trash-unavailable：回收站能力缺失/被拒，可引导降级为彻底删除；
 * - busy：占用/网络等瞬时错误，稍后重试即可，不应引导彻底删除；
 * - permanent：权限、源不存在等确定性失败。
 */
export type DeleteFailureKind = 'trash-unavailable' | 'busy' | 'permanent'

/** 批量删除结果：成功进入回收站的 id 与失败明细（含具体原因） */
export interface DeleteResult {
  trashed: Array<{ id: string; name: string; originalPath: string }>
  failed: Array<{
    path: string
    message: string
    code?: StorageErrorCode
    kind: DeleteFailureKind
  }>
}

/** 文件操作回执：受影响目录由主进程统一广播刷新 */
export interface FileOpReceipt {
  connId: string
  dir: string
  count: number
}
