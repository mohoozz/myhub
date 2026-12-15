import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react'
import type { FavoriteItem, TrashEntry } from '@shared/types'
import { extOf } from '@shared/constants'
import { formatBytes, formatDuration } from '@shared/format'
import { api, errorText } from '../lib/api'
import { confirmDialog } from '../lib/confirm'
import { Icon, type IconName } from '../lib/icons'
import { baseName } from '../lib/paths'
import { useApp } from '../store/app-store'
import { usePlayer } from '../store/player-store'
import { ContextMenu, type MenuEntry } from '../components/ContextMenu'
import { Cover } from '../components/Cover'
import { PlayingBars, playingKeyOf, usePlayingKey } from '../components/PlayingBars'

const TYPE_ICON: Record<FavoriteItem['mediaType'], IconName> = {
  video: 'film',
  audio: 'music',
  novel: 'book-open',
  comic: 'comic',
  image: 'image',
  text: 'file-text',
  html: 'globe',
  other: 'file-text'
}

function iconOf(item: FavoriteItem): IconName {
  return item.isDir ? 'folder' : (TYPE_ICON[item.mediaType] ?? 'file-text')
}

function captionOf(item: FavoriteItem): string {
  if (item.isDir) return '文件夹'
  // 已探测过的音视频：先给时长，再给体积（§14.3）
  if (item.duration && item.duration > 0) {
    return `${formatDuration(item.duration)} · ${formatBytes(item.size)}`
  }
  return formatBytes(item.size)
}

