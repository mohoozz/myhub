import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
  type WheelEvent
} from 'react'
import type { ImagePreview } from '@shared/types'
import { formatBytes } from '@shared/format'
import { api, errorText } from '../lib/api'
import { Icon } from '../lib/icons'
import { baseName } from '../lib/paths'
import { useApp, type ViewerTarget } from '../store/app-store'

interface DragState {
  startX: number
  startY: number
  originX: number
  originY: number
}

/**
 * 图片预览（PC-108）：左右切换 / 缩放 / 旋转 / 拖拽平移 / 复制 / 另存为；
 * 只加载当前与相邻页，离开即 abort，取消不误报失败。
 */
export function ImageViewer({ target }: { target: ViewerTarget }): JSX.Element {
  const closeViewer = useApp((state) => state.closeViewer)
  const toast = useApp((state) => state.toast)
  const isMac = api.platform.isMac
  const list = useMemo(
    () => (target.list && target.list.length > 0 ? target.list : [target.path]),
    [target.list, target.path]
  )
  const [index, setIndex] = useState(() => {
    if (!target.list || target.list.length === 0) return 0
    const found = target.list.indexOf(target.path)
    return found >= 0 ? found : (target.index ?? 0)
  })
  const [current, setCurrent] = useState<ImagePreview | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [scale, setScale] = useState(1)
  const [rotate, setRotate] = useState(0)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [natural, setNatural] = useState({ width: 0, height: 0 })
  const [fitScale, setFitScale] = useState(1)

  const cache = useRef(new Map<string, ImagePreview>())
  const requests = useRef(new Map<string, string>())
  const stageRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<DragState | null>(null)
  const movedRef = useRef(false)
  const lastNav = useRef(0)

  const path = list[index] ?? target.path

  const cancelAll = useCallback(() => {
    for (const id of requests.current.values()) void api.files.cancelImage(id)
    requests.current.clear()
  }, [])

  const load = useCallback(
    async (loadPath: string, visible: boolean): Promise<void> => {
      const cached = cache.current.get(loadPath)
      if (cached) {
        if (visible) {
          setCurrent(cached)
          useApp.getState().finishOpening()
        }
        return
      }
      const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
      requests.current.set(loadPath, id)
      if (visible) {
        setLoading(true)
        setError('')
      }
      try {
        const outcome = await api.files.readImage(id, target.connId, loadPath)
        requests.current.delete(loadPath)
        if (!outcome.ok) {
          if (outcome.error.code === 'Cancelled') return
          if (visible) setError(`${outcome.error.message}（${outcome.error.code}）`)
          return
        }
        cache.current.set(loadPath, outcome.data)
        if (visible) setCurrent(outcome.data)
      } catch (loadError) {
        if (visible) setError(errorText(loadError))
      } finally {
        if (visible) {
          setLoading(false)
          // 当前图已加载完成（或已失败），撤掉「正在打开」提示
          useApp.getState().finishOpening()
        }
      }
    },
    [target.connId]
  )

  useEffect(() => {
    const wanted = new Set(
      [index - 1, index, index + 1]
        .map((i) => list[i])
        .filter((item): item is string => Boolean(item))
    )
    for (const [requestPath, id] of requests.current) {
      if (!wanted.has(requestPath)) {
        void api.files.cancelImage(id)
        requests.current.delete(requestPath)
      }
    }
    setCurrent(cache.current.get(path) ?? null)
    setScale(1)
    setRotate(0)
    setOffset({ x: 0, y: 0 })
    setNatural({ width: 0, height: 0 })
    void load(path, true)
    const neighbors = [list[index - 1], list[index + 1]].filter((item): item is string =>
      Boolean(item)
    )
    for (const neighbor of neighbors) void load(neighbor, false)
  }, [index, path, list, load])

  useEffect(() => () => cancelAll(), [cancelAll])

  const navigate = useCallback(
    (step: number) => {
      const next = index + step
      if (next < 0 || next >= list.length) return
      const now = Date.now()
      if (now - lastNav.current < 180) return
      lastNav.current = now
      setIndex(next)
    },
    [index, list.length]
  )

  const fit = useCallback(() => {
    const stage = stageRef.current
    if (!stage || natural.width === 0) return
    const factor = Math.min(
      stage.clientWidth / natural.width,
      stage.clientHeight / natural.height,
      1
    )
    setFitScale(factor > 0 ? factor : 1)
    setScale(factor > 0 ? factor : 1)
    setOffset({ x: 0, y: 0 })
  }, [natural])

  useEffect(() => {
    if (natural.width > 0) fit()
  }, [natural, fit])

  const toggleScale = (): void => {
    if (Math.abs(scale - fitScale) < 0.01) {
      setScale(1)
      setOffset({ x: 0, y: 0 })
    } else {
      fit()
    }
  }

  const onWheel = (event: WheelEvent): void => {
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault()
      const factor = event.deltaY < 0 ? 1.12 : 0.89
      setScale((value) => Math.min(8, Math.max(0.15, value * factor)))
      return
    }
    if (Math.abs(event.deltaY) < 2) return
    navigate(event.deltaY > 0 ? 1 : -1)
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closeViewer()
      else if (event.key === 'ArrowLeft') navigate(-1)
      else if (event.key === 'ArrowRight') navigate(1)
      else if (event.key === '+' || event.key === '=') setScale((v) => Math.min(8, v * 1.15))
      else if (event.key === '-') setScale((v) => Math.max(0.15, v / 1.15))
      else if (event.key === 'r') setRotate((value) => (value + 90) % 360)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [closeViewer, navigate])

  const copy = async (): Promise<void> => {
    if (!current) return
    const outcome = await api.files.copyImage(current.dataUrl)
    toast(outcome.ok ? '图片已复制' : outcome.error.message, outcome.ok ? 'info' : 'error')
  }

  const saveAs = async (): Promise<void> => {
    if (!current) return
    const outcome = await api.files.saveImage(current.dataUrl, baseName(current.path))
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    if (outcome.data.path) toast(`已另存为：${outcome.data.path}`)
  }

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return
    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      originX: offset.x,
      originY: offset.y
    }
    movedRef.current = false
    ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  }

  const onPointerMove = (event: PointerEvent): void => {
    const drag = dragRef.current
    if (!drag) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (Math.abs(dx) + Math.abs(dy) > 4) movedRef.current = true
    setOffset({ x: drag.originX + dx, y: drag.originY + dy })
  }

  const onPointerUp = (): void => {
    dragRef.current = null
  }

  return (
    <div className="viewer viewer-image">
      <div className={isMac ? 'viewer-bar mac' : 'viewer-bar'}>
        <span className="viewer-title" title={path}>
          {baseName(path)}
        </span>
        <span className="faint" style={{ fontSize: 11 }}>
          {list.length > 1 ? `${index + 1} / ${list.length}` : ''}
          {current ? ` · ${formatBytes(current.size)}` : ''}
        </span>
        <span className="grow" />
        <button
          type="button"
          className="tbtn"
          title="上一张（←）"
          disabled={index === 0}
          onClick={() => navigate(-1)}
        >
          <Icon name="arrow-left" size={16} />
        </button>
        <button
          type="button"
          className="tbtn"
          title="下一张（→）"
          disabled={index >= list.length - 1}
          onClick={() => navigate(1)}
        >
          <Icon name="arrow-right" size={16} />
        </button>
        <button type="button" className="tbtn" title="适应 / 原尺寸（双击）" onClick={toggleScale}>
          <Icon name="maximize" size={15} />
        </button>
        <button
          type="button"
          className="tbtn"
          title="旋转 90°（R）"
          onClick={() => setRotate((value) => (value + 90) % 360)}
        >
          <Icon name="refresh" size={15} />
        </button>
        <button type="button" className="tbtn" title="复制图片" onClick={() => void copy()}>
          <Icon name="copy" size={15} />
        </button>
        <button type="button" className="tbtn" title="另存为" onClick={() => void saveAs()}>
          <Icon name="download" size={15} />
        </button>
        <button type="button" className="tbtn" title="关闭（Esc）" onClick={closeViewer}>
          <Icon name="x" size={16} />
        </button>
      </div>

      <div
        className="image-stage"
        ref={stageRef}
        onWheel={onWheel}
        onDoubleClick={toggleScale}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onClick={(event) => {
          if (movedRef.current) {
            movedRef.current = false
            return
          }
          const target = event.target as HTMLElement
          if (target.closest('.image-nav') || target.classList.contains('image-content')) return
          const rect = event.currentTarget.getBoundingClientRect()
          navigate(event.clientX < rect.left + rect.width / 2 ? -1 : 1)
        }}
      >
        {loading && !current ? <div className="viewer-loading">正在加载…</div> : null}
        {error ? <div className="viewer-error">{error}</div> : null}
        {current ? (
          <img
            className="image-content"
            src={current.dataUrl}
            alt={current.path}
            draggable={false}
            onLoad={(event) => {
              const image = event.currentTarget
              setNatural({ width: image.naturalWidth, height: image.naturalHeight })
            }}
            style={{
              transform: `translate(${offset.x}px, ${offset.y}px) rotate(${rotate}deg) scale(${scale})`,
              cursor: dragRef.current ? 'grabbing' : 'grab'
            }}
          />
        ) : null}

        {index > 0 ? (
          <button
            type="button"
            className="image-nav left"
            title="上一张"
            onClick={() => navigate(-1)}
          >
            <Icon name="arrow-left" size={22} />
          </button>
        ) : null}
        {index < list.length - 1 ? (
          <button
            type="button"
            className="image-nav right"
            title="下一张"
            onClick={() => navigate(1)}
          >
            <Icon name="arrow-right" size={22} />
          </button>
        ) : null}
      </div>
    </div>
  )
}
