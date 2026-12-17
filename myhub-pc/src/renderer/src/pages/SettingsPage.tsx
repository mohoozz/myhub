import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { AppInfo, SecurityStatus, StorageMigrationProgress } from '@shared/types'
import type {
  AppStorageUsage,
  CachePartition,
  CacheUsage,
  LicenseFile,
  UpdateCheckResult
} from '@shared/ipc'
import {
  SHORTCUTS,
  SHORTCUT_CONTEXT_LABEL,
  displayCombo,
  type ShortcutContext
} from '@shared/shortcuts'
import { formatBytes } from '@shared/format'
import { api } from '../lib/api'
import { Icon, type IconName } from '../lib/icons'
import { useApp } from '../store/app-store'
import { ConnectionPanel } from '../components/ConnectionPanel'
import { Modal } from '../components/Modal'
import { DownloadsQueue } from '../components/DownloadsQueue'
import { TrashPanel } from './FavoritesPage'

const SECTIONS = [
  { id: 'connections', label: '连接源', icon: 'link' },
  { id: 'reader', label: '阅读器', icon: 'book-open' },
  { id: 'player', label: '播放器', icon: 'play-circle' },
  { id: 'display', label: '显示', icon: 'palette' },
  { id: 'browser', label: '浏览器', icon: 'globe' },
  { id: 'storage', label: '存储与缓存', icon: 'hard-drive' },
  { id: 'downloads', label: '下载', icon: 'download' },
  { id: 'security', label: '安全', icon: 'shield' },
  { id: 'data', label: '数据', icon: 'package' },
  { id: 'shortcuts', label: '快捷键', icon: 'zap' },
  { id: 'about', label: '关于', icon: 'info' }
] as const

type SectionId = (typeof SECTIONS)[number]['id']

function mapSection(raw: string | null): SectionId | null {
  if (!raw) return null
  // 兼容旧入口：外观 / 浏览合并为「显示」，诊断归入「关于」
  if (raw === 'appearance' || raw === 'browse') return 'display'
  if (raw === 'diagnostics' || raw === 'about') return 'about'
  if (raw === 'shortcuts') return 'shortcuts'
  const found = SECTIONS.find((section) => section.id === raw)
  return found ? found.id : null
}

interface RowProps {
  label: ReactNode
  hint?: ReactNode
  children: ReactNode
}

function Row({ label, hint, children }: RowProps): JSX.Element {
  return (
    <div className="srow">
      <span className="lb">
        {label}
        {hint ? <small>{hint}</small> : null}
      </span>
      {children}
    </div>
  )
}

interface ToggleRowProps {
  label: string
  hint?: string
  value: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
}

function ToggleRow({ label, hint, value, onChange, disabled }: ToggleRowProps): JSX.Element {
  return (
    <Row label={label} hint={hint}>
      <button
        type="button"
        className={value ? 'toggle on' : 'toggle'}
        onClick={() => onChange(!value)}
        aria-pressed={value}
        aria-label={label}
        disabled={disabled}
        style={disabled ? { opacity: 0.45, cursor: 'not-allowed' } : undefined}
      >
        <i />
      </button>
    </Row>
  )
}

interface SegRowProps<T extends string> {
  label: string
  hint?: string
  value: T
  options: ReadonlyArray<{ value: T; label: string }>
  onChange: (next: T) => void
}

function SegRow<T extends string>({
  label,
  hint,
  value,
  options,
  onChange
}: SegRowProps<T>): JSX.Element {
  return (
    <Row label={label} hint={hint}>
      <div className="seg">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            className={value === option.value ? 'on' : ''}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </Row>
  )
}

interface RangeRowProps {
  label: string
  hint?: string
  value: number
  min: number
  max: number
  step: number
  onChange: (next: number) => void
  format?: (value: number) => string
}

function RangeRow({
  label,
  hint,
  value,
  min,
  max,
  step,
  onChange,
  format
}: RangeRowProps): JSX.Element {
  return (
    <Row label={label} hint={hint}>
      <span className="val">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(event) => onChange(Number(event.target.value))}
        />
        <span>{format ? format(value) : String(value)}</span>
      </span>
    </Row>
  )
}

type MigrationState = {
  label: string
  phase: 'preparing' | StorageMigrationProgress['phase'] | 'success' | 'error'
  percent: number
  current: number
  total: number
  message: string
  error?: string
}

