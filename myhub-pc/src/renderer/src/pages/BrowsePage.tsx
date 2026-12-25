import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type MouseEvent
} from 'react'
import { createPortal } from 'react-dom'
import type {
  ConnectionView,
  DirListing,
  FileEntry,
  ProgressSnapshot,
  SortPreference,
  StatResult
} from '@shared/types'
import { extOf } from '@shared/constants'
import { filterEntries, sortEntries } from '@shared/sort'
import { formatBytes, formatDate, formatDateTime, formatPercent } from '@shared/format'
import { api, errorText } from '../lib/api'
import { confirmDialog } from '../lib/confirm'
import { Icon, type IconName } from '../lib/icons'
import { baseName, parentPath } from '../lib/paths'
import { useShortcutContext } from '../lib/use-shortcuts'
import { useApp } from '../store/app-store'
import { handleRemovedMedia, usePlayer } from '../store/player-store'
import { ConnectionPanel, type ConnectionPanelHandle } from '../components/ConnectionPanel'
import { ContextMenu, type MenuEntry, type MenuItem } from '../components/ContextMenu'
import { Modal } from '../components/Modal'
import { Cover } from '../components/Cover'
import { PlayingBars, playingKeyOf, usePlayingKey } from '../components/PlayingBars'
import { ProgressRing, progressFillStyle, useProgressStyle } from '../components/ProgressIndicator'
import { PromptDialog } from '../components/PromptDialog'
import { TargetPicker } from '../components/TargetPicker'

const TYPE_ICON: Record<FileEntry['mediaType'], IconName> = {
  video: 'film',
  audio: 'music',
  novel: 'book-open',
  comic: 'comic',
  image: 'image',
  text: 'file-text',
  html: 'globe',
  other: 'file-text'
}

/** 页内拖拽移动/复制（与系统文件拖入上传区分） */
const INTERNAL_DRAG_MIME = 'application/x-myhub-paths'

/** 每个目录的滚动位置记忆条数上限（超出后淘汰最早记录） */
const DIR_MEMORY_LIMIT = 200

interface DirMemory {
  scrollTop: number
  /** 从该目录点击进入下级目录时的条目路径，返回时用于保证其仍在视口内 */
  entryPath: string | null
}

interface PendingRestore {
  connId: string
  dir: string
  scrollTop: number
  entryPath: string | null
}

function dirMemoryKey(connId: string, dir: string): string {
  return `${connId}\u0000${dir}`
}

interface DirError {
  message: string
  detail: string
  retryable: boolean
}

interface LocateAttempt {
  connId: string
  path: string
  attempt: number
}

interface MarqueeRect {
  x1: number
  y1: number
  x2: number
  y2: number
}

function isHtmlEntry(entry: FileEntry): boolean {
  if (entry.isDir) return false
  if (entry.mediaType === 'html') return true
  const ext = extOf(entry.name)
  return ext === 'html' || ext === 'htm'
}

function entryIcon(entry: FileEntry): IconName {
  if (entry.isDir) return 'folder'
  if (isHtmlEntry(entry)) return TYPE_ICON.html
  return TYPE_ICON[entry.mediaType] ?? 'file-text'
}

/** 类型名直接用扩展名（`ext` 已由主进程归一为小写、不含点），无扩展名回落「文件」 */
function fileTypeLabel(entry: FileEntry): string {
  if (entry.isDir) return '文件夹'
  return entry.ext || '文件'
}

/** 副标题统一为「类型 · 体积 · 修改日期」，列表 / 网格共用（不含时分秒） */
function entryCaption(entry: FileEntry): string {
  if (entry.isDir) return '文件夹'
  return `${fileTypeLabel(entry)} · ${formatBytes(entry.size)} · ${formatDate(entry.modTime)}`
}

function gridStyle(lines: number): CSSProperties {
  return { '--name-lines': lines } as CSSProperties
}

function joinPath(dir: string, name: string): string {
  return dir === '/' ? `/${name}` : `${dir}/${name}`
}

