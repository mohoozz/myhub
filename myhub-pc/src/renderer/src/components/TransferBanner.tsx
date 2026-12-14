import type { TransferState } from '@shared/types'
import { formatBytes } from '@shared/format'
import { api } from '../lib/api'
import { Icon } from '../lib/icons'
import { useApp } from '../store/app-store'

const KIND_LABEL: Record<TransferState['kind'], string> = {
  upload: '上传',
  download: '下载',
  move: '移动',
  copy: '复制',
  delete: '删除'
}

/** 传输横幅（PC-103）：字节级进度 + 取消；不遮挡滚动容器（overlay 不占位） */
export function TransferBanner(): JSX.Element | null {
  const transfers = useApp((state) => state.transfers)
  const visible = transfers.filter((item) => item.status === 'running' || item.status === 'error')
  if (visible.length === 0) return null

  return (
    <div className="transfer-banner">
      {visible.slice(-2).map((item) => {
        const isDelete = item.kind === 'delete'
        const percent =
          item.total > 0 ? Math.min(100, Math.round((item.transferred / item.total) * 100)) : null
        const indeterminate =
          percent === null || (isDelete && item.status === 'running' && item.transferred === 0)
        return (
          <div
            className={item.status === 'error' ? 'transfer-row error' : 'transfer-row'}
            key={item.id}
          >
            <span className="transfer-kind">{KIND_LABEL[item.kind]}</span>
            <span className="transfer-label" title={item.label}>
              {item.status === 'error' ? (item.error ?? '传输失败') : item.label}
            </span>
            <span className="transfer-size">
              {isDelete
                ? item.total > 0
                  ? `${item.transferred} / ${item.total} 项`
                  : ''
                : `${formatBytes(item.transferred)}${
                    item.total > 0 ? ` / ${formatBytes(item.total)}` : ''
                  }${percent !== null ? ` · ${percent}%` : ''}`}
            </span>
            <div className="transfer-bar">
              <i
                className={indeterminate ? 'indeterminate' : ''}
                style={indeterminate ? undefined : { width: `${percent}%` }}
              />
            </div>
            {item.status === 'running' && !isDelete ? (
              <button
                type="button"
                className="tbtn"
                title="取消"
                onClick={() => void api.files.cancelTransfer(item.id)}
              >
                <Icon name="x" size={13} />
              </button>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
