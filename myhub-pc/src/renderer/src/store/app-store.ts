import { create } from 'zustand'
import type {
  ConnectionTestState,
  ConnectionView,
  FavoriteItem,
  TransferState
} from '@shared/types'
import type { SettingsKey, SettingsSnapshot } from '@shared/settings'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { api, errorText } from '../lib/api'
import { baseName } from '../lib/paths'

export type PageId = 'reading' | 'favorites' | 'feed' | 'browse' | 'browser' | 'settings'

const PAGE_IDS: readonly PageId[] = [
  'reading',
  'favorites',
  'feed',
  'browse',
  'browser',
  'settings'
]

function isPageId(value: string): value is PageId {
  return (PAGE_IDS as readonly string[]).includes(value)
}

export interface ToastItem {
  id: number
  text: string
  kind: 'info' | 'error'
  action?: { label: string; run: () => void }
}

/** 「定位到原路径」请求：token 递增保证同一文件可重复触发（PC-109） */
export interface LocateTarget {
  connId: string
  path: string
  token: number
}

/** 全屏查看器（纯文本 / 图片 / 小说阅读器 / 漫画阅读器） */
export interface ViewerTarget {
  kind: 'text' | 'image' | 'novel' | 'comic'
  connId: string
  path: string
  /** 图片左右切换的同目录图片列表 */
  list?: string[]
  index?: number
}

/** 「正在打开」提示：文件打开到真正出画面之间给用户反馈 */
export interface OpeningTarget {
  connId: string
  path: string
  name: string
  kind: 'text' | 'image' | 'novel' | 'comic' | 'media'
}

interface AppState {
  ready: boolean
  page: PageId
  settings: SettingsSnapshot
  connections: ConnectionView[]
  favorites: FavoriteItem[]
  transfers: TransferState[]
  dark: boolean
  sidebarOpen: boolean
  resetToken: number
  settingsSection: string | null
  cheatSheetOpen: boolean
  locate: LocateTarget | null
  viewer: ViewerTarget | null
  opening: OpeningTarget | null
  toasts: ToastItem[]
  init(): Promise<void>
  navigate(page: PageId): void
  setSidebarOpen(open: boolean): void
  setSetting<K extends SettingsKey>(key: K, value: SettingsSnapshot[K]): Promise<void>
  refreshConnections(): Promise<void>
  refreshFavorites(): Promise<void>
  applyTestState(id: string, state: ConnectionTestState): void
  consumeSection(): string | null
  setCheatSheetOpen(open: boolean): void
  requestLocate(connId: string, path: string): void
  clearLocate(): void
  openViewer(target: ViewerTarget): void
  closeViewer(): void
  beginOpening(target: OpeningTarget): void
  finishOpening(): void
  toast(text: string, kind?: 'info' | 'error', action?: ToastItem['action']): void
  dismissToast(id: number): void
}

let toastSeed = 0

function applyTheme(dark: boolean): void {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
}

