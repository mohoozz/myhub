import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type WheelEvent as ReactWheelEvent
} from 'react'
import type { CSSProperties } from 'react'
import type { NovelAnchor, NovelBlock, NovelBook, NovelChapterContent } from '@shared/novel'
import { blockAtOffset, clampCodePointOffset, textStreamOf } from '@shared/novel'
import type { ReaderPageMode, ReaderTheme } from '@shared/settings'
import { api, errorText } from '../lib/api'
import { Icon } from '../lib/icons'
import { isEditableTarget, useShortcutContext } from '../lib/use-shortcuts'
import { useApp, type ViewerTarget } from '../store/app-store'

const COLUMN_GAP = 56
const REPORT_DEBOUNCE_MS = 700
/** 滚轮翻页节流：一次滚动事件簇只翻一页 */
const WHEEL_TURN_MS = 260
/** 滚动模式同时挂载的章节上限：太少会在边界反复取章，太多会拖慢渲染 */
const MAX_FLOW_PARTS = 8
/** 距渲染流首 / 流尾多近时续接相邻章 */
const FLOW_EDGE_PX = 480

interface FlowPart {
  index: number
  content: NovelChapterContent
}

/** 章节在滚动容器内容坐标系里的顶部偏移 */
function sectionTop(element: HTMLElement, section: HTMLElement): number {
  return (
    section.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop
  )
}

/** 裁剪渲染流：只从远离当前章的一端丢，保证当前章前后都还留着 */
function capFlow(parts: FlowPart[], current: number, direction: 'next' | 'prev'): FlowPart[] {
  const result = [...parts]
  while (result.length > MAX_FLOW_PARTS) {
    if (direction === 'next' && result[0].index < current - 1) result.shift()
    else if (direction === 'prev' && result[result.length - 1].index > current + 1) result.pop()
    else break
  }
  return result
}

interface PendingPosition {
  chapterCharOffset?: number
  end?: boolean
}

function unwrap<T>(outcome: { ok: true; data: T } | { ok: false; error: { message: string } }): T {
  if (outcome.ok) return outcome.data
  throw new Error(outcome.error.message)
}

function themeOf(theme: ReaderTheme, dark: boolean): 'day' | 'night' | 'sepia' {
  if (theme === 'auto') return dark ? 'night' : 'day'
  return theme
}

function clampPage(value: number, total: number): number {
  return Math.max(0, Math.min(Math.max(0, total - 1), Math.floor(value)))
}

/** 等插图解码完再更新状态：否则分页测量会把图片当 0 宽，页数算少一页 */
function decodeImage(source: string): Promise<void> {
  const image = new Image()
  image.src = source
  return image.decode().catch(() => undefined)
}

