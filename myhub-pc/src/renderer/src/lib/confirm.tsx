import { useSyncExternalStore } from 'react'
import { Modal } from '../components/Modal'
import { Icon, type IconName } from './icons'

export interface ConfirmOptions {
  title: string
  message: string
  confirmText?: string
  cancelText?: string
  /** 危险操作：确认按钮用红色实心，图标用红色柔底 */
  danger?: boolean
  icon?: IconName
}

interface PendingConfirm extends ConfirmOptions {
  resolve: (confirmed: boolean) => void
}

let pending: PendingConfirm | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function snapshot(): PendingConfirm | null {
  return pending
}

/**
 * 应用内确认框：替代 `window.confirm`。
 *
 * 原生消息框走系统样式（白底灰按钮、系统字体），和应用里的卡片/按钮完全两套观感；
 * 这里复用 `Modal` 外壳，保证配色、圆角、按钮层级都跟应用一致。
 * 同一时刻只保留一个确认框，后到的请求会先把前一个按「取消」结束，避免叠在一起。
 */
export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    pending?.resolve(false)
    pending = { ...options, resolve }
    emit()
  })
}

export function ConfirmHost(): JSX.Element | null {
  const current = useSyncExternalStore(subscribe, snapshot)
  if (!current) return null

  const settle = (confirmed: boolean): void => {
    const request = current
    pending = null
    emit()
    request.resolve(confirmed)
  }

  return (
    <Modal
      title={current.title}
      narrow
      onClose={() => settle(false)}
      footer={
        <>
          <button type="button" className="btn gh" autoFocus onClick={() => settle(false)}>
            {current.cancelText ?? '取消'}
          </button>
          <button
            type="button"
            className={current.danger ? 'btn danger' : 'btn pri'}
            onClick={() => settle(true)}
          >
            {current.confirmText ?? '确定'}
          </button>
        </>
      }
    >
      <div className="confirm-body">
        <span className={current.danger ? 'confirm-icon danger' : 'confirm-icon'}>
          <Icon name={current.icon ?? (current.danger ? 'trash' : 'info')} size={18} />
        </span>
        <p className="confirm-text">{current.message}</p>
      </div>
    </Modal>
  )
}
