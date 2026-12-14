import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent
} from 'react'
import type { ComicBook, ComicDirection, ComicNextResult, ComicPageResult } from '@shared/comic'
import {
  COMIC_LRU_RADIUS,
  COMIC_PRELOAD_CONCURRENCY,
  COMIC_PRELOAD_RADIUS,
  pageSpread,
  resolveComicDirection
} from '@shared/comic'
import type { ComicMode } from '@shared/settings'
import { api, errorText } from '../lib/api'
import { Icon } from '../lib/icons'
import { isEditableTarget, useShortcutContext } from '../lib/use-shortcuts'
import { useApp, type ViewerTarget } from '../store/app-store'

const REPORT_DEBOUNCE_MS = 600
const WHEEL_TURN_MS = 260
const MAX_ZOOM = 4

interface PendingPage {
  meta: ComicPageResult
}

/** 并发 ≤3 的简单任务队列（预加载专用；当前页立即加载不排队） */
class TaskQueue {
  private active = 0
  private readonly waiting: Array<() => void> = []

  constructor(private readonly max: number) {}

  run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<void>((resolveTask) => {
      const start = (): void => {
        this.active += 1
        resolveTask()
      }
      if (this.active < this.max) start()
      else this.waiting.push(start)
    }).then(() => task().finally(() => this.release()))
  }

  private release(): void {
    this.active -= 1
    const next = this.waiting.shift()
    if (next) next()
  }
}

