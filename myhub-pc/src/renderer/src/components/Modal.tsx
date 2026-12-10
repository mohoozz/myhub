import { useEffect, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

interface ModalProps {
  title: string
  children: ReactNode
  footer?: ReactNode
  wide?: boolean
  /** 确认框等短内容用窄版，避免正文被拉成一大片空白 */
  narrow?: boolean
  onClose: () => void
}

export function Modal({ title, children, footer, wide, narrow, onClose }: ModalProps): JSX.Element {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  return createPortal(
    <div
      className="modal-mask"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        className={['modal', wide ? 'wide' : '', narrow ? 'narrow' : ''].filter(Boolean).join(' ')}
        role="dialog"
        aria-label={title}
      >
        <h3>{title}</h3>
        {children}
        {footer ? <div className="modal-foot">{footer}</div> : null}
      </div>
    </div>,
    document.body
  )
}
