/** 运行时缓存管理器：注入 Electron 路径与用户容量偏好（PC-605） */
import { getAppPaths } from '../app/paths'
import { settings } from '../settings/store'
import { CacheManager } from './cache-manager'
import { mediaIndex } from './media-index'

export const cacheManager = new CacheManager({
  root: () => getAppPaths().cacheDir,
  limitBytes: () => Math.max(64, settings.get('cache.totalLimitMB')) * 1024 * 1024,
  onClearMedia: () => mediaIndex.reset()
})
