import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type {
  Connection,
  ConnectionConfig,
  ConnectionDraft,
  ConnectionTestState,
  ConnectionType,
  ConnectionView,
  LocalConfig,
  SMBConfig,
  WebDAVConfig
} from '@shared/types'
import {
  deleteConnection,
  findMountPointOwner,
  getConnection,
  insertConnection,
  listConnections,
  setConnectionEnabled,
  updateConnection
} from '../db/records/connections'
import { database } from '../db/database'
import { vault } from '../credentials/vault'
import { AdapterFactory } from '../storage/factory'
import { StorageError, storageErrorShape, toStorageError } from '../storage/errors'
import { normalizeVirtualPath } from '../storage/path'
import { DirCache } from '../cache/dir-cache'
import { logger } from '../utils/logger'
import { broadcast } from '../ipc/events'
import { testStates } from './test-state-service'

function normalizeMountPoint(raw: string): string {
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, '')
  if (!trimmed) throw new StorageError('InvalidConfig', '请填写连接源名称')
  if (trimmed.length > 64) {
    throw new StorageError('InvalidConfig', '连接源名称不能超过 64 个字符')
  }
  return `/${trimmed}`
}

function normalizeWebDAV(config: WebDAVConfig): WebDAVConfig {
  const baseURL = config.baseURL.trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(baseURL)) {
    throw new StorageError('InvalidConfig', 'WebDAV 地址需以 http:// 或 https:// 开头')
  }
  const internal = config.internalBaseURL?.trim().replace(/\/+$/, '') ?? ''
  if (internal && !/^https?:\/\//i.test(internal)) {
    throw new StorageError('InvalidConfig', '内网地址需以 http:// 或 https:// 开头')
  }
  return {
    baseURL,
    ...(internal ? { internalBaseURL: internal } : {}),
    username: (config.username ?? '').trim(),
    rootPath: normalizeVirtualPath(config.rootPath || '/'),
    allowInsecureTLS: config.allowInsecureTLS === true
  }
}

function normalizeSMB(config: SMBConfig): SMBConfig {
  const host = (config.host ?? '').trim()
  const share = (config.share ?? '').trim()
  if (!host) throw new StorageError('InvalidConfig', '请填写 SMB 服务器地址')
  if (!share) throw new StorageError('InvalidConfig', '请填写 SMB 共享名')
  if (/[\\/]/.test(host))
    throw new StorageError('InvalidConfig', '服务器地址只填主机名或 IP，不含斜杠')
  const port = config.port ? Number(config.port) : undefined
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new StorageError('InvalidConfig', '端口需为 1~65535 之间的整数')
  }
  return {
    host,
    share,
    ...(port ? { port } : {}),
    username: (config.username ?? '').trim(),
    domain: (config.domain ?? '').trim(),
    guest: config.guest === true
  }
}

function normalizeLocal(config: LocalConfig): LocalConfig {
  const path = (config.path ?? '').trim()
  if (!path) throw new StorageError('InvalidConfig', '请选择本地目录')
  if (!isAbsolute(path)) throw new StorageError('InvalidConfig', '本地目录必须是绝对路径')
  return { path }
}

function normalizeConfig(type: ConnectionType, config: ConnectionConfig): ConnectionConfig {
  switch (type) {
    case 'local':
      return normalizeLocal(config as LocalConfig)
    case 'webdav':
      return normalizeWebDAV(config as WebDAVConfig)
    case 'smb':
      return normalizeSMB(config as SMBConfig)
    default:
      throw new StorageError('UnsupportedProtocol', `暂不支持的协议：${String(type)}`)
  }
}

function assertMountPointFree(mountPoint: string, excludeId?: string): void {
  const owner = findMountPointOwner(database.connection, mountPoint, excludeId)
  if (owner) {
    throw new StorageError(
      'InvalidConfig',
      `已存在同名连接源「${mountPoint.replace(/^\//, '')}」，请修改名称`
    )
  }
}

/**
 * 连接源管理（PC-101）：校验、原子写入、路由/缓存失效、状态广播。
 * 密码只单向写入凭据库，永不回传渲染层。
 */
class ConnectionService {
  readonly factory = new AdapterFactory(vault, logger)
  private cache: DirCache | null = null

  /** 目录缓存依赖用户缓存目录，由 lifecycle 在启动时注入 */
  init(dirListingsDir: string): void {
    this.cache = new DirCache(dirListingsDir, logger)
  }

  get dirCache(): DirCache {
    if (!this.cache) throw new Error('连接服务尚未初始化')
    return this.cache
  }

  list(): ConnectionView[] {
    const states = testStates.getAll()
    return listConnections(database.connection).map((connection) => ({
      ...connection,
      hasCredential: vault.has(connection.id),
      ...(states[connection.id] ? { testState: states[connection.id] } : {})
    }))
  }