/** 收藏页（PC-107）：网格 / 列表、封面同源、点击进入与定位原路径 */
export function FavoritesPage(): JSX.Element {
  const favorites = useApp((state) => state.favorites)
  const viewMode = useApp((state) => state.settings['favorites.viewMode'])
  const fileNameLines = useApp((state) => state.settings['browse.fileNameLines'])
  const setSetting = useApp((state) => state.setSetting)
  const requestLocate = useApp((state) => state.requestLocate)
  const navigate = useApp((state) => state.navigate)
  const openViewer = useApp((state) => state.openViewer)
  const refreshFavorites = useApp((state) => state.refreshFavorites)
  const toast = useApp((state) => state.toast)
  const playingKey = usePlayingKey()

  const [menu, setMenu] = useState<{ x: number; y: number; item: FavoriteItem } | null>(null)

  const linesStyle = { '--name-lines': fileNameLines } as CSSProperties

  const open = (item: FavoriteItem): void => {
    if (item.isDir) {
      requestLocate(item.connectionID, item.filePath)
      navigate('browse')
      return
    }
    if (item.mediaType === 'text') {
      openViewer({ kind: 'text', connId: item.connectionID, path: item.filePath })
      return
    }
    if (item.mediaType === 'html' || extOf(item.name) === 'html' || extOf(item.name) === 'htm') {
      openViewer({ kind: 'html', connId: item.connectionID, path: item.filePath })
      return
    }
    if (item.mediaType === 'image') {
      openViewer({
        kind: 'image',
        connId: item.connectionID,
        path: item.filePath,
        list: [item.filePath],
        index: 0
      })
      return
    }
    if (item.mediaType === 'video' || item.mediaType === 'audio') {
      void usePlayer.getState().open(item.connectionID, item.filePath)
      return
    }
    toast('该文件暂不支持打开，可先「定位到原路径」')
  }

  const remove = async (item: FavoriteItem): Promise<void> => {
    const outcome = await api.favorites.remove(item.id)
    if (!outcome.ok) toast(outcome.error.message, 'error')
    else await refreshFavorites()
  }

  const locate = (item: FavoriteItem): void => {
    requestLocate(item.connectionID, item.filePath)
    navigate('browse')
  }

  const menuEntries = (item: FavoriteItem): MenuEntry[] => [
    { label: '打开', icon: 'play', onClick: () => open(item) },
    { label: '定位到原路径', icon: 'target', onClick: () => locate(item) },
    {
      label: '复制路径',
      icon: 'copy',
      onClick: () => {
        void navigator.clipboard.writeText(item.filePath).then(
          () => toast('已复制路径'),
          () => toast('复制失败', 'error')
        )
      }
    },
    { separator: true },
    { label: '取消收藏', icon: 'star', danger: true, onClick: () => void remove(item) }
  ]

  const sorted = useMemo(() => favorites, [favorites])

  return (
    <div className="page-pane">
      <div className="toolbar">
        <span className="faint" style={{ fontSize: 11 }}>
          {favorites.length} 项
        </span>
        <span className="grow" />
        <button
          type="button"
          className="tbtn"
          title={viewMode === 'grid' ? '切换为列表' : '切换为网格'}
          onClick={() =>
            void setSetting('favorites.viewMode', viewMode === 'grid' ? 'list' : 'grid')
          }
        >
          <Icon name={viewMode === 'grid' ? 'list' : 'grid'} size={16} />
        </button>
      </div>

      <div className="scroll fav-scroll">
        {sorted.length === 0 ? (
          <div className="state-box">
            <span className="big">
              <Icon name="star" size={38} />
            </span>
            <div>还没有收藏</div>
            <div className="detail">
              在浏览页右键文件或文件夹即可收藏，收藏与浏览页星标实时同步。
            </div>
          </div>
        ) : viewMode === 'grid' ? (
          <div className="grid" style={linesStyle}>
            {sorted.map((item) => {
              const playing = playingKey === playingKeyOf(item.connectionID, item.filePath)
              return (
                <div
                  key={item.id}
                  className={playing ? 'gcard playing' : 'gcard'}
                  onClick={() => open(item)}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    setMenu({ x: event.clientX, y: event.clientY, item })
                  }}
                  title={item.filePath}
                >
                  <div className="cover">
                    {item.connectionID && !item.isDir ? (
                      <Cover
                        connId={item.connectionID}
                        path={item.filePath}
                        size={item.size}
                        modTime={item.modTime}
                        icon={iconOf(item)}
                      />
                    ) : (
                      <Icon name={iconOf(item)} size={34} />
                    )}
                    {playing ? (
                      <span className="play-badge">
                        <PlayingBars />
                      </span>
                    ) : null}
                    <span className="badge-kind star-badge">
                      <Icon name="star" size={10} />
                    </span>
                  </div>
                  <div className="cname">{item.name || baseName(item.filePath)}</div>
                  <div className="ccap">
                    {item.connectionName} · {captionOf(item)}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="list" style={linesStyle}>
            {sorted.map((item) => {
              const playing = playingKey === playingKeyOf(item.connectionID, item.filePath)
              return (
                <div
                  key={item.id}
                  className={playing ? 'lrow playing' : 'lrow'}
                  onClick={() => open(item)}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    setMenu({ x: event.clientX, y: event.clientY, item })
                  }}
                  title={item.filePath}
                >
                  <div className="thumb">
                    {item.connectionID && !item.isDir ? (
                      <Cover
                        connId={item.connectionID}
                        path={item.filePath}
                        size={item.size}
                        modTime={item.modTime}
                        icon={iconOf(item)}
                        iconSize={23}
                      />
                    ) : (
                      <Icon name={iconOf(item)} size={23} />
                    )}
                  </div>
                  <div className="meta">
                    <div className="n">{item.name || baseName(item.filePath)}</div>
                    <div className="s">
                      {item.connectionName} · {captionOf(item)}
                    </div>
                  </div>
                  {playing ? <PlayingBars /> : null}
                  <button
                    type="button"
                    className="tbtn"
                    title="取消收藏"
                    onClick={(event) => {
                      event.stopPropagation()
                      void remove(item)
                    }}
                  >
                    <Icon name="star" size={15} />
                  </button>
                </div>
              )
            })}
          </div>
        )}
        <div className="bottom-safe" aria-hidden="true" />
      </div>

      {menu ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          entries={menuEntries(menu.item)}
          onClose={() => setMenu(null)}
        />
      ) : null}
    </div>
  )
}

