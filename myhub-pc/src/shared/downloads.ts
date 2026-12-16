/**
 * 离线下载队列（PC-606）：
 * 下载的是**完整文件**，落在下载目录，与边下边播分片缓存互不复用。
 * 任务持久化到 `downloadTask` 表，应用重启后继续排队/续传。
 */
export type DownloadStatus = 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled'

export interface DownloadTaskView {
  id: string
  connId: string
  connectionName: string
  /** 连接内虚拟路径 */
  path: string
  /** 展示用文件名（目录展开后为子文件） */
  name: string
  /** 本地完整文件路径 */
  localPath: string
  status: DownloadStatus
  /** 已下载字节（含断点续传的已有部分） */
  received: number
  /** 远端文件大小；0 表示未知 */
  total: number
  error?: string
  /** 已完成任务的本地文件缺失（外部移动/删除）；仅运行时检测，不落库 */
  fileMissing?: boolean
  createdAt: number
  updatedAt: number
}

export interface DownloadQueueSnapshot {
  tasks: DownloadTaskView[]
  /** 正在写入的任务 id（同一时间只跑一个，避免占满带宽与连接池） */
  activeId: string | null
}

export interface DownloadAddResult {
  added: number
  skipped: number
}

export const DOWNLOAD_STATUS_LABEL: Record<DownloadStatus, string> = {
  queued: '排队中',
  running: '下载中',
  paused: '已暂停',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消'
}