/** 小说阅读器（PC-205 / PC-206）：分页 / 滚动、目录抽屉、字号行距主题、锚点进度 */
export function NovelReader({ target }: { target: ViewerTarget }): JSX.Element {
  const closeViewer = useApp((state) => state.closeViewer)
  const openViewer = useApp((state) => state.openViewer)
  const finishOpening = useApp((state) => state.finishOpening)
  const settings = useApp((state) => state.settings)
  const setSetting = useApp((state) => state.setSetting)
  const dark = useApp((state) => state.dark)
  const isMac = api.platform.isMac

  const fontSize = settings['reader.fontSize']
  const lineSpacing = settings['reader.lineSpacing']
  const theme = themeOf(settings['reader.theme'], dark)
  const pageMode = settings['reader.pageMode']
  const serif = settings['reader.useSerifFont']
  const rawBrightness = settings['reader.brightness']
  const brightness = rawBrightness < 0 ? 0.5 : rawBrightness

  const [book, setBook] = useState<NovelBook | null>(null)
  const [chapter, setChapter] = useState<NovelChapterContent | null>(null)
  const [chapterIndex, setChapterIndex] = useState(0)
  const [page, setPage] = useState(0)
  const [pageCount, setPageCount] = useState(1)
  const [viewportWidth, setViewportWidth] = useState(0)
  const [positioned, setPositioned] = useState(false)
  const [chapterLoading, setChapterLoading] = useState(false)
  const [error, setError] = useState('')
  const [warning, setWarning] = useState('')
  const [tocOpen, setTocOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [chromeVisible, setChromeVisible] = useState(true)
  const [images, setImages] = useState<Record<string, string>>({})
  const [scrollPercent, setScrollPercent] = useState(0)
  const [flowParts, setFlowParts] = useState<FlowPart[]>([])

  const viewportRef = useRef<HTMLDivElement | null>(null)
  const columnsRef = useRef<HTMLDivElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const pageRef = useRef(0)
  const wheelAt = useRef(0)
  const pendingRef = useRef<PendingPosition | null>(null)
  const chapterCache = useRef(new Map<number, NovelChapterContent>())
  const imageCache = useRef<Record<string, string>>({})
  const pageCountCache = useRef(new Map<string, number>())
  const latestAnchor = useRef<NovelAnchor | null>(null)
  const atEndRef = useRef(false)
  const flowPartsRef = useRef<FlowPart[]>([])
  const flowBusy = useRef(false)
  const flowBuilding = useRef(false)
  const flowGen = useRef(0)
  const chapterIndexRef = useRef(0)
  const scrollWithinRef = useRef(0)
  const keepVisible = useRef<{ index: number; offset: number } | null>(null)

  const stream = useMemo(() => textStreamOf(chapter?.blocks ?? []), [chapter])
  const chapters = book?.chapters ?? []

  const applyPage = useCallback(
    (next: number, total = pageCount): void => {
      const value = clampPage(next, total)
      pageRef.current = value
      setPage(value)
    },
    [pageCount]
  )

  /** 字符偏移 → 页码（Range 行盒测量，直接换算，不做两步跳转） */
  const pageOfOffset = useCallback(
    (offset: number): number => {
      if (pageMode !== 'paging' || viewportWidth <= 0) return 0
      const columns = columnsRef.current
      const located = blockAtOffset(stream, offset)
      if (!columns || !located) return 0
      const element = columns.querySelector<HTMLElement>(
        `[data-block="${located.block.blockIndex}"]`
      )
      const textNode = element?.firstChild
      if (!element || !textNode || textNode.nodeType !== Node.TEXT_NODE) return 0
      const local = clampCodePointOffset(located.block.text, located.local)
      const length = textNode.textContent?.length ?? 0
      const start = Math.min(local, Math.max(0, length - 1))
      const range = document.createRange()
      range.setStart(textNode, start)
      range.setEnd(textNode, Math.min(length, start + 1))
      const rect = range.getClientRects()[0] ?? range.getBoundingClientRect()
      const left = rect.left - columns.getBoundingClientRect().left
      return Math.max(0, Math.floor(left / (viewportWidth + COLUMN_GAP)))
    },
    [pageMode, viewportWidth, stream]
  )

  /** 页码 → 首个字符偏移（偏移二分，emoji/代理对不越界） */
  const offsetOfPage = useCallback(
    (target: number): number => {
      if (pageMode !== 'paging' || viewportWidth <= 0 || stream.total <= 0) return 0
      let low = 0
      let high = stream.total
      let best = 0
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        if (pageOfOffset(mid) >= target) {
          best = mid
          high = mid - 1
        } else {
          low = mid + 1
        }
      }
      return best
    },
    [pageMode, viewportWidth, stream.total, pageOfOffset]
  )

  const captureAnchor = useCallback((): NovelAnchor | null => {
    if (!book || !chapter || stream.total === 0) return null
    let offset = 0
    if (pageMode === 'paging') {
      offset = offsetOfPage(pageRef.current)
    } else {
      const ratio = Math.max(0, Math.min(1, scrollWithinRef.current))
      offset = Math.round(ratio * stream.total)
    }
    const located = blockAtOffset(stream, offset)
    const block = located?.block
    const textAfter = block
      ? `${block.text.slice(located?.local ?? 0)} ${
          stream.blocks[(located?.paragraphIndex ?? 0) + 1]?.text ?? ''
        }`
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 80)
      : ''
    const withinChapter = stream.total > 0 ? offset / stream.total : 0
    const percent = Math.max(
      0,
      Math.min(1, (chapterIndex + withinChapter) / Math.max(1, chapters.length))
    )
    return {
      chapterIndex,
      chapterTitle: chapter.title,
      paragraphIndex: located?.paragraphIndex ?? 0,
      characterOffset: located?.local ?? 0,
      chapterCharOffset: offset,
      textAfter,
      percent,
      fingerprint: book.fingerprint
    }
  }, [book, chapter, stream, pageMode, offsetOfPage, chapterIndex, chapters.length])

  const captureRef = useRef(captureAnchor)
  captureRef.current = captureAnchor

  // 打开：读索引 + 锚点，一次拿到目标章
  useEffect(() => {
    let alive = true
    setError('')
    setBook(null)
    setChapter(null)
    setPositioned(false)
    chapterCache.current.clear()
    imageCache.current = {}
    setImages({})
    pageCountCache.current.clear()
    flowGen.current += 1
    flowBuilding.current = false
    flowBusy.current = false
    flowPartsRef.current = []
    setFlowParts([])

    void (async () => {
      try {
        const result = unwrap(await api.novel.open(target.connId, target.path))
        if (!alive) return
        setBook(result.book)
        if (result.warning) setWarning(result.warning)
        else if (result.book.gallery)
          setWarning('这本 epub 以插图为主，更像图集；可一键转到漫画阅读器。')

        const anchor = result.anchor
        const index = Math.max(
          0,
          Math.min(result.book.chapters.length - 1, anchor?.chapterIndex ?? 0)
        )
        const content = unwrap(await api.novel.chapter(target.connId, target.path, index))
        if (!alive) return
        chapterCache.current.set(index, content)
        setChapter(content)
        setChapterIndex(index)
        pendingRef.current = { chapterCharOffset: anchor?.chapterCharOffset ?? 0 }
        finishOpening()
      } catch (loadError) {
        if (!alive) return
        setError(errorText(loadError))
        finishOpening()
      }
    })()
    return () => {
      alive = false
    }
  }, [target.connId, target.path, finishOpening])

  const loadChapter = useCallback(
    async (index: number, position: PendingPosition): Promise<void> => {
      if (!book) return
      const safe = Math.max(0, Math.min(book.chapters.length - 1, index))
      setChapterLoading(true)
      setError('')
      setTocOpen(false)
      try {
        const cached = chapterCache.current.get(safe)
        const content = cached ?? unwrap(await api.novel.chapter(target.connId, target.path, safe))
        chapterCache.current.set(safe, content)
        pendingRef.current = position
        setChapter(content)
        setChapterIndex(safe)
        setPositioned(false)
      } catch (loadError) {
        setError(errorText(loadError))
      } finally {
        setChapterLoading(false)
      }
    },
    [book, target.connId, target.path]
  )

  /** 取一章内容（优先缓存）；滚动模式用它把相邻章拼进同一条流 */
  const fetchPart = useCallback(
    async (index: number): Promise<FlowPart | null> => {
      if (!book || index < 0 || index >= book.chapters.length) return null
      const cached = chapterCache.current.get(index)
      if (cached) return { index, content: cached }
      try {
        const content = unwrap(await api.novel.chapter(target.connId, target.path, index))
        chapterCache.current.set(index, content)
        return { index, content }
      } catch {
        return null
      }
    },
    [book, target.connId, target.path]
  )

  /** 渲染流上方内容将变化前，记下当前可见章相对视口的偏移，渲染后还原 */
  const snapshotKeepVisible = useCallback((): void => {
    const element = scrollRef.current
    if (!element) return
    const section = element.querySelector<HTMLElement>(
      `[data-chapter="${chapterIndexRef.current}"]`
    )
    if (!section) return
    keepVisible.current = {
      index: chapterIndexRef.current,
      offset: element.scrollTop - sectionTop(element, section)
    }
  }, [])

  /** 滚到流尾 / 流首时把相邻章接进同一条流 */
  const growFlow = useCallback(
    async (direction: 'next' | 'prev'): Promise<void> => {
      const parts = flowPartsRef.current
      if (flowBusy.current || !parts.length) return
      const edge = direction === 'next' ? parts[parts.length - 1].index : parts[0].index
      flowBusy.current = true
      try {
        const part = await fetchPart(direction === 'next' ? edge + 1 : edge - 1)
        if (!part) return
        const current = flowPartsRef.current
        if (current.some((item) => item.index === part.index)) return
        const prevFirst = current[0].index
        const merged = direction === 'next' ? [...current, part] : [part, ...current]
        const next = capFlow(merged, chapterIndexRef.current, direction)
        if (next[0].index !== prevFirst) snapshotKeepVisible()
        flowPartsRef.current = next
        setFlowParts(next)
      } finally {
        flowBusy.current = false
      }
    },
    [fetchPart, snapshotKeepVisible]
  )

  // 滚动模式：当前章不在渲染流里（打开、目录跳转、切换模式）就重建窗口
  useEffect(() => {
    if (pageMode !== 'scroll' || !book || !chapter) return
    if (flowPartsRef.current.some((part) => part.index === chapterIndex)) {
      // 目标章已经在流里：取消可能还在进行的旧窗口重建
      if (flowBuilding.current) {
        flowBuilding.current = false
        flowGen.current += 1
      }
      return
    }
    const gen = ++flowGen.current
    flowBuilding.current = true
    void (async () => {
      const loaded: FlowPart[] = []
      for (const index of [chapterIndex - 1, chapterIndex, chapterIndex + 1]) {
        const part = await fetchPart(index)
        if (gen !== flowGen.current) return
        if (part) loaded.push(part)
      }
      if (!loaded.some((part) => part.index === chapterIndex)) {
        loaded.push({ index: chapterIndex, content: chapter })
        loaded.sort((a, b) => a.index - b.index)
      }
      flowBuilding.current = false
      flowPartsRef.current = loaded
      setFlowParts(loaded)
    })()
  }, [pageMode, book, chapter, chapterIndex, fetchPart])

  // 章节 ±1 预加载
  useEffect(() => {
    if (!book || !chapter) return
    for (const index of [chapterIndex - 1, chapterIndex + 1]) {
      if (index < 0 || index >= book.chapters.length) continue
      if (chapterCache.current.has(index)) continue
      void api.novel
        .chapter(target.connId, target.path, index)
        .then((outcome) => {
          if (outcome.ok) chapterCache.current.set(index, outcome.data)
        })
        .catch(() => undefined)
    }
  }, [book, chapter, chapterIndex, target.connId, target.path])

  // 插图按需加载；图片撑高后按原锚点重新定位，避免页码漂移
  useEffect(() => {
    if (!chapter) return
    let alive = true
    const parts =
      pageMode === 'scroll' && flowParts.length
        ? flowParts
        : [{ index: chapterIndex, content: chapter }]
    const sources = parts.flatMap((part) =>
      part.content.blocks
        .filter((block): block is Extract<NovelBlock, { type: 'image' }> => block.type === 'image')
        .map((block) => block.src)
    )
    for (const src of sources) {
      if (imageCache.current[src]) continue
      void api.novel
        .image(target.connId, target.path, src)
        .then(async (outcome) => {
          if (!alive || !outcome.ok) return
          await decodeImage(outcome.data.dataUrl)
          if (!alive) return
          const anchor = captureRef.current()
          if (pageMode === 'paging') {
            pendingRef.current = { chapterCharOffset: anchor?.chapterCharOffset ?? 0 }
          }
          imageCache.current[src] = outcome.data.dataUrl
          setImages({ ...imageCache.current })
        })
        .catch(() => undefined)
    }
    return () => {
      alive = false
    }
  }, [chapter, chapterIndex, flowParts, target.connId, target.path, pageMode])

  // 视口宽度（窗口缩放 / 侧栏折叠）
  useEffect(() => {
    const element = viewportRef.current
    if (!element) return
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0
      setViewportWidth(width > 0 ? Math.floor(width) : 0)
    })
    observer.observe(element)
    setViewportWidth(Math.floor(element.clientWidth))
    return () => observer.disconnect()
  }, [])

  // 分页测量：只改 CSS 变量重排，结果按「章 + 字号/行距/宽度」缓存
  useLayoutEffect(() => {
    if (!chapter) return
    if (pageMode !== 'paging') {
      setPositioned(true)
      return
    }
    if (viewportWidth <= 0) return
    const columns = columnsRef.current
    if (!columns) return
    const key = `${chapterIndex}|${fontSize}|${lineSpacing}|${viewportWidth}|${serif ? 1 : 0}|${Object.keys(images).length}`
    let total = pageCountCache.current.get(key)
    if (!total) {
      total = Math.max(
        1,
        Math.round((columns.scrollWidth + COLUMN_GAP) / (viewportWidth + COLUMN_GAP))
      )
      pageCountCache.current.set(key, total)
    }
    setPageCount(total)
    const pending = pendingRef.current
    let target = pageRef.current
    if (pending) {
      target = pending.end ? total - 1 : pageOfOffset(pending.chapterCharOffset ?? 0)
      pendingRef.current = null
    }
    const next = clampPage(target, total)
    pageRef.current = next
    setPage(next)
    setPositioned(true)
  }, [
    chapter,
    chapterIndex,
    pageMode,
    viewportWidth,
    fontSize,
    lineSpacing,
    serif,
    images,
    pageOfOffset
  ])

  // 滚动模式：把锚点落到「所属章 + 章内比例」对应的位置
  useLayoutEffect(() => {
    if (pageMode !== 'scroll') return
    setPositioned(true)
    const element = scrollRef.current
    if (!element || !chapter) return
    const pending = pendingRef.current
    if (!pending) return
    const section = element.querySelector<HTMLElement>(`[data-chapter="${chapterIndex}"]`)
    if (!section) return
    pendingRef.current = null
    const ratio = pending.end
      ? 1
      : Math.max(0, Math.min(1, (pending.chapterCharOffset ?? 0) / Math.max(1, stream.total)))
    scrollWithinRef.current = ratio
    element.scrollTop = sectionTop(element, section) + ratio * section.offsetHeight
    setScrollPercent(ratio)
  }, [
    chapter,
    chapterIndex,
    pageMode,
    flowParts,
    stream.total,
    images,
    fontSize,
    lineSpacing,
    serif
  ])

  // 滚动流上方增删章节后，保持当前可见内容不跳动
  useLayoutEffect(() => {
    const keep = keepVisible.current
    keepVisible.current = null
    if (!keep || pageMode !== 'scroll') return
    const element = scrollRef.current
    if (!element) return
    const section = element.querySelector<HTMLElement>(`[data-chapter="${keep.index}"]`)
    if (!section) return
    element.scrollTop = sectionTop(element, section) + keep.offset
  }, [flowParts, pageMode])

  // 章节很短、渲染流撑不满一屏时继续接下一章
  useLayoutEffect(() => {
    if (pageMode !== 'scroll' || !flowParts.length || !book) return
    const element = scrollRef.current
    if (!element) return
    if (flowParts[flowParts.length - 1].index >= book.chapters.length - 1) return
    if (element.scrollHeight > element.clientHeight + 80) return
    void growFlow('next')
  }, [flowParts, pageMode, book, growFlow])

  const report = useCallback((): void => {
    const anchor = captureRef.current()
    if (!anchor) return
    latestAnchor.current = anchor
    void api.novel
      .progress({
        connId: target.connId,
        path: target.path,
        title: book?.title ?? '',
        anchor,
        percent: anchor.percent,
        finished: atEndRef.current
      })
      .catch(() => undefined)
  }, [target.connId, target.path, book?.title])

  const reportRef = useRef(report)
  reportRef.current = report

  // 进度上报：翻页 / 换章 / 滚动停下后去抖，避免频繁写库
  useEffect(() => {
    if (!positioned || !chapter) return
    const timer = window.setTimeout(() => reportRef.current(), REPORT_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [positioned, chapter, page, chapterIndex, scrollPercent, pageMode])

  // 退出前落一次进度（锚点已由去抖与翻页持续更新）
  useEffect(() => {
    return () => {
      const anchor = latestAnchor.current ?? captureRef.current()
      if (!anchor) return
      void api.novel
        .progress({
          connId: target.connId,
          path: target.path,
          title: book?.title ?? '',
          anchor,
          percent: anchor.percent,
          finished: atEndRef.current
        })
        .catch(() => undefined)
    }
  }, [target.connId, target.path, book?.title])

  // 滚动：跟住当前章、更新章内进度，滚到流首 / 流尾自动接章
  useEffect(() => {
    const element = scrollRef.current
    if (!element) return
    const onScroll = (): void => {
      if (pageMode !== 'scroll') return
      const parts = flowPartsRef.current
      if (!parts.length) return
      const sections = element.querySelectorAll<HTMLElement>('.novel-part')
      if (!sections.length) return
      const probe = element.scrollTop + 1
      let active = sections[0]
      for (const section of sections) {
        if (sectionTop(element, section) <= probe) active = section
        else break
      }
      const index = Number(active.dataset.chapter)
      const ratio = Math.max(
        0,
        Math.min(1, (probe - sectionTop(element, active)) / Math.max(1, active.offsetHeight))
      )
      scrollWithinRef.current = ratio
      setScrollPercent((prev) => (Math.abs(prev - ratio) < 0.002 ? prev : ratio))
      if (Number.isFinite(index) && index !== chapterIndexRef.current) {
        const part = parts.find((item) => item.index === index)
        if (part) {
          chapterIndexRef.current = index
          setChapterIndex(index)
          setChapter(part.content)
        }
      }
      const first = parts[0]
      const last = parts[parts.length - 1]
      if (
        last.index < chapters.length - 1 &&
        element.scrollHeight - element.scrollTop - element.clientHeight < FLOW_EDGE_PX
      ) {
        void growFlow('next')
      } else if (first.index > 0 && element.scrollTop < FLOW_EDGE_PX / 2) {
        void growFlow('prev')
      }
    }
    element.addEventListener('scroll', onScroll, { passive: true })
    return () => element.removeEventListener('scroll', onScroll)
  }, [pageMode, chapters.length, growFlow])

  const turn = useCallback(
    (delta: number): void => {
      if (!book || !chapter) return
      if (pageMode === 'scroll') {
        const element = scrollRef.current
        if (element) element.scrollBy({ top: delta * element.clientHeight * 0.9 })
        return
      }
      const next = pageRef.current + delta
      if (next < 0) {
        if (chapterIndex > 0) void loadChapter(chapterIndex - 1, { end: true })
        return
      }
      if (next >= pageCount) {
        if (chapterIndex < book.chapters.length - 1) {
          void loadChapter(chapterIndex + 1, { chapterCharOffset: 0 })
        } else {
          atEndRef.current = true
          reportRef.current()
        }
        return
      }
      applyPage(next)
    },
    [book, chapter, pageMode, chapterIndex, pageCount, loadChapter, applyPage]
  )

  const turnChapter = useCallback(
    (delta: number): void => {
      if (!book) return
      const targetIndex = chapterIndex + delta
      if (targetIndex < 0 || targetIndex >= book.chapters.length) return
      void loadChapter(targetIndex, { chapterCharOffset: 0 })
    },
    [book, chapterIndex, loadChapter]
  )

  /** 点击画面：隐藏 / 显示工具栏（面板打开时先关面板） */
  const toggleChrome = useCallback((): void => {
    if (settingsOpen) {
      setSettingsOpen(false)
      return
    }
    if (tocOpen) {
      setTocOpen(false)
      return
    }
    setChromeVisible((visible) => !visible)
  }, [settingsOpen, tocOpen])

  // 面板打开时必须能看到顶栏，否则没有关闭入口
  useEffect(() => {
    if (tocOpen || settingsOpen) setChromeVisible(true)
  }, [tocOpen, settingsOpen])

  /** 滚轮翻页：滚动阅读模式交还原生滚动，否则翻一页 */
  const onWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>): void => {
      if (pageMode === 'scroll') return
      const now = Date.now()
      if (now - wheelAt.current < WHEEL_TURN_MS) {
        event.preventDefault()
        return
      }
      wheelAt.current = now
      event.preventDefault()
      turn(event.deltaY > 0 ? 1 : -1)
    },
    [pageMode, turn]
  )

  chapterIndexRef.current = chapterIndex

  atEndRef.current =
    chapters.length > 0 &&
    chapterIndex === chapters.length - 1 &&
    (pageMode === 'paging' ? page === pageCount - 1 : scrollPercent > 0.985)

  useShortcutContext(
    'novel',
    (def) => {
      switch (def.id) {
        case 'novel.prevPage':
          turn(-1)
          return true
        case 'novel.nextPage':
          turn(1)
          return true
        case 'novel.prevChapter':
          turnChapter(-1)
          return true
        case 'novel.nextChapter':
          turnChapter(1)
          return true
        case 'novel.toc':
          setTocOpen((open) => !open)
          setSettingsOpen(false)
          return true
        case 'novel.exit':
          if (settingsOpen) setSettingsOpen(false)
          else if (tocOpen) setTocOpen(false)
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
      if (isEditableTarget(event.target)) return
      if (event.key === 'PageDown' || event.key === ' ') {
        event.preventDefault()
        turn(1)
      } else if (event.key === 'PageUp') {
        event.preventDefault()
        turn(-1)
      } else if (event.key === 'Home' && pageMode === 'paging') {
        event.preventDefault()
        applyPage(0)
      } else if (event.key === 'End' && pageMode === 'paging') {
        event.preventDefault()
        applyPage(pageCount - 1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [turn, applyPage, pageMode, pageCount])

  const changeFontSize = (delta: number): void => {
    const anchor = captureRef.current()
    if (anchor) pendingRef.current = { chapterCharOffset: anchor.chapterCharOffset }
    void setSetting('reader.fontSize', Math.max(12, Math.min(32, fontSize + delta)))
  }

  const changeLineSpacing = (delta: number): void => {
    const anchor = captureRef.current()
    if (anchor) pendingRef.current = { chapterCharOffset: anchor.chapterCharOffset }
    const next = Math.round((lineSpacing + delta) * 10) / 10
    void setSetting('reader.lineSpacing', Math.max(1, Math.min(3, next)))
  }

  const changeMode = (mode: ReaderPageMode): void => {
    const anchor = captureRef.current()
    if (anchor) pendingRef.current = { chapterCharOffset: anchor.chapterCharOffset }
    setPositioned(false)
    void setSetting('reader.pageMode', mode)
  }

  const changeTheme = (next: ReaderTheme): void => {
    void setSetting('reader.theme', next)
  }

  const progressPercent = chapters.length
    ? Math.max(
        0,
        Math.min(
          1,
          (chapterIndex +
            (chapters.length > 0
              ? pageMode === 'paging'
                ? page / Math.max(1, pageCount - 1)
                : scrollPercent
              : 0)) /
            chapters.length
        )
      )
    : 0

  const style = {
    '--novel-font': `${fontSize}px`,
    '--novel-line': String(lineSpacing)
  } as CSSProperties

  // 滚动模式的章节列表单独缓存：滚动时只更新进度条，不重建正文节点
  const flowBody = useMemo(
    () =>
      flowParts.map((part) => (
        <section className="novel-part" data-chapter={part.index} key={part.index}>
          {part.content.title ? (
            <h2 className="novel-part-title">{part.content.title}</h2>
          ) : null}
          {renderBlocks(part.content.blocks, images)}
        </section>
      )),
    [flowParts, images]
  )

  return (
    <div
      className={`novel-reader theme-${theme}`}
      data-mode={pageMode}
      data-chrome={chromeVisible ? 'on' : 'off'}
      style={style}
    >
      <div className={isMac ? 'novel-topbar mac' : 'novel-topbar'}>
        <button type="button" className="tbtn" title="返回（Esc）" onClick={closeViewer}>
          <Icon name="arrow-left" size={16} />
        </button>
        <div className="novel-headings">
          <span className="novel-book" title={book?.title ?? target.path}>
            {book?.title ?? ''}
          </span>
          {chapter ? <span className="novel-chapter">{chapter.title}</span> : null}
        </div>
        <span className="grow" />
        {book ? (
          <span className="novel-meta">
            {chapterIndex + 1}/{chapters.length} 章
          </span>
        ) : null}
        <button
          type="button"
          className="tbtn"
          title={pageMode === 'paging' ? '切换到滚动阅读' : '切换到翻页阅读'}
          onClick={() => changeMode(pageMode === 'paging' ? 'scroll' : 'paging')}
        >
          <span className="novel-mode">{pageMode === 'paging' ? '滚动' : '翻页'}</span>
        </button>
        <button
          type="button"
          className={tocOpen ? 'tbtn on' : 'tbtn'}
          title="目录（Ctrl+D）"
          onClick={() => {
            setTocOpen((open) => !open)
            setSettingsOpen(false)
          }}
        >
          <Icon name="list" size={16} />
        </button>
        <button
          type="button"
          className={settingsOpen ? 'tbtn on' : 'tbtn'}
          title="阅读设置"
          onClick={() => {
            setSettingsOpen((open) => !open)
            setTocOpen(false)
          }}
        >
          <span className="novel-aa">Aa</span>
        </button>
      </div>

      {warning ? (
        <div className="novel-banner">
          <span>{warning}</span>
          {book?.gallery ? (
            <button
              type="button"
              className="tbtn novel-banner-go"
              onClick={() =>
                openViewer({ kind: 'comic', connId: target.connId, path: target.path })
              }
            >
              转到漫画阅读器
            </button>
          ) : null}
          <button type="button" className="tbtn" title="关闭提示" onClick={() => setWarning('')}>
            <Icon name="x" size={13} />
          </button>
        </div>
      ) : null}
      {error ? <div className="viewer-error">{error}</div> : null}

      <div className="novel-body">
        {tocOpen ? (
          <div className="novel-toc" role="dialog" aria-label="目录">
            <div className="novel-toc-head">
              <span>目录</span>
              <button type="button" className="tbtn" onClick={() => setTocOpen(false)}>
                <Icon name="x" size={14} />
              </button>
            </div>
            <div className="novel-toc-list">
              {chapters.map((item) => (
                <button
                  type="button"
                  key={`${item.index}-${item.title}`}
                  className={item.index === chapterIndex ? 'novel-toc-item on' : 'novel-toc-item'}
                  onClick={() => void loadChapter(item.index, { chapterCharOffset: 0 })}
                >
                  <span className="novel-toc-index">{item.index + 1}</span>
                  <span className="novel-toc-title">{item.title}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <div className="novel-stage" onClick={toggleChrome} onWheel={onWheel}>
          {pageMode === 'paging' ? (
            <div className="novel-viewport" ref={viewportRef}>
              <div
                className={serif ? 'novel-columns serif' : 'novel-columns'}
                ref={columnsRef}
                style={{
                  columnWidth: viewportWidth > 0 ? `${viewportWidth}px` : undefined,
                  columnGap: `${COLUMN_GAP}px`,
                  transform: `translateX(-${page * (viewportWidth + COLUMN_GAP)}px)`,
                  visibility: positioned ? 'visible' : 'hidden'
                }}
              >
                {chapter ? renderBlocks(chapter.blocks, images) : null}
              </div>
            </div>
          ) : (
            <div className="novel-scroll" ref={scrollRef}>
              <div className={serif ? 'novel-flow serif' : 'novel-flow'}>{flowBody}</div>
            </div>
          )}
          {!chapter && !error ? <div className="viewer-loading">正在打开…</div> : null}
          {chapterLoading ? <div className="novel-chapter-loading">正在加载章节…</div> : null}
        </div>

        {settingsOpen ? (
          <div className="novel-settings" role="dialog" aria-label="阅读设置">
            <div className="novel-set-row">
              <span>字号</span>
              <div className="novel-stepper">
                <button type="button" onClick={() => changeFontSize(-1)}>
                  <Icon name="minus" size={13} />
                </button>
                <b>{fontSize}</b>
                <button type="button" onClick={() => changeFontSize(1)}>
                  <Icon name="plus" size={13} />
                </button>
              </div>
            </div>
            <div className="novel-set-row">
              <span>行距</span>
              <div className="novel-stepper">
                <button type="button" onClick={() => changeLineSpacing(-0.1)}>
                  <Icon name="minus" size={13} />
                </button>
                <b>{lineSpacing.toFixed(1)}</b>
                <button type="button" onClick={() => changeLineSpacing(0.1)}>
                  <Icon name="plus" size={13} />
                </button>
              </div>
            </div>
            <div className="novel-set-row">
              <span>主题</span>
              <div className="novel-seg">
                {(['auto', 'day', 'night', 'sepia'] as ReaderTheme[]).map((item) => (
                  <button
                    type="button"
                    key={item}
                    className={settings['reader.theme'] === item ? 'on' : ''}
                    onClick={() => changeTheme(item)}
                  >
                    {item === 'auto'
                      ? '跟随'
                      : item === 'day'
                        ? '日间'
                        : item === 'night'
                          ? '夜间'
                          : '护眼'}
                  </button>
                ))}
              </div>
            </div>
            <div className="novel-set-row">
              <span>翻页</span>
              <div className="novel-seg">
                <button
                  type="button"
                  className={pageMode === 'paging' ? 'on' : ''}
                  onClick={() => changeMode('paging')}
                >
                  翻页
                </button>
                <button
                  type="button"
                  className={pageMode === 'scroll' ? 'on' : ''}
                  onClick={() => changeMode('scroll')}
                >
                  滚动
                </button>
              </div>
            </div>
            <div className="novel-set-row">
              <span>衬线</span>
              <button
                type="button"
                className={serif ? 'novel-switch on' : 'novel-switch'}
                role="switch"
                aria-checked={serif}
                onClick={() => void setSetting('reader.useSerifFont', !serif)}
              >
                <i />
              </button>
            </div>
            <div className="novel-set-row">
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
      </div>

      <div className="novel-bottombar">
        <button
          type="button"
          className="tbtn"
          title="上一章（Ctrl+←）"
          disabled={chapterIndex <= 0}
          onClick={() => turnChapter(-1)}
        >
          <Icon name="rewind" size={14} />
        </button>
        <button type="button" className="tbtn" title="上一页（←）" onClick={() => turn(-1)}>
          <Icon name="arrow-left" size={15} />
        </button>
        <div className="novel-progress">
          <div className="novel-progress-text">
            {pageMode === 'paging'
              ? `${page + 1} / ${pageCount} 页`
              : `${Math.round(scrollPercent * 100)}%`}
            <span className="faint"> · {Math.round(progressPercent * 100)}%</span>
          </div>
          <div className="novel-track">
            <i style={{ width: `${progressPercent * 100}%` }} />
          </div>
        </div>
        <button type="button" className="tbtn" title="下一页（→）" onClick={() => turn(1)}>
          <Icon name="arrow-right" size={15} />
        </button>
        <button
          type="button"
          className="tbtn"
          title="下一章（Ctrl+→）"
          disabled={chapterIndex >= chapters.length - 1}
          onClick={() => turnChapter(1)}
        >
          <Icon name="forward" size={14} />
        </button>
      </div>

      {brightness < 1 ? (
        <div className="novel-dim" style={{ opacity: Math.round((1 - brightness) * 60) / 100 }} />
      ) : null}
    </div>
  )
}

function renderBlocks(blocks: NovelBlock[], images: Record<string, string>): JSX.Element[] {
  return blocks.map((block, index) => {
    if (block.type === 'image') {
      const source = images[block.src]
      if (!source) {
        return (
          <div className="novel-img-placeholder" key={`img-${index}`}>
            插图加载中…
          </div>
        )
      }
      return (
        <img
          key={`img-${index}`}
          className="novel-img"
          src={source}
          alt={block.alt ?? ''}
          draggable={false}
        />
      )
    }
    if (block.type === 'heading') {
      return (
        <h3 className="novel-heading" data-block={index} key={`h-${index}`}>
          {block.text}
        </h3>
      )
    }
    return (
      <p className="novel-paragraph" data-block={index} key={`p-${index}`}>
        {block.text}
      </p>
    )
  })
}
