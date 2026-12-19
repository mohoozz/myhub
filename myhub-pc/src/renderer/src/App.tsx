import { useEffect, type ReactNode } from 'react'
import { api } from './lib/api'
import { Icon, type IconName } from './lib/icons'
import { isEditableTarget, useShortcutContext } from './lib/use-shortcuts'
import { openLocalFiles } from './lib/open-files'
import { useApp } from './store/app-store'
import { usePlayer } from './store/player-store'
import { Sidebar, navItems } from './components/Sidebar'
import { PlayerLayer } from './components/player/PlayerLayer'
import { WindowControls } from './components/WindowControls'
import { OpeningOverlay } from './components/OpeningOverlay'
import { ShortcutCheatSheet } from './components/ShortcutCheatSheet'
import { Toasts } from './components/Toasts'
import { LockScreen } from './components/LockScreen'
import { ConfirmHost } from './lib/confirm'
import { BrowsePage } from './pages/BrowsePage'
import { ReadingPage } from './pages/ReadingPage'
import { SettingsPage } from './pages/SettingsPage'
import { FavoritesPage } from './pages/FavoritesPage'
import { TextViewer } from './pages/TextViewer'
import { NovelReader } from './pages/NovelReader'
import { ComicReader } from './pages/ComicReader'
import { ImageViewer } from './pages/ImageViewer'
import { HtmlViewer } from './pages/HtmlViewer'
import { BrowserPage } from './pages/BrowserPage'
import { PlaceholderPage } from './pages/PlaceholderPage'
import { TransferBanner } from './components/TransferBanner'
import { DownloadsPanel } from './components/DownloadsQueue'

const IMMERSIVE_ROUTES: Array<{ id: string; icon: IconName; title: string; note: string }> = [
  {
    id: 'text',
    icon: 'file-text',
    title: '纯文本查看器',
    note: '全屏查看路由宿主已就位，M1 文本查看器接入后启用'
  }
]

