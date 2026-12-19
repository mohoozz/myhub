/**
 * 偏好键与默认值（§5.4）。
 * 键名与 iOS `UserDefaults` 对齐，便于配置互导；不认识的键在导入时忽略并记 warn。
 */
import type { ConnectionTestState, SortKey, SortPreference, ViewMode, WindowBounds } from './types'

export type ThemeMode = 'system' | 'light' | 'dark'
export type ReaderTheme = 'auto' | 'day' | 'night' | 'sepia'
export type ReaderPageMode = 'paging' | 'scroll'
export type ComicDirection = 'auto' | 'rtl' | 'ltr'
export type ComicMode = 'single' | 'double' | 'webtoon'
export type TierPreference = 'auto' | 'preferA' | 'preferB' | 'mpvOnly'
export type PlayMode = 'listLoop' | 'singleLoop' | 'shuffle'
export type EmbeddedSubtitleEncoding = 'auto' | 'utf-8' | 'gbk' | 'big5' | 'utf-16le'
export type RemuxAudioPolicy = 'never' | 'aac'
export type BrowserSearchEngine = 'google' | 'bing' | 'baidu' | 'custom'
export type UserAgentMode = 'platform' | 'desktop' | 'mobile'
/** 播放器形态记忆：上次播放使用的 full / mini 形态 */
export type PlaybackMode = 'full' | 'mini'
/** 阅读进度指示：条形（按文件总长显示）或环形 */
export type ProgressIndicatorStyle = 'bar' | 'ring'

export interface SettingsShape {
  // 外观
  'app.themeMode': ThemeMode
  // 浏览
  'browse.sortKey': SortKey
  'browse.sortAscending': boolean
  'browse.viewMode': ViewMode
  'browse.fileNameLines': number
  'browse.loadCovers': boolean
  'browse.openOnSingleClick': boolean
  'browse.sortPreferences.v1': Record<string, SortPreference>
  'browse.showFeedEntry': boolean
  // 收藏 / 阅读
  'favorites.viewMode': ViewMode
  'reading.viewMode': ViewMode
  'reading.progressStyle': ProgressIndicatorStyle
  // 阅读器
  'reader.fontSize': number
  'reader.lineSpacing': number
  'reader.theme': ReaderTheme
  'reader.pageMode': ReaderPageMode
  'reader.comicDirection': ComicDirection
  'reader.comicMode': ComicMode
  'reader.brightness': number
  'reader.useSerifFont': boolean
  // 播放器
  'player.defaultSpeed': number
  'player.lastMode': PlaybackMode
  'player.tierPreference': TierPreference
  'player.preloadSeconds': number
  'player.audioOnlyByDefault': boolean
  'player.volume': number
  'player.muted': boolean
  'player.volumeStep': number
  'player.subtitleFontSize': number
  'player.subtitleDelay': number
  'player.seekStepSeconds': number
  'player.playMode': PlayMode
  'player.embeddedSubtitleEncoding': EmbeddedSubtitleEncoding
  'player.exitFullscreenToMini': boolean
  'player.autoFloatOnMinimize': boolean
  'player.startFullscreen': boolean
  'player.syncSystemVolume': boolean
  /** 播放到结尾后自动退出播放界面 */
  'player.closeOnEnded': boolean
  /** 标题栏 / 操作栏无操作后自动隐藏的秒数，0 表示关闭 */
  'player.chromeAutoHideSeconds': number
  'player.remuxAudioTranscode': RemuxAudioPolicy
  // 音乐（暂缓）
  'music.queueRemovalSyncsList': boolean
  // 浏览器
  'browser.searchEngine': BrowserSearchEngine
  'browser.customSearchTemplate': string
  'browser.userAgent': UserAgentMode
  'browser.privateMode': boolean
  'browser.maxTabs': number
  'browser.openNewTabInForeground': boolean
  'browser.showTabStrip': boolean
  'browser.session.tabs': unknown
  'browser.session.activeTabID': string | null
  'browser.shortcuts.seeded': boolean
  // 缓存与回收站
  'cache.totalLimitMB': number
  'cache.contentCachingEnabled': boolean
  'trash.retentionDays': number
  'downloads.directory': string
  // 安全
  'security.appLockEnabled': boolean
  'security.lockOnMinimize': boolean
  // 桌面集成
  'window.closeToTray': boolean
  /** 不在任务栏显示图标：仅保留托盘图标，最小化/关闭都隐藏到托盘 */
  'window.hideFromTaskbar': boolean
  'notifications.enabled': boolean
  'updates.autoCheck': boolean
  // 连接状态缓存（浏览页与设置页同源驱动）
  'connectionTestStates.v1': Record<string, ConnectionTestState>
  // 窗口
  'window.bounds': WindowBounds | null
  'window.maximized': boolean
  'window.sidebarCollapsed': boolean
  'window.miniBounds': WindowBounds | null
}