  view(connection: Connection): ConnectionView {
    const state = testStates.get(connection.id)
    return {
      ...connection,
      hasCredential: vault.has(connection.id),
      ...(state ? { testState: state } : {})
    }
  }

  require(id: string): Connection {
    const connection = getConnection(database.connection, id)
    if (!connection) throw new StorageError('NotFound', '连接源不存在或已删除')
    return connection
  }

  requireEnabled(id: string): Connection {
    const connection = this.require(id)
    if (!connection.enabled)
      throw new StorageError('InvalidConfig', '连接源已停用，请先在设置中启用')
    return connection
  }

  save(draft: ConnectionDraft): ConnectionView {
    const existing = draft.id ? this.require(draft.id) : null
    const name = draft.name.trim()
    if (!name) throw new StorageError('InvalidConfig', '请填写连接源名称')
    if (name.length > 64) throw new StorageError('InvalidConfig', '连接源名称不能超过 64 个字符')

    const mountPoint = normalizeMountPoint(draft.mountPoint || name)
    assertMountPointFree(mountPoint, existing?.id)
    const config = normalizeConfig(draft.type, draft.config)

    const connection: Connection = {
      id: existing?.id ?? randomUUID(),
      name,
      type: draft.type,
      mountPoint,
      enabled: draft.enabled,
      config,
      createdAt: existing?.createdAt ?? Date.now()
    }

    const configChanged =
      !existing ||
      existing.type !== connection.type ||
      existing.mountPoint !== connection.mountPoint ||
      JSON.stringify(existing.config) !== JSON.stringify(connection.config)

    if (existing) updateConnection(database.connection, connection)
    else insertConnection(database.connection, connection)

    if (draft.password !== undefined) vault.save(connection.id, draft.password)

    if (existing) this.factory.dispose(connection.id)
    if (configChanged) {
      this.dirCache.removeConnection(connection.id)
      testStates.clear(connection.id)
    }

    const view = this.view(connection)
    broadcast('evt:connections-changed', this.list())
    logger.info(
      'storage',
      `${existing ? '更新' : '新增'}连接源 ${name}（${connection.type} ${mountPoint}）`
    )

    if (configChanged) {
      void this.test(connection.id).catch(() => undefined)
    }
    return view
  }

  remove(id: string): void {
    const connection = this.require(id)
    this.factory.dispose(id)
    deleteConnection(database.connection, id)
    vault.remove(id)
    this.dirCache.removeConnection(id)
    testStates.clear(id)
    broadcast('evt:connections-changed', this.list())
    logger.info('storage', `删除连接源 ${connection.name}（${connection.mountPoint}）`)
  }

  setEnabled(id: string, enabled: boolean): ConnectionView {
    this.require(id)
    setConnectionEnabled(database.connection, id, enabled)
    if (!enabled) this.factory.dispose(id)
    const view = this.view(this.require(id))
    broadcast('evt:connections-changed', this.list())
    return view
  }

  async test(id: string): Promise<ConnectionTestState> {
    const connection = this.require(id)
    const startedAt = Date.now()
    let state: ConnectionTestState
    try {
      const adapter = this.factory.get(connection)
      const result = await adapter.testConnection()
      const message = result.message ?? result.error
      state = {
        ok: result.ok,
        latencyMs: result.latencyMs,
        testedAt: Date.now(),
        ...(result.route ? { route: result.route } : {}),
        ...(message ? { message } : {}),
        ...(result.errorCode ? { errorCode: result.errorCode } : {})
      }
    } catch (error) {
      const shape = storageErrorShape(error)
      state = {
        ok: false,
        latencyMs: Date.now() - startedAt,
        testedAt: Date.now(),
        message: shape.message,
        errorCode: shape.code
      }
    }

    testStates.set(id, state)
    broadcast('evt:connection-test', { id, state })
    logger.info(
      'network-route',
      `连接测试 ${connection.name}：${state.ok ? '成功' : '失败'} · ${state.latencyMs}ms${
        state.route ? ` · ${state.route}` : ''
      }${state.message ? ` · ${state.message}` : ''}`
    )
    return state
  }

  toError(error: unknown): StorageError {
    return toStorageError(error)
  }

  /** 启动时重建路由缓存（休眠唤醒 / 网络切换后由 lifecycle 调用） */
  invalidateRoutes(): void {
    this.factory.invalidateAllRoutes()
  }

  /**
   * 重启后重判：逐个测试已启用的连接源并刷新持久化状态。
   * 浏览过程中不自动改判，只有手动测试或本次启动会更新。
   */
  async retestAll(): Promise<void> {
    const enabled = listConnections(database.connection).filter((connection) => connection.enabled)
    for (const connection of enabled) {
      try {
        await this.test(connection.id)
      } catch (error) {
        logger.warn(
          'network-route',
          `启动重判失败 ${connection.name}：${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
  }

  dispose(): void {
    this.factory.disposeAll()
  }
}

export const connections = new ConnectionService()
