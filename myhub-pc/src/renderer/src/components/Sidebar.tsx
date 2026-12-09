import { Icon, type IconName } from '../lib/icons'
import { useMediaQuery } from '../lib/use-media-query'
import { useApp, type PageId } from '../store/app-store'

interface NavDef {
  id: PageId
  label: string
  icon: IconName
}

const BASE_NAV: NavDef[] = [
  { id: 'reading', label: '阅读', icon: 'book' },
  { id: 'favorites', label: '收藏', icon: 'star' },
  { id: 'browse', label: '浏览', icon: 'folder' },
  { id: 'browser', label: '浏览器', icon: 'globe' },
  { id: 'settings', label: '设置', icon: 'settings' }
]

export function navItems(showFeed: boolean): NavDef[] {
  if (!showFeed) return BASE_NAV
  const next = [...BASE_NAV]
  next.splice(2, 0, { id: 'feed', label: '动态', icon: 'zap' })
  return next
}

export function Sidebar(): JSX.Element {
  const page = useApp((state) => state.page)
  const showFeed = useApp((state) => state.settings['browse.showFeedEntry'])
  const manualCollapsed = useApp((state) => state.settings['window.sidebarCollapsed'])
  const sidebarOpen = useApp((state) => state.sidebarOpen)
  const navigate = useApp((state) => state.navigate)

  const narrow = useMediaQuery('(max-width: 760px)')
  const autoCollapsed = useMediaQuery('(min-width: 761px) and (max-width: 1100px)')
  // <760 为抽屉形态，不套用折叠；761~1100 自动折叠；≥1100 由设置决定
  const collapsed = !narrow && (autoCollapsed || manualCollapsed)

  return (
    <aside
      className={['sidebar', collapsed ? 'collapsed' : '', sidebarOpen ? 'open' : '']
        .filter(Boolean)
        .join(' ')}
      data-collapsed={collapsed ? 'true' : 'false'}
    >
      {navItems(showFeed).map((item) => (
        <button
          key={item.id}
          type="button"
          className={item.id === page ? 'nav-item on' : 'nav-item'}
          onClick={() => navigate(item.id)}
          title={collapsed ? item.label : undefined}
        >
          <span className="icon">
            <Icon name={item.icon} size={17} />
          </span>
          <span className="nav-label">{item.label}</span>
        </button>
      ))}
      <div className="spacer" />
      <button
        type="button"
        className="profile"
        onClick={() => navigate('settings')}
        title={collapsed ? '本地账户' : undefined}
      >
        <span className="avatar">
          <Icon name="user" size={14} />
        </span>
        <span className="profile-text">本地账户</span>
      </button>
    </aside>
  )
}