export type SettingsKey = keyof SettingsShape
export type SettingsSnapshot = SettingsShape

export const DEFAULT_SETTINGS: SettingsShape = {
  'app.themeMode': 'system',
  'browse.sortKey': 'name',
  'browse.sortAscending': true,
  'browse.viewMode': 'grid',
  'browse.fileNameLines': 3,
  'browse.loadCovers': false,
  'browse.openOnSingleClick': true,
  'browse.sortPreferences.v1': {},
  'browse.showFeedEntry': false,
  'favorites.viewMode': 'grid',
  'reading.viewMode': 'grid',
  'reading.progressStyle': 'bar',
  'reader.fontSize': 17,
  'reader.lineSpacing': 1.6,
  'reader.theme': 'auto',
  'reader.pageMode': 'paging',
  'reader.comicDirection': 'auto',
  'reader.comicMode': 'webtoon',
  'reader.brightness': -1,
  'reader.useSerifFont': false,
  'player.defaultSpeed': 1,
  'player.lastMode': 'full',
  'player.tierPreference': 'auto',
  'player.preloadSeconds': 30,
  'player.audioOnlyByDefault': false,
  'player.volume': 1,
  'player.muted': false,
  'player.volumeStep': 0.05,
  'player.subtitleFontSize': 16,
  'player.subtitleDelay': 0,
  'player.seekStepSeconds': 10,
  'player.playMode': 'listLoop',
  'player.embeddedSubtitleEncoding': 'auto',
  'player.exitFullscreenToMini': false,
  'player.autoFloatOnMinimize': false,
  'player.startFullscreen': false,
  'player.syncSystemVolume': false,
  'player.closeOnEnded': true,
  'player.chromeAutoHideSeconds': 3,
  'player.remuxAudioTranscode': 'aac',
  'music.queueRemovalSyncsList': true,
  'browser.searchEngine': 'bing',
  'browser.customSearchTemplate': '',
  'browser.userAgent': 'platform',
  'browser.privateMode': false,
  'browser.maxTabs': 12,
  'browser.openNewTabInForeground': true,
  'browser.showTabStrip': true,
  'browser.session.tabs': null,
  'browser.session.activeTabID': null,
  'browser.shortcuts.seeded': false,
  'cache.totalLimitMB': 2048,
  'cache.contentCachingEnabled': true,
  'trash.retentionDays': 30,
  'downloads.directory': '',
  'security.appLockEnabled': false,
  'security.lockOnMinimize': false,
  'window.closeToTray': false,
  'window.hideFromTaskbar': false,
  'notifications.enabled': true,
  'updates.autoCheck': true,
  'connectionTestStates.v1': {},
  'window.bounds': null,
  'window.maximized': false,
  'window.sidebarCollapsed': false,
  'window.miniBounds': null
}

export const SETTINGS_KEYS = Object.keys(DEFAULT_SETTINGS) as SettingsKey[]

export function isSettingsKey(value: string): value is SettingsKey {
  return Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, value)
}

/** iOS 键 → PC 处理的映射（导入时按此表转换，见 §5.4） */
export const IOS_KEY_MIGRATION: Record<string, string | null> = {
  'player.landscapePreferred': null,
  'player.orientationMode': null,
  'player.autoPiPOnBackground': 'player.autoFloatOnMinimize',
  'ui.liquidGlassMode': null
}
