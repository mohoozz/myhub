import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AppInfo } from '@shared/types'
import type { ThemeMode } from '@shared/settings'
import {
  SHORTCUTS,
  SHORTCUT_CONTEXT_LABEL,
  displayCombo,
  type ShortcutContext
} from '@shared/shortcuts'
import { formatBytes } from '@shared/format'
import type { CacheUsage } from '@shared/ipc'
import { api } from '../lib/api'
import { Icon, type IconName } from '../lib/icons'
import { useApp } from '../store/app-store'
import { ConnectionPanel } from '../components/ConnectionPanel'
import { Modal } from '../components/Modal'
import { TrashPanel } from './FavoritesPage'

type SectionId =
  'connections' | 'appearance' | 'browse' | 'storage' | 'data' | 'shortcuts' | 'about'

const SECTIONS: Array<{ id: SectionId; label: string; icon: IconName }> = [
  { id: 'connections', label: '连接源', icon: 'link' },
  { id: 'appearance', label: '外观与显示', icon: 'palette' },
  { id: 'browse', label: '浏览', icon: 'folder' },
  { id: 'storage', label: '存储与缓存', icon: 'hard-drive' },
  { id: 'data', label: '数据', icon: 'package' },
  { id: 'shortcuts', label: '快捷键', icon: 'zap' },
  { id: 'about', label: '关于与诊断', icon: 'info' }
]

function mapSection(raw: string | null): SectionId | null {
  if (!raw) return null
  if (raw === 'diagnostics' || raw === 'about') return 'about'
  if (raw === 'shortcuts') return 'shortcuts'
  const found = SECTIONS.find((section) => section.id === raw)
  return found ? found.id : null
}

function cacheTotal(usage: CacheUsage | null): number {
  return usage?.totalBytes ?? 0
}

