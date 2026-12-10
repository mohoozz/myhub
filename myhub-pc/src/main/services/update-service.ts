/**
 * 自动更新（PC-601 / PC-507）：`electron-updater` 可选加载。
 * - 未随包提供更新源（未打包 / 缺少 app-update.yml）时返回 unsupported，不阻塞启动；
 * - 检查 → 下载（带进度）→ 重启安装；任一步失败都回退到「手动下载」提示；
 * - 状态经 `evt:update-status` 广播，关于页与托盘共用。
 */
import { app } from 'electron'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { UpdateCheckResult } from '@shared/ipc'
import { settings } from '../settings/store'
import { broadcast } from '../ipc/events'
import { logger } from '../utils/logger'

interface UpdateInfoLike {
  version?: string
}

interface AutoUpdaterLike {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  checkForUpdates(): Promise<{ updateInfo?: UpdateInfoLike } | null>
  downloadUpdate(): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
  on(event: string, listener: (...args: unknown[]) => void): void
}

const AUTO_CHECK_DELAY_MS = 15_000

class UpdateService {
  private updater: AutoUpdaterLike | null = null
  private loaded = false
  private state: UpdateCheckResult | null = null

  init(): void {
    if (!app.isPackaged) return
    if (!settings.get('updates.autoCheck')) return
    const timer = setTimeout(() => {
      void this.check(true)
    }, AUTO_CHECK_DELAY_MS)
    timer.unref?.()
  }

  private getUpdater(): AutoUpdaterLike | null {
    if (this.loaded) return this.updater
    this.loaded = true
    try {
      const nodeRequire = createRequire(join(app.getAppPath(), 'package.json'))
      const mod = nodeRequire('electron-updater') as { autoUpdater?: AutoUpdaterLike }
      const updater = mod.autoUpdater
      if (!updater) return null
      updater.autoDownload = false
      updater.autoInstallOnAppQuit = true
      updater.on('update-available', (info) => {
        const latest = (info as UpdateInfoLike | undefined)?.version
        this.publish({
          status: 'available',
          currentVersion: app.getVersion(),
          ...(latest ? { latestVersion: latest } : {}),
          message: latest ? `发现新版本 ${latest}` : '发现新版本'
        })
      })
      updater.on('update-not-available', () => {
        this.publish({
          status: 'latest',
          currentVersion: app.getVersion(),
          message: '当前已是最新版本'
        })
      })
      updater.on('download-progress', (progress) => {
        const percent = Number((progress as { percent?: number } | undefined)?.percent ?? 0)
        this.publish({
          ...(this.state ?? {
            status: 'downloading' as const,
            currentVersion: app.getVersion(),
            message: '正在下载更新'
          }),
          status: 'downloading',
          currentVersion: app.getVersion(),
          percent: Math.max(0, Math.min(1, percent / 100)),
          message: `正在下载更新 ${Math.round(percent)}%`
        })
      })
      updater.on('update-downloaded', () => {
        this.publish({
          status: 'downloaded',
          currentVersion: app.getVersion(),
          ...(this.state?.latestVersion ? { latestVersion: this.state.latestVersion } : {}),
          percent: 1,
          canInstall: true,
          message: '更新已下载，重启后安装'
        })
      })
      updater.on('error', (error) => {
        const message = error instanceof Error ? error.message : String(error)
        logger.warn('update', `自动更新出错：${message}`)
        this.publish({
          status: 'error',
          currentVersion: app.getVersion(),
          message: `更新失败，可手动下载：${message}`
        })
      })
      this.updater = updater
      return updater
    } catch (error) {
      logger.warn(
        'update',
        `electron-updater 不可用：${error instanceof Error ? error.message : String(error)}`
      )
      return null
    }
  }

  private publish(result: UpdateCheckResult): UpdateCheckResult {
    this.state = result
    broadcast('evt:update-status', result)
    return result
  }

  status(): UpdateCheckResult | null {
    return this.state
  }

  async check(silent = false): Promise<UpdateCheckResult> {
    const currentVersion = app.getVersion()
    if (!app.isPackaged) {
      return this.publish({
        status: 'unsupported',
        currentVersion,
        message: '开发模式不检查更新'
      })
    }
    const updater = this.getUpdater()
    if (!updater) {
      return this.publish({
        status: 'unsupported',
        currentVersion,
        message: '当前构建未配置更新源，请手动下载新版本'
      })
    }
    const checking: UpdateCheckResult = {
      status: 'checking',
      currentVersion,
      message: '正在检查更新…'
    }
    this.state = checking
    if (!silent) broadcast('evt:update-status', checking)
    try {
      const result = await updater.checkForUpdates()
      const latestVersion = result?.updateInfo?.version
      if (latestVersion && latestVersion !== currentVersion) {
        return this.publish({
          status: 'available',
          currentVersion,
          latestVersion,
          message: `发现新版本 ${latestVersion}`
        })
      }
      return this.publish({
        status: 'latest',
        currentVersion,
        ...(latestVersion ? { latestVersion } : {}),
        message: '当前已是最新版本'
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.warn('update', `检查更新失败：${message}`)
      return this.publish({
        status: 'error',
        currentVersion,
        message: `检查更新失败，可手动下载：${message}`
      })
    }
  }

  async download(): Promise<UpdateCheckResult> {
    const currentVersion = app.getVersion()
    const updater = this.getUpdater()
    if (!updater) {
      return this.publish({
        status: 'unsupported',
        currentVersion,
        message: '当前构建未配置更新源，请手动下载新版本'
      })
    }
    const latestVersion = this.state?.latestVersion
    this.publish({
      status: 'downloading',
      currentVersion,
      ...(latestVersion ? { latestVersion } : {}),
      percent: 0,
      message: '正在下载更新…'
    })
    try {
      await updater.downloadUpdate()
      return (
        this.state ?? {
          status: 'downloaded',
          currentVersion,
          percent: 1,
          canInstall: true,
          message: '更新已下载，重启后安装'
        }
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logger.warn('update', `下载更新失败：${message}`)
      return this.publish({
        status: 'error',
        currentVersion,
        ...(latestVersion ? { latestVersion } : {}),
        message: `下载更新失败，可手动下载：${message}`
      })
    }
  }

  install(): void {
    if (!this.updater) throw new Error('当前构建未配置更新源')
    this.updater.quitAndInstall(false, true)
  }
}

export const updates = new UpdateService()
