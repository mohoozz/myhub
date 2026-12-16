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
  /** 二级菜单项；存在时悬停/点击展开子菜单而不是执行 onClick */
  children?: MenuEntry[]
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

interface SubMenuState {
  anchor: DOMRect
  entries: MenuEntry[]
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max))
}

function MenuButton({
  item,
  active,
  onActivate,
  onSelect
}: {
  item: MenuItem
  active?: boolean
  onActivate?: (element: HTMLElement) => void
  onSelect: (item: MenuItem) => void
}): JSX.Element {
  const hasChildren = !!item.children && item.children.length > 0
  const className = [
    'mi',
    item.danger ? 'danger' : '',
    hasChildren ? 'has-sub' : '',
    active ? 'open' : ''
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <button
      type="button"
      className={className}
      disabled={item.disabled}
      onMouseEnter={(event) => onActivate?.(event.currentTarget)}
      onClick={(event) => {
        if (item.disabled) return
        if (hasChildren) {
          onActivate?.(event.currentTarget)
          return
        }
        onSelect(item)
      }}
    >
      <span style={{ width: 16, display: 'grid', placeItems: 'center' }}>
        {item.icon ? <Icon name={item.icon} size={14} /> : null}
      </span>
      <span>{item.label}</span>
      {item.shortcut ? <span className="kbd">{item.shortcut}</span> : null}
      {hasChildren ? (
        <span className="kbd" style={{ marginLeft: item.shortcut ? 8 : 'auto' }}>
          <Icon name="arrow-right" size={12} />
        </span>
      ) : null}
    </button>
  )
}

function SubMenu({
  state,
  onSelect
}: {
  state: SubMenuState
  onSelect: (item: MenuItem) => void
}): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const [position, setPosition] = useState({
    left: state.anchor.right + 2,
    top: state.anchor.top - 6
  })

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const width = element.offsetWidth
    const height = element.offsetHeight
    const margin = 8
    const rightSide = state.anchor.right + 2
    const leftSide = state.anchor.left - width - 2
    const left =
      rightSide + width <= window.innerWidth - margin
        ? rightSide
        : clamp(leftSide, margin, Math.max(margin, window.innerWidth - width - margin))
    const top = clamp(
      state.anchor.top - 6,
      margin,
      Math.max(margin, window.innerHeight - height - margin)
    )
    setPosition({ left, top })
  }, [state])

  return (
    <div
      ref={ref}
      className="ctxmenu ctxmenu-sub"
      style={{ left: position.left, top: position.top }}
      onMouseDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      {state.entries.map((entry, index) =>
        'separator' in entry && entry.separator ? (
          <div key={`sep-${index}`} className="sep" />
        ) : (
          <MenuButton key={(entry as MenuItem).label} item={entry as MenuItem} onSelect={onSelect} />
        )
      )}
    </div>
  )
}

/** 右键菜单：按鼠标位置弹出，越界自动上翻/左移（PC-704）；支持二级菜单 */
export function ContextMenu({ x, y, entries, onClose }: ContextMenuProps): JSX.Element {
  const ref = useRef<HTMLDivElement | null>(null)
  const [position, setPosition] = useState({ left: x, top: y })
  const [submenu, setSubmenu] = useState<SubMenuState | null>(null)
  const [openKey, setOpenKey] = useState<string | null>(null)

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

  const selectItem = (item: MenuItem): void => {
    onClose()
    item.onClick?.()
  }

  const openSubmenu = (item: MenuItem, element: HTMLElement): void => {
    setOpenKey(item.label)
    setSubmenu({ anchor: element.getBoundingClientRect(), entries: item.children ?? [] })
  }

  const closeSubmenu = (): void => {
    setOpenKey(null)
    setSubmenu(null)
  }

  return createPortal(
    <>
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
            (() => {
              const item = entry as MenuItem
              const hasChildren = !!item.children && item.children.length > 0
              return (
                <MenuButton
                  key={item.label}
                  item={item}
                  active={hasChildren && openKey === item.label}
                  onActivate={
                    hasChildren
                      ? (element) => openSubmenu(item, element)
                      : () => closeSubmenu()
                  }
                  onSelect={selectItem}
                />
              )
            })()
          )
        )}
      </div>
      {submenu ? <SubMenu state={submenu} onSelect={selectItem} /> : null}
    </>,
    document.body
  )
}
