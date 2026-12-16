import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon, type IconName } from '../lib/icons'

export interface MenuItem {
  label: string
  icon?: IconName
  shortcut?: string
  danger?: boolean
  disabled?: boolean
  separator?: false
  onClick?: () => void
}

export interface MenuSeparator {
  separator: true
}

export type MenuEntry = MenuItem | MenuSeparator

interface ContextMenuProps {
  x: number
  y: number
  entries: MenuEntry[]
  onClose: () => void
}

/** 右键菜单：按鼠标位置弹出，越界自动上翻/左移（PC-704） */
export function ContextMenu({ x, y, entries, onClose }: ContextMenuProps): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const [position, setPosition] = useState({ left: x, top: y })

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const width = element.offsetWidth
    const height = element.offsetHeight
    const margin = 8
    const maxLeft = Math.max(margin, window.innerWidth - width - margin)
    const maxTop = Math.max(margin, window.innerHeight - height - margin)
    const left = Math.max(margin, Math.min(x, maxLeft))
    const top = Math.max(margin, Math.min(y, maxTop))
    setPosition({ left, top })
  }, [x, y])

  useEffect(() => {
    const close = (): void => onClose()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    window.addEventListener('resize', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  return createPortal(
    <div
      ref={ref}
      className="ctxmenu"
      style={{ left: position.left, top: position.top }}
      onMouseDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      {entries.map((entry, index) =>
        'separator' in entry && entry.separator ? (
          <div key={`sep-${index}`} className="sep" />
        ) : (
          <button
            key={(entry as MenuItem).label}
            type="button"
            className={(entry as MenuItem).danger ? 'mi danger' : 'mi'}
            disabled={(entry as MenuItem).disabled}
            onClick={() => {
              const item = entry as MenuItem
              if (item.disabled) return
              onClose()
              item.onClick?.()
            }}
          >
            {(() => {
              const item = entry as MenuItem
              return (
                <>
                  <span style={{ width: 16, display: 'grid', placeItems: 'center' }}>
                    {item.icon ? <Icon name={item.icon} size={14} /> : null}
                  </span>
                  <span>{item.label}</span>
                  {item.shortcut ? <span className="kbd">{item.shortcut}</span> : null}
                </>
              )
            })()}
          </button>
        )
      )}
    </div>,
    document.body
  )
}
