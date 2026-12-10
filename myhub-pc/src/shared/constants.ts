/** 跨端常量：扩展名表、超时、并发与缓存口径（需求文档 §3 / §4.4 / §5.5） */
import type { ConnectionType, MediaType } from './types'

export const APP_NAME = 'MyHub'
export const APP_ID = 'com.myhub.desktop'

/** 目录缓存新鲜期：过期后仍先出缓存，再后台刷新（stale-while-revalidate） */
export const DIR_CACHE_FRESH_MS = 60_000
/** 目录缓存硬上限：超过则视为未命中（避免展示远古数据） */
export const DIR_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

export const STALL_TIMEOUT_MS = 15_000
export const ROUTE_RACE_DELAY_MS = 700
export const ROUTE_COOLDOWN_MS = 8_000
export const PROXY_PROBE_TIMEOUT_MS = 300

export const SEGMENT_SIZE = 1024 * 1024
export const SMB_CHUNK_SIZE = 256 * 1024
export const COVER_CONCURRENCY = 6
export const PREFETCH_CONCURRENCY = 4
export const EXTRACT_CONCURRENCY = 3
export const LIST_CONCURRENCY = 4

/** 资源池硬超时：封面整体 30s、单次抽帧 10~12s（非结构化竞速，不等待收尾） */
export const COVER_TIMEOUT_MS = 30_000
export const FRAME_TIMEOUT_MS = 12_000
/** Tier B 重封装首块硬超时：久不出图即杀子进程，交给上层降级 */
export const REMUX_START_TIMEOUT_MS = 12_000

/** 回收站（挂载点根目录下的隐藏目录，PC-106） */
export const TRASH_DIR_NAME = '.trash'
export const TRASH_META_SUFFIX = '.meta.json'
/** 列表行内删除的撤销窗口 */
export const UNDO_WINDOW_MS = 5000

/** 纯文本查看器分块大小（512KB 懒加载，PC-108） */
export const TEXT_CHUNK_BYTES = 512 * 1024
/** 在线编辑允许的最大文件体积（超过则只读） */
export const TEXT_EDIT_MAX_BYTES = 4 * 1024 * 1024
/** 图片预览单张上限 */
export const IMAGE_MAX_BYTES = 24 * 1024 * 1024
/** 封面失败冷却 */
export const COVER_FAIL_COOLDOWN_MS = 30_000
/** 封面允许转存的原图上限 */
export const COVER_MAX_BYTES = 8 * 1024 * 1024
/** 滚动容器底部安全占位（bottomChromeHeight + 12px 由 CSS 变量下发） */
export const BOTTOM_SAFE_PADDING = 12

export const SORT_PREF_LIMIT = 500

export const VIDEO_EXTS = [
  'mp4',
  'm4v',
  'mov',
  'webm',
  'mkv',
  'avi',
  'flv',
  'ts',
  'm2ts',
  'wmv',
  'vob',
  'mpg',
  'mpeg',
  'asf',
  'divx',
  '3gp',
  'rmvb',
  'rm'
] as const

export const AUDIO_EXTS = [
  'mp3',
  'm4a',
  'aac',
  'flac',
  'ogg',
  'opus',
  'wav',
  'mka',
  'wma',
  'ape',
  'dts'
] as const

export const COMIC_EXTS = ['zip', 'cbz', 'rar', 'cbr'] as const
export const NOVEL_EXTS = ['epub'] as const
export const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'heic', 'avif'] as const
export const TEXT_EXTS = [
  'txt',
  'md',
  'json',
  'log',
  'xml',
  'yaml',
  'yml',
  'css',
  'js',
  'ts',
  'tsx',
  'csv',
  'ini',
  'conf',
  'nfo',
  'srt',
  'ass',
  'ssa'
] as const

const SET = <T extends readonly string[]>(list: T): Set<string> => new Set(list)

const VIDEO_SET = SET(VIDEO_EXTS)
const AUDIO_SET = SET(AUDIO_EXTS)
const COMIC_SET = SET(COMIC_EXTS)
const NOVEL_SET = SET(NOVEL_EXTS)
const IMAGE_SET = SET(IMAGE_EXTS)
const TEXT_SET = SET(TEXT_EXTS)

export function extOf(name: string): string {
  const i = name.lastIndexOf('.')
  if (i <= 0 || i === name.length - 1) return ''
  return name.slice(i + 1).toLowerCase()
}

/**
 * 按扩展名判定媒体类型。
 * 注意：`.txt` 归 `text`（PC-210 默认纯文本阅读器），但带 `novel` 徽标，
 * 以便右键「以小说阅读器打开」与类型徽标保持一致。
 */
export function mediaTypeOf(name: string, isDir = false): MediaType {
  if (isDir) return 'other'
  const ext = extOf(name)
  if (COMIC_SET.has(ext)) return 'comic'
  if (VIDEO_SET.has(ext)) return 'video'
  if (AUDIO_SET.has(ext)) return 'audio'
  if (IMAGE_SET.has(ext)) return 'image'
  if (NOVEL_SET.has(ext)) return 'novel'
  if (TEXT_SET.has(ext)) return 'text'
  return 'other'
}

/** 类型徽标（PC-111「漫画 / 小说 / 图集」） */
export function kindHintOf(name: string, isDir = false): 'comic' | 'novel' | 'gallery' | undefined {
  if (isDir) return undefined
  const mediaType = mediaTypeOf(name)
  if (mediaType === 'comic') return 'comic'
  if (mediaType === 'novel') return 'novel'
  if (extOf(name) === 'txt') return 'novel'
  return undefined
}

export const MEDIA_TYPE_LABEL: Record<MediaType, string> = {
  video: '视频',
  audio: '音频',
  novel: '小说',
  comic: '漫画',
  image: '图片',
  text: '文本',
  other: '文件'
}

export const CONNECTION_TYPE_LABEL: Record<ConnectionType, string> = {
  local: '本地',
  webdav: 'WebDAV',
  smb: 'SMB'
}

export const SUPPORTED_CONNECTION_TYPES: readonly ConnectionType[] = ['local', 'webdav', 'smb']

export const RESERVED_PROTOCOL_MESSAGE: Record<string, string> = {
  ftp: 'FTP 支持尚未实现',
  sftp: 'SFTP 支持尚未实现',
  nfs: 'NFS 支持尚未实现'
}

export const STORAGE_ERROR_TEXT: Record<string, string> = {
  InvalidPath: '路径不合法',
  InvalidConfig: '连接配置不完整',
  NotFound: '文件或目录不存在',
  AuthFailed: '认证失败，请检查账号密码',
  Http: '服务器返回错误',
  UnsupportedProtocol: '暂不支持的协议',
  InvalidResponse: '服务器响应无法解析',
  Offline: '网络不可达',
  Busy: '文件被占用',
  Cancelled: '操作已取消',
  Underlying: '底层错误'
}

export const MEDIA_EXT_ACCEPT: Record<'video' | 'audio' | 'image', string[]> = {
  video: [...VIDEO_EXTS],
  audio: [...AUDIO_EXTS],
  image: [...IMAGE_EXTS]
}