export function SettingsPage(): JSX.Element {
  const settings = useApp((state) => state.settings)
  const connections = useApp((state) => state.connections)
  const setSetting = useApp((state) => state.setSetting)
  const pendingSection = useApp((state) => state.settingsSection)
  const consumeSection = useApp((state) => state.consumeSection)
  const toast = useApp((state) => state.toast)

  const [active, setActive] = useState<SectionId>('connections')
  const [usage, setUsage] = useState<CacheUsage | null>(null)
  const [playerUsage, setPlayerUsage] = useState<{
    bytes: number
    files: number
    limitBytes: number
  } | null>(null)
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [logs, setLogs] = useState<{ path: string; lines: string[] } | null>(null)
  const [confirmImport, setConfirmImport] = useState(false)
  const [retentionDraft, setRetentionDraft] = useState(String(settings['trash.retentionDays']))
  const isMac = api.platform.isMac

  useEffect(() => {
    setRetentionDraft(String(settings['trash.retentionDays']))
  }, [settings])

  const commitRetention = (): void => {
    const days = Math.round(Number(retentionDraft))
    if (!Number.isFinite(days) || days < 1 || days > 90) {
      setRetentionDraft(String(settings['trash.retentionDays']))
      toast('回收站保留天数需为 1~90 的整数', 'error')
      return
    }
    setRetentionDraft(String(days))
    if (days !== settings['trash.retentionDays']) void setSetting('trash.retentionDays', days)
  }

  useEffect(() => {
    if (!pendingSection) return
    const mapped = mapSection(pendingSection)
    if (mapped) setActive(mapped)
    consumeSection()
  }, [pendingSection, consumeSection])

  const loadUsage = useCallback(async (): Promise<void> => {
    const outcome = await api.app.cacheUsage()
    if (outcome.ok) setUsage(outcome.data)
    else toast(outcome.error.message, 'error')
    const playerOutcome = await api.player.cacheUsage()
    if (playerOutcome.ok) setPlayerUsage(playerOutcome.data)
  }, [toast])

  const loadLogs = useCallback(async (): Promise<void> => {
    const outcome = await api.logs.tail(300)
    if (outcome.ok) setLogs(outcome.data)
    else toast(outcome.error.message, 'error')
  }, [toast])

  useEffect(() => {
    void loadUsage()
    void api.app.getInfo().then((outcome) => {
      if (outcome.ok) setInfo(outcome.data)
    })
  }, [loadUsage])

  useEffect(() => {
    if (active === 'about' && !logs) void loadLogs()
  }, [active, logs, loadLogs])

  const clearCache = async (partition: 'dirListings' | 'thumbnails' | 'all'): Promise<void> => {
    const outcome = await api.app.clearCache(partition)
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    toast(`已释放 ${formatBytes(outcome.data.freedBytes)}`)
    await loadUsage()
  }

  const clearPlayerCache = async (): Promise<void> => {
    const outcome = await api.player.clearCache()
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    toast(`已释放 ${formatBytes(outcome.data.freedBytes)} 播放缓存`)
    await loadUsage()
  }

  const exportConfig = async (): Promise<void> => {
    const outcome = await api.app.exportConfig()
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    if (!outcome.data.path) return
    toast(`配置已导出：${outcome.data.path}`)
  }

  const runImport = async (): Promise<void> => {
    setConfirmImport(false)
    const outcome = await api.app.importConfig()
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    if (!outcome.data) return
    const { added, updated, skipped } = outcome.data
    toast(`导入完成：新增 ${added} / 更新 ${updated} / 跳过 ${skipped}`)
  }

  const shortcutGroups = useMemo(() => {
    const order: ShortcutContext[] = ['global', 'browse', 'player', 'novel', 'comic', 'browser']
    return order
      .map((context) => ({
        context,
        items: SHORTCUTS.filter((item) => item.context === context)
      }))
      .filter((group) => group.items.length > 0)
  }, [])

  const total = cacheTotal(usage)

  return (
    <div className="page-pane">
      <div className="settings-layout">
        <div className="set-nav">
          {SECTIONS.map((section) => (
            <button
              key={section.id}
              type="button"
              className={active === section.id ? 'set-i on' : 'set-i'}
              onClick={() => setActive(section.id)}
            >
              <Icon name={section.icon} size={15} />
              {section.label}
            </button>
          ))}
        </div>

        <div className="set-body">
          {active === 'connections' && (
            <>
              <div className="group">
                <div className="gh">连接状态</div>
                <div className="srow">
                  <span className="lb">
                    状态缓存
                    <small>
                      浏览页与设置页同源驱动；仅在手动测试或应用启动后重判，不会在浏览过程中闪烁
                    </small>
                  </span>
                  <span className="val">
                    已启用 {connections.filter((item) => item.enabled).length} 个
                  </span>
                </div>
              </div>
              <ConnectionPanel emptyHint="还没有连接源，先添加一个" />
            </>
          )}

          {active === 'appearance' && (
            <div className="group">
              <div className="gh">主题</div>
              <div className="srow">
                <span className="lb">
                  外观模式
                  <small>跟随系统时随系统深浅色实时切换，不重启</small>
                </span>
                <div className="seg">
                  {(['system', 'light', 'dark'] as ThemeMode[]).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      className={settings['app.themeMode'] === mode ? 'on' : ''}
                      onClick={() => void setSetting('app.themeMode', mode)}
                    >
                      {mode === 'system' ? '跟随系统' : mode === 'light' ? '亮色' : '暗色'}
                    </button>
                  ))}
                </div>
              </div>
              <div className="srow">
                <span className="lb">侧边栏默认折叠</span>
                <button
                  type="button"
                  className={settings['window.sidebarCollapsed'] ? 'toggle on' : 'toggle'}
                  onClick={() =>
                    void setSetting('window.sidebarCollapsed', !settings['window.sidebarCollapsed'])
                  }
                  aria-pressed={settings['window.sidebarCollapsed']}
                  aria-label="侧边栏默认折叠"
                >
                  <i />
                </button>
              </div>
            </div>
          )}

          {active === 'browse' && (
            <div className="group">
              <div className="gh">文件浏览</div>
              <div className="srow">
                <span className="lb">默认视图</span>
                <div className="seg">
                  <button
                    type="button"
                    className={settings['browse.viewMode'] === 'grid' ? 'on' : ''}
                    onClick={() => void setSetting('browse.viewMode', 'grid')}
                  >
                    网格
                  </button>
                  <button
                    type="button"
                    className={settings['browse.viewMode'] === 'list' ? 'on' : ''}
                    onClick={() => void setSetting('browse.viewMode', 'list')}
                  >
                    列表
                  </button>
                </div>
              </div>
              <div className="srow">
                <span className="lb">文件名行数（1~5）</span>
                <span className="val">
                  <input
                    type="range"
                    min={1}
                    max={5}
                    step={1}
                    value={settings['browse.fileNameLines']}
                    onChange={(event) =>
                      void setSetting('browse.fileNameLines', Number(event.target.value))
                    }
                  />
                  <span>{settings['browse.fileNameLines']} 行</span>
                </span>
              </div>
              <div className="srow">
                <span className="lb">
                  显示「动态」入口
                  <small>默认隐藏；开启后插入导航「收藏」之后（动态页在 M4 提供）</small>
                </span>
                <button
                  type="button"
                  className={settings['browse.showFeedEntry'] ? 'toggle on' : 'toggle'}
                  onClick={() =>
                    void setSetting('browse.showFeedEntry', !settings['browse.showFeedEntry'])
                  }
                  aria-pressed={settings['browse.showFeedEntry']}
                  aria-label="显示动态入口"
                >
                  <i />
                </button>
              </div>
            </div>
          )}

          {active === 'storage' && (
            <>
              <div className="group">
                <div className="gh">缓存占用</div>
                <div className="cache-row">
                  <span style={{ width: 96 }}>合计</span>
                  <div className="cbar">
                    <i style={{ width: '100%' }} />
                  </div>
                  <span className="csize">{formatBytes(total)}</span>
                </div>
                {(usage?.partitions ?? []).map((partition) => (
                  <div className="cache-row" key={partition.id}>
                    <span style={{ width: 96 }}>{partition.label}</span>
                    <div className="cbar">
                      <i
                        style={{
                          width: `${total > 0 ? Math.max(2, Math.round((partition.bytes / total) * 100)) : 0}%`
                        }}
                      />
                    </div>
                    <span className="csize">{formatBytes(partition.bytes)}</span>
                  </div>
                ))}
              </div>
              <div className="group">
                <div className="gh">清理</div>
                <div className="srow">
                  <span className="lb">目录列表缓存</span>
                  <button
                    type="button"
                    className="btn gh sm"
                    onClick={() => void clearCache('dirListings')}
                  >
                    清理
                  </button>
                </div>
                <div className="srow">
                  <span className="lb">封面缩略图缓存</span>
                  <button
                    type="button"
                    className="btn gh sm"
                    onClick={() => void clearCache('thumbnails')}
                  >
                    清理
                  </button>
                </div>
                <div className="srow">
                  <span className="lb">全部缓存</span>
                  <button
                    type="button"
                    className="btn gh sm"
                    onClick={() => void clearCache('all')}
                  >
                    全部清理
                  </button>
                </div>
              </div>
              <div className="group">
                <div className="gh">播放缓存</div>
                <div className="cache-row">
                  <span style={{ width: 96 }}>边下边播</span>
                  <div className="cbar">
                    <i
                      style={{
                        width: `${
                          playerUsage && playerUsage.limitBytes > 0
                            ? Math.min(
                                100,
                                Math.round((playerUsage.bytes / playerUsage.limitBytes) * 100)
                              )
                            : 0
                        }%`
                      }}
                    />
                  </div>
                  <span className="csize">{formatBytes(playerUsage?.bytes ?? 0)}</span>
                </div>
                <div className="srow">
                  <span className="lb">
                    播放分片缓存
                    <small>
                      上限 {formatBytes(playerUsage?.limitBytes ?? 0)} · {playerUsage?.files ?? 0}{' '}
                      个文件
                    </small>
                  </span>
                  <button
                    type="button"
                    className="btn gh sm"
                    onClick={() => void clearPlayerCache()}
                  >
                    清理
                  </button>
                </div>
              </div>
              <div className="group">
                <div className="gh">位置</div>
                <div className="srow">
                  <span className="lb mono" style={{ fontSize: 11.5 }}>
                    {info?.cacheDir ?? '—'}
                  </span>
                  <button
                    type="button"
                    className="btn gh sm"
                    onClick={() => info && void api.app.revealPath(info.cacheDir)}
                  >
                    打开
                  </button>
                </div>
              </div>
              <div className="group">
                <div className="gh">回收站保留</div>
                <div className="srow">
                  <span className="lb">
                    保留天数
                    <small>自动清理删除超过该天数的回收站条目，1~90 天</small>
                  </span>
                  <div className="row">
                    <input
                      className="picker-input"
                      type="number"
                      min={1}
                      max={90}
                      value={retentionDraft}
                      onChange={(event) => setRetentionDraft(event.target.value)}
                      onBlur={commitRetention}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          commitRetention()
                        }
                      }}
                    />
                    <span className="faint">天</span>
                  </div>
                </div>
              </div>
              <TrashPanel />
            </>
          )}

          {active === 'data' && (
            <div className="group">
              <div className="gh">配置导入 / 导出</div>
              <div className="srow">
                <span className="lb">
                  导出配置
                  <small>JSON 快照，含偏好与连接源配置，不含明文密码</small>
                </span>
                <button type="button" className="btn sec sm" onClick={() => void exportConfig()}>
                  导出…
                </button>
              </div>
              <div className="srow">
                <span className="lb">
                  导入配置
                  <small>按名称 upsert 同名连接源，并合并偏好；已有密码保持不变</small>
                </span>
                <button type="button" className="btn gh sm" onClick={() => setConfirmImport(true)}>
                  导入…
                </button>
              </div>
              <div className="srow">
                <span className="lb mono" style={{ fontSize: 11.5 }}>
                  {info?.dataDir ?? '—'}
                </span>
                <button
                  type="button"
                  className="btn gh sm"
                  onClick={() => info && void api.app.revealPath(info.dataDir)}
                >
                  打开数据目录
                </button>
              </div>
            </div>
          )}

          {active === 'shortcuts' && (
            <>
              {shortcutGroups.map((group) => (
                <div className="group" key={group.context}>
                  <div className="gh">{SHORTCUT_CONTEXT_LABEL[group.context]}</div>
                  {group.items.map((item) => (
                    <div className="srow" key={item.id}>
                      <span className="lb">{item.label}</span>
                      <span className="val mono">{displayCombo(item.combo, isMac)}</span>
                    </div>
                  ))}
                </div>
              ))}
            </>
          )}

          {active === 'about' && (
            <>
              <div className="group">
                <div className="gh">版本信息</div>
                <div className="srow">
                  <span className="lb">MyHub</span>
                  <span className="val">{info?.version ?? '—'}</span>
                </div>
                <div className="srow">
                  <span className="lb">Electron / Chromium / Node</span>
                  <span className="val mono" style={{ fontSize: 11 }}>
                    {info ? `${info.electron} / ${info.chrome} / ${info.node}` : '—'}
                  </span>
                </div>
                <div className="srow">
                  <span className="lb">平台</span>
                  <span className="val mono">{info ? `${info.platform} ${info.arch}` : '—'}</span>
                </div>
              </div>

              <div className="group">
                <div className="gh">日志</div>
                <div className="srow">
                  <span className="lb mono" style={{ fontSize: 11 }}>
                    {logs?.path ?? info?.logsDir ?? '—'}
                  </span>
                  <div className="row">
                    <button type="button" className="btn gh sm" onClick={() => void loadLogs()}>
                      刷新
                    </button>
                    <button
                      type="button"
                      className="btn gh sm"
                      onClick={() =>
                        void api.logs.exportFile().then((outcome) => {
                          if (!outcome.ok) toast(outcome.error.message, 'error')
                          else if (outcome.data.path) toast(`日志已导出：${outcome.data.path}`)
                        })
                      }
                    >
                      导出
                    </button>
                    <button
                      type="button"
                      className="btn gh sm"
                      onClick={() =>
                        void api.logs.clear().then((outcome) => {
                          if (!outcome.ok) toast(outcome.error.message, 'error')
                          else void loadLogs()
                        })
                      }
                    >
                      清空
                    </button>
                    <button
                      type="button"
                      className="btn gh sm"
                      onClick={() => void api.app.openLogsDir()}
                    >
                      打开目录
                    </button>
                  </div>
                </div>
                <div style={{ padding: '0 14px 12px' }}>
                  <div className="logbox">
                    {logs && logs.lines.length > 0
                      ? logs.lines.join('\n')
                      : '暂无日志（或点击「刷新」读取）'}
                  </div>
                </div>
              </div>

              <div className="group">
                <div className="gh">许可说明</div>
                <div style={{ padding: '0 14px 12px' }}>
                  <div className="license">
                    MyHub 桌面端以 MIT 许可发布。播放内核使用的 ffmpeg / mpv 必须为 --disable-gpl 的
                    LGPL 构建，独立存放于 resources/bin，不进入 asar； 本项目不包含 libx264 /
                    libx265 等 GPL 编码器，因此不提供视频转码。 二进制可由
                    scripts/fetch-binaries.mjs 下载并校验 SHA256 后替换。
                  </div>
                </div>
              </div>
            </>
          )}
          <div className="bottom-safe" aria-hidden="true" />
        </div>
      </div>

      {confirmImport ? (
        <Modal
          title="导入配置"
          onClose={() => setConfirmImport(false)}
          footer={
            <>
              <button type="button" className="btn gh" onClick={() => setConfirmImport(false)}>
                取消
              </button>
              <button type="button" className="btn pri" onClick={() => void runImport()}>
                选择文件并导入
              </button>
            </>
          }
        >
          <div style={{ fontSize: 12.5, lineHeight: 1.8 }}>
            导入会覆盖同名偏好项，并按名称更新连接源配置。已保存的密码不会被导出或覆盖。
            建议先导出当前配置作为备份。
          </div>
        </Modal>
      ) : null}
    </div>
  )
}