export function SettingsPage(): JSX.Element {
  const settings = useApp((state) => state.settings)
  const connections = useApp((state) => state.connections)
  const setSetting = useApp((state) => state.setSetting)
  const pendingSection = useApp((state) => state.settingsSection)
  const consumeSection = useApp((state) => state.consumeSection)
  const setLocked = useApp((state) => state.setLocked)
  const toast = useApp((state) => state.toast)
  const refreshDownloads = useApp((state) => state.refreshDownloads)

  const [active, setActive] = useState<SectionId>('connections')
  const [usage, setUsage] = useState<CacheUsage | null>(null)
  const [storageUsage, setStorageUsage] = useState<AppStorageUsage | null>(null)
  const [licenses, setLicenses] = useState<LicenseFile[] | null>(null)
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [security, setSecurity] = useState<SecurityStatus | null>(null)
  const [pinModal, setPinModal] = useState<'enable' | 'disable' | null>(null)
  const [pinDraft, setPinDraft] = useState('')
  const [pinConfirm, setPinConfirm] = useState('')
  const [pinError, setPinError] = useState('')
  const [pinBusy, setPinBusy] = useState(false)
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [logs, setLogs] = useState<{ path: string; lines: string[] } | null>(null)
  const [confirmImport, setConfirmImport] = useState(false)
  const [migration, setMigration] = useState<MigrationState | null>(null)
  const migrationRunningRef = useRef(false)
  const [retentionDraft, setRetentionDraft] = useState(String(settings['trash.retentionDays']))
  const [limitDraft, setLimitDraft] = useState(String(settings['cache.totalLimitMB']))
  const [templateDraft, setTemplateDraft] = useState(settings['browser.customSearchTemplate'])
  const isMac = api.platform.isMac

  useEffect(() => {
    setRetentionDraft(String(settings['trash.retentionDays']))
  }, [settings])

  useEffect(() => {
    setLimitDraft(String(settings['cache.totalLimitMB']))
  }, [settings])

  useEffect(() => {
    setTemplateDraft(settings['browser.customSearchTemplate'])
  }, [settings])

  const commitTemplate = (): void => {
    const next = templateDraft.trim()
    if (next === settings['browser.customSearchTemplate']) return
    if (next && !next.includes('{query}')) {
      toast('自定义模板需包含 {query} 占位符', 'error')
      setTemplateDraft(settings['browser.customSearchTemplate'])
      return
    }
    void setSetting('browser.customSearchTemplate', next)
  }

  const clearBrowserData = async (kind: 'cache' | 'cookies' | 'history'): Promise<void> => {
    const outcome = await api.browser.clearData(kind)
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    toast(kind === 'cache' ? '已清除缓存' : kind === 'cookies' ? '已清除 Cookie' : '已清除历史记录')
  }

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

  const commitLimit = (): void => {
    const limit = Math.round(Number(limitDraft))
    if (!Number.isFinite(limit) || limit < 64 || limit > 1_048_576) {
      setLimitDraft(String(settings['cache.totalLimitMB']))
      toast('缓存总容量需为 64~1048576 MB', 'error')
      return
    }
    setLimitDraft(String(limit))
    if (limit !== settings['cache.totalLimitMB']) void setSetting('cache.totalLimitMB', limit)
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
  }, [toast])

  const loadLogs = useCallback(async (): Promise<void> => {
    const outcome = await api.logs.tail(300)
    if (outcome.ok) setLogs(outcome.data)
    else toast(outcome.error.message, 'error')
  }, [toast])

  const loadStorageUsage = useCallback(async (): Promise<void> => {
    const outcome = await api.app.storageUsage()
    if (outcome.ok) setStorageUsage(outcome.data)
    else toast(outcome.error.message, 'error')
  }, [toast])

  const loadLicenses = useCallback(async (): Promise<void> => {
    const outcome = await api.app.licenses()
    if (outcome.ok) setLicenses(outcome.data)
    else toast(outcome.error.message, 'error')
  }, [toast])

  const loadSecurity = useCallback(async (): Promise<void> => {
    const outcome = await api.security.status()
    if (outcome.ok) setSecurity(outcome.data)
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
    if (active === 'about' && !storageUsage) void loadStorageUsage()
    if (active === 'about' && !licenses) void loadLicenses()
    if (active === 'security' && !security) void loadSecurity()
    if (active === 'downloads') void refreshDownloads()
  }, [
    active,
    logs,
    storageUsage,
    licenses,
    security,
    loadLogs,
    loadStorageUsage,
    loadLicenses,
    loadSecurity,
    refreshDownloads
  ])

  const clearCache = async (partition: CachePartition): Promise<void> => {
    const outcome = await api.app.clearCache(partition)
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    toast(`已释放 ${formatBytes(outcome.data.freedBytes)}`)
    await loadUsage()
  }

  const clearPartition = async (partition: CachePartition): Promise<void> => {
    await clearCache(partition)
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

  const chooseDownloadsDir = async (): Promise<void> => {
    const outcome = await api.app.pickDirectory()
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    if (!outcome.data) return
    await setSetting('downloads.directory', outcome.data)
  }

  const applyStoragePaths = async (
    patch: { dataDir?: string | null; cacheDir?: string | null },
    label: '数据目录' | '缓存目录'
  ): Promise<void> => {
    if (migrationRunningRef.current) return
    migrationRunningRef.current = true
    setMigration({
      label,
      phase: 'preparing',
      percent: 0,
      current: 0,
      total: 0,
      message: `正在准备迁移${label}…`
    })
    try {
      const outcome = await api.app.setStoragePaths(patch)
      if (!outcome.ok) {
        setMigration({
          label,
          phase: 'error',
          percent: 0,
          current: 0,
          total: 0,
          message: `${label}迁移失败`,
          error: outcome.error.message
        })
        return
      }
      const refreshed = await api.app.getInfo()
      if (refreshed.ok) setInfo(refreshed.data)
      if (outcome.data.migrated) {
        // 迁移完成后自动重启：释放旧目录中被 Chromium 占用的文件句柄，启动时清理旧目录
        setMigration({
          label,
          phase: 'success',
          percent: 100,
          current: 1,
          total: 1,
          message: '迁移完成，正在重启应用…'
        })
        await new Promise((resolve) => setTimeout(resolve, 700))
        await api.app.relaunch()
        return
      }
      setMigration(null)
      if (label === '缓存目录') void loadUsage()
      toast(`${label}已更新`)
    } catch (error) {
      setMigration({
        label,
        phase: 'error',
        percent: 0,
        current: 0,
        total: 0,
        message: `${label}迁移失败`,
        error: error instanceof Error ? error.message : String(error)
      })
    } finally {
      migrationRunningRef.current = false
    }
  }

  const chooseStorageDir = async (kind: 'dataDir' | 'cacheDir'): Promise<void> => {
    const outcome = await api.app.pickDirectory()
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    if (!outcome.data) return
    await applyStoragePaths(
      kind === 'dataDir' ? { dataDir: outcome.data } : { cacheDir: outcome.data },
      kind === 'dataDir' ? '数据目录' : '缓存目录'
    )
  }

  const openPinModal = (mode: 'enable' | 'disable'): void => {
    setPinDraft('')
    setPinConfirm('')
    setPinError('')
    setPinModal(mode)
  }

  const submitPin = async (): Promise<void> => {
    if (pinBusy) return
    if (!/^\d{4,12}$/.test(pinDraft)) {
      setPinError('PIN 需为 4~12 位数字')
      return
    }
    if (pinModal === 'enable' && pinDraft !== pinConfirm) {
      setPinError('两次输入的 PIN 不一致')
      return
    }
    setPinBusy(true)
    setPinError('')
    try {
      const outcome =
        pinModal === 'enable'
          ? await api.security.setPin(pinDraft)
          : await api.security.disable(pinDraft)
      if (!outcome.ok) {
        setPinError(outcome.error.message)
        return
      }
      setSecurity(outcome.data)
      setPinModal(null)
      toast(pinModal === 'enable' ? '应用锁已启用' : '应用锁已关闭')
    } finally {
      setPinBusy(false)
    }
  }

  const lockNow = async (): Promise<void> => {
    const outcome = await api.security.lock()
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    setLocked(true)
  }

  const checkUpdates = async (): Promise<void> => {
    if (checkingUpdate) return
    setCheckingUpdate(true)
    setUpdateResult(null)
    try {
      const outcome = await api.app.checkUpdates()
      if (!outcome.ok) {
        toast(outcome.error.message, 'error')
        return
      }
      setUpdateResult(outcome.data)
      if (outcome.data.status === 'available') toast(outcome.data.message)
    } finally {
      setCheckingUpdate(false)
    }
  }

  /** 下载更新包：进度经 evt:update-status 广播，这里只负责触发与报错 */
  const downloadUpdate = async (): Promise<void> => {
    const outcome = await api.app.downloadUpdate()
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    setUpdateResult(outcome.data)
  }

  /** 重启并安装：先落盘进度再退出，失败留在当前版本 */
  const installUpdate = async (): Promise<void> => {
    const outcome = await api.app.installUpdate()
    if (!outcome.ok) toast(`安装失败：${outcome.error.message}`, 'error')
  }

  useEffect(
    () =>
      api.on('evt:update-status', (status) => {
        setUpdateResult(status)
        setCheckingUpdate(status.status === 'checking' || status.status === 'downloading')
      }),
    []
  )

  useEffect(
    () =>
      api.on('evt:storage-migration', (progress) => {
        setMigration((prev) => {
          if (!prev || prev.phase === 'success' || prev.phase === 'error') return prev
          return {
            ...prev,
            label: progress.label,
            phase: progress.phase,
            percent: progress.percent,
            current: progress.current,
            total: progress.total,
            message: progress.message ?? prev.message
          }
        })
      }),
    []
  )

  const openLicense = async (path: string): Promise<void> => {
    const outcome = await api.app.openLicense(path)
    if (!outcome.ok) toast(outcome.error.message, 'error')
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

  const partitions = useMemo(() => usage?.partitions ?? [], [usage])
  const metrics = useMemo(() => usage?.metrics ?? [], [usage])
  const total = partitions.reduce((sum, partition) => sum + partition.bytes, 0)
  const downloadsDir = settings['downloads.directory'] || info?.downloadsDir || '—'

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
              <Icon name={section.icon as IconName} size={15} />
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

          {active === 'reader' && (
            <>
              <div className="group">
                <div className="gh">正文阅读</div>
                <RangeRow
                  label="字号"
                  hint="10~40 px；阅读器内也可随时调整"
                  min={10}
                  max={40}
                  step={1}
                  value={settings['reader.fontSize']}
                  onChange={(next) => void setSetting('reader.fontSize', next)}
                  format={(next) => `${next} px`}
                />
                <RangeRow
                  label="行距"
                  min={1}
                  max={3}
                  step={0.1}
                  value={settings['reader.lineSpacing']}
                  onChange={(next) => void setSetting('reader.lineSpacing', next)}
                  format={(next) => next.toFixed(1)}
                />
                <SegRow
                  label="阅读主题"
                  hint="「自动」跟随应用深浅色"
                  value={settings['reader.theme']}
                  options={[
                    { value: 'auto', label: '自动' },
                    { value: 'day', label: '日间' },
                    { value: 'night', label: '夜间' },
                    { value: 'sepia', label: '护眼' }
                  ]}
                  onChange={(next) => void setSetting('reader.theme', next)}
                />
                <SegRow
                  label="翻页方式"
                  value={settings['reader.pageMode']}
                  options={[
                    { value: 'paging', label: '翻页' },
                    { value: 'scroll', label: '滚动' }
                  ]}
                  onChange={(next) => void setSetting('reader.pageMode', next)}
                />
                <ToggleRow
                  label="衬线字体"
                  hint="正文使用衬线字体，长文阅读更接近纸书"
                  value={settings['reader.useSerifFont']}
                  onChange={(next) => void setSetting('reader.useSerifFont', next)}
                />
                <RangeRow
                  label="亮度"
                  hint="-1 表示跟随系统亮度"
                  min={-1}
                  max={1}
                  step={0.05}
                  value={settings['reader.brightness']}
                  onChange={(next) => void setSetting('reader.brightness', next)}
                  format={(next) => (next < 0 ? '跟随系统' : `${Math.round(next * 100)}%`)}
                />
              </div>

              <div className="group">
                <div className="gh">漫画阅读</div>
                <SegRow
                  label="默认模式"
                  value={settings['reader.comicMode']}
                  options={[
                    { value: 'single', label: '单页' },
                    { value: 'double', label: '双页' },
                    { value: 'webtoon', label: '条漫' }
                  ]}
                  onChange={(next) => void setSetting('reader.comicMode', next)}
                />
                <SegRow
                  label="阅读方向"
                  hint="「自动」按页宽与文件名规则判断"
                  value={settings['reader.comicDirection']}
                  options={[
                    { value: 'auto', label: '自动' },
                    { value: 'rtl', label: '从右到左' },
                    { value: 'ltr', label: '从左到右' }
                  ]}
                  onChange={(next) => void setSetting('reader.comicDirection', next)}
                />
              </div>
            </>
          )}

          {active === 'player' && (
            <>
              <div className="group">
                <div className="gh">播放</div>
                <SegRow
                  label="默认倍速"
                  value={String(settings['player.defaultSpeed'])}
                  options={[
                    { value: '0.5', label: '0.5×' },
                    { value: '0.75', label: '0.75×' },
                    { value: '1', label: '1×' },
                    { value: '1.25', label: '1.25×' },
                    { value: '1.5', label: '1.5×' },
                    { value: '2', label: '2×' }
                  ]}
                  onChange={(next) => void setSetting('player.defaultSpeed', Number(next))}
                />
                <SegRow
                  label="解码偏好"
                  hint="自动按直连 → 重封装 → mpv 逐级降级"
                  value={settings['player.tierPreference']}
                  options={[
                    { value: 'auto', label: '自动' },
                    { value: 'preferA', label: '优先直连' },
                    { value: 'preferB', label: '优先重封装' },
                    { value: 'mpvOnly', label: '仅 mpv' }
                  ]}
                  onChange={(next) => void setSetting('player.tierPreference', next)}
                />
                <RangeRow
                  label="预读窗口"
                  hint="起播前预取的秒数，0 表示关闭"
                  min={0}
                  max={120}
                  step={5}
                  value={settings['player.preloadSeconds']}
                  onChange={(next) => void setSetting('player.preloadSeconds', next)}
                  format={(next) => `${next} 秒`}
                />
                <RangeRow
                  label="快进步长"
                  min={1}
                  max={120}
                  step={1}
                  value={settings['player.seekStepSeconds']}
                  onChange={(next) => void setSetting('player.seekStepSeconds', next)}
                  format={(next) => `${next} 秒`}
                />
                <RangeRow
                  label="音量步进"
                  min={1}
                  max={20}
                  step={1}
                  value={Math.round(settings['player.volumeStep'] * 100)}
                  onChange={(next) => void setSetting('player.volumeStep', next / 100)}
                  format={(next) => `${next}%`}
                />
                <ToggleRow
                  label="音量联动系统音量"
                  hint="关闭时仅调节播放器内部音量"
                  value={settings['player.syncSystemVolume']}
                  onChange={(next) => void setSetting('player.syncSystemVolume', next)}
                />
                <ToggleRow
                  label="纯音频默认播放"
                  hint="打开音频文件时直接进入纯音频模式"
                  value={settings['player.audioOnlyByDefault']}
                  onChange={(next) => void setSetting('player.audioOnlyByDefault', next)}
                />
              </div>

              <div className="group">
                <div className="gh">字幕</div>
                <RangeRow
                  label="字幕字号"
                  min={8}
                  max={40}
                  step={1}
                  value={settings['player.subtitleFontSize']}
                  onChange={(next) => void setSetting('player.subtitleFontSize', next)}
                  format={(next) => `${next} px`}
                />
                <RangeRow
                  label="字幕延迟"
                  min={-10}
                  max={10}
                  step={0.5}
                  value={settings['player.subtitleDelay']}
                  onChange={(next) => void setSetting('player.subtitleDelay', next)}
                  format={(next) => `${next > 0 ? '+' : ''}${next.toFixed(1)} 秒`}
                />
                <SegRow
                  label="内嵌字幕编码"
                  hint="乱码时手动指定，下次加载字幕生效"
                  value={settings['player.embeddedSubtitleEncoding']}
                  options={[
                    { value: 'auto', label: '自动' },
                    { value: 'utf-8', label: 'UTF-8' },
                    { value: 'gbk', label: 'GBK' },
                    { value: 'big5', label: 'Big5' },
                    { value: 'utf-16le', label: 'UTF-16LE' }
                  ]}
                  onChange={(next) => void setSetting('player.embeddedSubtitleEncoding', next)}
                />
              </div>

              <div className="group">
                <div className="gh">窗口行为</div>
                <ToggleRow
                  label="退出全屏进入 mini"
                  hint="全屏播放时退出全屏，直接回到页面底部的 mini 播放条"
                  value={settings['player.exitFullscreenToMini']}
                  onChange={(next) => void setSetting('player.exitFullscreenToMini', next)}
                />
                <ToggleRow
                  label="最小化时进入悬浮窗"
                  hint="主窗口最小化后收为置顶迷你悬浮窗，继续播放"
                  value={settings['player.autoFloatOnMinimize']}
                  onChange={(next) => void setSetting('player.autoFloatOnMinimize', next)}
                />
                <ToggleRow
                  label="启动即全屏"
                  hint="打开媒体后直接进入全屏播放"
                  value={settings['player.startFullscreen']}
                  onChange={(next) => void setSetting('player.startFullscreen', next)}
                />
              </div>
            </>
          )}

          {active === 'display' && (
            <>
              <div className="group">
                <div className="gh">外观</div>
                <SegRow
                  label="主题模式"
                  hint="跟随系统时随系统深浅色实时切换，不重启"
                  value={settings['app.themeMode']}
                  options={[
                    { value: 'system', label: '跟随系统' },
                    { value: 'light', label: '亮色' },
                    { value: 'dark', label: '暗色' }
                  ]}
                  onChange={(next) => void setSetting('app.themeMode', next)}
                />
                <ToggleRow
                  label="侧边栏默认折叠"
                  value={settings['window.sidebarCollapsed']}
                  onChange={(next) => void setSetting('window.sidebarCollapsed', next)}
                />
              </div>

              <div className="group">
                <div className="gh">文件浏览</div>
                <SegRow
                  label="默认视图"
                  value={settings['browse.viewMode']}
                  options={[
                    { value: 'grid', label: '网格' },
                    { value: 'list', label: '列表' }
                  ]}
                  onChange={(next) => void setSetting('browse.viewMode', next)}
                />
                <RangeRow
                  label="文件名行数"
                  hint="浏览 / 收藏 / 阅读三页的网格与列表同时生效"
                  min={1}
                  max={5}
                  step={1}
                  value={settings['browse.fileNameLines']}
                  onChange={(next) => void setSetting('browse.fileNameLines', next)}
                  format={(next) => `${next} 行`}
                />
                <ToggleRow
                  label="加载封面"
                  hint="默认关闭，列表只显示文件类型图标；开启后按需加载图片与音视频封面"
                  value={settings['browse.loadCovers']}
                  onChange={(next) => void setSetting('browse.loadCovers', next)}
                />
                <SegRow
                  label="进度显示"
                  hint="浏览与「正在阅读」页共用；进度条按文件总长显示，长内容更易判断"
                  value={settings['reading.progressStyle']}
                  options={[
                    { value: 'bar', label: '进度条' },
                    { value: 'ring', label: '圆环' }
                  ]}
                  onChange={(next) => void setSetting('reading.progressStyle', next)}
                />
                <SegRow
                  label="打开方式"
                  hint="双击打开时单击仅选中"
                  value={settings['browse.openOnSingleClick'] ? 'single' : 'double'}
                  options={[
                    { value: 'single', label: '单击打开' },
                    { value: 'double', label: '双击打开' }
                  ]}
                  onChange={(next) =>
                    void setSetting('browse.openOnSingleClick', next === 'single')
                  }
                />
                <ToggleRow
                  label="显示「动态」入口"
                  hint="默认隐藏；开启后插入导航「收藏」之后"
                  value={settings['browse.showFeedEntry']}
                  onChange={(next) => void setSetting('browse.showFeedEntry', next)}
                />
              </div>

              <div className="group">
                <div className="gh">系统集成</div>
                <ToggleRow
                  label="关闭时最小化到托盘"
                  hint="开启后点关闭按钮仅隐藏窗口，从托盘菜单「退出」才真正退出"
                  value={settings['window.closeToTray']}
                  onChange={(next) => void setSetting('window.closeToTray', next)}
                />
                <ToggleRow
                  label="不在任务栏显示图标"
                  hint="仅保留托盘图标；最小化与关闭都会隐藏到托盘，从托盘图标恢复窗口或退出"
                  value={settings['window.hideFromTaskbar']}
                  onChange={(next) => void setSetting('window.hideFromTaskbar', next)}
                />
                <ToggleRow
                  label="桌面通知"
                  hint="下载完成 / 离线缓存完成时提醒，点击聚焦并跳到对应页面"
                  value={settings['notifications.enabled']}
                  onChange={(next) => void setSetting('notifications.enabled', next)}
                />
                <Row label="全屏快捷键" hint="mac 为 Ctrl+Cmd+F；Windows / Linux 为 F11">
                  <span className="val mono">{isMac ? 'Ctrl+Cmd+F' : 'F11'}</span>
                </Row>
              </div>
            </>
          )}

          {active === 'browser' && (
            <>
              <div className="group">
                <div className="gh">搜索引擎</div>
                <div className="srow">
                  <span className="lb">
                    默认搜索引擎
                    <small>地址栏输入非网址内容时按此引擎搜索</small>
                  </span>
                  <div className="seg">
                    {(
                      [
                        ['google', 'Google'],
                        ['bing', 'Bing'],
                        ['baidu', '百度'],
                        ['custom', '自定义']
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        className={settings['browser.searchEngine'] === value ? 'on' : ''}
                        onClick={() => void setSetting('browser.searchEngine', value)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                {settings['browser.searchEngine'] === 'custom' ? (
                  <div className="srow">
                    <span className="lb">
                      自定义模板
                      <small>
                        使用 {'{query}'} 占位搜索词，例如 https://example.com/s?q={'{query}'}
                      </small>
                    </span>
                    <input
                      className="picker-input"
                      style={{ width: 280 }}
                      value={templateDraft}
                      placeholder="https://…?q={query}"
                      onChange={(event) => setTemplateDraft(event.target.value)}
                      onBlur={commitTemplate}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          commitTemplate()
                        }
                      }}
                    />
                  </div>
                ) : null}
              </div>

              <div className="group">
                <div className="gh">标签与 UA</div>
                <div className="srow">
                  <span className="lb">
                    默认 UA
                    <small>修改后对下一次导航生效，已加载页面需刷新</small>
                  </span>
                  <div className="seg">
                    {(
                      [
                        ['platform', '跟随平台'],
                        ['desktop', '桌面'],
                        ['mobile', '移动']
                      ] as const
                    ).map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        className={settings['browser.userAgent'] === value ? 'on' : ''}
                        onClick={() => void setSetting('browser.userAgent', value)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <ToggleRow
                  label="显示标签栏"
                  hint="关闭后顶部标签栏隐藏，可用工具栏的标签数按钮管理标签"
                  value={settings['browser.showTabStrip']}
                  onChange={(next) => void setSetting('browser.showTabStrip', next)}
                />
                <ToggleRow
                  label="新标签页前台打开"
                  hint="统一控制 target=_blank / window.open / 右键新标签"
                  value={settings['browser.openNewTabInForeground']}
                  onChange={(next) => void setSetting('browser.openNewTabInForeground', next)}
                />
                <RangeRow
                  label="标签数量上限"
                  min={1}
                  max={50}
                  step={1}
                  value={settings['browser.maxTabs']}
                  onChange={(next) => void setSetting('browser.maxTabs', next)}
                  format={(next) => `${next} 个`}
                />
              </div>

              <div className="group">
                <div className="gh">清除浏览数据</div>
                <Row label="缓存">
                  <button
                    type="button"
                    className="btn gh sm"
                    onClick={() => void clearBrowserData('cache')}
                  >
                    清除
                  </button>
                </Row>
                <Row label="Cookie 与站点存储">
                  <button
                    type="button"
                    className="btn gh sm"
                    onClick={() => void clearBrowserData('cookies')}
                  >
                    清除
                  </button>
                </Row>
                <Row label="历史记录">
                  <button
                    type="button"
                    className="btn gh sm"
                    onClick={() => void clearBrowserData('history')}
                  >
                    清除
                  </button>
                </Row>
              </div>
            </>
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
                  <button
                    type="button"
                    className="btn gh sm"
                    onClick={() => void clearCache('all')}
                  >
                    全部清理
                  </button>
                </div>
                {partitions.map((partition) => (
                  <div className="cache-row" key={partition.id}>
                    <span
                      style={{ width: 96 }}
                      title={`分区上限 ${formatBytes(partition.quotaBytes)}`}
                    >
                      {partition.label}
                    </span>
                    <div className="cbar">
                      <i
                        style={{
                          width: `${
                            total > 0 ? Math.max(2, Math.round((partition.bytes / total) * 100)) : 0
                          }%`
                        }}
                      />
                    </div>
                    <span className="csize" title={`分区上限 ${formatBytes(partition.quotaBytes)}`}>
                      {formatBytes(partition.bytes)}
                    </span>
                    <button
                      type="button"
                      className="btn gh sm"
                      onClick={() => void clearPartition(partition.id)}
                    >
                      清理
                    </button>
                  </div>
                ))}
              </div>

              <div className="group">
                <div className="gh">缓存命中率</div>
                {metrics.map((metric) => (
                  <Row
                    key={metric.id}
                    label={metric.label}
                    hint={`命中 ${metric.hits} / 未命中 ${metric.misses}`}
                  >
                    <span className="faint">
                      {metric.hits + metric.misses > 0
                        ? `${Math.round(metric.hitRate * 100)}%`
                        : '—'}
                    </span>
                  </Row>
                ))}
              </div>

              <div className="group">
                <div className="gh">容量与缓存</div>
                <Row label="缓存总容量上限" hint="媒体分片等磁盘缓存的总上限，64~1048576 MB">
                  <div className="row">
                    <input
                      className="picker-input"
                      type="number"
                      min={64}
                      max={1048576}
                      value={limitDraft}
                      onChange={(event) => setLimitDraft(event.target.value)}
                      onBlur={commitLimit}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          commitLimit()
                        }
                      }}
                    />
                    <span className="faint">MB</span>
                  </div>
                </Row>
                <ToggleRow
                  label="内容缓存本地化"
                  hint="关闭后媒体分片不再写入磁盘，离线内容将不可用"
                  value={settings['cache.contentCachingEnabled']}
                  onChange={(next) => void setSetting('cache.contentCachingEnabled', next)}
                />
              </div>

              <div className="group">
                <div className="gh">位置</div>
                <Row label="下载目录" hint={downloadsDir}>
                  <div className="row">
                    <button
                      type="button"
                      className="btn gh sm"
                      onClick={() => void chooseDownloadsDir()}
                    >
                      选择…
                    </button>
                    {settings['downloads.directory'] ? (
                      <button
                        type="button"
                        className="btn gh sm"
                        onClick={() => void setSetting('downloads.directory', '')}
                      >
                        恢复默认
                      </button>
                    ) : null}
                  </div>
                </Row>
                <Row
                  label="缓存目录"
                  hint={info?.cacheDir ?? '—'}
                >
                  <div className="row">
                    <button
                      type="button"
                      className="btn gh sm"
                      onClick={() => void chooseStorageDir('cacheDir')}
                    >
                      选择…
                    </button>
                    {info?.configuredCacheDir ? (
                      <button
                        type="button"
                        className="btn gh sm"
                        onClick={() => void applyStoragePaths({ cacheDir: null }, '缓存目录')}
                      >
                        恢复默认
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn gh sm"
                      onClick={() => info && void api.app.revealPath(info.cacheDir)}
                    >
                      打开
                    </button>
                  </div>
                </Row>
                <Row
                  label="数据目录"
                  hint={info?.dataDir ?? '—'}
                >
                  <div className="row">
                    <button
                      type="button"
                      className="btn gh sm"
                      onClick={() => void chooseStorageDir('dataDir')}
                    >
                      选择…
                    </button>
                    {info?.configuredDataDir ? (
                      <button
                        type="button"
                        className="btn gh sm"
                        onClick={() => void applyStoragePaths({ dataDir: null }, '数据目录')}
                      >
                        恢复默认
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn gh sm"
                      onClick={() => info && void api.app.revealPath(info.dataDir)}
                    >
                      打开
                    </button>
                  </div>
                </Row>
                <div className="srow faint">
                  <span className="lb">
                    路径配置保存在启动配置文件：
                    <span className="mono">{info?.bootstrapFile ?? '—'}</span>
                    <small>
                      选择目录后会自动在所选目录下创建 data（数据）、cache（缓存）一级子目录，立即迁移，完成后自动重启应用并清理旧目录（同名冲突文件保留在旧目录，不覆盖）。
                    </small>
                  </span>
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

          {active === 'downloads' && (
            <>
              <div className="group">
                <div className="gh">下载队列</div>
                <Row label="下载目录" hint={downloadsDir}>
                  <div className="row">
                    <button
                      type="button"
                      className="btn gh sm"
                      onClick={() => void chooseDownloadsDir()}
                    >
                      选择…
                    </button>
                  </div>
                </Row>
                <div className="srow faint">
                  完整文件落到下载目录，与边下边播的分片缓存互不复用；支持暂停后续传（
                  <span className="mono">.myhub-part</span>）。
                </div>
              </div>
              <DownloadsQueue />
            </>
          )}

          {active === 'security' && (
            <>
              <div className="group">
                <div className="gh">应用锁</div>
                <ToggleRow
                  label="启用应用锁"
                  hint="macOS 使用 Touch ID，Windows 使用本地 PIN；关闭前需验证身份"
                  value={security?.appLockEnabled ?? false}
                  onChange={(next) => openPinModal(next ? 'enable' : 'disable')}
                />
                <ToggleRow
                  label="最小化 / 锁屏后上锁"
                  hint="返回应用时需重新验证 PIN 或 Touch ID"
                  value={settings['security.lockOnMinimize']}
                  onChange={(next) => void setSetting('security.lockOnMinimize', next)}
                  disabled={!security?.appLockEnabled}
                />
                <Row label="立即锁定" hint="锁定后需输入 PIN 才能继续使用">
                  <button
                    type="button"
                    className="btn gh sm"
                    disabled={!security?.appLockEnabled}
                    onClick={() => void lockNow()}
                  >
                    锁定
                  </button>
                </Row>
              </div>

              <div className="group">
                <div className="gh">凭据存储</div>
                <Row label="连接源凭据" hint="密码经系统安全存储加密后落库，配置文件不含明文">
                  <span className="val">
                    {security
                      ? security.encryptionAvailable
                        ? '已加密保存'
                        : '系统不支持加密'
                      : '—'}
                  </span>
                </Row>
                <Row label="生物识别" hint="macOS 可使用 Touch ID 解锁应用锁">
                  <span className="val">
                    {security ? (security.biometricAvailable ? '可用' : '不可用') : '—'}
                  </span>
                </Row>
                <Row label="PIN 状态">
                  <span className="val">{security?.hasPin ? '已设置' : '未设置'}</span>
                </Row>
              </div>
            </>
          )}

          {active === 'data' && (
            <div className="group">
              <div className="gh">配置导入 / 导出</div>
              <Row
                label="导出配置"
                hint="JSON 快照，含偏好与连接源配置；不含明文密码、应用锁与下载路径"
              >
                <button type="button" className="btn sec sm" onClick={() => void exportConfig()}>
                  导出…
                </button>
              </Row>
              <Row label="导入配置" hint="按名称 upsert 同名连接源，并合并偏好；已有密码保持不变">
                <button type="button" className="btn gh sm" onClick={() => setConfirmImport(true)}>
                  导入…
                </button>
              </Row>
              <Row label="数据目录" hint={info?.dataDir ?? '—'}>
                <button
                  type="button"
                  className="btn gh sm"
                  onClick={() => info && void api.app.revealPath(info.dataDir)}
                >
                  打开数据目录
                </button>
              </Row>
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
                <Row
                  label={
                    <span className="row" style={{ gap: 10 }}>
                      <Icon name="logo" size={22} />
                      <span>MyHub</span>
                    </span>
                  }
                  hint={info ? `版本 ${info.version}` : undefined}
                >
                  <div className="row">
                    <button
                      type="button"
                      className="btn gh sm"
                      disabled={checkingUpdate}
                      onClick={() => void checkUpdates()}
                    >
                      {checkingUpdate && updateResult?.status !== 'downloading'
                        ? '检查中…'
                        : '检查更新'}
                    </button>
                    {updateResult?.status === 'downloading' ? (
                      <span className="val">
                        {updateResult.percent !== undefined
                          ? `${Math.round(updateResult.percent)}%`
                          : '下载中…'}
                      </span>
                    ) : null}
                    {updateResult?.status === 'available' ? (
                      <button
                        type="button"
                        className="btn pri sm"
                        onClick={() => void downloadUpdate()}
                      >
                        下载更新
                      </button>
                    ) : null}
                    {updateResult?.status === 'downloaded' ? (
                      <button
                        type="button"
                        className="btn pri sm"
                        onClick={() => void installUpdate()}
                      >
                        重启并安装
                      </button>
                    ) : null}
                  </div>
                </Row>
                {updateResult ? <div className="srow faint">{updateResult.message}</div> : null}
                <ToggleRow
                  label="自动检查更新"
                  hint="启动后静默检查一次；开发态或未配置更新源时自动跳过"
                  value={settings['updates.autoCheck']}
                  onChange={(next) => void setSetting('updates.autoCheck', next)}
                />
                <Row label="Electron / Chromium / Node">
                  <span className="val mono" style={{ fontSize: 11 }}>
                    {info ? `${info.electron} / ${info.chrome} / ${info.node}` : '—'}
                  </span>
                </Row>
                <Row label="平台">
                  <span className="val mono">{info ? `${info.platform} ${info.arch}` : '—'}</span>
                </Row>
              </div>

              <div className="group">
                <div className="gh">存储用量</div>
                <Row label="数据目录">
                  <span className="val">
                    {storageUsage ? formatBytes(storageUsage.dataBytes) : '—'}
                  </span>
                </Row>
                <Row label="缓存目录">
                  <span className="val">
                    {storageUsage ? formatBytes(storageUsage.cacheBytes) : '—'}
                  </span>
                </Row>
                <Row label="合计">
                  <span className="val">
                    {storageUsage ? formatBytes(storageUsage.totalBytes) : '—'}
                  </span>
                </Row>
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
                <div className="gh">开源许可</div>
                {licenses && licenses.length > 0 ? (
                  licenses.map((file) => (
                    <Row
                      key={file.path}
                      label={file.name}
                      hint={`${formatBytes(file.bytes)} · ${file.path}`}
                    >
                      <button
                        type="button"
                        className="btn gh sm"
                        onClick={() => void openLicense(file.path)}
                      >
                        打开
                      </button>
                    </Row>
                  ))
                ) : (
                  <div className="srow faint">未随包附带许可文件</div>
                )}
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
            导入会覆盖同名偏好项，并按名称更新连接源配置。已保存的密码、应用锁与下载路径不会被导入或覆盖。
            建议先导出当前配置作为备份。
          </div>
        </Modal>
      ) : null}

      {pinModal ? (
        <Modal
          title={pinModal === 'enable' ? '启用应用锁' : '关闭应用锁'}
          onClose={() => setPinModal(null)}
          footer={
            <>
              <button type="button" className="btn gh" onClick={() => setPinModal(null)}>
                取消
              </button>
              <button
                type="button"
                className="btn pri"
                disabled={pinBusy}
                onClick={() => void submitPin()}
              >
                {pinModal === 'enable' ? '启用' : '关闭'}
              </button>
            </>
          }
        >
          <div className="pin-form">
            <label className="pin-field">
              <span>{pinModal === 'enable' ? '设置 PIN（4~12 位数字）' : '输入当前 PIN'}</span>
              <input
                className="picker-input"
                type="password"
                inputMode="numeric"
                autoFocus
                maxLength={12}
                value={pinDraft}
                onChange={(event) => {
                  setPinDraft(event.target.value.replace(/\D/g, '').slice(0, 12))
                  setPinError('')
                }}
              />
            </label>
            {pinModal === 'enable' ? (
              <label className="pin-field">
                <span>确认 PIN</span>
                <input
                  className="picker-input"
                  type="password"
                  inputMode="numeric"
                  maxLength={12}
                  value={pinConfirm}
                  onChange={(event) => {
                    setPinConfirm(event.target.value.replace(/\D/g, '').slice(0, 12))
                    setPinError('')
                  }}
                />
              </label>
            ) : null}
            {pinError ? <div className="pin-error">{pinError}</div> : null}
            <div className="faint" style={{ fontSize: 11, lineHeight: 1.7 }}>
              忘记 PIN 时只能删除数据目录下的凭据记录后重启，请妥善保管。
            </div>
          </div>
        </Modal>
      ) : null}

      {migration ? (
        <Modal
          narrow
          blocking={migration.phase !== 'error'}
          title={
            migration.phase === 'error'
              ? `${migration.label}迁移失败`
              : migration.phase === 'success'
                ? '迁移完成'
                : `正在迁移${migration.label}`
          }
          onClose={() => {
            if (migration.phase === 'error') setMigration(null)
          }}
          footer={
            migration.phase === 'error' ? (
              <button type="button" className="btn pri" onClick={() => setMigration(null)}>
                知道了
              </button>
            ) : undefined
          }
        >
          <div className="migration-box">
            <div className="migration-msg">{migration.message}</div>
            {migration.phase === 'error' ? (
              <div className="pin-error">{migration.error ?? '未知错误'}</div>
            ) : (
              <>
                <div
                  className={`migration-bar${
                    migration.phase === 'preparing' || migration.phase === 'scanning'
                      ? ' indeterminate'
                      : ''
                  }`}
                >
                  <i
                    style={{
                      width: `${
                        migration.phase === 'preparing' || migration.phase === 'scanning'
                          ? undefined
                          : Math.max(0, Math.min(100, migration.percent))
                      }%`
                    }}
                  />
                </div>
                <div className="migration-meta">
                  <span>
                    {migration.total > 0 && migration.phase === 'copying'
                      ? `${migration.current} / ${migration.total} 个文件`
                      : ''}
                  </span>
                  <span>
                    {migration.phase === 'preparing' || migration.phase === 'scanning'
                      ? ''
                      : `${Math.max(0, Math.min(100, migration.percent))}%`}
                  </span>
                </div>
                <div className="faint migration-hint">
                  {migration.phase === 'done' ? '正在应用新目录…' : '迁移完成前请勿关闭应用。'}
                </div>
              </>
            )}
          </div>
        </Modal>
      ) : null}
    </div>
  )
}