export function BrowsePage(): JSX.Element {
  const connections = useApp((state) => state.connections)
  const favorites = useApp((state) => state.favorites)
  const locateTarget = useApp((state) => state.locate)
  const viewMode = useApp((state) => state.settings['browse.viewMode'])
  const fileNameLines = useApp((state) => state.settings['browse.fileNameLines'])
  const openOnSingleClick = useApp((state) => state.settings['browse.openOnSingleClick'])
  const progressStyle = useProgressStyle()
  const resetToken = useApp((state) => state.resetToken)
  const pageActive = useApp((state) => state.page === 'browse')
  const setSetting = useApp((state) => state.setSetting)
  const openViewer = useApp((state) => state.openViewer)
  const beginOpening = useApp((state) => state.beginOpening)
  const finishOpening = useApp((state) => state.finishOpening)
  const clearLocate = useApp((state) => state.clearLocate)
  const toast = useApp((state) => state.toast)
  const playingKey = usePlayingKey()

  const panelRef = useRef<ConnectionPanelHandle>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const sequence = useRef(0)
  const dragDepth = useRef(0)
  const navGuard = useRef(0)
  const openGuard = useRef(0)
  const dirMemory = useRef(new Map<string, DirMemory>())
  const pendingRestore = useRef<PendingRestore | null>(null)

  const [connId, setConnId] = useState<string | null>(null)
  const [dir, setDir] = useState('/')
  const [listing, setListing] = useState<DirListing | null>(null)
  const [loading, setLoading] = useState(false)
  const [dirError, setDirError] = useState<DirError | null>(null)
  const [sort, setSort] = useState<SortPreference>({ key: 'name', ascending: true })
  const [progress, setProgress] = useState<Record<string, { percent: number; finished: boolean }>>(
    {}
  )
  const [query, setQuery] = useState('')
  const [selection, setSelection] = useState<Set<string>>(new Set())
  const [anchor, setAnchor] = useState<string | null>(null)
  const [multiMode, setMultiMode] = useState(false)
  const [searchCollapsed, setSearchCollapsed] = useState(false)
  const [sortMenu, setSortMenu] = useState<{ x: number; y: number } | null>(null)
  const [entryMenu, setEntryMenu] = useState<{ x: number; y: number; entry: FileEntry } | null>(
    null
  )
  const [blankMenu, setBlankMenu] = useState<{ x: number; y: number } | null>(null)
  const [properties, setProperties] = useState<StatResult | null>(null)
  const [propertyError, setPropertyError] = useState('')
  const [renaming, setRenaming] = useState<FileEntry | null>(null)
  const [creating, setCreating] = useState(false)
  const [picker, setPicker] = useState<{ mode: 'move' | 'copy'; sources: string[] } | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [dragTarget, setDragTarget] = useState<string | null>(null)
  const [pulsePath, setPulsePath] = useState<string | null>(null)
  const [pendingLocate, setPendingLocate] = useState<LocateAttempt | null>(null)
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null)

  const marqueeStart = useRef<{ x: number; y: number; base: Set<string> } | null>(null)
  const listingRef = useRef<DirListing | null>(null)

  const commitListing = useCallback((next: DirListing | null) => {
    listingRef.current = next
    setListing(next)
  }, [])

  /** 记录当前目录的滚动位置（仅在列表确实渲染着该目录时记录，避免加载态覆盖为 0） */
  const rememberDir = useCallback(
    (targetConn: string, targetDir: string, entryPath: string | null) => {
      const current = listingRef.current
      if (!current || current.connId !== targetConn || current.dir !== targetDir) return
      const key = dirMemoryKey(targetConn, targetDir)
      const memory = dirMemory.current
      const prev = memory.get(key)
      memory.delete(key)
      memory.set(key, {
        scrollTop: scrollRef.current?.scrollTop ?? 0,
        entryPath: entryPath ?? prev?.entryPath ?? null
      })
      while (memory.size > DIR_MEMORY_LIMIT) {
        const oldest = memory.keys().next().value
        if (oldest === undefined) break
        memory.delete(oldest)
      }
    },
    []
  )

  const connection = useMemo(
    () => connections.find((item) => item.id === connId) ?? null,
    [connections, connId]
  )

  const load = useCallback(
    async (targetConn: string, targetDir: string, refresh: boolean) => {
      const seq = ++sequence.current
      setLoading(true)
      setDirError(null)
      try {
        const outcome = await api.files.list(targetConn, targetDir, refresh)
        if (seq !== sequence.current) return
        if (!outcome.ok) {
          const cached = listingRef.current
          if (refresh && cached && cached.connId === targetConn && cached.dir === targetDir) {
            // 刷新失败保留旧缓存，避免列表被清空
            toast(`刷新失败，已保留当前列表：${outcome.error.message}`, 'error')
            return
          }
          commitListing(null)
          setDirError({
            message: outcome.error.message,
            detail: `错误码：${outcome.error.code}${
              outcome.error.status ? ` · HTTP ${outcome.error.status}` : ''
            }`,
            retryable: outcome.error.retryable ?? false
          })
          return
        }
        commitListing(outcome.data)
        if (outcome.data.error) {
          toast(`刷新失败，已保留缓存：${outcome.data.error.message}`, 'error')
        }
        const [sortOutcome, progressOutcome] = await Promise.all([
          api.files.sortPreference(targetConn, targetDir),
          api.files.progress(targetConn, targetDir)
        ])
        if (seq !== sequence.current) return
        if (sortOutcome.ok) setSort(sortOutcome.data)
        if (progressOutcome.ok) setProgress(progressOutcome.data)
      } catch (error) {
        if (seq === sequence.current) {
          const cached = listingRef.current
          if (refresh && cached && cached.connId === targetConn && cached.dir === targetDir) {
            toast(`刷新失败，已保留当前列表：${errorText(error)}`, 'error')
          } else {
            setDirError({ message: errorText(error), detail: '', retryable: true })
          }
        }
      } finally {
        if (seq === sequence.current) setLoading(false)
      }
    },
    [toast, commitListing]
  )

  useEffect(() => {
    if (!connId) return
    void load(connId, dir, false)
  }, [connId, dir, load])

  // 返回上一级后恢复目录的滚动位置（等目标目录列表渲染完成再应用，避免被加载占位夹回顶部）
  useLayoutEffect(() => {
    const pending = pendingRestore.current
    if (!pending) return
    if (connId !== pending.connId || dir !== pending.dir) return
    if (loading || !listing || listing.connId !== connId || listing.dir !== dir) return
    pendingRestore.current = null
    const element = scrollRef.current
    if (!element) return
    element.scrollTop = pending.scrollTop
    if (pending.entryPath) {
      element
        .querySelector<HTMLElement>(`[data-path="${CSS.escape(pending.entryPath)}"]`)
        ?.scrollIntoView({ block: 'nearest' })
    }
    setSearchCollapsed(element.scrollTop > 56)
  }, [connId, dir, loading, listing])

  useEffect(() => {
    const unsubscribe = api.on('evt:dir-updated', (update) => {
      if (update.connId === connId && update.dir === dir) {
        commitListing(update)
        setDirError(null)
        setLoading(false)
      }
    })
    return unsubscribe
  }, [connId, dir, commitListing])

  // 播放进度上报 / 阅读记录增删改后刷新当前目录的进度指示（与「正在阅读」页同源）
  useEffect(() => {
    if (!connId) return
    let timer: number | null = null
    const refreshProgress = (): void => {
      timer = null
      const current = listingRef.current
      if (!current || current.connId !== connId || current.dir !== dir) return
      void api.files.progress(connId, dir).then((outcome) => {
        const latest = listingRef.current
        if (outcome.ok && latest?.connId === connId && latest.dir === dir) {
          setProgress(outcome.data)
        }
      })
    }
    const unsubscribe = api.on('evt:progress-changed', (change) => {
      if (change.connId && change.connId !== connId) return
      if (timer === null) timer = window.setTimeout(refreshProgress, 260)
    })
    return () => {
      unsubscribe()
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [connId, dir])

  // 重复点击导航项 → 回到起始页（连接源列表）
  useEffect(() => {
    if (resetToken === 0) return
    pendingRestore.current = null
    setConnId(null)
    setDir('/')
    commitListing(null)
    setDirError(null)
    setQuery('')
    setSelection(new Set())
    setAnchor(null)
    setMultiMode(false)
    setPendingLocate(null)
    setPulsePath(null)
  }, [resetToken, commitListing])

  useEffect(() => {
    if (query) {
      setSearchCollapsed(false)
      return
    }
    const element = scrollRef.current
    if (!element) return
    const onScroll = (): void => {
      const focused = document.activeElement === searchRef.current
      if (focused) return
      if (element.scrollTop > 56) setSearchCollapsed(true)
      else if (element.scrollTop < 24) setSearchCollapsed(false)
    }
    element.addEventListener('scroll', onScroll, { passive: true })
    return () => element.removeEventListener('scroll', onScroll)
  }, [query, connId])

  const entries = useMemo(() => listing?.entries ?? [], [listing])
  const visibleEntries = useMemo(() => {
    const filtered = filterEntries(entries, query)
    return sortEntries(filtered, { ...sort, dirsFirst: true })
  }, [entries, query, sort])

  const selectedEntries = useMemo(
    () => entries.filter((entry) => selection.has(entry.path)),
    [entries, selection]
  )

  const favoritePaths = useMemo(
    () =>
      new Set(
        favorites.filter((item) => item.connectionID === connId).map((item) => item.filePath)
      ),
    [favorites, connId]
  )

  const clearSelection = (): void => {
    setSelection(new Set())
    setAnchor(null)
  }

  const exitMulti = (): void => {
    setMultiMode(false)
    clearSelection()
  }

  const enterMulti = (): void => {
    setMultiMode(true)
  }

  const selectAllVisible = (): void => {
    setMultiMode(true)
    setSelection(new Set(visibleEntries.map((entry) => entry.path)))
  }

  const openConnection = (target: ConnectionView): void => {
    pendingRestore.current = null
    setConnId(target.id)
    setDir('/')
    commitListing(null)
    setDirError(null)
    setQuery('')
    setSearchCollapsed(false)
    clearSelection()
    setMultiMode(false)
    setPendingLocate(null)
    setPulsePath(null)
  }

  const goBack = useCallback((): void => {
    if (!connId) return
    setPendingLocate(null)
    setPulsePath(null)
    setSearchCollapsed(false)
    if (dir !== '/') {
      const parent = parentPath(dir)
      rememberDir(connId, dir, null)
      const saved = dirMemory.current.get(dirMemoryKey(connId, parent))
      pendingRestore.current = saved
        ? { connId, dir: parent, scrollTop: saved.scrollTop, entryPath: saved.entryPath }
        : null
      navGuard.current = Date.now()
      commitListing(null)
      setLoading(true)
      setDir(parent)
      setSelection(new Set())
      setAnchor(null)
      setQuery('')
    } else {
      pendingRestore.current = null
      setConnId(null)
      commitListing(null)
      setDirError(null)
      setSelection(new Set())
      setQuery('')
    }
    setMultiMode(false)
  }, [connId, dir, commitListing, rememberDir])

  /** 目录里排在最前的「..」卡片：返回上一级（300ms 内重复点击只跳一级） */
  const goUp = useCallback((): void => {
    if (!connId || dir === '/') return
    if (Date.now() - navGuard.current < 300) return
    goBack()
  }, [connId, dir, goBack])

  const showParent = Boolean(connId) && dir !== '/'

  /** 图片预览列表：当前目录下可见的图片，保持排序顺序 */
  const imagesOf = useCallback(
    (entry: FileEntry): { list: string[]; index: number } => {
      const list = visibleEntries
        .filter((item) => !item.isDir && item.mediaType === 'image')
        .map((item) => item.path)
      const index = list.indexOf(entry.path)
      return { list: index >= 0 ? list : [entry.path], index: index >= 0 ? index : 0 }
    },
    [visibleEntries]
  )

  const activate = useCallback(
    (entry: FileEntry): void => {
      if (!connId) return
      if (entry.isDir) {
        // 先切到下一级（路径栏立即更新），再显示加载提示，避免点击后毫无反应
        rememberDir(connId, dir, entry.path)
        pendingRestore.current = null
        navGuard.current = Date.now()
        commitListing(null)
        setLoading(true)
        setDir(entry.path)
        setSelection(new Set())
        setAnchor(null)
        setQuery('')
        setMultiMode(false)
        setPendingLocate(null)
        setPulsePath(null)
        setSearchCollapsed(false)
        if (scrollRef.current) scrollRef.current.scrollTop = 0
        return
      }
      if (entry.mediaType === 'comic') {
        // 弱网解析可能数秒，重复点击只保留第一次，避免叠加打开
        if (Date.now() - openGuard.current < 500) return
        openGuard.current = Date.now()
        openViewer({ kind: 'comic', connId, path: entry.path })
        return
      }
      if (entry.mediaType === 'novel') {
        openViewer({ kind: 'novel', connId, path: entry.path })
        return
      }
      if (entry.mediaType === 'text') {
        openViewer({ kind: 'text', connId, path: entry.path })
        return
      }
      if (isHtmlEntry(entry)) {
        openViewer({ kind: 'html', connId, path: entry.path })
        return
      }
      if (entry.mediaType === 'image') {
        const images = imagesOf(entry)
        openViewer({
          kind: 'image',
          connId,
          path: entry.path,
          list: images.list,
          index: images.index
        })
        return
      }
      if (entry.mediaType === 'video' || entry.mediaType === 'audio') {
        beginOpening({ connId, path: entry.path, name: entry.name, kind: 'media' })
        void usePlayer.getState().open(connId, entry.path).finally(finishOpening)
        return
      }
      toast(`「${entry.name}」暂不支持打开；可右键「以纯文本查看」`)
    },
    [
      connId,
      dir,
      imagesOf,
      openViewer,
      beginOpening,
      finishOpening,
      toast,
      commitListing,
      rememberDir
    ]
  )

  const applySort = (next: SortPreference): void => {
    setSort(next)
    if (connId) void api.files.rememberSort(connId, dir, next)
  }

  const selectRange = (path: string): void => {
    if (!anchor) {
      setSelection(new Set([path]))
      setAnchor(path)
      return
    }
    const from = visibleEntries.findIndex((entry) => entry.path === anchor)
    const to = visibleEntries.findIndex((entry) => entry.path === path)
    if (from < 0 || to < 0) {
      setSelection(new Set([path]))
      setAnchor(path)
      return
    }
    const [start, end] = from <= to ? [from, to] : [to, from]
    setSelection(new Set(visibleEntries.slice(start, end + 1).map((entry) => entry.path)))
  }

  const toggleSelected = (path: string): void => {
    setSelection((current) => {
      const next = new Set(current)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const onEntryClick = (entry: FileEntry, event: MouseEvent): void => {
    // 刚进入目录的短暂窗口内忽略点击：避免习惯性双击的第二次落点误开新目录里的条目
    if (!multiMode && Date.now() - navGuard.current < 300) return
    if (event.ctrlKey || event.metaKey) {
      setMultiMode(true)
      toggleSelected(entry.path)
      setAnchor(entry.path)
      return
    }
    if (event.shiftKey) {
      setMultiMode(true)
      selectRange(entry.path)
      return
    }
    if (multiMode) {
      toggleSelected(entry.path)
      setAnchor(entry.path)
      return
    }
    setSelection(new Set([entry.path]))
    setAnchor(entry.path)
    // 单击即打开 / 进入目录（关闭「单击打开」后由双击触发）
    if (openOnSingleClick) activate(entry)
  }

  /** 双击打开：仅在「单击打开」关闭且非多选态时生效 */
  const onEntryDoubleClick = (entry: FileEntry): void => {
    if (openOnSingleClick || multiMode) return
    if (Date.now() - navGuard.current < 300) return
    activate(entry)
  }

  const openProperties = async (entry: FileEntry): Promise<void> => {
    if (!connId) return
    setPropertyError('')
    const outcome = await api.files.stat(connId, entry.path)
    if (!outcome.ok) {
      setPropertyError(`${outcome.error.message}（${outcome.error.code}）`)
      setProperties(null)
      toast(outcome.error.message, 'error')
      return
    }
    setProperties(outcome.data)
  }

  const copyPath = (path: string): void => {
    void navigator.clipboard.writeText(path).then(
      () => toast('已复制路径'),
      () => toast('复制失败：剪贴板不可用', 'error')
    )
  }

  const toggleFavorites = async (targets: FileEntry[]): Promise<void> => {
    if (!connId || targets.length === 0) return
    const current = targets.map(
      (entry) =>
        favorites.find((item) => item.connectionID === connId && item.filePath === entry.path) ??
        null
    )
    const allFavorited = current.every(Boolean)
    try {
      if (allFavorited) {
        for (const item of current) {
          if (!item) continue
          const outcome = await api.favorites.remove(item.id)
          if (!outcome.ok) throw new Error(`${outcome.error.message}（${outcome.error.code}）`)
        }
        toast(targets.length > 1 ? `已取消收藏 ${targets.length} 项` : '已取消收藏')
        return
      }
      let changed = 0
      for (const [index, entry] of targets.entries()) {
        if (current[index]) continue
        const outcome = await api.favorites.toggle(
          connId,
          entry.path,
          entry.mediaType,
          entry.size,
          entry.isDir,
          entry.modTime
        )
        if (!outcome.ok) throw new Error(`${outcome.error.message}（${outcome.error.code}）`)
        changed += 1
      }
      if (changed > 0) toast(targets.length > 1 ? `已收藏 ${changed} 项` : '已收藏')
    } catch (error) {
      toast(errorText(error), 'error')
    }
  }

  const replaceEntries = (updater: (items: FileEntry[]) => FileEntry[]): void => {
    setListing((current) => {
      const next = current ? { ...current, entries: updater(current.entries) } : current
      listingRef.current = next
      return next
    })
  }

  const undoDelete = async (
    targetConn: string,
    targetDir: string,
    ids: string[]
  ): Promise<void> => {
    const outcome = await api.files.restoreTrash(targetConn, ids)
    if (!outcome.ok) {
      toast(`撤销失败：${outcome.error.message}（${outcome.error.code}）`, 'error')
      return
    }
    if (outcome.data.failed.length > 0) {
      toast(
        `已还原 ${outcome.data.restored} 项，${outcome.data.failed.length} 项失败：${outcome.data.failed[0].message}`,
        'error'
      )
    } else {
      toast(`已撤销，还原 ${outcome.data.restored} 项`)
    }
    void load(targetConn, targetDir, true)
  }

  const removeEntries = async (targets: FileEntry[], permanent = false): Promise<void> => {
    if (!connId || targets.length === 0) return
    const targetConn = connId
    const targetDir = dir
    const paths = targets.map((entry) => entry.path)
    const outcome = await api.files.remove(targetConn, paths, permanent)
    if (!outcome.ok) {
      toast(`删除失败：${outcome.error.message}（${outcome.error.code}）`, 'error')
      return
    }
    const { trashed, failed } = outcome.data
    if (trashed.length > 0) {
      handleRemovedMedia(
        targetConn,
        trashed.map((item) => item.originalPath)
      )
      const removed = new Set(trashed.map((item) => item.originalPath))
      replaceEntries((items) => items.filter((entry) => !removed.has(entry.path)))
      clearSelection()
      setMultiMode(false)
    }
    if (!permanent && failed.length > 0) {
      // 按失败分类分流：只有回收站能力缺失才引导彻底删除；占用/网络类只提示稍后重试
      const failedPaths = new Set(failed.map((item) => item.path))
      const onlyFailed = targets.filter((entry) => failedPaths.has(entry.path))
      const kindByPath = new Map(failed.map((item) => [item.path, item.kind]))
      const reveal = (entry: FileEntry): string => {
        const item = failed.find((f) => f.path === entry.path)
        const code = item?.code ? `（${item.code}）` : ''
        return `${item?.message ?? ''}${code}`
      }
      const unavailable = onlyFailed.filter(
        (entry) => kindByPath.get(entry.path) === 'trash-unavailable'
      )
      const retryable = onlyFailed.filter((entry) => kindByPath.get(entry.path) === 'busy')
      const fatal = onlyFailed.filter((entry) => kindByPath.get(entry.path) === 'permanent')
      if (unavailable.length > 0) {
        const confirmed = await confirmDialog({
          title: '彻底删除',
          message: `回收站不可用：${reveal(unavailable[0])}\n是否只对失败的 ${unavailable.length} 项降级为彻底删除？此操作不可恢复。`,
          confirmText: '彻底删除',
          danger: true
        })
        if (confirmed) await removeEntries(unavailable, true)
        else if (trashed.length === 0 && retryable.length === 0 && fatal.length === 0)
          toast('已取消删除')
        else toast(`删除失败 ${unavailable.length} 项：${reveal(unavailable[0])}`, 'error')
      }
      if (retryable.length > 0) {
        // 占用/瞬时类失败：稍后重试仍可移入回收站，不提供彻底删除
        toast(
          `${retryable.length} 项删除失败：${reveal(retryable[0])}；文件可能仍被占用或网络不稳，稍后重试仍会移入回收站`,
          'error',
          { label: '重试', run: () => void removeEntries(retryable) }
        )
      }
      if (fatal.length > 0) {
        toast(`删除失败 ${fatal.length} 项：${reveal(fatal[0])}`, 'error')
      }
    } else if (failed.length > 0) {
      // 彻底删除失败：占用/网络类同样只提示重试
      const retryablePaths = new Set(
        failed.filter((item) => item.kind === 'busy').map((item) => item.path)
      )
      const retryTargets = targets.filter((entry) => retryablePaths.has(entry.path))
      const code = failed[0].code ? `（${failed[0].code}）` : ''
      if (retryTargets.length > 0) {
        toast(
          `${retryTargets.length} 项删除失败：${failed[0].message}${code}；文件可能仍被占用，请稍后重试`,
          'error',
          { label: '重试', run: () => void removeEntries(retryTargets, true) }
        )
        const otherFailed = failed.length - retryTargets.length
        if (otherFailed > 0) toast(`另有 ${otherFailed} 项删除失败：${failed[0].message}${code}`, 'error')
      } else {
        toast(`删除失败 ${failed.length} 项：${failed[0].message}${code}`, 'error')
      }
    }
    if (!permanent && trashed.length > 0) {
      const ids = trashed.map((item) => item.id).filter(Boolean)
      toast(
        `已移入回收站 ${trashed.length} 项`,
        'info',
        ids.length > 0
          ? { label: '撤销', run: () => void undoDelete(targetConn, targetDir, ids) }
          : undefined
      )
    } else if (permanent && trashed.length > 0) {
      toast(`已彻底删除 ${trashed.length} 项`)
    }
  }

  const undoRemoveReadingProgress = async (snapshot: ProgressSnapshot[]): Promise<void> => {
    const outcome = await api.progress.restore(snapshot)
    if (!outcome.ok) {
      toast(`撤销失败：${outcome.error.message}`, 'error')
      return
    }
    const current = listingRef.current
    if (current) {
      const progressOutcome = await api.files.progress(current.connId, current.dir)
      if (progressOutcome.ok) setProgress(progressOutcome.data)
    }
    toast(
      outcome.data.restored > 0
        ? `已恢复 ${outcome.data.restored} 条阅读记录`
        : '这些阅读记录已存在'
    )
  }

  const removeReadingProgress = async (targets: FileEntry[]): Promise<void> => {
    if (!connId || targets.length === 0) return
    const outcome = await api.progress.remove(
      targets.map((entry) => ({ connId, path: entry.path }))
    )
    if (!outcome.ok) {
      toast(`删除阅读进度失败：${outcome.error.message}`, 'error')
      return
    }
    const cleared = new Set(targets.map((entry) => entry.path))
    setProgress((current) => {
      const next = { ...current }
      for (const path of cleared) delete next[path]
      return next
    })
    const snapshot = outcome.data.snapshot
    toast(
      outcome.data.removed > 0
        ? `已删除 ${outcome.data.removed} 条阅读记录`
        : '这些文件没有阅读进度',
      'info',
      snapshot.length > 0
        ? { label: '撤销', run: () => void undoRemoveReadingProgress(snapshot) }
        : undefined
    )
  }

  /** 下载（PC-606）：完整文件进下载队列，落下载目录，可断点续传 */
  const download = async (paths: string[]): Promise<void> => {
    if (!connId || paths.length === 0) return
    const outcome = await api.downloads.add(connId, paths)
    if (!outcome.ok) {
      toast(`下载失败：${outcome.error.message}（${outcome.error.code}）`, 'error')
      return
    }
    const { added, skipped } = outcome.data
    if (added === 0) {
      toast(skipped > 0 ? '所选内容已在下载队列中' : '没有可下载的文件', 'error')
      return
    }
    useApp.getState().setDownloadsOpen(true)
    toast(`已加入下载队列 ${added} 项${skipped > 0 ? `，跳过 ${skipped} 项` : ''}`, 'info', {
      label: '查看队列',
      run: () => useApp.getState().setDownloadsOpen(true)
    })
  }

  const upload = async (): Promise<void> => {
    if (!connId) return
    const outcome = await api.files.pickUpload(connId, dir)
    if (!outcome.ok) {
      toast(`上传失败：${outcome.error.message}（${outcome.error.code}）`, 'error')
      return
    }
    if (outcome.data) toast(`已上传 ${outcome.data.count} 个文件`)
  }

  const handleDrop = async (event: DragEvent<HTMLDivElement>): Promise<void> => {
    event.preventDefault()
    dragDepth.current = 0
    setDragOver(false)
    if (!connId) return
    // 页内拖拽由文件夹/行自身处理，落到空白处不做上传
    if (event.dataTransfer.types.includes(INTERNAL_DRAG_MIME)) return
    const paths: string[] = []
    for (const file of Array.from(event.dataTransfer.files)) {
      try {
        const absolute = api.app.pathForFile(file)
        if (absolute) paths.push(absolute)
      } catch {
        // 非本地文件（如浏览器拖拽的虚拟文件）跳过
      }
    }
    if (paths.length === 0) {
      toast('未识别到本地文件，无法上传', 'error')
      return
    }
    const outcome = await api.files.upload(connId, dir, paths)
    if (!outcome.ok) {
      toast(`上传失败：${outcome.error.message}（${outcome.error.code}）`, 'error')
      return
    }
    toast(`已上传 ${outcome.data.count} 个文件`)
  }

  const beginDrag = (event: DragEvent<HTMLDivElement>, entry: FileEntry): void => {
    if (multiMode) {
      event.preventDefault()
      return
    }
    const paths = selection.has(entry.path) ? Array.from(selection) : [entry.path]
    event.dataTransfer.setData(INTERNAL_DRAG_MIME, JSON.stringify(paths))
    event.dataTransfer.effectAllowed = 'copyMove'
  }

  const overFolder = (event: DragEvent<HTMLDivElement>, entry: FileEntry): void => {
    if (!entry.isDir || !event.dataTransfer.types.includes(INTERNAL_DRAG_MIME)) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = event.ctrlKey || event.metaKey ? 'copy' : 'move'
    if (dragTarget !== entry.path) setDragTarget(entry.path)
  }

  const dropOnFolder = async (
    event: DragEvent<HTMLDivElement>,
    entry: FileEntry
  ): Promise<void> => {
    if (!entry.isDir || !event.dataTransfer.types.includes(INTERNAL_DRAG_MIME)) return
    event.preventDefault()
    event.stopPropagation()
    setDragTarget(null)
    if (!connId) return

    let sources: string[]
    try {
      const parsed = JSON.parse(event.dataTransfer.getData(INTERNAL_DRAG_MIME)) as unknown
      sources = Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : []
    } catch {
      return
    }
    const targets = sources.filter(
      (path) =>
        path !== entry.path && parentPath(path) !== entry.path && !entry.path.startsWith(`${path}/`)
    )
    if (targets.length === 0) return

    const copy = event.ctrlKey || event.metaKey
    const outcome = copy
      ? await api.files.copy(connId, targets, connId, entry.path)
      : await api.files.move(connId, targets, connId, entry.path)
    if (!outcome.ok) {
      toast(
        `${copy ? '复制' : '移动'}失败：${outcome.error.message}（${outcome.error.code}）`,
        'error'
      )
      return
    }
    if (copy) {
      toast(`已复制 ${outcome.data.count} 项到「${entry.name}」`)
    } else {
      const moved = new Set(targets)
      handleRemovedMedia(connId, targets)
      replaceEntries((items) => items.filter((item) => !moved.has(item.path)))
      clearSelection()
      toast(`已移动 ${outcome.data.count} 项到「${entry.name}」`)
    }
  }

  const submitRename = async (value: string): Promise<string | null> => {
    if (!connId || !renaming) return null
    const outcome = await api.files.rename(connId, renaming.path, value)
    if (!outcome.ok) return `${outcome.error.message}（${outcome.error.code}）`
    const from = renaming.path
    const nextPath = joinPath(parentPath(from), value)
    replaceEntries((items) =>
      items.map((entry) =>
        entry.path === from ? { ...entry, name: value, path: nextPath } : entry
      )
    )
    setSelection(new Set([nextPath]))
    setAnchor(nextPath)
    setPulsePath(nextPath)
    toast(`已重命名为「${value}」`)
    return null
  }

  const submitCreate = async (value: string): Promise<string | null> => {
    if (!connId) return null
    const outcome = await api.files.mkdir(connId, dir, value)
    if (!outcome.ok) return `${outcome.error.message}（${outcome.error.code}）`
    const nextPath = joinPath(dir, value)
    setSelection(new Set([nextPath]))
    setAnchor(nextPath)
    setPulsePath(nextPath)
    toast(`已新建文件夹「${value}」`)
    return null
  }

  const targetsFor = (entry: FileEntry): FileEntry[] => {
    if (selection.has(entry.path) && selection.size > 1) {
      return entries.filter((item) => selection.has(item.path))
    }
    return [entry]
  }

  const blankMenuEntries = (): MenuEntry[] => [
    { label: '新建文件夹', icon: 'plus', onClick: () => setCreating(true) },
    { label: '上传文件', icon: 'upload', onClick: () => void upload() },
    { separator: true },
    {
      label: '全选',
      icon: 'check-square',
      shortcut: 'Ctrl+A',
      disabled: visibleEntries.length === 0,
      onClick: selectAllVisible
    },
    {
      label: multiMode ? '退出多选' : '多选模式',
      icon: multiMode ? 'x' : 'check-square',
      shortcut: multiMode ? 'Esc' : 'Ctrl+单击',
      onClick: () => (multiMode ? exitMulti() : enterMulti())
    },
    { separator: true },
    {
      label: '刷新',
      icon: 'refresh',
      shortcut: 'F5',
      onClick: () => connId && void load(connId, dir, true)
    },
    {
      label: '返回上一级',
      icon: 'arrow-left',
      shortcut: 'Backspace',
      disabled: dir === '/',
      onClick: goBack
    }
  ]

  const entryMenuEntries = (entry: FileEntry): MenuEntry[] => {
    const targets = targetsFor(entry)
    const multiple = targets.length > 1
    const single = targets.length === 1
    const allFavorited = targets.every((item) => favoritePaths.has(item.path))
    const progressTargets = targets.filter((item) => progress[item.path])
    return [
      {
        label: multiple ? `已选 ${targets.length} 项 · 多选` : '多选',
        icon: 'check-square',
        shortcut: 'Ctrl+单击',
        onClick: () => {
          setMultiMode(true)
          toast('已进入多选：单击切换选中，Esc 退出')
        }
      },
      { separator: true },
      {
        label: '打开',
        icon: 'play',
        shortcut: 'Enter',
        children: (
          [
            {
              label: '打开',
              icon: 'play',
              onClick: () => activate(entry)
            },
            {
              label: '以网页预览打开',
              icon: 'globe',
              disabled: !isHtmlEntry(entry),
              onClick: () => connId && openViewer({ kind: 'html', connId, path: entry.path })
            },
            {
              label: entry.isDir ? '以纯文本查看（不支持目录）' : '以纯文本查看',
              icon: 'file-text',
              disabled: entry.isDir,
              onClick: () => connId && openViewer({ kind: 'text', connId, path: entry.path })
            },
            {
              label: '以图片预览打开',
              icon: 'image',
              disabled: entry.isDir || entry.mediaType !== 'image',
              onClick: () => activate(entry)
            },
            {
              label: '以小说阅读器打开',
              icon: 'book-open',
              disabled: entry.isDir || !(entry.mediaType === 'novel' || entry.ext === 'txt'),
              onClick: () => connId && openViewer({ kind: 'novel', connId, path: entry.path })
            },
            {
              label: '以漫画阅读器打开',
              icon: 'comic',
              disabled: !entry.isDir && !(entry.mediaType === 'comic' || entry.ext === 'epub'),
              onClick: () => connId && openViewer({ kind: 'comic', connId, path: entry.path })
            }
          ] as MenuItem[]
        ).sort((a, b) => a.label.length - b.label.length)
      },
      { separator: true },
      {
        label: allFavorited ? '取消收藏' : '收藏',
        icon: 'star',
        onClick: () => void toggleFavorites(targets)
      },
      {
        label: '重命名',
        icon: 'edit',
        shortcut: 'F2',
        disabled: !single,
        onClick: () => setRenaming(entry)
      },
      {
        label: '移动到…',
        icon: 'move',
        onClick: () => setPicker({ mode: 'move', sources: targets.map((item) => item.path) })
      },
      {
        label: '复制到…',
        icon: 'copy',
        onClick: () => setPicker({ mode: 'copy', sources: targets.map((item) => item.path) })
      },
      {
        label: '下载',
        icon: 'download',
        onClick: () => void download(targets.map((item) => item.path))
      },
      {
        label: '属性',
        icon: 'info',
        onClick: () => void openProperties(entry)
      },
      { separator: true },
      {
        label: '删除阅读进度',
        icon: 'clock',
        disabled: progressTargets.length === 0,
        onClick: () => void removeReadingProgress(progressTargets)
      },
      {
        label: '删除',
        icon: 'trash',
        shortcut: 'Del',
        danger: true,
        onClick: () => void removeEntries(targets)
      }
    ]
  }

  /** 当前网格列数：用于方向键按行移动（列表视作单列） */
  const gridColumns = (): number => {
    const grid = scrollRef.current?.querySelector<HTMLElement>('.grid')
    if (!grid) return 1
    const template = window.getComputedStyle(grid).gridTemplateColumns
    return Math.max(1, template.split(' ').filter(Boolean).length)
  }

  const moveSelection = (step: number): void => {
    if (visibleEntries.length === 0) return
    const current = anchor ?? (selection.size === 1 ? Array.from(selection)[0] : null)
    const from = current ? visibleEntries.findIndex((entry) => entry.path === current) : -1
    const index = from < 0 ? 0 : Math.max(0, Math.min(visibleEntries.length - 1, from + step))
    const next = visibleEntries[index]
    if (!next) return
    setSelection(new Set([next.path]))
    setAnchor(next.path)
    window.requestAnimationFrame(() => {
      scrollRef.current
        ?.querySelector<HTMLElement>(`[data-path="${CSS.escape(next.path)}"]`)
        ?.scrollIntoView({ block: 'nearest' })
    })
  }

  // 浏览上下文快捷键（上下文专属键；全局键由 App 的回退表处理）
  useShortcutContext(
    'browse',
    (def) => {
      const onlyFiles = selection.size > 0
      switch (def.id) {
        case 'browse.back':
        case 'browse.back.bs':
          if (!connId) return false
          // 弹窗 / 展开态未收起时，返回键先让给弹层（§14.22）
          if (document.querySelector('.modal-mask')) return false
          goBack()
          return true
        case 'browse.refresh':
        case 'browse.refresh.alt':
          if (!connId) return false
          void load(connId, dir, true)
          return true
        case 'browse.search':
          if (!connId) return false
          setSearchCollapsed(false)
          window.requestAnimationFrame(() => searchRef.current?.focus())
          return true
        case 'browse.selectAll':
          if (!connId) return false
          setMultiMode(true)
          setSelection(new Set(visibleEntries.map((entry) => entry.path)))
          return true
        case 'browse.open':
          if (!onlyFiles) return false
          {
            const first = visibleEntries.find((entry) => selection.has(entry.path))
            if (first) activate(first)
          }
          return true
        case 'browse.preview':
          // 空格在有播放器会话时归播放器（含 mini 播放条）：
          // 这里再「快速预览」会命中 open() 的同文件分支，把 mini 顶回整窗播放页
          if (usePlayer.getState().session) return false
          if (selection.size !== 1) return false
          {
            const first = entries.find((entry) => selection.has(entry.path))
            if (!first) return false
            activate(first)
          }
          return true
        case 'browse.rename':
          if (selection.size !== 1) return false
          {
            const first = entries.find((entry) => selection.has(entry.path))
            if (!first) return false
            setRenaming(first)
          }
          return true
        case 'browse.delete':
          if (selectedEntries.length === 0) return false
          void removeEntries(selectedEntries)
          return true
        case 'browse.escape':
          if (properties || entryMenu || sortMenu || blankMenu) return false
          if (query) setQuery('')
          else if (multiMode) exitMulti()
          else clearSelection()
          return true
        case 'browse.moveLeft':
          if (!connId || viewMode !== 'grid') return false
          moveSelection(-1)
          return true
        case 'browse.moveRight':
          if (!connId || viewMode !== 'grid') return false
          moveSelection(1)
          return true
        case 'browse.moveUp':
          if (!connId) return false
          moveSelection(-(viewMode === 'grid' ? gridColumns() : 1))
          return true
        case 'browse.moveDown':
          if (!connId) return false
          moveSelection(viewMode === 'grid' ? gridColumns() : 1)
          return true
        default:
          return false
      }
    },
    pageActive
  )

  // 定位请求（PC-109）：切到目标连接与父目录，清空搜索，等待目录加载后居中 + 呼吸灯
  useEffect(() => {
    if (!locateTarget) return
    const target = locateTarget
    pendingRestore.current = null
    setConnId(target.connId)
    setDir(parentPath(target.path))
    setQuery('')
    setSearchCollapsed(false)
    setMultiMode(false)
    setSelection(new Set([target.path]))
    setAnchor(target.path)
    setPendingLocate({ connId: target.connId, path: target.path, attempt: 0 })
    clearLocate()
  }, [locateTarget, clearLocate])

  useEffect(() => {
    if (!pendingLocate) return
    const targetDir = parentPath(pendingLocate.path)
    if (connId !== pendingLocate.connId || dir !== targetDir) return
    // 目录仍在加载时不计入重试次数，避免慢网络下提前放弃
    if (loading) return
    const found = entries.some((entry) => entry.path === pendingLocate.path)
    const node = scrollRef.current?.querySelector<HTMLElement>(
      `[data-path="${CSS.escape(pendingLocate.path)}"]`
    )
    if (found && node) {
      node.scrollIntoView({ block: 'center', behavior: 'smooth' })
      setPulsePath(pendingLocate.path)
      setPendingLocate(null)
      return
    }
    if (pendingLocate.attempt >= 3) {
      const name = baseName(pendingLocate.path)
      setPendingLocate(null)
      toast(`未找到「${name}」，可能已被移动或删除`, 'error')
      return
    }
    const timer = window.setTimeout(
      () => {
        void load(pendingLocate.connId, targetDir, true)
        setPendingLocate((current) =>
          current && current.path === pendingLocate.path
            ? { ...current, attempt: current.attempt + 1 }
            : current
        )
      },
      400 + pendingLocate.attempt * 500
    )
    return () => window.clearTimeout(timer)
  }, [pendingLocate, connId, dir, entries, loading, load, toast])

  // 鼠标侧键返回（主进程把 browser-backward 转成 evt:command:browse-back）
  useEffect(() => {
    return api.on('evt:command', ({ command }) => {
      if (command !== 'browse-back') return
      if (useApp.getState().page !== 'browse') return
      if (document.querySelector('.modal-mask')) return
      goBack()
    })
  }, [goBack])

  // 呼吸灯约 10s 后淡出
  useEffect(() => {
    if (!pulsePath) return
    const timer = window.setTimeout(() => setPulsePath(null), 10_000)
    return () => window.clearTimeout(timer)
  }, [pulsePath])

  // 框选（矩形命中测试）
  const dragging = marquee !== null
  useEffect(() => {
    if (!dragging) return
    const start = marqueeStart.current
    if (!start) return
    const onMove = (event: globalThis.MouseEvent): void => {
      setMarquee((current) =>
        current ? { ...current, x2: event.clientX, y2: event.clientY } : current
      )
      const left = Math.min(start.x, event.clientX)
      const top = Math.min(start.y, event.clientY)
      const right = Math.max(start.x, event.clientX)
      const bottom = Math.max(start.y, event.clientY)
      if (right - left < 4 && bottom - top < 4) return
      const next = new Set(start.base)
      scrollRef.current?.querySelectorAll<HTMLElement>('[data-path]').forEach((node) => {
        const rect = node.getBoundingClientRect()
        if (rect.left < right && rect.right > left && rect.top < bottom && rect.bottom > top) {
          const path = node.dataset.path
          if (path) next.add(path)
        }
      })
      setMultiMode(true)
      setSelection(next)
    }
    const onUp = (): void => {
      marqueeStart.current = null
      setMarquee(null)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [dragging])

  const onScrollMouseDown = (event: MouseEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    const target = event.target as HTMLElement
    if (target.closest('.gcard, .lrow, .tbtn, button, .state-box')) return
    const base = event.ctrlKey || event.metaKey ? new Set(selection) : new Set<string>()
    if (!event.ctrlKey && !event.metaKey) clearSelection()
    marqueeStart.current = { x: event.clientX, y: event.clientY, base }
    setMarquee({ x1: event.clientX, y1: event.clientY, x2: event.clientX, y2: event.clientY })
  }

  const title = dir === '/' ? (connection?.name ?? '浏览') : baseName(dir)

  const subtitle = dir === '/' ? '' : `${connection?.name ?? ''}${dir}`

  const marqueeBox = marquee
    ? {
        left: Math.min(marquee.x1, marquee.x2),
        top: Math.min(marquee.y1, marquee.y2),
        width: Math.abs(marquee.x2 - marquee.x1),
        height: Math.abs(marquee.y2 - marquee.y1)
      }
    : null

  return (
    <div
      className="page-pane browse-pane"
      onDragEnter={(event) => {
        if (!connId || !event.dataTransfer.types.includes('Files')) return
        dragDepth.current += 1
        setDragOver(true)
      }}
      onDragOver={(event) => {
        if (!connId || !event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
      }}
      onDragLeave={() => {
        if (!connId) return
        dragDepth.current = Math.max(0, dragDepth.current - 1)
        if (dragDepth.current === 0) setDragOver(false)
      }}
      onDrop={(event) => void handleDrop(event)}
    >
      {connId ? (
        <div className="toolbar">
          {multiMode ? null : (
            <button type="button" className="tbtn" onClick={goBack} title="返回上一级">
              <Icon name="arrow-left" size={16} />
            </button>
          )}
          <span className="dir-title">{title}</span>
          {subtitle ? (
            <span className="faint" style={{ fontSize: 11 }}>
              {subtitle}
            </span>
          ) : null}
          <span className="grow" />
          <button
            type="button"
            className="tbtn"
            title="新建文件夹"
            onClick={() => setCreating(true)}
          >
            <Icon name="plus" size={16} />
          </button>
          <button type="button" className="tbtn" title="上传文件" onClick={() => void upload()}>
            <Icon name="upload" size={16} />
          </button>
          <button
            type="button"
            className="tbtn"
            title="刷新（F5）"
            onClick={() => void load(connId, dir, true)}
          >
            <Icon name="refresh" size={16} />
          </button>
          <button
            type="button"
            className="tbtn"
            title={viewMode === 'grid' ? '切换为列表' : '切换为网格'}
            onClick={() =>
              void setSetting('browse.viewMode', viewMode === 'grid' ? 'list' : 'grid')
            }
          >
            <Icon name={viewMode === 'grid' ? 'list' : 'grid'} size={16} />
          </button>
          <button
            type="button"
            className={multiMode ? 'tbtn on' : 'tbtn'}
            title={multiMode ? '退出多选（Esc）' : '多选'}
            onClick={() => (multiMode ? exitMulti() : enterMulti())}
          >
            <Icon name="check-square" size={16} />
          </button>
          <button
            type="button"
            className="tbtn"
            title="排序"
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect()
              setSortMenu({ x: rect.left, y: rect.bottom + 4 })
            }}
          >
            <Icon name="sort" size={16} />
          </button>
          <button
            type="button"
            className="tbtn"
            title="搜索（Ctrl+F）"
            onClick={() => {
              setSearchCollapsed(false)
              window.requestAnimationFrame(() => searchRef.current?.focus())
            }}
          >
            <Icon name="search" size={16} />
          </button>
        </div>
      ) : null}

      {connId ? (
        <div
          className={searchCollapsed ? 'searchbar collapsed' : 'searchbar'}
          onClick={() => searchRef.current?.focus()}
        >
          <Icon name="search" size={14} />
          <input
            ref={searchRef}
            type="text"
            value={query}
            placeholder={`在「${title}」中搜索…`}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return
              setQuery('')
              searchRef.current?.blur()
              event.preventDefault()
            }}
            spellCheck={false}
          />
          {query ? (
            <button
              type="button"
              className="tbtn"
              style={{ width: 22, height: 22 }}
              onClick={() => setQuery('')}
              title="清除"
            >
              <Icon name="x" size={13} />
            </button>
          ) : null}
          {query ? (
            <span className="faint" style={{ fontSize: 10.5 }}>
              {visibleEntries.length} 项
            </span>
          ) : null}
        </div>
      ) : null}

      <div
        className="scroll"
        ref={scrollRef}
        onMouseDown={onScrollMouseDown}
        onContextMenu={(event) => {
          if (!connId) return
          event.preventDefault()
          setBlankMenu({ x: event.clientX, y: event.clientY })
        }}
      >
        {!connId ? (
          <ConnectionPanel
            ref={panelRef}
            onlyEnabled={false}
            onOpen={openConnection}
            emptyHint="还没有连接源"
          />
        ) : dirError ? (
          <div className="state-box">
            <span className="big">
              <Icon name="alert" size={36} />
            </span>
            <div>目录加载失败</div>
            <div className="detail">
              {dirError.message}
              {dirError.detail ? <div className="mono">{dirError.detail}</div> : null}
            </div>
            <div className="row">
              <button
                type="button"
                className="btn sec sm"
                onClick={() => connId && void load(connId, dir, true)}
              >
                重试
              </button>
              <button type="button" className="btn gh sm" onClick={goBack}>
                返回
              </button>
            </div>
          </div>
        ) : !listing ? (
          <div className="state-box">
            <span className="spinner-ring" />
            <div>正在加载「{title}」…</div>
            <div className="detail">首次进入或网络较慢时可能需要几秒</div>
          </div>
        ) : entries.length === 0 ? (
          <>
            {showParent ? (
              viewMode === 'grid' ? (
                <div className="grid" style={gridStyle(fileNameLines)}>
                  <div className="gcard parent-card" title="返回上一级目录" onClick={goUp}>
                    <div className="cover">
                      <Icon name="arrow-left" size={30} />
                    </div>
                    <div className="cname">..</div>
                    <div className="ccap">返回上一级</div>
                  </div>
                </div>
              ) : (
                <div className="list">
                  <div className="lrow parent-row" title="返回上一级目录" onClick={goUp}>
                    <div className="thumb">
                      <Icon name="arrow-left" size={20} />
                    </div>
                    <div className="meta">
                      <div className="n">..</div>
                      <div className="s">返回上一级目录</div>
                    </div>
                  </div>
                </div>
              )
            ) : null}
            <div className="state-box">
              <span className="big">
                <Icon name="folder" size={38} />
              </span>
              <div>此目录是空的</div>
              <div className="detail">拖拽文件到窗口即可上传，或点击工具栏「上传」按钮。</div>
            </div>
          </>
        ) : visibleEntries.length === 0 ? (
          <div className="state-box">
            <span className="big">
              <Icon name="search" size={36} />
            </span>
            <div>没有匹配「{query}」的条目</div>
            <button type="button" className="btn gh sm" onClick={() => setQuery('')}>
              清除搜索
            </button>
          </div>
        ) : viewMode === 'grid' ? (
          <div className={multiMode ? 'grid multi' : 'grid'} style={gridStyle(fileNameLines)}>
            {showParent ? (
              <div className="gcard parent-card" title="返回上一级目录" onClick={goUp}>
                <div className="cover">
                  <Icon name="arrow-left" size={30} />
                </div>
                <div className="cname">..</div>
                <div className="ccap">返回上一级</div>
              </div>
            ) : null}
            {visibleEntries.map((entry) => {
              const itemProgress = progress[entry.path]
              const selected = selection.has(entry.path)
              const favorited = favoritePaths.has(entry.path)
              const pulsing = pulsePath === entry.path
              const playing = connId !== null && playingKey === playingKeyOf(connId, entry.path)
              const classes = ['gcard']
              if (selected) classes.push('sel')
              if (pulsing) classes.push('locate-pulse')
              if (playing) classes.push('playing')
              if (dragTarget === entry.path) classes.push('drop-target')
              return (
                <div
                  key={entry.path}
                  data-path={entry.path}
                  className={classes.join(' ')}
                  style={
                    progressStyle === 'bar' && itemProgress
                      ? progressFillStyle(itemProgress.percent, itemProgress.finished)
                      : undefined
                  }
                  draggable={!multiMode}
                  onDragStart={(event) => beginDrag(event, entry)}
                  onDragEnd={() => setDragTarget(null)}
                  onDragOver={(event) => overFolder(event, entry)}
                  onDragLeave={() =>
                    setDragTarget((current) => (current === entry.path ? null : current))
                  }
                  onDrop={(event) => void dropOnFolder(event, entry)}
                  onClick={(event) => onEntryClick(entry, event)}
                  onDoubleClick={() => onEntryDoubleClick(entry)}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    if (!selection.has(entry.path)) {
                      setSelection(new Set([entry.path]))
                      setAnchor(entry.path)
                    }
                    setEntryMenu({ x: event.clientX, y: event.clientY, entry })
                  }}
                  title={entry.name}
                >
                  <div className="cover">
                    {connId && !entry.isDir ? (
                      <Cover
                        connId={connId}
                        path={entry.path}
                        size={entry.size}
                        modTime={entry.modTime}
                        icon={entryIcon(entry)}
                      />
                    ) : (
                      <Icon name={entryIcon(entry)} size={34} />
                    )}
                    {multiMode ? (
                      <span className={selected ? 'pick-mark on' : 'pick-mark'}>
                        {selected ? <Icon name="check" size={11} /> : null}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      className={favorited ? 'card-star on' : 'card-star'}
                      title={favorited ? '取消收藏' : '收藏'}
                      onClick={(event) => {
                        event.stopPropagation()
                        void toggleFavorites([entry])
                      }}
                      onDoubleClick={(event) => event.stopPropagation()}
                    >
                      <Icon name="star" size={13} />
                    </button>
                    {playing ? (
                      <span className="ring-wrap">
                        <PlayingBars />
                      </span>
                    ) : itemProgress && progressStyle === 'ring' ? (
                      <span className="ring-wrap">
                        <ProgressRing
                          percent={itemProgress.percent}
                          finished={itemProgress.finished}
                        />
                      </span>
                    ) : null}
                  </div>
                  <div className="cname">{entry.name}</div>
                  <div className="ccap">{entryCaption(entry)}</div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="list">
            {showParent ? (
              <div className="lrow parent-row" title="返回上一级目录" onClick={goUp}>
                <div className="thumb">
                  <Icon name="arrow-left" size={20} />
                </div>
                <div className="meta">
                  <div className="n">..</div>
                  <div className="s">返回上一级目录</div>
                </div>
              </div>
            ) : null}
            {visibleEntries.map((entry) => {
              const itemProgress = progress[entry.path]
              const selected = selection.has(entry.path)
              const pulsing = pulsePath === entry.path
              const playing = connId !== null && playingKey === playingKeyOf(connId, entry.path)
              const classes = ['lrow']
              if (selected) classes.push('sel')
              if (pulsing) classes.push('locate-pulse')
              if (playing) classes.push('playing')
              if (dragTarget === entry.path) classes.push('drop-target')
              return (
                <div
                  key={entry.path}
                  data-path={entry.path}
                  className={classes.join(' ')}
                  style={
                    progressStyle === 'bar' && itemProgress
                      ? progressFillStyle(itemProgress.percent, itemProgress.finished)
                      : undefined
                  }
                  draggable={!multiMode}
                  onDragStart={(event) => beginDrag(event, entry)}
                  onDragEnd={() => setDragTarget(null)}
                  onDragOver={(event) => overFolder(event, entry)}
                  onDragLeave={() =>
                    setDragTarget((current) => (current === entry.path ? null : current))
                  }
                  onDrop={(event) => void dropOnFolder(event, entry)}
                  onClick={(event) => onEntryClick(entry, event)}
                  onDoubleClick={() => onEntryDoubleClick(entry)}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    if (!selection.has(entry.path)) {
                      setSelection(new Set([entry.path]))
                      setAnchor(entry.path)
                    }
                    setEntryMenu({ x: event.clientX, y: event.clientY, entry })
                  }}
                  title={entry.name}
                >
                  {multiMode ? (
                    <span className={selected ? 'pick-mark static on' : 'pick-mark static'}>
                      {selected ? <Icon name="check" size={11} /> : null}
                    </span>
                  ) : null}
                  <div className="thumb">
                    {connId && !entry.isDir ? (
                      <Cover
                        connId={connId}
                        path={entry.path}
                        size={entry.size}
                        modTime={entry.modTime}
                        icon={entryIcon(entry)}
                        iconSize={23}
                      />
                    ) : (
                      <Icon name={entryIcon(entry)} size={23} />
                    )}
                  </div>
                  <div className="meta">
                    <div className="n">{entry.name}</div>
                    <div className="s">{entryCaption(entry)}</div>
                  </div>
                  {playing ? <PlayingBars /> : null}
                  {itemProgress && progressStyle === 'bar' ? (
                    <span className="row-pct">{formatPercent(itemProgress.percent)}</span>
                  ) : itemProgress ? (
                    <ProgressRing percent={itemProgress.percent} finished={itemProgress.finished} />
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
        <div className="bottom-safe" aria-hidden="true" />
      </div>

      {multiMode ? (
        <div className="selection-bar">
          <span className="sel-count">
            {selection.size > 0 ? `已选 ${selection.size} 项` : '多选模式'}
          </span>
          {selection.size === 0 ? (
            <>
              <span className="sel-hint">单击文件或文件夹进行选择</span>
              <span className="grow" />
              <button
                type="button"
                className="btn gh sm"
                disabled={visibleEntries.length === 0}
                onClick={selectAllVisible}
              >
                全选
              </button>
              <button type="button" className="btn sec sm" onClick={exitMulti}>
                退出多选
              </button>
            </>
          ) : (
            <>
              <div className="sel-actions">
                <button
                  type="button"
                  className="btn gh sm"
                  onClick={() =>
                    setPicker({ mode: 'move', sources: selectedEntries.map((entry) => entry.path) })
                  }
                >
                  <Icon name="move" size={13} />
                  移动
                </button>
                <button
                  type="button"
                  className="btn gh sm"
                  onClick={() =>
                    setPicker({ mode: 'copy', sources: selectedEntries.map((entry) => entry.path) })
                  }
                >
                  <Icon name="copy" size={13} />
                  复制
                </button>
                <button
                  type="button"
                  className="btn gh sm"
                  disabled={selectedEntries.length !== 1}
                  onClick={() => selectedEntries[0] && setRenaming(selectedEntries[0])}
                >
                  <Icon name="edit" size={13} />
                  重命名
                </button>
                <button
                  type="button"
                  className="btn gh sm"
                  onClick={() => void download(selectedEntries.map((entry) => entry.path))}
                >
                  <Icon name="download" size={13} />
                  下载
                </button>
                <button
                  type="button"
                  className="btn gh sm"
                  onClick={() => void toggleFavorites(selectedEntries)}
                >
                  <Icon name="star" size={13} />
                  收藏
                </button>
                <button
                  type="button"
                  className="btn danger sm"
                  onClick={() => void removeEntries(selectedEntries)}
                >
                  <Icon name="trash" size={13} />
                  删除
                </button>
              </div>
              <span className="grow" />
              <button
                type="button"
                className="tbtn"
                title="全选（Ctrl+A）"
                onClick={selectAllVisible}
              >
                <Icon name="check-square" size={15} />
              </button>
              <button type="button" className="tbtn" title="退出多选（Esc）" onClick={exitMulti}>
                <Icon name="x" size={15} />
              </button>
            </>
          )}
        </div>
      ) : null}

      {dragOver ? (
        <div className="drop-veil">
          <Icon name="upload" size={34} />
          <div>松开以上传到「{title}」</div>
        </div>
      ) : null}

      {marqueeBox
        ? createPortal(<div className="marquee" style={marqueeBox} />, document.body)
        : null}

      {sortMenu ? (
        <ContextMenu
          x={sortMenu.x}
          y={sortMenu.y}
          entries={[
            {
              label: '名称',
              icon: sort.key === 'name' ? 'check' : undefined,
              onClick: () => applySort({ ...sort, key: 'name' })
            },
            {
              label: '大小',
              icon: sort.key === 'size' ? 'check' : undefined,
              onClick: () => applySort({ ...sort, key: 'size' })
            },
            {
              label: '修改时间',
              icon: sort.key === 'modTime' ? 'check' : undefined,
              onClick: () => applySort({ ...sort, key: 'modTime' })
            },
            { separator: true },
            {
              label: sort.ascending ? '升序' : '降序',
              icon: sort.ascending ? 'arrow-right' : 'arrow-left',
              onClick: () => applySort({ ...sort, ascending: !sort.ascending })
            }
          ]}
          onClose={() => setSortMenu(null)}
        />
      ) : null}

      {blankMenu ? (
        <ContextMenu
          x={blankMenu.x}
          y={blankMenu.y}
          entries={blankMenuEntries()}
          onClose={() => setBlankMenu(null)}
        />
      ) : null}

      {entryMenu ? (
        <ContextMenu
          x={entryMenu.x}
          y={entryMenu.y}
          entries={entryMenuEntries(entryMenu.entry)}
          onClose={() => setEntryMenu(null)}
        />
      ) : null}

      {properties ? (
        <Modal
          title="属性"
          onClose={() => setProperties(null)}
          footer={
            <>
              <button type="button" className="btn gh" onClick={() => copyPath(properties.path)}>
                复制路径
              </button>
              <button type="button" className="btn gh" onClick={() => setProperties(null)}>
                关闭
              </button>
            </>
          }
        >
          <div className="srow" style={{ padding: '6px 0' }}>
            <span className="lb">名称</span>
            <span className="mono">{properties.name}</span>
          </div>
          <div className="srow" style={{ padding: '6px 0' }}>
            <span className="lb">连接源</span>
            <span>{connection?.name ?? '—'}</span>
          </div>
          <div className="srow" style={{ padding: '6px 0' }}>
            <span className="lb">完整路径</span>
            <span className="mono">{properties.path}</span>
          </div>
          <div className="srow" style={{ padding: '6px 0' }}>
            <span className="lb">类型</span>
            <span>{fileTypeLabel(properties)}</span>
          </div>
          <div className="srow" style={{ padding: '6px 0' }}>
            <span className="lb">大小</span>
            <span>{properties.isDir ? '—' : formatBytes(properties.size)}</span>
          </div>
          <div className="srow" style={{ padding: '6px 0' }}>
            <span className="lb">修改时间</span>
            <span>{formatDateTime(properties.modTime)}</span>
          </div>
          {progress[properties.path] ? (
            <div className="srow" style={{ padding: '6px 0' }}>
              <span className="lb">阅读进度</span>
              <span>
                {formatPercent(progress[properties.path].percent)}
                {progress[properties.path].finished ? ' · 已完成' : ''}
              </span>
            </div>
          ) : null}
          {propertyError ? (
            <div className="hint" style={{ color: 'var(--danger)' }}>
              {propertyError}
            </div>
          ) : null}
        </Modal>
      ) : null}

      {renaming ? (
        <PromptDialog
          title="重命名"
          label="新名称"
          initialValue={renaming.name}
          confirmText="重命名"
          onSubmit={submitRename}
          onClose={() => setRenaming(null)}
        />
      ) : null}

      {creating ? (
        <PromptDialog
          title="新建文件夹"
          label="文件夹名称"
          confirmText="创建"
          placeholder="例如：2024 年备份"
          onSubmit={submitCreate}
          onClose={() => setCreating(false)}
        />
      ) : null}

      {picker && connId ? (
        <TargetPicker
          mode={picker.mode}
          sourceConnId={connId}
          sources={picker.sources}
          onClose={() => setPicker(null)}
          onDone={() => {
            if (picker.mode === 'move') {
              const moved = new Set(picker.sources)
              replaceEntries((items) => items.filter((entry) => !moved.has(entry.path)))
            }
            clearSelection()
            setMultiMode(false)
          }}
        />
      ) : null}
    </div>
  )
}
