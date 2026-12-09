import type { Connection } from '@shared/types'
import { RESERVED_PROTOCOL_MESSAGE } from '@shared/constants'
import type { StorageAdapter } from './types'
import { LocalAdapter } from './local'
import { WebDAVAdapter } from './webdav'
import { SMBAdapter } from './smb'
import { StorageError } from './errors'
import type { CredentialVault } from '../credentials/vault'
import type { AppLogger } from '../utils/logger'

interface CachedAdapter {
  adapter: StorageAdapter
  signature: string
}

/** 适配器工厂：按连接源缓存实例；配置/凭据变化即重建（避免旧凭据残留） */
export class AdapterFactory {
  private readonly cache = new Map<string, CachedAdapter>()

  constructor(
    private readonly vault: CredentialVault,
    private readonly logger: AppLogger
  ) {}

  get(connection: Connection): StorageAdapter {
    const password = connection.type === 'local' ? null : this.vault.read(connection.id)
    const signature = `${connection.type}|${JSON.stringify(connection.config)}|${password ?? ''}`
    const cached = this.cache.get(connection.id)
    if (cached && cached.signature === signature) return cached.adapter
    if (cached) cached.adapter.dispose()

    const adapter = this.create(connection, password)
    this.cache.set(connection.id, { adapter, signature })
    return adapter
  }

  /** 清空路由锁定（休眠唤醒 / 网络切换 / 窗口聚焦探活） */
  invalidateRoute(connectionId: string): void {
    this.cache.get(connectionId)?.adapter.invalidateRoute?.()
  }

  invalidateAllRoutes(): void {
    for (const cached of this.cache.values()) cached.adapter.invalidateRoute?.()
  }

  dispose(connectionId: string): void {
    const cached = this.cache.get(connectionId)
    if (!cached) return
    cached.adapter.dispose()
    this.cache.delete(connectionId)
  }

  disposeAll(): void {
    for (const cached of this.cache.values()) cached.adapter.dispose()
    this.cache.clear()
  }

  private create(connection: Connection, password: string | null): StorageAdapter {
    switch (connection.type) {
      case 'local':
        if (!('path' in connection.config)) {
          throw new StorageError('InvalidConfig', '本地连接源配置缺失')
        }
        return new LocalAdapter(connection.config)
      case 'webdav':
        if (!('baseURL' in connection.config)) {
          throw new StorageError('InvalidConfig', 'WebDAV 连接源配置缺失')
        }
        return new WebDAVAdapter(connection.config, password, this.logger)
      case 'smb':
        if (!('share' in connection.config)) {
          throw new StorageError('InvalidConfig', 'SMB 连接源配置缺失')
        }
        return new SMBAdapter(connection.config, password)
      default: {
        const reserved = String(connection.type)
        throw new StorageError(
          'UnsupportedProtocol',
          RESERVED_PROTOCOL_MESSAGE[reserved] ?? `暂不支持的协议：${reserved}`
        )
      }
    }
  }
}