/** 回收站面板（PC-106）：列表 / 还原 / 彻底删除 / 清空 / 过期静默清理 */
export function TrashPanel(): JSX.Element {
  const connections = useApp((state) => state.connections)
  const toast = useApp((state) => state.toast)
  const [connId, setConnId] = useState('')
  const [entries, setEntries] = useState<TrashEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<Set<string>>(new Set())

  const enabled = useMemo(() => connections.filter((item) => item.enabled), [connections])

  const load = useCallback(async (targetConn: string): Promise<void> => {
    if (!targetConn) return
    setLoading(true)
    setError('')
    try {
      await api.files.autoCleanTrash(targetConn)
      const outcome = await api.files.trashList(targetConn)
      if (!outcome.ok) {
        setEntries([])
        setError(`${outcome.error.message}（${outcome.error.code}）`)
        return
      }
      setEntries(outcome.data)
      setSelected(new Set())
    } catch (loadError) {
      setError(errorText(loadError))
    } finally {
      setLoading(false)
    }
  }, [])

  // 进页面静默清理：默认选中第一个启用的连接源
  useEffect(() => {
    if (connId || enabled.length === 0) return
    const first = enabled[0].id
    setConnId(first)
    void load(first)
  }, [connId, enabled, load])

  const choose = (value: string): void => {
    setConnId(value)
    void load(value)
  }

  const restore = async (ids: string[]): Promise<void> => {
    if (ids.length === 0) return
    const outcome = await api.files.restoreTrash(connId, ids)
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    if (outcome.data.failed.length > 0) {
      toast(
        `已还原 ${outcome.data.restored} 项，失败 ${outcome.data.failed.length} 项：${outcome.data.failed[0].message}`,
        'error'
      )
    } else {
      toast(`已还原 ${outcome.data.restored} 项`)
    }
    await load(connId)
  }

  const purge = async (ids: string[]): Promise<void> => {
    if (ids.length === 0) return
    const confirmed = await confirmDialog({
      title: '彻底删除',
      message: `${ids.length} 项将从回收站中彻底删除。\n此操作不可恢复。`,
      confirmText: '彻底删除',
      danger: true
    })
    if (!confirmed) return
    const outcome = await api.files.purgeTrash(connId, ids)
    if (!outcome.ok) toast(outcome.error.message, 'error')
    else toast(`已彻底删除 ${outcome.data.count} 项`)
    await load(connId)
  }

  const empty = async (): Promise<void> => {
    const confirmed = await confirmDialog({
      title: '清空回收站',
      message: '回收站中的内容将被彻底删除。\n此操作不可恢复。',
      confirmText: '清空',
      danger: true
    })
    if (!confirmed) return
    const outcome = await api.files.emptyTrash(connId)
    if (!outcome.ok) toast(outcome.error.message, 'error')
    else toast(`已清空 ${outcome.data.count} 项`)
    await load(connId)
  }

  return (
    <div className="group">
      <div className="gh">回收站</div>
      <div className="srow">
        <span className="lb">
          连接源
          <small>删除的文件先进入连接源根目录下的 .trash，保留天数可在「存储与缓存」调整</small>
        </span>
        <select
          className="picker-select"
          value={connId}
          onChange={(event) => choose(event.target.value)}
        >
          <option value="">选择连接源…</option>
          {enabled.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </div>

      {connId ? (
        <>
          <div className="srow">
            <span className="lb">
              {loading ? '正在加载…' : `共 ${entries.length} 项`}
              {selected.size > 0 ? ` · 已选 ${selected.size}` : ''}
            </span>
            <div className="row">
              <button
                type="button"
                className="btn gh sm"
                disabled={selected.size === 0}
                onClick={() => void restore([...selected])}
              >
                还原
              </button>
              <button
                type="button"
                className="btn gh sm"
                disabled={selected.size === 0}
                onClick={() => void purge([...selected])}
              >
                彻底删除
              </button>
              <button
                type="button"
                className="btn gh sm"
                disabled={entries.length === 0}
                onClick={() => void empty()}
              >
                清空
              </button>
              <button type="button" className="btn gh sm" onClick={() => void load(connId)}>
                刷新
              </button>
            </div>
          </div>
          {error ? (
            <div className="srow" style={{ color: 'var(--danger)' }}>
              {error}
            </div>
          ) : null}
          {entries.length === 0 && !loading ? (
            <div className="srow faint">回收站是空的</div>
          ) : (
            <div className="trash-list">
              {entries.map((entry) => (
                <label key={entry.id} className="trash-row">
                  <input
                    type="checkbox"
                    checked={selected.has(entry.id)}
                    onChange={(event) => {
                      setSelected((current) => {
                        const next = new Set(current)
                        if (event.target.checked) next.add(entry.id)
                        else next.delete(entry.id)
                        return next
                      })
                    }}
                  />
                  <Icon name={entry.isDir ? 'folder' : 'file-text'} size={15} />
                  <span className="trash-name">{entry.name}</span>
                  <span className="trash-path mono">{entry.originalPath || '原路径未知'}</span>
                  <span className="faint">{formatBytes(entry.size)}</span>
                  <span className="faint">{new Date(entry.deletedAt).toLocaleString()}</span>
                  {entry.broken ? <span className="netchip">元数据缺失</span> : null}
                </label>
              ))}
            </div>
          )}
        </>
      ) : null}
    </div>
  )
}
