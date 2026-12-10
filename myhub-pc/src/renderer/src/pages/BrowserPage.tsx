/**
 * 内置浏览器页面（PC-401 ~ PC-404）。
 *
 * 原生 `WebContentsView` 由主进程维护，本页只负责：
 * - 把内容区矩形经 `ResizeObserver` + rAF 合并后上报（`browser:setLayout`）；
 * - 在「原生视图不可见」时绘制起始页 / 标签网格 / 历史 / 书签 / 下载 / 错误页；
 * - 地址栏编辑态：同一节点内切换（不重建输入框），先抓快照再由主进程隐藏原生视图。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  BrowserBookmark,
  BrowserCapture,
  BrowserDownload,
  BrowserFindState,
  BrowserHistoryItem,
  BrowserShortcut,
  BrowserState,
  BrowserTab
} from '@shared/browser'
import { resolveAddressInput, siteHue, siteMonogram, urlParts } from '@shared/browser'
import { formatBytes } from '@shared/format'
import type { BrowserSearchEngine } from '@shared/settings'
import { api } from '../lib/api'
import { Icon } from '../lib/icons'
import { useShortcutContext } from '../lib/use-shortcuts'
import { useApp } from '../store/app-store'
import { usePlayer } from '../store/player-store'
import { Modal } from '../components/Modal'

type PanelKind = 'grid' | 'history' | 'bookmarks' | 'downloads' | null

const EMPTY_STATE: BrowserState = { tabs: [], activeId: null, closedCount: 0, bookmarked: false }
const ZERO_RECT = { x: 0, y: 0, width: 0, height: 0 }
/** 收起态胶囊占位高度（含底部留白）：原生视图让出这段，胶囊才可见可点 */
const CAPSULE_INSET = 62
/** 底部 mini 播放条占位（网页视图是原生层，会盖住 DOM，必须让出这段） */
const MINI_INSET = 76
/** 窗口高度低于该值自动收起工具栏 */
const SHORT_HEIGHT = 430

interface ShortcutDraft {
  id?: string
  title: string
  url: string
}