export function App(): JSX.Element {
  const ready = useApp((state) => state.ready)
  const page = useApp((state) => state.page)
  const showFeed = useApp((state) => state.settings['browse.showFeedEntry'])
  const nameLines = useApp((state) => state.settings['browse.fileNameLines'])
  const mini = usePlayer((state) => state.session !== null && state.mode === 'mini')
  // 全屏沉浸层（播放器整窗 / 阅读器）会盖住自绘标题栏，但它仍会注册拖拽区
  const playerFull = usePlayer(
    (state) => state.session !== null && !state.floating && state.mode === 'full'
  )
  const viewer = useApp((state) => state.viewer)
  const locked = useApp((state) => state.locked)
  const sidebarOpen = useApp((state) => state.sidebarOpen)
  const init = useApp((state) => state.init)
  const navigate = useApp((state) => state.navigate)
  const setSidebarOpen = useApp((state) => state.setSidebarOpen)
  const isMac = api.platform.isMac

  useEffect(() => {
    void init().then(async () => {
      // 启动期通过文件关联 / 命令行传来的文件：初始化完成后再取，避免事件早于订阅
      const outcome = await api.app.takeOpenFiles()
      if (outcome.ok && outcome.data.length > 0) openLocalFiles(outcome.data)
    })
  }, [init])

  // 文件名行数下发到根节点：浏览/收藏/阅读 × 网格/列表全部即时生效
  useEffect(() => {
    const lines = Math.max(1, Math.min(5, Number(nameLines) || 3))
    document.documentElement.style.setProperty('--name-lines', String(lines))
  }, [nameLines])

  // 数字键导航按当前导航项序解析，开启动态入口后自然扩展到 1..6
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (isEditableTarget(event.target)) return
      const primary = isMac ? event.metaKey : event.ctrlKey
      if (!primary || event.altKey || event.shiftKey) return
      if (!/^[1-9]$/.test(event.key)) return
      const item = navItems(showFeed)[Number(event.key) - 1]
      if (!item) return
      event.preventDefault()
      navigate(item.id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isMac, navigate, showFeed])

  useShortcutContext('global', (def) => {
    // 导航数字键由上面的序位解析负责，避免与固定映射重复触发
    if (def.id.startsWith('nav.')) return false
    switch (def.id) {
      case 'global.settings':
        navigate('settings')
        return true
      case 'global.help':
      case 'global.help.alt': {
        const state = useApp.getState()
        state.setCheatSheetOpen(!state.cheatSheetOpen)
        return true
      }
      case 'global.logs':
        useApp.setState({ settingsSection: 'diagnostics' })
        navigate('settings')
        return true
      default:
        return false
    }
  })

  useEffect(
    () =>
      api.on('evt:command', ({ command }) => {
        // 鼠标侧键返回由浏览页自行处理
        if (command === 'browse-back') return
        if (command === 'html-close') {
          const state = useApp.getState()
          if (state.viewer?.kind === 'html') state.closeViewer()
          return
        }
        // 托盘播放控制：无会话时静默忽略，不打扰用户
        if (command === 'player-toggle') {
          const player = usePlayer.getState()
          if (player.session) player.togglePlay()
          return
        }
        if (command === 'player-next') {
          const player = usePlayer.getState()
          if (player.session?.next) void player.next()
          return
        }
        // 浏览器页的标签关闭由 M4 模块接管；其余场景 Ctrl+W 等价于关闭窗口
        if (command === 'close-tab' && useApp.getState().page === 'browser') return
        void api.app.closeWindow()
      }),
    []
  )

  useEffect(
    () =>
      api.on('evt:open-files', ({ files }) => {
        if (files.length > 0) openLocalFiles(files)
      }),
    []
  )

  return (
    <div className="app-shell">
      <div
        className={['titlebar', isMac ? 'mac' : '', viewer || playerFull ? 'covered' : '']
          .filter(Boolean)
          .join(' ')}
      >
        <button
          type="button"
          className="titlebar-btn"
          aria-label={sidebarOpen ? '收起导航' : '展开导航'}
          onClick={() => setSidebarOpen(!sidebarOpen)}
        >
          <Icon name={sidebarOpen ? 'x' : 'menu'} size={16} />
        </button>
      </div>
      <div className="body-row">
        <Sidebar />
        <div
          className={sidebarOpen ? 'sidebar-scrim open' : 'sidebar-scrim'}
          onClick={() => setSidebarOpen(false)}
        />
        <main className={mini && page !== 'browser' ? 'content has-mini' : 'content'}>
          <PageHost visible={page === 'browse'}>
            <BrowsePage />
          </PageHost>
          <PageHost visible={page === 'settings'}>
            <SettingsPage />
          </PageHost>
          <PageHost visible={page === 'reading'}>
            <ReadingPage />
          </PageHost>
          <PageHost visible={page === 'favorites'}>
            <FavoritesPage />
          </PageHost>
          {/* 动态入口默认关闭：连保活页都不创建，开启瞬间再挂载（§14.27） */}
          {showFeed ? (
            <PageHost visible={page === 'feed'}>
              <PlaceholderPage icon="zap" milestone="M4" note="动态聚合入口尚未实现" />
            </PageHost>
          ) : null}
          <PageHost visible={page === 'browser'}>
            <BrowserPage active={page === 'browser'} />
          </PageHost>
          {!ready ? <div className="state-box">正在初始化…</div> : null}
          <TransferBanner />
        </main>
      </div>
      {IMMERSIVE_ROUTES.map((route) => (
        <div className="immersive-route" data-route={route.id} key={route.id} aria-hidden="true">
          <div className="immersive-placeholder">
            <span className="big">
              <Icon name={route.icon} size={44} />
            </span>
            <div>{route.title}</div>
            <div className="tagline">{route.note}</div>
          </div>
        </div>
      ))}
      {viewer ? (
        viewer.kind === 'text' ? (
          <TextViewer key={`text|${viewer.connId}|${viewer.path}`} target={viewer} />
        ) : viewer.kind === 'novel' ? (
          <NovelReader key={`novel|${viewer.connId}|${viewer.path}`} target={viewer} />
        ) : viewer.kind === 'comic' ? (
          <ComicReader key={`comic|${viewer.connId}|${viewer.path}`} target={viewer} />
        ) : viewer.kind === 'html' ? (
          <HtmlViewer key={`html|${viewer.connId}|${viewer.path}`} target={viewer} />
        ) : (
          <ImageViewer key={`image|${viewer.connId}|${viewer.path}`} target={viewer} />
        )
      ) : null}
      <PlayerLayer />
      <OpeningOverlay />
      <DownloadsPanel />
      <Toasts />
      <ShortcutCheatSheet />
      <ConfirmHost />
      {locked ? <LockScreen /> : null}
      <WindowControls />
    </div>
  )
}

function PageHost({ visible, children }: { visible: boolean; children: ReactNode }): JSX.Element {
  return <div className={visible ? 'page-host' : 'page-host hidden'}>{children}</div>
}
