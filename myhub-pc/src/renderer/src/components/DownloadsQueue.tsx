import type { DownloadStatus, DownloadTaskView } from '@shared/downloads'
import { DOWNLOAD_STATUS_LABEL } from '@shared/downloads'
import { formatBytes } from '@shared/format'
import { api } from '../lib/api'
import { Icon } from '../lib/icons'
import { useApp } from '../store/app-store'
import { Modal } from './Modal'

/** 队列操作失败统一走 toast：任务状态以主进程广播为准，不在本地猜 */
async function run(action: Promise<{ ok: boolean; error?: { message: string } }>): Promise<void> {
  const state = useApp.getState()
  const outcome = await action
  if (!outcome.ok) {
    state.toast(`操作失败：${outcome.error?.message ?? '未知错误'}`, 'error')
    return
  }
  void state.refreshDownloads()
}

function percentOf(task: DownloadTaskView): number | null {
  if (task.status === 'done') return 100
  if (task.total <= 0) return null
  return Math.min(100, Math.round((task.received / task.total) * 100))
}

const TONE: Record<DownloadStatus, string> = {
  queued: 'queued',
  running: 'running',
  paused: 'paused',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled'
}

function TaskActions({ task }: { task: DownloadTaskView }): JSX.Element {
  const id = task.id
  const buttons: Array<{
    key: string
    label: string
    icon: 'pause' | 'play' | 'x' | 'refresh' | 'external' | 'target' | 'trash'
    onClick: () => void
  }> = []

  if (task.status === 'running' || task.status === 'queued') {
    buttons.push({
      key: 'pause',
      label: '暂停',
      icon: 'pause',
      onClick: () => void run(api.downloads.pause(id))
    })
  }
  if (task.status === 'paused' || task.status === 'failed' || task.status === 'cancelled') {
    buttons.push({
      key: 'resume',
      label: '继续',
      icon: 'play',
      onClick: () => void run(api.downloads.resume(id))
    })
  }
  if (task.status === 'failed' || task.status === 'cancelled') {
    buttons.push({
      key: 'retry',
      label: '重试',
      icon: 'refresh',
      onClick: () => void run(api.downloads.retry(id))
    })
  }
  if (task.status === 'running' || task.status === 'queued' || task.status === 'paused') {
    buttons.push({
      key: 'cancel',
      label: '取消',
      icon: 'x',
      onClick: () => void run(api.downloads.cancel(id))
    })
  }
  if (task.status === 'done' && task.fileMissing) {
    buttons.push({
      key: 'redownload',
      label: '重新下载',
      icon: 'refresh',
      onClick: () => void run(api.downloads.redownload(id))
    })
  } else if (task.status === 'done') {
    buttons.push({
      key: 'open',
      label: '打开',
      icon: 'external',
      onClick: () => void run(api.downloads.open(id))
    })
    buttons.push({
      key: 'reveal',
      label: '在文件夹中显示',
      icon: 'target',
      onClick: () => void run(api.downloads.reveal(id))
    })
  }
  buttons.push({
    key: 'remove',
    label: '从列表移除',
    icon: 'trash',
    onClick: () => void run(api.downloads.remove(id))
  })

  return (
    <div className="dl-actions">
      {buttons.map((button) => (
        <button
          key={button.key}
          type="button"
          className="tbtn"
          title={button.label}
          aria-label={button.label}
          onClick={button.onClick}
        >
          <Icon name={button.icon} size={14} />
        </button>
      ))}
    </div>
  )
}

/** 离线下载队列列表：设置页与悬浮队列共用 */
export function DownloadsQueue(): JSX.Element {
  const downloads = useApp((state) => state.downloads)
  const tasks = downloads.tasks
  const finished = tasks.filter(
    (task) => task.status === 'done' || task.status === 'failed' || task.status === 'cancelled'
  )
  const pending = tasks.filter((task) => task.status === 'queued' || task.status === 'running')

  if (tasks.length === 0) {
    return (
      <div className="dl-empty">
        <Icon name="cloud" size={26} />
        <div>队列为空</div>
        <div className="tagline">在文件列表右键「下载」即可把完整文件加入队列</div>
      </div>
    )
  }

  return (
    <div className="dl-queue">
      <div className="dl-summary">
        <span>
          共 {tasks.length} 项 · 进行中 {pending.length} 项 · 已结束 {finished.length} 项
        </span>
        <span className="grow" />
        <button
          type="button"
          className="btn gh sm"
          disabled={finished.length === 0}
          onClick={() => void run(api.downloads.clearFinished())}
        >
          清除已结束
        </button>
      </div>
      <div className="dl-list">
        {tasks.map((task) => {
          const percent = percentOf(task)
          const running = task.status === 'running'
          return (
            <div className={`dl-row ${TONE[task.status]}`} key={task.id}>
              <div className="dl-main">
                <span className="dl-name" title={task.path}>
                  {task.name}
                </span>
                <span className="dl-meta">
                  {task.connectionName ? `${task.connectionName} · ` : ''}
                  {DOWNLOAD_STATUS_LABEL[task.status]}
                  {task.total > 0
                    ? ` · ${formatBytes(task.received)} / ${formatBytes(task.total)}`
                    : task.received > 0
                      ? ` · ${formatBytes(task.received)}`
                      : ''}
                  {percent !== null ? ` · ${percent}%` : ''}
                </span>
                {task.status === 'done' && task.fileMissing ? (
                  <span className="dl-error" title={task.localPath}>
                    文件已丢失
                  </span>
                ) : task.error ? (
                  <span className="dl-error" title={task.error}>
                    {task.error}
                  </span>
                ) : null}
              </div>
              <div className="dl-bar">
                <i
                  className={running && percent === null ? 'indeterminate' : ''}
                  style={percent === null ? undefined : { width: `${percent}%` }}
                />
              </div>
              <TaskActions task={task} />
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** 托盘 / 标题栏打开的队列浮层 */
export function DownloadsPanel(): JSX.Element | null {
  const open = useApp((state) => state.downloadsOpen)
  const setOpen = useApp((state) => state.setDownloadsOpen)
  if (!open) return null
  return (
    <Modal title="下载队列" wide onClose={() => setOpen(false)}>
      <DownloadsQueue />
    </Modal>
  )
}