export function BrowserPage({ active }: { active: boolean }): JSX.Element {
  const navigate = useApp((state) => state.navigate)
  const ready = useApp((state) => state.ready)
  const toast = useApp((state) => state.toast)
  const engine = useApp((state) => state.settings['browser.searchEngine'])
  const customTemplate = useApp((state) => state.settings['browser.customSearchTemplate'])
  const showTabStrip = useApp((state) => state.settings['browser.showTabStrip'])
  const miniSession = usePlayer((state) => state.session !== null && state.mode === 'mini')

  const [state, setState] = useState<BrowserState>(EMPTY_STATE)
  const [editing, setEditing] = useState(false)
  const [addressDraft, setAddressDraft] = useState('')
  const [maskShot, setMaskShot] = useState<string | null>(null)
  const [panel, setPanel] = useState<PanelKind>(null)
  const [findOpen, setFindOpen] = useState(false)
  const [findText, setFindText] = useState('')
  const [findState, setFindState] = useState<BrowserFindState>({
    matches: 0,
    activeMatch: 0,
    text: ''
  })
  const [collapsed, setCollapsed] = useState(false)
  const [shortcuts, setShortcuts] = useState<BrowserShortcut[]>([])
  const [bookmarks, setBookmarks] = useState<BrowserBookmark[]>([])
  const [history, setHistory] = useState<BrowserHistoryItem[]>([])
  const [downloads, setDownloads] = useState<BrowserDownload[]>([])
  const [query, setQuery] = useState('')
  const [caps, setCaps] = useState<Record<string, BrowserCapture | null>>({})
  const [shotPending, setShotPending] = useState(false)
  const [shortcutDraft, setShortcutDraft] = useState<ShortcutDraft | null>(null)
  const [bookmarkDraft, setBookmarkDraft] = useState<BrowserBookmark | null>(null)
  const [startQuery, setStartQuery] = useState('')
  /** 标签条本地的即时顺序（拖动时先动 UI，松手才提交主进程） */
  const [stripOrder, setStripOrder] = useState<string[]>([])
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null)

  const pageRef = useRef<HTMLDivElement | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const startInputRef = useRef<HTMLInputElement | null>(null)
  const editingRef = useRef(false)
  const activeRef = useRef(active)
  const dragTabRef = useRef<string | null>(null)
  const dragShortcutRef = useRef<string | null>(null)
  const gridRef = useRef<HTMLDivElement | null>(null)
  const stripRef = useRef<HTMLDivElement | null>(null)
  const stripOrderRef = useRef<string[]>([])
  const suppressTabClickRef = useRef(false)
  const tabOffsetsRef = useRef<Map<string, number>>(new Map())
  const tabFlipReadyRef = useRef(false)
  const tabPointRef = useRef(0)
  const tabDragRef = useRef<{
    id: string
    pointerId: number
    startX: number
    grabOffset: number
    active: boolean
    el: HTMLDivElement
  } | null>(null)

  const activeTab = useMemo(
    () => state.tabs.find((tab) => tab.id === state.activeId) ?? null,
    [state]
  )
  const tabRef = useRef<BrowserTab | null>(null)
  tabRef.current = activeTab
  activeRef.current = active
  editingRef.current = editing
  stripOrderRef.current = stripOrder

  const hasPage = Boolean(activeTab && activeTab.url !== '' && !activeTab.suspended)
  /** 原生视图底部让出高度：mini 播放条 / 收起态胶囊需要露在页面之上 */
  const bottomInset = hasPage
    ? Math.max(collapsed ? CAPSULE_INSET : 0, miniSession ? MINI_INSET : 0)
    : 0
  const insetRef = useRef(bottomInset)
  insetRef.current = bottomInset

  // ============ 状态订阅 ============

  useEffect(() => {
    let alive = true
    void api.browser.getState().then((outcome) => {
      if (!alive) return
      if (outcome.ok) setState(outcome.data)
      else toast(outcome.error.message, 'error')
    })
    const offState = api.on('evt:browser-state', (next) => setState(next))
    const offFind = api.on('evt:browser-find', (next) => setFindState(next))
    const offDownloads = api.on('evt:browser-downloads', (next) => setDownloads(next))
    return () => {
      alive = false
      offState()
      offFind()
      offDownloads()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 起始页保持展开
  useEffect(() => {
    if (!hasPage) setCollapsed(false)
  }, [hasPage])

  // 标签顺序同步：保留本地拖动结果，新增追加、关闭移除
  useEffect(() => {
    const ids = state.tabs.map((tab) => tab.id)
    setStripOrder((prev) => {
      const kept = prev.filter((id) => ids.includes(id))
      const added = ids.filter((id) => !kept.includes(id))
      const next = [...kept, ...added]
      if (next.length === prev.length && next.every((id, index) => id === prev[index])) {
        return prev
      }
      return next
    })
  }, [state.tabs])

  const orderedTabs = useMemo(() => {
    if (stripOrder.length !== state.tabs.length) return state.tabs
    const byId = new Map(state.tabs.map((tab) => [tab.id, tab]))
    return stripOrder.map((id) => byId.get(id)).filter((tab): tab is BrowserTab => Boolean(tab))
  }, [stripOrder, state.tabs])

  // FLIP：顺序变化时让其余标签从旧位置平滑滑到新位置（拖动中的标签由指针接管）
  useLayoutEffect(() => {
    const strip = stripRef.current
    if (!strip) {
      // 标签栏隐藏/收起后位置基准失效，重新出现时重录一次，避免误触发滑入动画
      tabFlipReadyRef.current = false
      return
    }
    const elements = [...strip.querySelectorAll<HTMLElement>('.btab')]
    const record = (): void => {
      tabOffsetsRef.current = new Map(
        elements.map((element) => [element.dataset.tabId ?? '', element.offsetLeft])
      )
    }
    if (!tabFlipReadyRef.current) {
      tabFlipReadyRef.current = true
      record()
      return
    }
    const drag = tabDragRef.current
    for (const element of elements) {
      if (drag?.active && element.dataset.tabId === drag.id) continue
      const before = tabOffsetsRef.current.get(element.dataset.tabId ?? '')
      if (before === undefined) continue
      const delta = before - element.offsetLeft
      if (delta === 0) continue
      element.style.transition = 'none'
      element.style.transform = `translateX(${delta}px)`
      void element.offsetWidth
      element.style.transition = 'transform 160ms cubic-bezier(0.2, 0.7, 0.3, 1)'
      element.style.transform = ''
    }
    if (drag?.active) positionDraggedTab(drag.el, tabPointRef.current)
    record()
  }, [stripOrder, collapsed, showTabStrip])

  // 窄窗/矮窗自动收起
  useEffect(() => {
    const node = pageRef.current
    if (!node) return
    const observer = new ResizeObserver(() => {
      const height = node.getBoundingClientRect().height
      if (height > 0 && height < SHORT_HEIGHT && tabRef.current?.url) setCollapsed(true)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  // ============ 布局上报 ============

  useEffect(() => {
    if (!active) {
      void api.browser.setLayout(ZERO_RECT, false, false)
      return
    }
    const node = viewportRef.current
    if (!node) return
    let frame = 0
    const flush = (): void => {
      const target = viewportRef.current
      if (!target) return
      const rect = target.getBoundingClientRect()
      const inset = insetRef.current
      void api.browser.setLayout(
        {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: Math.max(0, rect.height - inset)
        },
        true,
        editingRef.current || panel !== null
      )
    }
    const schedule = (): void => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        flush()
      })
    }
    const observer = new ResizeObserver(schedule)
    observer.observe(node)
    window.addEventListener('resize', schedule)
    schedule()
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', schedule)
      if (frame) cancelAnimationFrame(frame)
    }
  }, [active, panel])

  // 收起/展开 / 沉浸占位变化时重算矩形
  useEffect(() => {
    if (!active) return
    const node = viewportRef.current
    if (!node) return
    const rect = node.getBoundingClientRect()
    const inset = bottomInset
    void api.browser.setLayout(
      { x: rect.x, y: rect.y, width: rect.width, height: Math.max(0, rect.height - inset) },
      true,
      editing || panel !== null
    )
  }, [active, bottomInset, editing, panel])

  // 地址栏编辑态在切标签 / 地址变化时复位
  useEffect(() => {
    if (editingRef.current) exitEdit()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.activeId, activeTab?.url])

  // ============ 数据装载（DB 就绪后） ============

  const loadShortcuts = useCallback(async (): Promise<void> => {
    const outcome = await api.browser.shortcuts()
    if (outcome.ok) setShortcuts(outcome.data)
    else if (ready) toast(outcome.error.message, 'error')
  }, [ready, toast])

  useEffect(() => {
    if (!active || !ready) return
    void loadShortcuts()
  }, [active, ready, loadShortcuts])

  const loadBookmarks = useCallback(async (): Promise<void> => {
    const outcome = await api.browser.bookmarks()
    if (outcome.ok) setBookmarks(outcome.data)
    else toast(outcome.error.message, 'error')
  }, [toast])

  const loadHistory = useCallback(async (): Promise<void> => {
    const outcome = await api.browser.history(undefined, 500)
    if (outcome.ok) setHistory(outcome.data)
    else toast(outcome.error.message, 'error')
  }, [toast])

  const loadDownloads = useCallback(async (): Promise<void> => {
    const outcome = await api.browser.downloads()
    if (outcome.ok) setDownloads(outcome.data)
  }, [])

  // ============ 通用动作 ============

  const expandToolbar = useCallback((): void => {
    setCollapsed(false)
  }, [])

  const resolveAndNavigate = useCallback(
    (raw: string): void => {
      const text = raw.trim()
      if (!text) return
      const resolved = resolveAddressInput(text, engine, customTemplate)
      void api.browser.navigate(resolved.url).then((outcome) => {
        if (!outcome.ok) toast(outcome.error.message, 'error')
      })
    },
    [customTemplate, engine, toast]
  )

  function exitEdit(submit?: string): void {
    if (!editingRef.current) return
    editingRef.current = false
    setEditing(false)
    setMaskShot(null)
    void api.browser.endAddressEdit()
    if (submit !== undefined) resolveAndNavigate(submit)
  }

  const enterEdit = useCallback(async (): Promise<void> => {
    if (editingRef.current) return
    setAddressDraft(tabRef.current?.url ?? '')
    const outcome = await api.browser.beginAddressEdit()
    setMaskShot(outcome.ok ? (outcome.data?.dataUrl ?? null) : null)
    editingRef.current = true
    setEditing(true)
    window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
  }, [])

  const openPanel = useCallback(
    async (kind: Exclude<PanelKind, null>): Promise<void> => {
      if (editingRef.current) exitEdit()
      if (kind === 'bookmarks') void loadBookmarks()
      if (kind === 'history') void loadHistory()
      if (kind === 'downloads') void loadDownloads()
      setQuery('')
      setPanel(kind)
      if (kind === 'grid') {
        const ids = state.tabs
          .filter((tab) => !tab.incognito && tab.url !== '')
          .slice(0, 12)
          .map((tab) => tab.id)
        setShotPending(ids.length > 0)
        if (ids.length > 0) {
          const outcome = await api.browser.capture(ids)
          if (outcome.ok) setCaps((prev) => ({ ...prev, ...outcome.data }))
        }
        setShotPending(false)
        window.setTimeout(() => scrollActiveCard(), 0)
        window.setTimeout(() => scrollActiveCard(), 80)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state.tabs, loadBookmarks, loadHistory, loadDownloads]
  )

  function scrollActiveCard(): void {
    const container = gridRef.current
    if (!container) return
    const current = container.querySelector<HTMLElement>('.bcard.on')
    current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  const closePanel = useCallback((): void => {
    setPanel(null)
    setQuery('')
  }, [])

  const openFind = useCallback((): void => {
    setFindOpen(true)
    window.setTimeout(() => {
      document.getElementById('browser-find-input')?.focus()
    }, 0)
  }, [])

  const closeFind = useCallback((): void => {
    setFindOpen(false)
    setFindText('')
    void api.browser.stopFind()
  }, [])

  // ============ 主进程命令 / 快捷键 ============

  useEffect(() => {
    return api.on('evt:browser-command', ({ command }) => {
      if (!activeRef.current) return
      switch (command) {
        case 'focus-address':
          void enterEdit()
          break
        case 'find':
          openFind()
          break
        case 'show-grid':
          void openPanel('grid')
          break
        case 'show-history':
          void openPanel('history')
          break
        case 'show-bookmarks':
          void openPanel('bookmarks')
          break
        case 'downloads':
          void openPanel('downloads')
          break
        case 'settings':
          navigate('settings')
          break
        default:
          break
      }
    })
  }, [enterEdit, navigate, openFind, openPanel])

  // 主进程转发的侧键后退 / Ctrl+W
  useEffect(() => {
    return api.on('evt:command', ({ command }) => {
      if (!activeRef.current) return
      if (command === 'browse-back') {
        void api.browser.back()
        return
      }
      if (command === 'close-tab' && state.activeId) {
        void api.browser.closeTab(state.activeId)
      }
    })
  }, [state.activeId])

  useShortcutContext(
    'browser',
    (def) => {
      switch (def.id) {
        case 'browser.newTab':
          void api.browser.newTab({})
          return true
        case 'browser.closeTab':
          if (state.activeId) void api.browser.closeTab(state.activeId)
          return true
        case 'browser.reopenTab':
          void api.browser.reopenTab()
          return true
        case 'browser.nextTab':
          cycle(1)
          return true
        case 'browser.prevTab':
          cycle(-1)
          return true
        case 'browser.focusAddress':
          void enterEdit()
          return true
        case 'browser.back':
          void api.browser.back()
          return true
        case 'browser.forward':
          void api.browser.forward()
          return true
        case 'browser.find':
          openFind()
          return true
        case 'browser.refresh':
          void api.browser.reload()
          return true
        case 'browser.zoomIn':
          void api.browser.zoom('in')
          return true
        case 'browser.zoomOut':
          void api.browser.zoom('out')
          return true
        case 'browser.zoomReset':
          void api.browser.zoom('reset')
          return true
        default:
          return false
      }
    },
    active
  )

  function cycle(direction: 1 | -1): void {
    if (state.tabs.length === 0) return
    const index = state.tabs.findIndex((tab) => tab.id === state.activeId)
    const next = (index + direction + state.tabs.length) % state.tabs.length
    const target = state.tabs[next]
    if (target) void api.browser.activateTab(target.id)
  }

  // Esc 关闭面板 / 查找条
  useEffect(() => {
    if (!active) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      if (editingRef.current) return
      if (findOpen) {
        event.preventDefault()
        closeFind()
        return
      }
      if (panel) {
        event.preventDefault()
        closePanel()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, closeFind, closePanel, findOpen, panel])

  // ============ 交互动作 ============

  const newTab = (): void => {
    void api.browser.newTab({})
  }

  const newIncognito = (): void => {
    void api.browser.newTab({ incognito: true })
  }

  const removeTab = (id: string, event?: React.MouseEvent): void => {
    event?.stopPropagation()
    void api.browser.closeTab(id)
  }

  /** 拖动中的标签贴合指针：偏移量按「指针内容坐标 - 抓取偏移 - 当前布局位置」计算 */
  function positionDraggedTab(el: HTMLDivElement, clientX: number): void {
    const strip = stripRef.current
    const drag = tabDragRef.current
    if (!strip || !drag) return
    const rect = strip.getBoundingClientRect()
    const contentX = clientX - rect.left + strip.scrollLeft
    el.style.transition = 'none'
    el.style.transform = `translateX(${contentX - drag.grabOffset - el.offsetLeft}px) scale(1.02)`
  }

  function startTabDrag(event: React.PointerEvent<HTMLDivElement>, id: string): void {
    if (event.button !== 0) return
    if ((event.target as HTMLElement).closest('.btab-close')) return
    const strip = stripRef.current
    if (!strip) return
    const el = event.currentTarget
    const rect = strip.getBoundingClientRect()
    tabDragRef.current = {
      id,
      pointerId: event.pointerId,
      startX: event.clientX,
      grabOffset: event.clientX - rect.left + strip.scrollLeft - el.offsetLeft,
      active: false,
      el
    }
    tabPointRef.current = event.clientX
    try {
      el.setPointerCapture(event.pointerId)
    } catch {
      // 指针捕获不可用时仍可拖动，只是移出元素会丢事件
    }
  }

  function moveTabDrag(event: React.PointerEvent<HTMLDivElement>): void {
    const drag = tabDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (!drag.active) {
      if (Math.abs(event.clientX - drag.startX) < 4) return
      drag.active = true
      setDraggingTabId(drag.id)
    }
    tabPointRef.current = event.clientX
    positionDraggedTab(drag.el, event.clientX)
    const strip = stripRef.current
    if (!strip) return
    const rect = strip.getBoundingClientRect()
    // 贴近左右边缘时自动滚动，方便把标签拖到看不见的位置
    const edge = 32
    if (event.clientX < rect.left + edge) strip.scrollLeft -= 14
    else if (event.clientX > rect.right - edge) strip.scrollLeft += 14
    // 以被拖标签的视觉中心判定落位，避免抓住标题左侧时过早就换位
    const center =
      event.clientX - rect.left + strip.scrollLeft - drag.grabOffset + drag.el.offsetWidth / 2
    let target = 0
    for (const node of strip.querySelectorAll<HTMLElement>('.btab')) {
      if (node.dataset.tabId === drag.id) continue
      if (node.offsetLeft + node.offsetWidth / 2 < center) target += 1
    }
    const current = stripOrderRef.current
    if (current.indexOf(drag.id) === target) return
    const next = current.filter((id) => id !== drag.id)
    next.splice(Math.min(target, next.length), 0, drag.id)
    stripOrderRef.current = next
    setStripOrder(next)
  }

  function endTabDrag(event: React.PointerEvent<HTMLDivElement>): void {
    const drag = tabDragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    tabDragRef.current = null
    try {
      drag.el.releasePointerCapture(event.pointerId)
    } catch {
      // 已释放
    }
    if (!drag.active) return
    suppressTabClickRef.current = true
    window.setTimeout(() => {
      suppressTabClickRef.current = false
    }, 300)
    setDraggingTabId(null)
    drag.el.style.transition = 'transform 160ms cubic-bezier(0.2, 0.7, 0.3, 1)'
    drag.el.style.transform = ''
    void api.browser.reorderTabs(stripOrderRef.current)
  }

  const dropTab = (targetId: string, event: React.DragEvent): void => {
    event.preventDefault()
    const dragId = dragTabRef.current
    dragTabRef.current = null
    if (!dragId || dragId === targetId) return
    const ids = state.tabs.map((tab) => tab.id)
    const from = ids.indexOf(dragId)
    const to = ids.indexOf(targetId)
    if (from < 0 || to < 0) return
    ids.splice(from, 1)
    ids.splice(to, 0, dragId)
    void api.browser.reorderTabs(ids)
  }

  const clearHistoryAll = async (): Promise<void> => {
    const outcome = await api.browser.clearHistory()
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    setHistory([])
    toast('历史记录已清空')
  }

  const deleteHistoryItem = async (id: number): Promise<void> => {
    const outcome = await api.browser.deleteHistory([id])
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    setHistory((list) => list.filter((item) => item.id !== id))
  }

  const toggleBookmark = async (): Promise<void> => {
    if (!activeTab || activeTab.url === '') {
      toast('起始页不可收藏')
      return
    }
    if (state.bookmarked) {
      const list = await api.browser.bookmarks(activeTab.url)
      const hit = list.ok ? list.data.find((item) => item.url === activeTab.url) : undefined
      if (hit) {
        const outcome = await api.browser.removeBookmark(hit.id)
        if (!outcome.ok) toast(outcome.error.message, 'error')
      }
      return
    }
    const outcome = await api.browser.addBookmark()
    if (!outcome.ok) toast(outcome.error.message, 'error')
  }

  const saveShortcut = async (): Promise<void> => {
    if (!shortcutDraft) return
    const title = shortcutDraft.title.trim()
    const raw = shortcutDraft.url.trim()
    if (!title || !raw) {
      toast('名称与地址不能为空', 'error')
      return
    }
    const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw.replace(/^\/+/, '')}`
    if (!/^https?:\/\/[^\s]+$/i.test(url)) {
      toast('快捷入口需要 http/https 地址', 'error')
      return
    }
    const outcome = await api.browser.saveShortcut({
      ...(shortcutDraft.id ? { id: shortcutDraft.id } : {}),
      title,
      url
    })
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    setShortcuts(outcome.data)
    setShortcutDraft(null)
  }

  const removeShortcut = async (id: string): Promise<void> => {
    const outcome = await api.browser.removeShortcut(id)
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    setShortcuts(outcome.data)
  }

  const dropShortcut = (targetId: string, event: React.DragEvent): void => {
    event.preventDefault()
    const dragId = dragShortcutRef.current
    dragShortcutRef.current = null
    if (!dragId || dragId === targetId) return
    const ids = shortcuts.map((item) => item.id)
    const from = ids.indexOf(dragId)
    const to = ids.indexOf(targetId)
    if (from < 0 || to < 0) return
    ids.splice(from, 1)
    ids.splice(to, 0, dragId)
    void api.browser.reorderShortcuts(ids).then((outcome) => {
      if (outcome.ok) setShortcuts(outcome.data)
    })
  }

  const saveBookmark = async (): Promise<void> => {
    if (!bookmarkDraft) return
    const outcome = await api.browser.updateBookmark(
      bookmarkDraft.id,
      bookmarkDraft.title.trim() || bookmarkDraft.url,
      bookmarkDraft.url.trim()
    )
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    setBookmarkDraft(null)
    void loadBookmarks()
  }

  const removeBookmark = async (id: string): Promise<void> => {
    const outcome = await api.browser.removeBookmark(id)
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    setBookmarks((list) => list.filter((item) => item.id !== id))
  }

  const downloadAction = async (
    id: string,
    action: 'cancel' | 'open' | 'reveal' | 'remove'
  ): Promise<void> => {
    const outcome = await api.browser.downloadAction(id, action)
    if (outcome.ok) setDownloads(outcome.data)
  }

  const openMenu = (event: React.MouseEvent<HTMLButtonElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect()
    void api.browser.showMenu(rect.left, rect.bottom + 6)
  }

  const submitStart = (): void => {
    const text = startQuery.trim()
    if (!text) return
    setStartQuery('')
    resolveAndNavigate(text)
  }

  // ============ 渲染 ============

  const parts = urlParts(activeTab?.url ?? '')
  const addressPlaceholder = hasPage ? '' : '搜索或输入网址'
  const displayHost = hasPage ? parts.host : ''
  const displayPath = hasPage ? parts.path : ''
  const progress = activeTab?.loading ? Math.max(0.05, activeTab.progress) : 0
  const filteredHistory = query
    ? history.filter((item) =>
        `${item.title} ${item.url}`.toLowerCase().includes(query.trim().toLowerCase())
      )
    : history
  const filteredBookmarks = query
    ? bookmarks.filter((item) =>
        `${item.title} ${item.url}`.toLowerCase().includes(query.trim().toLowerCase())
      )
    : bookmarks
  const showPageSurface = !hasPage && !panel

  return (
    <div
      className={['browser-page', collapsed ? 'collapsed' : '', active ? '' : 'inactive']
        .filter(Boolean)
        .join(' ')}
      ref={pageRef}
    >
      {!collapsed && showTabStrip ? (
        <div className="btabstrip" ref={stripRef}>
          {orderedTabs.map((tab) => (
            <div
              key={tab.id}
              data-tab-id={tab.id}
              className={[
                'btab',
                tab.id === state.activeId ? 'on' : '',
                tab.incognito ? 'incognito' : '',
                tab.id === draggingTabId ? 'dragging' : ''
              ]
                .filter(Boolean)
                .join(' ')}
              onPointerDown={(event) => startTabDrag(event, tab.id)}
              onPointerMove={moveTabDrag}
              onPointerUp={endTabDrag}
              onPointerCancel={endTabDrag}
              onDragStart={(event) => event.preventDefault()}
              onClick={() => {
                if (suppressTabClickRef.current) return
                void api.browser.activateTab(tab.id)
              }}
              onAuxClick={(event) => {
                if (event.button === 1) removeTab(tab.id)
              }}
              title={tab.title}
            >
              <TabIcon tab={tab} />
              <span className="btab-title">{tab.title || '新标签页'}</span>
              <button
                type="button"
                className="btab-close"
                aria-label="关闭标签"
                onClick={(event) => removeTab(tab.id, event)}
              >
                <Icon name="x" size={11} />
              </button>
            </div>
          ))}
          <button type="button" className="btab-new" aria-label="新建标签" onClick={newTab}>
            <Icon name="plus" size={14} />
          </button>
        </div>
      ) : null}

      {!collapsed ? (
        <div className={editing ? 'btoolbar editing' : 'btoolbar'}>
          <button
            type="button"
            className="bbtn"
            aria-label="后退"
            disabled={!activeTab?.canGoBack}
            onClick={() => void api.browser.back()}
          >
            <Icon name="arrow-left" size={16} />
          </button>
          <button
            type="button"
            className="bbtn"
            aria-label="前进"
            disabled={!activeTab?.canGoForward}
            onClick={() => void api.browser.forward()}
          >
            <Icon name="arrow-right" size={16} />
          </button>
          <button
            type="button"
            className="bbtn"
            aria-label={activeTab?.loading ? '停止' : '刷新'}
            disabled={!hasPage}
            onClick={() => {
              if (activeTab?.loading) void api.browser.stop()
              else void api.browser.reload()
            }}
          >
            <Icon name={activeTab?.loading ? 'x' : 'refresh'} size={16} />
          </button>

          <div className="baddr-slot">
            <div
              className="baddr"
              onMouseDown={(event) => {
                if (editing) return
                // 整条胶囊都是进入编辑的点击热区
                event.preventDefault()
                void enterEdit()
              }}
            >
              <span className="baddr-ico">
                <Icon name={hasPage ? (parts.secure ? 'lock' : 'globe') : 'search'} size={13} />
              </span>
              {editing ? (
                <input
                  ref={inputRef}
                  className="baddr-input"
                  value={addressDraft}
                  spellCheck={false}
                  onChange={(event) => setAddressDraft(event.target.value)}
                  onBlur={(event) => {
                    const next = event.relatedTarget
                    if (next instanceof Node && next.closest('.btoolbar')) return
                    exitEdit()
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      const value = addressDraft
                      exitEdit(value)
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      exitEdit()
                    }
                  }}
                />
              ) : hasPage ? (
                <span className="baddr-text">
                  <b>{displayHost}</b>
                  <span className="baddr-path">{displayPath}</span>
                </span>
              ) : (
                <span className="baddr-text placeholder">{addressPlaceholder}</span>
              )}
            </div>
          </div>

          {editing ? (
            <button
              type="button"
              className="bcancel"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => exitEdit()}
            >
              取消
            </button>
          ) : (
            <div className="btools">
              <button
                type="button"
                className={state.bookmarked ? 'bbtn on' : 'bbtn'}
                aria-label={state.bookmarked ? '取消收藏' : '收藏'}
                disabled={!hasPage}
                onClick={() => void toggleBookmark()}
              >
                <Icon name="star" size={16} />
              </button>
              <button
                type="button"
                className="bcount"
                aria-label="标签页总览"
                onClick={() => void openPanel('grid')}
              >
                {state.tabs.length}
              </button>
              <button type="button" className="bbtn" aria-label="菜单" onClick={openMenu}>
                <Icon name="more" size={16} />
              </button>
            </div>
          )}
          {progress > 0 && progress < 1 ? (
            <i className="bprogress" style={{ width: `${Math.round(progress * 100)}%` }} />
          ) : null}
        </div>
      ) : null}

      {findOpen ? (
        <div className="bfind">
          <Icon name="search" size={13} />
          <input
            id="browser-find-input"
            value={findText}
            placeholder="页内查找"
            spellCheck={false}
            onChange={(event) => {
              const text = event.target.value
              setFindText(text)
              void api.browser.find(text)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                void api.browser.find(findText, !event.shiftKey, true)
              } else if (event.key === 'Escape') {
                event.preventDefault()
                closeFind()
              }
            }}
          />
          <span className="bfind-count">
            {findState.matches > 0 ? `${findState.activeMatch}/${findState.matches}` : '0/0'}
          </span>
          <button
            type="button"
            className="bbtn"
            aria-label="上一个"
            onClick={() => void api.browser.find(findText, false, true)}
          >
            <Icon name="chevron-down" size={13} />
          </button>
          <button type="button" className="bbtn" aria-label="关闭查找" onClick={closeFind}>
            <Icon name="x" size={13} />
          </button>
        </div>
      ) : null}

      <div className="bview" ref={viewportRef}>
        {showPageSurface ? (
          <div className="bstart">
            <div className="bstart-logo">
              <Icon name="logo" size={26} />
              <span>MyHub</span>
            </div>
            <div className="bbigsearch">
              <Icon name="search" size={16} />
              <input
                ref={startInputRef}
                value={startQuery}
                placeholder={`用 ${engineLabel(engine)} 搜索，或输入网址`}
                spellCheck={false}
                onChange={(event) => setStartQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    submitStart()
                  }
                }}
              />
            </div>
            <div className="bshortcuts">
              {shortcuts.map((item) => (
                <div
                  key={item.id}
                  className="bshort"
                  draggable
                  onDragStart={(event) => {
                    dragShortcutRef.current = item.id
                    event.dataTransfer.effectAllowed = 'move'
                  }}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={(event) => dropShortcut(item.id, event)}
                  onDragEnd={() => {
                    dragShortcutRef.current = null
                  }}
                  onClick={() => resolveAndNavigate(item.url)}
                  title={item.url}
                >
                  <span className="bshort-ic" style={hueStyle(item.url)}>
                    {siteMonogram(item.title, item.url)}
                  </span>
                  <span className="bshort-lb">{item.title}</span>
                  <button
                    type="button"
                    className="bshort-del"
                    aria-label="删除快捷入口"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={(event) => {
                      event.stopPropagation()
                      void removeShortcut(item.id)
                    }}
                  >
                    <Icon name="x" size={9} />
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="bshort add"
                onClick={() => setShortcutDraft({ title: '', url: '' })}
              >
                <span className="bshort-ic">
                  <Icon name="plus" size={18} />
                </span>
                <span className="bshort-lb">添加</span>
              </button>
            </div>
          </div>
        ) : null}

        {panel === 'grid' ? (
          <div className="bpanel bgrid" ref={gridRef}>
            <div className="bpanel-head">
              <span className="bpanel-title">标签页（{state.tabs.length}）</span>
              <span className="grow" />
              <button type="button" className="tbtn txt" onClick={newIncognito}>
                <Icon name="unlock" size={14} />
                无痕
              </button>
              <button type="button" className="tbtn" aria-label="新建标签" onClick={newTab}>
                <Icon name="plus" size={15} />
              </button>
              <button type="button" className="tbtn" aria-label="关闭" onClick={closePanel}>
                <Icon name="x" size={15} />
              </button>
            </div>
            <div className="bgrid-body">
              {state.tabs.map((tab) => {
                const shot = tab.incognito ? null : caps[tab.id]
                return (
                  <div
                    key={tab.id}
                    className={tab.id === state.activeId ? 'bcard on' : 'bcard'}
                    onClick={() => {
                      void api.browser.activateTab(tab.id)
                      closePanel()
                    }}
                    draggable
                    onDragStart={(event) => {
                      dragTabRef.current = tab.id
                      event.dataTransfer.effectAllowed = 'move'
                    }}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={(event) => dropTab(tab.id, event)}
                    onDragEnd={() => {
                      dragTabRef.current = null
                    }}
                  >
                    <div className="bcard-shot">
                      {tab.incognito ? (
                        <span className="bcard-incognito">
                          <Icon name="unlock" size={20} />
                          无痕
                        </span>
                      ) : shot ? (
                        <img src={shot.dataUrl} alt="" draggable={false} />
                      ) : (
                        <span className="bcard-ph" style={hueStyle(tab.url)}>
                          {shotPending ? <i className="bcard-skeleton" /> : null}
                          <b>{siteMonogram(tab.title, tab.url)}</b>
                        </span>
                      )}
                      {tab.id === state.activeId ? <span className="bcard-badge">当前</span> : null}
                    </div>
                    <div className="bcard-bar">
                      <TabIcon tab={tab} />
                      <span className="bcard-title">{tab.title || '新标签页'}</span>
                    </div>
                    {tab.id === state.activeId ? null : (
                      <button
                        type="button"
                        className="bcard-close"
                        aria-label="关闭标签"
                        onClick={(event) => {
                          event.stopPropagation()
                          void api.browser.closeTab(tab.id)
                        }}
                      >
                        <Icon name="x" size={10} />
                      </button>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        ) : null}

        {panel === 'history' ? (
          <div className="bpanel">
            <div className="bpanel-head">
              <button type="button" className="tbtn" aria-label="返回" onClick={closePanel}>
                <Icon name="arrow-left" size={15} />
              </button>
              <span className="bpanel-title">历史记录</span>
              <span className="grow" />
              <button
                type="button"
                className="tbtn"
                aria-label="清空历史"
                title="清空历史记录"
                onClick={() => void clearHistoryAll()}
              >
                <Icon name="trash" size={15} />
              </button>
            </div>
            <div className="bpanel-search">
              <Icon name="search" size={13} />
              <input
                value={query}
                placeholder="搜索历史记录"
                spellCheck={false}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <div className="bpanel-scroll">
              {filteredHistory.length === 0 ? (
                <div className="bempty">暂无历史记录</div>
              ) : (
                groupByDay(filteredHistory).map((group) => (
                  <div key={group.label}>
                    <div className="bday">{group.label}</div>
                    {group.items.map((item) => (
                      <div
                        key={item.id}
                        className="brow"
                        onClick={() => {
                          closePanel()
                          void api.browser.navigate(item.url)
                        }}
                      >
                        <span className="brow-fav" style={hueStyle(item.url)}>
                          <SiteIcon favicon={item.favicon} title={item.title} url={item.url} />
                        </span>
                        <span className="brow-main">
                          <span className="brow-title">{item.title}</span>
                          <span className="brow-url">{item.url}</span>
                        </span>
                        <span className="brow-time">{timeLabel(item.visitedAt)}</span>
                        <button
                          type="button"
                          className="brow-del"
                          aria-label="删除记录"
                          onClick={(event) => {
                            event.stopPropagation()
                            void deleteHistoryItem(item.id)
                          }}
                        >
                          <Icon name="x" size={11} />
                        </button>
                      </div>
                    ))}
                  </div>
                ))
              )}
            </div>
          </div>
        ) : null}

        {panel === 'bookmarks' ? (
          <div className="bpanel">
            <div className="bpanel-head">
              <button type="button" className="tbtn" aria-label="返回" onClick={closePanel}>
                <Icon name="arrow-left" size={15} />
              </button>
              <span className="bpanel-title">书签</span>
              <span className="grow" />
              <button
                type="button"
                className="tbtn"
                aria-label="收藏当前页"
                disabled={!hasPage}
                onClick={() => void toggleBookmark()}
              >
                <Icon name="star" size={15} />
              </button>
            </div>
            <div className="bpanel-search">
              <Icon name="search" size={13} />
              <input
                value={query}
                placeholder="搜索书签"
                spellCheck={false}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
            <div className="bpanel-scroll">
              {filteredBookmarks.length === 0 ? (
                <div className="bempty">还没有书签</div>
              ) : (
                filteredBookmarks.map((item) => (
                  <div
                    key={item.id}
                    className="brow"
                    onClick={() => {
                      closePanel()
                      void api.browser.navigate(item.url)
                    }}
                  >
                    <span className="brow-fav" style={hueStyle(item.url)}>
                      <SiteIcon favicon={item.favicon} title={item.title} url={item.url} />
                    </span>
                    <span className="brow-main">
                      <span className="brow-title">{item.title}</span>
                      <span className="brow-url">{item.url}</span>
                    </span>
                    <button
                      type="button"
                      className="brow-del"
                      aria-label="编辑书签"
                      onClick={(event) => {
                        event.stopPropagation()
                        setBookmarkDraft(item)
                      }}
                    >
                      <Icon name="edit" size={12} />
                    </button>
                    <button
                      type="button"
                      className="brow-del"
                      aria-label="删除书签"
                      onClick={(event) => {
                        event.stopPropagation()
                        void removeBookmark(item.id)
                      }}
                    >
                      <Icon name="x" size={11} />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        ) : null}

        {panel === 'downloads' ? (
          <div className="bpanel">
            <div className="bpanel-head">
              <button type="button" className="tbtn" aria-label="返回" onClick={closePanel}>
                <Icon name="arrow-left" size={15} />
              </button>
              <span className="bpanel-title">下载</span>
            </div>
            <div className="bpanel-scroll">
              {downloads.length === 0 ? (
                <div className="bempty">没有下载任务</div>
              ) : (
                downloads.map((task) => {
                  const ratio = task.total > 0 ? Math.min(1, task.received / task.total) : 0
                  return (
                    <div className="brow bdl" key={task.id}>
                      <span className="brow-fav">
                        <Icon name="download" size={14} />
                      </span>
                      <span className="brow-main">
                        <span className="brow-title">{task.filename}</span>
                        <span className="brow-url">
                          {task.state === 'progressing'
                            ? `${formatBytes(task.received)} / ${task.total > 0 ? formatBytes(task.total) : '未知'}`
                            : task.state === 'completed'
                              ? `已完成 · ${formatBytes(task.received)}`
                              : task.state === 'cancelled'
                                ? '已取消'
                                : '下载中断'}
                        </span>
                        {task.state === 'progressing' ? (
                          <span className="bdl-bar">
                            <i style={{ width: `${Math.round(ratio * 100)}%` }} />
                          </span>
                        ) : null}
                      </span>
                      <span className="bdl-actions">
                        {task.state === 'progressing' ? (
                          <button
                            type="button"
                            className="tbtn"
                            aria-label="取消下载"
                            onClick={() => void downloadAction(task.id, 'cancel')}
                          >
                            <Icon name="x" size={13} />
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="tbtn"
                              aria-label="打开文件"
                              onClick={() => void downloadAction(task.id, 'open')}
                            >
                              <Icon name="external" size={13} />
                            </button>
                            <button
                              type="button"
                              className="tbtn"
                              aria-label="在文件夹中显示"
                              onClick={() => void downloadAction(task.id, 'reveal')}
                            >
                              <Icon name="folder" size={13} />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="tbtn"
                          aria-label="移出列表"
                          onClick={() => void downloadAction(task.id, 'remove')}
                        >
                          <Icon name="trash" size={13} />
                        </button>
                      </span>
                    </div>
                  )
                })
              )}
            </div>
          </div>
        ) : null}

        {!panel && activeTab?.error ? (
          <div className="berror">
            <span className="berror-big">
              <Icon name={activeTab.error.certificate ? 'shield' : 'wifi'} size={40} />
            </span>
            <span className="berror-title">
              {activeTab.error.certificate ? '连接不安全' : '无法访问此网站'}
            </span>
            <span className="berror-desc">
              {activeTab.error.certificate
                ? '证书校验失败，未加载页面。请确认站点可信后再访问。'
                : `${activeTab.error.description}（${activeTab.error.code}）`}
            </span>
            <span className="berror-url">{activeTab.error.url}</span>
            <div className="berror-actions">
              <button
                type="button"
                className="btn pri sm"
                onClick={() => {
                  void api.browser.reload(undefined, true)
                }}
              >
                重试
              </button>
              <button
                type="button"
                className="btn gh sm"
                onClick={() => void api.browser.openExternal(activeTab.error?.url)}
              >
                用系统浏览器打开
              </button>
            </div>
          </div>
        ) : null}

        {editing ? (
          <div
            className="bedit-mask"
            onMouseDown={(event) => {
              event.preventDefault()
              exitEdit()
            }}
          >
            {maskShot ? <img src={maskShot} alt="" draggable={false} /> : null}
          </div>
        ) : null}
      </div>

      {collapsed ? (
        <button type="button" className="bcapsule" onClick={expandToolbar} aria-label="展开工具栏">
          <Icon name={hasPage && parts.secure ? 'lock' : 'globe'} size={12} />
          <b>{hasPage ? displayHost : '新标签页'}</b>
          <Icon name="chevron-down" size={12} className="bcapsule-chevron" />
        </button>
      ) : null}

      {shortcutDraft ? (
        <Modal
          title={shortcutDraft.id ? '编辑快捷入口' : '添加快捷入口'}
          onClose={() => setShortcutDraft(null)}
          footer={
            <>
              <button type="button" className="btn gh" onClick={() => setShortcutDraft(null)}>
                取消
              </button>
              <button type="button" className="btn pri" onClick={() => void saveShortcut()}>
                保存
              </button>
            </>
          }
        >
          <div className="bmodal-form">
            <label>
              名称
              <input
                className="picker-input"
                value={shortcutDraft.title}
                autoFocus
                onChange={(event) =>
                  setShortcutDraft({ ...shortcutDraft, title: event.target.value })
                }
              />
            </label>
            <label>
              地址
              <input
                className="picker-input"
                value={shortcutDraft.url}
                placeholder="https://"
                onChange={(event) =>
                  setShortcutDraft({ ...shortcutDraft, url: event.target.value })
                }
              />
            </label>
            <div className="faint">快捷入口支持拖拽排序；默认入口仅在首次启动时预置一次。</div>
          </div>
        </Modal>
      ) : null}

      {bookmarkDraft ? (
        <Modal
          title="编辑书签"
          onClose={() => setBookmarkDraft(null)}
          footer={
            <>
              <button type="button" className="btn gh" onClick={() => setBookmarkDraft(null)}>
                取消
              </button>
              <button type="button" className="btn pri" onClick={() => void saveBookmark()}>
                保存
              </button>
            </>
          }
        >
          <div className="bmodal-form">
            <label>
              标题
              <input
                className="picker-input"
                value={bookmarkDraft.title}
                autoFocus
                onChange={(event) =>
                  setBookmarkDraft({ ...bookmarkDraft, title: event.target.value })
                }
              />
            </label>
            <label>
              地址
              <input
                className="picker-input"
                value={bookmarkDraft.url}
                onChange={(event) =>
                  setBookmarkDraft({ ...bookmarkDraft, url: event.target.value })
                }
              />
            </label>
          </div>
        </Modal>
      ) : null}
    </div>
  )
}

// ============ 小组件与纯函数 ============

function TabIcon({ tab }: { tab: BrowserTab }): JSX.Element {
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [tab.favicon])
  if (tab.incognito) return <Icon name="unlock" size={12} />
  if (tab.favicon && !broken) {
    return (
      <img
        className="btab-fav"
        src={tab.favicon}
        alt=""
        draggable={false}
        onError={() => setBroken(true)}
      />
    )
  }
  return <Icon name={tab.url === '' ? 'plus' : 'globe'} size={12} />
}

/** 历史 / 书签图标：加载失败（缓存被清理等）时回退到站点字标，不显示破图 */
function SiteIcon({
  favicon,
  title,
  url
}: {
  favicon: string | null
  title: string
  url: string
}): JSX.Element {
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [favicon])
  if (favicon && !broken) {
    return <img src={favicon} alt="" onError={() => setBroken(true)} />
  }
  return <>{siteMonogram(title, url)}</>
}

function engineLabel(engine: BrowserSearchEngine): string {
  if (engine === 'google') return 'Google'
  if (engine === 'baidu') return '百度'
  if (engine === 'custom') return '自定义引擎'
  return 'Bing'
}

function hueStyle(url: string): React.CSSProperties {
  const hue = siteHue(url || 'myhub')
  return {
    background: `hsl(${hue} 62% 94%)`,
    color: `hsl(${hue} 58% 38%)`
  }
}

function timeLabel(ts: number): string {
  const date = new Date(ts)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function dayKey(ts: number): number {
  const date = new Date(ts)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

function dayLabel(ts: number): string {
  const date = new Date(ts)
  const today = dayKey(Date.now())
  const diff = Math.round((today - dayKey(ts)) / 86_400_000)
  const md = `${date.getMonth() + 1} 月 ${date.getDate()} 日`
  if (diff === 0) return `今天 · ${md}`
  if (diff === 1) return `昨天 · ${md}`
  if (diff < 7) return md
  return `${date.getFullYear()} 年 ${md}`
}

function groupByDay(
  items: BrowserHistoryItem[]
): Array<{ label: string; items: BrowserHistoryItem[] }> {
  const groups: Array<{ label: string; items: BrowserHistoryItem[] }> = []
  for (const item of items) {
    const label = dayLabel(item.visitedAt)
    const last = groups[groups.length - 1]
    if (last && last.label === label) last.items.push(item)
    else groups.push({ label, items: [item] })
  }
  return groups
}