export const useApp = create<AppState>((set, get) => ({
  ready: false,
  page: 'reading',
  settings: { ...DEFAULT_SETTINGS },
  connections: [],
  favorites: [],
  transfers: [],
  dark: false,
  sidebarOpen: false,
  resetToken: 0,
  settingsSection: null,
  cheatSheetOpen: false,
  locate: null,
  viewer: null,
  opening: null,
  toasts: [],

  async init() {
    // 三路并行且互不牵连：任一查询失败只提示该路错误，其余照常渲染，
    // 避免单个 IPC 失败把列表整体清空成「还没有连接源」。
    const [settingsResult, connectionsResult, favoritesResult] = await Promise.allSettled([
      api.settings.getAll().then(unwrapSettings),
      api.connections.list().then(unwrapConnections),
      api.favorites.list().then(unwrapFavorites)
    ])

    const failures: unknown[] = []
    if (settingsResult.status === 'fulfilled') set({ settings: settingsResult.value })
    else failures.push(settingsResult.reason)
    if (connectionsResult.status === 'fulfilled') set({ connections: connectionsResult.value })
    else failures.push(connectionsResult.reason)
    if (favoritesResult.status === 'fulfilled') set({ favorites: favoritesResult.value })
    else failures.push(favoritesResult.reason)
    set({ ready: true })
    for (const failure of failures) get().toast(errorText(failure), 'error')

    const dark = await resolveDark(get().settings['app.themeMode'])
    set({ dark })
    applyTheme(dark)

    api.on('evt:theme-changed', ({ dark }) => {
      set({ dark })
      applyTheme(dark)
    })

    api.on('evt:settings-changed', ({ key, value }) => {
      set((state) => ({ settings: { ...state.settings, [key]: value } }))
    })

    api.on('evt:connections-changed', (connections) => set({ connections }))

    api.on('evt:favorites-changed', (favorites) => set({ favorites }))

    api.on('evt:transfer', (state) =>
      set((current) => {
        const rest = current.transfers.filter((item) => item.id !== state.id)
        const next = [...rest, state].slice(-4)
        return { transfers: next }
      })
    )

    api.on('evt:connection-test', ({ id, state }) => get().applyTestState(id, state))

    api.on('evt:navigate', ({ page, payload }) => {
      // 播放器/音乐等全屏路由在对应里程碑接入前不落到导航页，避免出现无内容的白屏
      if (!isPageId(page)) return
      const section =
        payload && typeof payload === 'object' && 'section' in payload
          ? String((payload as { section?: unknown }).section ?? '')
          : null
      set({ settingsSection: section })
      get().navigate(page)
    })

    api.on('evt:open-files', ({ files }) => {
      if (files.length > 0) get().toast(`收到 ${files.length} 个文件，文件打开将在 M1 支持`)
    })

    api.on('evt:log', () => {
      // 日志已在设置页按需读取，这里保持订阅以确认通道可用
    })
  },

  navigate(page) {
    const current = get().page
    if (current === page) {
      set((state) => ({ resetToken: state.resetToken + 1, sidebarOpen: false }))
      return
    }
    set({ page, sidebarOpen: false })
  },

  setSidebarOpen(open) {
    set({ sidebarOpen: open })
  },

  async setSetting(key, value) {
    const previous = get().settings[key]
    set((state) => ({ settings: { ...state.settings, [key]: value } }))
    try {
      const outcome = await api.settings.set(key, value)
      if (!outcome.ok) throw new Error(outcome.error.message)
      if (key === 'app.themeMode') {
        const dark = await resolveDark(value as SettingsSnapshot['app.themeMode'])
        set({ dark })
        applyTheme(dark)
      }
    } catch (error) {
      set((state) => ({ settings: { ...state.settings, [key]: previous } }))
      get().toast(errorText(error), 'error')
    }
  },

  async refreshConnections() {
    try {
      const list = unwrapConnections(await api.connections.list())
      set({ connections: list })
    } catch (error) {
      get().toast(errorText(error), 'error')
    }
  },

  applyTestState(id, state) {
    set((current) => ({
      connections: current.connections.map((connection) =>
        connection.id === id ? { ...connection, testState: state } : connection
      )
    }))
  },

  async refreshFavorites() {
    try {
      set({ favorites: unwrapFavorites(await api.favorites.list()) })
    } catch (error) {
      get().toast(errorText(error), 'error')
    }
  },

  requestLocate(connId, path) {
    set((current) => ({
      locate: { connId, path, token: (current.locate?.token ?? 0) + 1 }
    }))
  },

  clearLocate() {
    set({ locate: null })
  },

  openViewer(target) {
    // 打开即可给反馈：内容真正到位后由查看器调用 finishOpening()
    set({
      viewer: target,
      opening: {
        connId: target.connId,
        path: target.path,
        name: baseName(target.path),
        kind: target.kind
      }
    })
  },

  closeViewer() {
    set({ viewer: null, opening: null })
  },

  beginOpening(target) {
    set({ opening: target })
  },

  finishOpening() {
    if (get().opening) set({ opening: null })
  },

  consumeSection() {
    const section = get().settingsSection
    if (section !== null) set({ settingsSection: null })
    return section
  },

  setCheatSheetOpen(open) {
    set({ cheatSheetOpen: open })
  },

  toast(text, kind = 'info', action) {
    const id = ++toastSeed
    set((state) => ({
      toasts: [...state.toasts.slice(-3), { id, text, kind, ...(action ? { action } : {}) }]
    }))
    const timeout = action ? 5000 : kind === 'error' ? 5000 : 2800
    window.setTimeout(() => get().dismissToast(id), timeout)
  },

  dismissToast(id) {
    set((state) => ({ toasts: state.toasts.filter((item) => item.id !== id) }))
  }
}))

async function resolveDark(mode: 'system' | 'light' | 'dark'): Promise<boolean> {
  if (mode === 'dark') return true
  if (mode === 'light') return false
  return window.matchMedia('(prefers-color-scheme: dark)').matches
}

function unwrapSettings(
  outcome: Awaited<ReturnType<typeof api.settings.getAll>>
): SettingsSnapshot {
  if (outcome.ok) return outcome.data
  throw new Error(outcome.error.message)
}

function unwrapConnections(
  outcome: Awaited<ReturnType<typeof api.connections.list>>
): ConnectionView[] {
  if (outcome.ok) return outcome.data
  throw new Error(outcome.error.message)
}

function unwrapFavorites(outcome: Awaited<ReturnType<typeof api.favorites.list>>): FavoriteItem[] {
  if (outcome.ok) return outcome.data
  throw new Error(outcome.error.message)
}