function unwrap<T>(outcome: { ok: true; data: T } | { ok: false; error: { message: string } }): T {
  if (outcome.ok) return outcome.data
  throw new Error(outcome.error.message)
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

/** 漫画阅读器（PC-207 / PC-208） */
export function ComicReader({ target }: { target: ViewerTarget }): JSX.Element {
  const closeViewer = useApp((state) => state.closeViewer)
  const openViewer = useApp((state) => state.openViewer)
  const finishOpening = useApp((state) => state.finishOpening)
  const settings = useApp((state) => state.settings)
  const setSetting = useApp((state) => state.setSetting)
  const isMac = api.platform.isMac

  const mode = settings['reader.comicMode']
  const directionPref = settings['reader.comicDirection']
  const rawBrightness = settings['reader.brightness']
  const brightness = rawBrightness < 0 ? 1 : rawBrightness
  const modeRef = useRef(mode)
  modeRef.current = mode

  const [book, setBook] = useState<ComicBook | null>(null)
  const [index, setIndex] = useState(0)
  const [warning, setWarning] = useState('')
  const [error, setError] = useState('')
  const [ready, setReady] = useState(false)
  const [phase, setPhase] = useState('正在打开…')
  const [downloadPercent, setDownloadPercent] = useState(-1)
  const [version, setVersion] = useState(0)
  const [thumbsOpen, setThumbsOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [dragRatio, setDragRatio] = useState<number | null>(null)
  const [scrollRatio, setScrollRatio] = useState(0)
  const [nextBook, setNextBook] = useState<ComicNextResult | null>(null)
  const [nextDismissed, setNextDismissed] = useState(false)
  const [chromeVisible, setChromeVisible] = useState(true)

  const aliveRef = useRef(true)
  const pageMeta = useRef(new Map<number, PendingPage>())
  const bitmaps = useRef(new Map<number, ImageBitmap>())
  const loading = useRef(new Set<number>())
  const queue = useRef(new TaskQueue(COMIC_PRELOAD_CONCURRENCY))
  const lastIndex = useRef(0)
  const reportRef = useRef<() => void>(() => undefined)
  const nextRequested = useRef(false)
  const wheelAt = useRef(0)
  const trackRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const webtoonRef = useRef<HTMLDivElement | null>(null)
  const scrollFrame = useRef(0)
  const panDrag = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null)
  const panMoved = useRef(false)
  const pendingScroll = useRef<number | null>(null)
  const thumbCache = useRef(new Map<number, string>())
  const thumbsSheetRef = useRef<HTMLDivElement | null>(null)

  const pages = book?.pages ?? []
  const total = pages.length
  const direction: ComicDirection = resolveComicDirection(directionPref, book?.format ?? 'zip')
  const percent = total > 0 ? clamp((Math.min(index, total - 1) + 1) / total, 0, 1) : 0
  const shownRatio = dragRatio ?? percent

  const putBitmap = useCallback((pageIndex: number, bitmap: ImageBitmap) => {
    const map = bitmaps.current
    const existing = map.get(pageIndex)
    if (existing) {
      existing.close()
      map.delete(pageIndex)
    }
    map.set(pageIndex, bitmap)
    const min = pageIndex - COMIC_LRU_RADIUS
    const max = pageIndex + COMIC_LRU_RADIUS
    for (const [key, value] of [...map]) {
      if (map.size <= COMIC_LRU_RADIUS * 2 + 1) break
      if (key < min || key > max) {
        value.close()
        map.delete(key)
      }
    }
    setVersion((value) => value + 1)
  }, [])

  /** 取页 → 解码下采样 → ImageBitmap LRU（当前 ±6） */
  const ensureBitmap = useCallback(
    async (pageIndex: number): Promise<void> => {
      if (!book || pageIndex < 0 || pageIndex >= book.pages.length) return
      if (bitmaps.current.has(pageIndex) || loading.current.has(pageIndex)) return
      loading.current.add(pageIndex)
      try {
        let cached = pageMeta.current.get(pageIndex)
        if (!cached) {
          const meta = unwrap(await api.comic.page(target.connId, target.path, pageIndex))
          cached = { meta }
          pageMeta.current.set(pageIndex, cached)
          setVersion((value) => value + 1)
        }
        const response = await fetch(cached.meta.url)
        const blob = await response.blob()
        let bitmap = await createImageBitmap(blob)
        if (!aliveRef.current) {
          bitmap.close()
          return
        }
        const maxWidth = Math.max(
          720,
          Math.round(window.innerWidth * (window.devicePixelRatio || 1))
        )
        if (bitmap.width > maxWidth) {
          const scaled = await createImageBitmap(blob, {
            resizeWidth: maxWidth,
            resizeQuality: 'medium'
          })
          bitmap.close()
          bitmap = scaled
        }
        putBitmap(pageIndex, bitmap)
      } catch (loadError) {
        if (aliveRef.current && pageIndex === index) {
          setError((current) => current || errorText(loadError))
        }
      } finally {
        loading.current.delete(pageIndex)
        if (aliveRef.current) setVersion((value) => value + 1)
      }
    },
    [book, target.connId, target.path, putBitmap, index]
  )

  // 打开：先出 UI（加载界面），解析完成再定位到上次页码
  useEffect(() => {
    const bitmapMap = bitmaps.current
    aliveRef.current = true
    setBook(null)
    setReady(false)
    setError('')
    setWarning('')
    setNextBook(null)
    setNextDismissed(false)
    setChromeVisible(true)
    setPhase('正在打开漫画…')
    setDownloadPercent(-1)
    pageMeta.current.clear()
    bitmaps.current.clear()
    loading.current.clear()
    lastIndex.current = 0
    pendingScroll.current = null
    nextRequested.current = false

    void (async () => {
      try {
        const result = unwrap(await api.comic.open(target.connId, target.path))
        if (!aliveRef.current) return
        setBook(result.book)
        const start = result.progress
          ? clamp(result.progress.pageIndex, 0, result.book.pages.length - 1)
          : 0
        setIndex(start)
        lastIndex.current = start
        pendingScroll.current = modeRef.current === 'webtoon' ? start : null
        if (result.warning) setWarning(result.warning)
        setReady(true)
        finishOpening()
      } catch (loadError) {
        if (!aliveRef.current) return
        setError(errorText(loadError))
        finishOpening()
      }
    })()

    return () => {
      aliveRef.current = false
      for (const bitmap of bitmapMap.values()) bitmap.close()
      bitmapMap.clear()
      void api.comic.close(target.connId, target.path).catch(() => undefined)
    }
  }, [target.connId, target.path, finishOpening])

  // 弱网：归档下载 / 解析进度
  useEffect(
    () =>
      api.on('evt:comic-progress', (payload) => {
        if (payload.connId !== target.connId || payload.path !== target.path) return
        setPhase(
          payload.message ?? (payload.phase === 'download' ? '正在下载归档…' : '正在解析漫画…')
        )
        setDownloadPercent(payload.phase === 'download' ? payload.percent : -1)
      }),
    [target.connId, target.path]
  )

  // 当前页立即加载 + 方向优先预加载 ±3（并发 ≤3）
  useEffect(() => {
    if (!book || !ready) return
    void ensureBitmap(index)
    const forward = index >= lastIndex.current ? 1 : -1
    lastIndex.current = index
    const order: number[] = []
    for (let step = 1; step <= COMIC_PRELOAD_RADIUS; step += 1) {
      order.push(index + forward * step, index - forward * step)
    }
    for (const pageIndex of order) {
      if (pageIndex < 0 || pageIndex >= book.pages.length) continue
      void queue.current.run(() => ensureBitmap(pageIndex))
    }
  }, [book, ready, index, ensureBitmap])

  // 内存 LRU 收紧：窗口滑动后释放 ±6 之外的位图
  useEffect(() => {
    const map = bitmaps.current
    const min = index - COMIC_LRU_RADIUS
    const max = index + COMIC_LRU_RADIUS
    for (const [key, value] of [...map]) {
      if (key < min || key > max) {
        value.close()
        map.delete(key)
      }
    }
  }, [index])

  const captureReport = useCallback(() => {
    if (!book || book.pages.length === 0) return
    const safeIndex = clamp(index, 0, book.pages.length - 1)
    const during = book.pages.length > 0 ? (safeIndex + 1) / book.pages.length : 0
    const atEnd = safeIndex >= book.pages.length - 1 && (mode !== 'webtoon' || scrollRatio >= 0.99)
    void api.comic
      .progress({
        connId: target.connId,
        path: target.path,
        title: book.title,
        pageIndex: safeIndex,
        pageName: book.pages[safeIndex]?.name ?? '',
        percent: clamp(during, 0, 1),
        fingerprint: book.fingerprint,
        totalPages: book.pages.length,
        finished: atEnd
      })
      .catch(() => undefined)
  }, [book, index, mode, scrollRatio, target.connId, target.path])

  reportRef.current = captureReport

  useEffect(() => {
    if (!ready) return
    const timer = window.setTimeout(() => reportRef.current(), REPORT_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [ready, index, book, mode, scrollRatio])

  useEffect(() => {
    return () => {
      reportRef.current()
      void api.comic.close(target.connId, target.path).catch(() => undefined)
    }
  }, [target.connId, target.path])

  const atEnd = total > 0 && index >= total - 1 && (mode !== 'webtoon' || scrollRatio >= 0.99)

  // 翻完推荐下一本：无倒计时、不自动打开、可取消
  useEffect(() => {
    if (!book || !ready || !atEnd || nextBook || nextDismissed || nextRequested.current) return
    nextRequested.current = true
    void api.comic
      .next(target.connId, target.path)
      .then((outcome) => {
        if (!aliveRef.current || !outcome.ok || !outcome.data) return
        setNextBook(outcome.data)
      })
      .catch(() => undefined)
  }, [book, ready, atEnd, nextBook, nextDismissed, target.connId, target.path])

  const goToPage = useCallback(
    (nextIndex: number): void => {
      if (!book) return
      const safe = clamp(Math.floor(nextIndex), 0, book.pages.length - 1)
      setIndex(safe)
      setPan({ x: 0, y: 0 })
      setZoom(1)
      setMenuOpen(false)
      if (mode === 'webtoon') pendingScroll.current = safe
    },
    [book, mode]
  )

  const turn = useCallback(
    (delta: number): void => {
      if (!book) return
      if (mode === 'webtoon') {
        const element = webtoonRef.current
        if (element) element.scrollBy({ top: delta * element.clientHeight * 0.9 })
        return
      }
      const spread = pageSpread(book.pages, index)
      const forward = (spread.indexes[spread.indexes.length - 1] ?? index) + 1
      const back = (spread.indexes[0] ?? index) - 1
      goToPage(delta > 0 ? forward : back)
    },
    [book, index, mode, goToPage]
  )

  const jumpToRatio = useCallback(
    (ratio: number): void => {
      if (!book) return
      goToPage(Math.round(clamp(ratio, 0, 1) * Math.max(0, book.pages.length - 1)))
    },
    [book, goToPage]
  )

  const changeMode = useCallback(
    (nextMode: ComicMode): void => {
      setZoom(1)
      setPan({ x: 0, y: 0 })
      setMenuOpen(false)
      if (nextMode === 'webtoon') pendingScroll.current = index
      void setSetting('reader.comicMode', nextMode)
    },
    [setSetting, index]
  )

  const cycleMode = useCallback((): void => {
    const order: ComicMode[] = ['single', 'double', 'webtoon']
    const current = order.indexOf(mode)
    changeMode(order[(current + 1) % order.length] ?? 'single')
  }, [mode, changeMode])

  const changeDirection = useCallback(
    (next: 'auto' | ComicDirection): void => {
      setMenuOpen(false)
      void setSetting('reader.comicDirection', next)
    },
    [setSetting]
  )

  const toggleZoom = useCallback((): void => {
    setZoom((current) => (current > 1 ? 1 : 2))
    setPan({ x: 0, y: 0 })
  }, [])

  /** 点击画面：隐藏 / 显示工具栏（设置面板打开时先关闭面板） */
  const toggleChrome = useCallback((): void => {
    if (menuOpen) {
      setMenuOpen(false)
      return
    }
    setChromeVisible((visible) => !visible)
  }, [menuOpen])

  const onStageClick = useCallback((): void => {
    if (panMoved.current) {
      panMoved.current = false
      return
    }
    toggleChrome()
  }, [toggleChrome])

  const onWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>): void => {
      if (event.ctrlKey) {
        event.preventDefault()
        const step = event.deltaY > 0 ? -0.25 : 0.25
        setZoom((current) => clamp(Math.round((current + step) * 100) / 100, 1, MAX_ZOOM))
        setPan({ x: 0, y: 0 })
        return
      }
      if (mode === 'webtoon') return
      if (zoom === 1) {
        const now = Date.now()
        if (now - wheelAt.current < WHEEL_TURN_MS) {
          event.preventDefault()
          return
        }
        wheelAt.current = now
        event.preventDefault()
        turn(event.deltaY > 0 ? 1 : -1)
        return
      }
      event.preventDefault()
      setPan((current) => ({ x: current.x - event.deltaX, y: current.y - event.deltaY }))
    },
    [mode, zoom, turn]
  )

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      panMoved.current = false
      if (zoom <= 1 || mode === 'webtoon') return
      const rect = stageRef.current?.getBoundingClientRect()
      panDrag.current = {
        x: event.clientX,
        y: event.clientY,
        panX: pan.x,
        panY: pan.y
      }
      const limitX = rect ? (rect.width * (zoom - 1)) / 2 : 0
      const limitY = rect ? (rect.height * (zoom - 1)) / 2 : 0
      panDrag.current.panX = clamp(pan.x, -limitX, limitX)
      panDrag.current.panY = clamp(pan.y, -limitY, limitY)
      event.currentTarget.setPointerCapture(event.pointerId)
    },
    [pan, zoom, mode]
  )

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>): void => {
      const drag = panDrag.current
      if (!drag) return
      if (Math.abs(event.clientX - drag.x) + Math.abs(event.clientY - drag.y) > 4) {
        panMoved.current = true
      }
      const rect = stageRef.current?.getBoundingClientRect()
      const limitX = rect ? (rect.width * (zoom - 1)) / 2 : 0
      const limitY = rect ? (rect.height * (zoom - 1)) / 2 : 0
      setPan({
        x: clamp(drag.panX + (event.clientX - drag.x), -limitX, limitX),
        y: clamp(drag.panY + (event.clientY - drag.y), -limitY, limitY)
      })
    },
    [zoom]
  )

  const onPointerUp = useCallback((): void => {
    panDrag.current = null
  }, [])

  // 条漫滚动：rAF 合并，按可视区定位当前页
  useEffect(() => {
    if (mode !== 'webtoon' || !ready || !book) return
    const element = webtoonRef.current
    if (!element) return
    const onScroll = (): void => {
      if (scrollFrame.current) return
      scrollFrame.current = window.requestAnimationFrame(() => {
        scrollFrame.current = 0
        const range = Math.max(1, element.scrollHeight - element.clientHeight)
        setScrollRatio(clamp(element.scrollTop / range, 0, 1))
        const nodes = element.querySelectorAll<HTMLElement>('[data-cpage]')
        const probe = element.scrollTop + element.clientHeight * 0.3
        let current = 0
        for (const node of nodes) {
          const pageIndex = Number(node.dataset.cpage ?? 0)
          if (node.offsetTop <= probe) current = pageIndex
          else break
        }
        setIndex((previous) => (previous === current ? previous : current))
      })
    }
    element.addEventListener('scroll', onScroll, { passive: true })
    onScroll()
    return () => {
      element.removeEventListener('scroll', onScroll)
      if (scrollFrame.current) window.cancelAnimationFrame(scrollFrame.current)
      scrollFrame.current = 0
    }
  }, [mode, ready, book])

  // 条漫恢复页码：等占位/图片撑起高度后再落位
  useEffect(() => {
    if (mode !== 'webtoon' || !ready || !book) return
    const wanted = pendingScroll.current
    if (wanted === null) return
    const element = webtoonRef.current
    if (!element) return
    const node = element.querySelector<HTMLElement>(`[data-cpage="${wanted}"]`)
    if (!node) return
    element.scrollTop = Math.max(0, node.offsetTop - 8)
    if (bitmaps.current.has(wanted) || pageMeta.current.has(wanted)) pendingScroll.current = null
  }, [mode, ready, book, index, version])

  useShortcutContext(
    'comic',
    (def) => {
      switch (def.id) {
        case 'comic.prev':
          turn(direction === 'rtl' ? 1 : -1)
          return true
        case 'comic.next':
          turn(direction === 'rtl' ? -1 : 1)
          return true
        case 'comic.thumbnails':
          setThumbsOpen((open) => !open)
          setMenuOpen(false)
          return true
        case 'comic.mode':
          cycleMode()
          return true
        case 'comic.exit':
          if (menuOpen) setMenuOpen(false)
          else if (thumbsOpen) setThumbsOpen(false)
          else closeViewer()
          return true
        default:
          return false
      }
    },
    Boolean(book)
  )

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (isEditableTarget(event.target) || !book) return
      if (event.key === 'PageDown' || event.key === ' ') {
        event.preventDefault()
        turn(1)
      } else if (event.key === 'PageUp') {
        event.preventDefault()
        turn(-1)
      } else if (event.key === 'Home') {
        event.preventDefault()
        goToPage(0)
      } else if (event.key === 'End') {
        event.preventDefault()
        goToPage(book.pages.length - 1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [book, turn, goToPage])

  // 缩略图面板打开时定位当前页
  useEffect(() => {
    if (!thumbsOpen) return
    const sheet = thumbsSheetRef.current
    const active = sheet?.querySelector<HTMLElement>('[data-active="true"]')
    active?.scrollIntoView({ block: 'nearest', inline: 'center' })
  }, [thumbsOpen, index])

  const spread = useMemo(() => {
    if (!book) return { indexes: [] as number[], start: 0 }
    if (mode === 'single' || mode === 'webtoon') return { indexes: [index], start: index }
    return pageSpread(book.pages, index)
  }, [book, mode, index])

  const orderedIndexes = direction === 'rtl' ? [...spread.indexes].reverse() : spread.indexes

  const ratioFromEvent = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return 0
    return clamp((clientX - rect.left) / rect.width, 0, 1)
  }

  const onTrackDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.currentTarget.setPointerCapture(event.pointerId)
    setDragRatio(ratioFromEvent(event.clientX))
  }

  const onTrackMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (dragRatio === null) return
    setDragRatio(ratioFromEvent(event.clientX))
  }

  const onTrackUp = (): void => {
    if (dragRatio !== null) jumpToRatio(dragRatio)
    setDragRatio(null)
  }

  const dragPage = Math.round(shownRatio * Math.max(0, total - 1)) + 1
  const modeLabel = mode === 'single' ? '单页' : mode === 'double' ? '双页' : '条漫'
  const directionLabel = direction === 'rtl' ? '从右向左' : '从左向右'
  const dimOpacity = brightness < 1 ? Math.round((1 - brightness) * 60) / 100 : 0

  const openNextBook = (): void => {
    if (!nextBook) return
    openViewer({ kind: 'comic', connId: target.connId, path: nextBook.path })
    setNextBook(null)
  }

  return (
    <div
      className="comic-reader"
      data-mode={mode}
      data-chrome={chromeVisible ? 'on' : 'off'}
      style={{ '--comic-brightness': String(brightness) } as CSSProperties}
    >
      <div className={isMac ? 'comic-topbar mac' : 'comic-topbar'}>
        <button type="button" className="cbtn" title="退出阅读器（Esc）" onClick={closeViewer}>
          <Icon name="x" size={16} />
        </button>
        <div className="comic-headings">
          <span className="comic-book" title={book?.title ?? target.path}>
            {book?.title ?? ''}
          </span>
          {book ? (
            <span className="comic-meta">
              {index + 1}/{total} 页 · {modeLabel} · {directionLabel}
            </span>
          ) : null}
        </div>
        <span className="grow" />
        <button
          type="button"
          className={thumbsOpen ? 'cbtn on' : 'cbtn'}
          title="缩略图（T）"
          disabled={!book}
          onClick={() => {
            setThumbsOpen((open) => !open)
            setMenuOpen(false)
          }}
        >
          <Icon name="grid" size={16} />
        </button>
        <button
          type="button"
          className={menuOpen ? 'cbtn on' : 'cbtn'}
          title="阅读设置"
          disabled={!book}
          onClick={() => {
            setMenuOpen((open) => !open)
            setThumbsOpen(false)
          }}
        >
          <Icon name="more" size={16} />
        </button>
      </div>

      {warning ? (
        <div className="comic-banner">
          <span>{warning}</span>
          <button type="button" className="cbtn" title="关闭提示" onClick={() => setWarning('')}>
            <Icon name="x" size={13} />
          </button>
        </div>
      ) : null}

      {menuOpen ? (
        <div className="comic-menu" role="dialog" aria-label="漫画阅读设置">
          <div className="comic-set-row">
            <span>模式</span>
            <div className="comic-seg">
              {(['single', 'double', 'webtoon'] as ComicMode[]).map((item) => (
                <button
                  type="button"
                  key={item}
                  className={mode === item ? 'on' : ''}
                  onClick={() => changeMode(item)}
                >
                  {item === 'single' ? '单页' : item === 'double' ? '双页' : '条漫'}
                </button>
              ))}
            </div>
          </div>
          <div className="comic-set-row">
            <span>双页方向</span>
            <div className="comic-seg">
              {(['auto', 'rtl', 'ltr'] as const).map((item) => (
                <button
                  type="button"
                  key={item}
                  className={directionPref === item ? 'on' : ''}
                  onClick={() => changeDirection(item)}
                >
                  {item === 'auto' ? '自动' : item === 'rtl' ? '从右往左' : '从左往右'}
                </button>
              ))}
            </div>
          </div>
          <div className="comic-set-row">
            <span>亮度</span>
            <input
              type="range"
              min={15}
              max={100}
              value={Math.round(brightness * 100)}
              onChange={(event) =>
                void setSetting('reader.brightness', Number(event.target.value) / 100)
              }
            />
          </div>
        </div>
      ) : null}

      {error ? <div className="comic-error">{error}</div> : null}

      {!book ? (
        <div className="comic-loading">
          <span className="comic-spinner" />
          <div className="comic-loading-text">{phase}</div>
          {downloadPercent >= 0 ? (
            <div className="comic-dlbar">
              <i style={{ width: `${Math.round(downloadPercent * 100)}%` }} />
            </div>
          ) : null}
          {error ? (
            <button type="button" className="comic-retry" onClick={closeViewer}>
              关闭
            </button>
          ) : null}
        </div>
      ) : mode === 'webtoon' ? (
        <div className="comic-webtoon" ref={webtoonRef} onWheel={onWheel} onClick={toggleChrome}>
          <div className="comic-flow">
            {pages.map((page) => {
              const bitmap = bitmaps.current.get(page.index) ?? null
              const meta = pageMeta.current.get(page.index)?.meta
              const ratio =
                page.width && page.height
                  ? `${page.width} / ${page.height}`
                  : meta?.width && meta.height
                    ? `${meta.width} / ${meta.height}`
                    : '0.7'
              return (
                <div
                  className={bitmap ? 'comic-wp loaded' : 'comic-wp'}
                  key={page.index}
                  data-cpage={page.index}
                  style={bitmap ? undefined : ({ aspectRatio: ratio } as CSSProperties)}
                >
                  {bitmap ? (
                    <PageCanvas bitmap={bitmap} className="comic-canvas flow" />
                  ) : (
                    <span className="comic-wp-index">{page.index + 1}</span>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      ) : (
        <div
          className="comic-stage"
          ref={stageRef}
          onWheel={onWheel}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
          onDoubleClick={toggleZoom}
          onClick={onStageClick}
          style={{ cursor: zoom > 1 ? 'grab' : 'default' }}
        >
          <div
            className="comic-spread"
            style={{ transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` }}
          >
            {orderedIndexes.map((pageIndex) => {
              const page = pages[pageIndex]
              if (!page) return null
              const bitmap = bitmaps.current.get(pageIndex) ?? null
              const meta = pageMeta.current.get(pageIndex)?.meta
              const ratio =
                page.width && page.height
                  ? `${page.width} / ${page.height}`
                  : meta?.width && meta.height
                    ? `${meta.width} / ${meta.height}`
                    : '0.7'
              return (
                <div
                  className={bitmap ? 'comic-slot loaded' : 'comic-slot'}
                  key={pageIndex}
                  style={bitmap ? undefined : ({ aspectRatio: ratio } as CSSProperties)}
                >
                  {bitmap ? (
                    <PageCanvas bitmap={bitmap} className="comic-canvas" />
                  ) : (
                    <>
                      <span className="comic-spinner small" />
                      <span className="comic-slot-index">
                        {pageIndex + 1} / {total}
                      </span>
                    </>
                  )}
                </div>
              )
            })}
          </div>
          {zoom > 1 ? <div className="comic-zoom-badge">{Math.round(zoom * 100)}%</div> : null}
        </div>
      )}

      {book ? (
        <>
          <div className="comic-chips">
            <button type="button" className="comic-chip" onClick={() => setThumbsOpen(true)}>
              <Icon name="grid" size={12} />
              缩略图
            </button>
            {nextBook ? (
              <button type="button" className="comic-chip" onClick={openNextBook}>
                <Icon name="comic" size={12} />
                下一本
              </button>
            ) : null}
            <button type="button" className="comic-chip" onClick={() => setMenuOpen(true)}>
              <Icon name="palette" size={12} />
              亮度 {Math.round(brightness * 100)}%
            </button>
          </div>

          <div className="comic-capsule" onPointerDown={(event) => event.stopPropagation()}>
            <button
              type="button"
              className="cbtn"
              title={direction === 'rtl' ? '下一页（←）' : '上一页（←）'}
              onClick={() => turn(direction === 'rtl' ? 1 : -1)}
            >
              <Icon name="arrow-left" size={15} />
            </button>
            <div
              className="comic-track"
              ref={trackRef}
              onPointerDown={onTrackDown}
              onPointerMove={onTrackMove}
              onPointerUp={onTrackUp}
              onPointerCancel={onTrackUp}
            >
              <div className="comic-track-fill" style={{ width: `${shownRatio * 100}%` }} />
              <div className="comic-track-handle" style={{ left: `${shownRatio * 100}%` }} />
              {dragRatio !== null ? (
                <div className="comic-bubble" style={{ left: `${dragRatio * 100}%` }}>
                  第 {dragPage} / {total} 页
                </div>
              ) : null}
            </div>
            <span className="comic-page-text">
              {index + 1} / {total}
              <span className="faint"> · {Math.round(percent * 100)}%</span>
            </span>
            <button
              type="button"
              className={thumbsOpen ? 'cbtn on' : 'cbtn'}
              title="目录 / 缩略图（T）"
              onClick={() => {
                setThumbsOpen((open) => !open)
                setMenuOpen(false)
              }}
            >
              <Icon name="grid" size={14} />
            </button>
            <button
              type="button"
              className="cbtn"
              title={direction === 'rtl' ? '上一页（→）' : '下一页（→）'}
              onClick={() => turn(direction === 'rtl' ? -1 : 1)}
            >
              <Icon name="arrow-right" size={15} />
            </button>
          </div>
        </>
      ) : null}

      {thumbsOpen && book ? (
        <div className="comic-thumbs" ref={thumbsSheetRef}>
          <div className="comic-thumbs-head">
            <span>全部 {total} 页</span>
            <button
              type="button"
              className="cbtn"
              title="关闭"
              onClick={() => setThumbsOpen(false)}
            >
              <Icon name="x" size={14} />
            </button>
          </div>
          <div className="comic-thumb-grid">
            {pages.map((page) => (
              <PageThumb
                key={page.index}
                connId={target.connId}
                path={target.path}
                index={page.index}
                pageNo={page.index + 1}
                active={page.index === index}
                cache={thumbCache.current}
                onPick={() => {
                  goToPage(page.index)
                  setThumbsOpen(false)
                }}
              />
            ))}
          </div>
        </div>
      ) : null}

      {nextBook ? (
        <div className="comic-nextbar">
          <span className="faint">下一本</span>
          <b title={nextBook.path}>{nextBook.title}</b>
          <button type="button" className="comic-next-go" onClick={openNextBook}>
            打开
          </button>
          <button
            type="button"
            className="cbtn"
            title="取消推荐"
            onClick={() => {
              setNextDismissed(true)
              setNextBook(null)
            }}
          >
            <Icon name="x" size={13} />
          </button>
        </div>
      ) : null}

      {dimOpacity > 0 ? <div className="comic-dim" style={{ opacity: dimOpacity }} /> : null}
    </div>
  )
}

function PageCanvas({
  bitmap,
  className
}: {
  bitmap: ImageBitmap
  className?: string
}): JSX.Element {
  const ref = useRef<HTMLCanvasElement | null>(null)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d')
    if (!context) return
    context.clearRect(0, 0, bitmap.width, bitmap.height)
    context.drawImage(bitmap, 0, 0)
  }, [bitmap])
  return <canvas ref={ref} className={className ?? 'comic-canvas'} />
}

function PageThumb({
  connId,
  path,
  index,
  pageNo,
  active,
  cache,
  onPick
}: {
  connId: string
  path: string
  index: number
  pageNo: number
  active: boolean
  cache: Map<number, string>
  onPick: () => void
}): JSX.Element {
  const [url, setUrl] = useState<string | null>(() => cache.get(index) ?? null)
  const ref = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (url) return
    const element = ref.current
    if (!element) return
    let alive = true
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return
        observer.disconnect()
        void api.comic
          .thumb(connId, path, index)
          .then((outcome) => {
            if (!alive || !outcome.ok || !outcome.data) return
            cache.set(index, outcome.data.url)
            setUrl(outcome.data.url)
          })
          .catch(() => undefined)
      },
      { rootMargin: '240px' }
    )
    observer.observe(element)
    return () => {
      alive = false
      observer.disconnect()
    }
  }, [connId, path, index, url, cache])

  return (
    <button
      type="button"
      ref={ref}
      className={active ? 'comic-thumb on' : 'comic-thumb'}
      data-active={active ? 'true' : 'false'}
      title={`第 ${pageNo} 页`}
      onClick={onPick}
    >
      {url ? <img src={url} alt={`第 ${pageNo} 页`} loading="lazy" /> : <span>{pageNo}</span>}
    </button>
  )
}
