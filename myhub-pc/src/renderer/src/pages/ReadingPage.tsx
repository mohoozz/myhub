import { useEffect, useMemo, useState, type CSSProperties, type MouseEvent } from 'react'
import type { ProgressSnapshot, ReadingProgressItem } from '@shared/types'
import { MEDIA_TYPE_LABEL, extOf } from '@shared/constants'
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatPercent,
  formatRelativeTime
} from '@shared/format'
import { api } from '../lib/api'
import { confirmDialog } from '../lib/confirm'
import { Icon, type IconName } from '../lib/icons'
import { baseName } from '../lib/paths'
import { isEditableTarget } from '../lib/use-shortcuts'
import { useApp } from '../store/app-store'
import { handleRemovedMedia, usePlayer } from '../store/player-store'
import { ContextMenu, type MenuEntry } from '../components/ContextMenu'
import { Cover } from '../components/Cover'
import { PlayingBars, usePlayingKey } from '../components/PlayingBars'
import { ProgressRing, progressFillStyle, useProgressStyle } from '../components/ProgressIndicator'
import { Modal } from '../components/Modal'

const TYPE_ICON: Record<ReadingProgressItem['mediaType'], IconName> = {
  video: 'film',
  audio: 'music',
  novel: 'book-open',
  comic: 'comic',
  image: 'image',
  text: 'file-text',
  html: 'globe',
  other: 'file-text'
}

function isHtmlRecord(item: ReadingProgressItem): boolean {
  if (item.mediaType === 'html') return true
  const ext = extOf(item.filePath)
  return ext === 'html' || ext === 'htm'
}

function iconOf(item: ReadingProgressItem): IconName {
  if (isHtmlRecord(item)) return TYPE_ICON.html
  return TYPE_ICON[item.mediaType] ?? 'file-text'
}

function keyOf(item: ReadingProgressItem): string {
  return `${item.connectionID}|${item.filePath}`
}

function titleOf(item: ReadingProgressItem): string {
  return item.title || baseName(item.filePath)
}

/** 已读完文案分流：视频「已看完」/ 音频「已听完」/ 其余「已读完」 */
function progressText(item: ReadingProgressItem): string {
  if (!item.finished) return formatPercent(item.percent)
  if (item.mediaType === 'video') return '已看完'
  if (item.mediaType === 'audio') return '已听完'
  return '已读完'
}

/** 续接动作文案：媒体播/听、图片查看，其余按阅读处理，避免 mp3 也显示「继续阅读」 */
function resumeActionText(item: ReadingProgressItem): string {
  if (item.mediaType === 'video') return '继续播放'
  if (item.mediaType === 'audio') return '继续收听'
  if (item.mediaType === 'image') return '继续查看'
  return '继续阅读'
}

function resumeText(item: ReadingProgressItem): string {
  if (item.mediaType === 'video' || item.mediaType === 'audio') {
    return item.resumeAt && item.resumeAt > 0 ? formatDuration(item.resumeAt) : '从头开始'
  }
  if (item.mediaType === 'novel' && item.chapterIndex !== undefined) {
    return `第 ${item.chapterIndex + 1} 章`
  }
  if (item.mediaType === 'comic' && item.pageIndex !== undefined) {
    return `第 ${item.pageIndex + 1} 页`
  }
  return '—'
}

/** 正在阅读（PC-209）：封面 / 进度 / 续读入口 / 多选与批量操作 */
export function ReadingPage(): JSX.Element {
  const reading = useApp((state) => state.reading)
  const viewMode = useApp((state) => state.settings['reading.viewMode'])
  const progressStyle = useProgressStyle()
  const fileNameLines = useApp((state) => state.settings['browse.fileNameLines'])
  const loadCovers = useApp((state) => state.settings['browse.loadCovers'])
  const setSetting = useApp((state) => state.setSetting)
  const refreshReading = useApp((state) => state.refreshReading)
  const requestLocate = useApp((state) => state.requestLocate)
  const navigate = useApp((state) => state.navigate)
  const openViewer = useApp((state) => state.openViewer)
  const toast = useApp((state) => state.toast)
  const page = useApp((state) => state.page)

  const [selection, setSelection] = useState<Set<string>>(new Set())
  const [anchor, setAnchor] = useState<string | null>(null)
  const [multiMode, setMultiMode] = useState(false)
  const [menu, setMenu] = useState<{ x: number; y: number; item: ReadingProgressItem } | null>(null)
  const [properties, setProperties] = useState<ReadingProgressItem | null>(null)

  // 仅在本页可见时响应 Esc，避免保活页面抢走其他页面的按键
  useEffect(() => {
    if (!multiMode || page !== 'reading') return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || isEditableTarget(event.target)) return
      event.preventDefault()
      setMultiMode(false)
      setSelection(new Set())
      setAnchor(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [multiMode, page])

  const linesStyle = { '--name-lines': fileNameLines } as CSSProperties
  const playingKey = usePlayingKey()

  const selectedItems = useMemo(
    () => reading.filter((item) => selection.has(keyOf(item))),
    [reading, selection]
  )

  const clearSelection = (): void => {
    setSelection(new Set())
    setAnchor(null)
  }

  const exitMulti = (): void => {
    setMultiMode(false)
    clearSelection()
  }

  const toggleSelected = (key: string): void => {
    setSelection((current) => {
      const next = new Set(current)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const selectRange = (key: string): void => {
    if (!anchor) {
      setSelection(new Set([key]))
      setAnchor(key)
      return
    }
    const from = reading.findIndex((item) => keyOf(item) === anchor)
    const to = reading.findIndex((item) => keyOf(item) === key)
    if (from < 0 || to < 0) {
      setSelection(new Set([key]))
      setAnchor(key)
      return
    }
    const [start, end] = from <= to ? [from, to] : [to, from]
    setSelection(new Set(reading.slice(start, end + 1).map(keyOf)))
  }

  const selectAll = (): void => {
    setMultiMode(true)
    setSelection(new Set(reading.map(keyOf)))
  }

  const open = (item: ReadingProgressItem): void => {
    if (item.mediaType === 'video' || item.mediaType === 'audio') {
      const options =
        !item.finished && item.resumeAt && item.resumeAt > 0 ? { startAt: item.resumeAt } : {}
      void usePlayer.getState().open(item.connectionID, item.filePath, options)
      return
    }
    if (item.mediaType === 'novel') {
      openViewer({ kind: 'novel', connId: item.connectionID, path: item.filePath })
      return
    }
    if (item.mediaType === 'comic') {
      openViewer({ kind: 'comic', connId: item.connectionID, path: item.filePath })
      return
    }
    if (item.mediaType === 'text') {
      openViewer({ kind: 'text', connId: item.connectionID, path: item.filePath })
      return
    }
    if (isHtmlRecord(item)) {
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
    toast('该类型暂不支持恢复阅读')
  }

  const locate = (item: ReadingProgressItem): void => {
    requestLocate(item.connectionID, item.filePath)
    navigate('browse')
  }

  const onItemClick = (item: ReadingProgressItem, event: MouseEvent<HTMLDivElement>): void => {
    const key = keyOf(item)
    if (event.ctrlKey || event.metaKey) {
      setMultiMode(true)
      toggleSelected(key)
      setAnchor(key)
      return
    }
    if (event.shiftKey) {
      setMultiMode(true)
      selectRange(key)
      return
    }
    if (multiMode) {
      toggleSelected(key)
      setAnchor(key)
      return
    }
    open(item)
  }

  const undoRemoveRecords = async (snapshot: ProgressSnapshot[]): Promise<void> => {
    const outcome = await api.progress.restore(snapshot)
    if (!outcome.ok) {
      toast(`撤销失败：${outcome.error.message}`, 'error')
      return
    }
    await refreshReading()
    toast(
      outcome.data.restored > 0
        ? `已恢复 ${outcome.data.restored} 条阅读记录`
        : '这些阅读记录已存在'
    )
  }

  const removeRecords = async (targets: ReadingProgressItem[]): Promise<void> => {
    if (targets.length === 0) return
    const outcome = await api.progress.remove(
      targets.map((item) => ({ connId: item.connectionID, path: item.filePath }))
    )
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    exitMulti()
    await refreshReading()
    const snapshot = outcome.data.snapshot
    toast(
      `已删除 ${outcome.data.removed} 条阅读记录`,
      'info',
      snapshot.length > 0
        ? { label: '撤销', run: () => void undoRemoveRecords(snapshot) }
        : undefined
    )
  }

  const removeSources = async (targets: ReadingProgressItem[]): Promise<void> => {
    if (targets.length === 0) return
    const confirmed = await confirmDialog({
      title: '删除源文件',
      message:
        targets.length === 1
          ? `将「${titleOf(targets[0])}」的源文件移入回收站。\n该文件的阅读记录也会一并移除。`
          : `将选中的 ${targets.length} 个源文件移入回收站。\n对应的阅读记录也会一并移除。`,
      confirmText: '移入回收站',
      danger: true
    })
    if (!confirmed) return
    const groups = new Map<string, string[]>()
    for (const item of targets) {
      const list = groups.get(item.connectionID) ?? []
      list.push(item.filePath)
      groups.set(item.connectionID, list)
    }
    let removed = 0
    const failures: string[] = []
    for (const [connId, paths] of groups) {
      const outcome = await api.files.remove(connId, paths)
      if (!outcome.ok) {
        failures.push(outcome.error.message)
        continue
      }
      removed += outcome.data.trashed.length
      if (outcome.data.trashed.length > 0) {
        handleRemovedMedia(
          connId,
          outcome.data.trashed.map((item) => item.originalPath)
        )
      }
      if (outcome.data.failed.length > 0) failures.push(outcome.data.failed[0].message)
    }
    exitMulti()
    await refreshReading()
    if (failures.length > 0) {
      toast(`已移入回收站 ${removed} 项，${failures.length} 项失败：${failures[0]}`, 'error')
    } else {
      toast(`已移入回收站 ${removed} 项`)
    }
  }

  const menuEntries = (item: ReadingProgressItem): MenuEntry[] => [
    { label: resumeActionText(item), icon: 'play', onClick: () => open(item) },
    { label: '定位到原路径', icon: 'target', onClick: () => locate(item) },
    { label: '属性', icon: 'info', onClick: () => setProperties(item) },
    { separator: true },
    {
      label: '删除阅读记录',
      icon: 'trash',
      danger: true,
      onClick: () => void removeRecords([item])
    },
    { label: '删除源文件', icon: 'trash', danger: true, onClick: () => void removeSources([item]) }
  ]

  const openMenu = (item: ReadingProgressItem, x: number, y: number): void => {
    const key = keyOf(item)
    if (!selection.has(key)) {
      setSelection(new Set([key]))
      setAnchor(key)
    }
    setMenu({ x, y, item })
  }

  const renderCover = (item: ReadingProgressItem, iconSize: number): JSX.Element =>
    loadCovers && item.cover ? (
      <img className="reading-cover-img" src={item.cover} alt="" loading="lazy" draggable={false} />
    ) : (
      <Cover
        connId={item.connectionID}
        path={item.filePath}
        size={item.fileSize}
        modTime={item.modTime}
        icon={iconOf(item)}
        iconSize={iconSize}
      />
    )

  return (
    <div className="page-pane">
      <div className="toolbar">
        <span className="dir-title">正在阅读</span>
        <span className="faint" style={{ fontSize: 11 }}>
          {reading.length} 项
        </span>
        <span className="grow" />
        <button
          type="button"
          className="tbtn"
          title={viewMode === 'grid' ? '切换为列表' : '切换为网格'}
          onClick={() => void setSetting('reading.viewMode', viewMode === 'grid' ? 'list' : 'grid')}
        >
          <Icon name={viewMode === 'grid' ? 'list' : 'grid'} size={16} />
        </button>
        <button
          type="button"
          className={multiMode ? 'tbtn on' : 'tbtn'}
          title={multiMode ? '退出多选（Esc）' : '多选'}
          onClick={() => (multiMode ? exitMulti() : setMultiMode(true))}
        >
          <Icon name="check-square" size={16} />
        </button>
        <button type="button" className="tbtn" title="刷新" onClick={() => void refreshReading()}>
          <Icon name="refresh" size={16} />
        </button>
      </div>

      <div
        className="scroll reading-scroll"
        onMouseDown={(event) => {
          const target = event.target as HTMLElement
          if (target.closest('.gcard, .lrow, button')) return
          if (multiMode) clearSelection()
        }}
      >
        {reading.length === 0 ? (
          <div className="state-box">
            <span className="big">
              <Icon name="book" size={38} />
            </span>
            <div>还没有阅读记录</div>
            <div className="detail">
              在浏览页打开视频、音频、小说或漫画，进度会自动出现在这里；点一下即可从上次的位置继续。
            </div>
          </div>
        ) : viewMode === 'grid' ? (
          <div className={multiMode ? 'grid multi' : 'grid'} style={linesStyle}>
            {reading.map((item) => {
              const key = keyOf(item)
              const selected = selection.has(key)
              const playing = playingKey === key
              return (
                <div
                  key={key}
                  className={[
                    'gcard',
                    'reading-card',
                    selected ? 'sel' : '',
                    item.finished ? 'finished' : '',
                    playing ? 'playing' : ''
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  style={
                    progressStyle === 'bar'
                      ? progressFillStyle(item.percent, item.finished)
                      : undefined
                  }
                  title={`${titleOf(item)}\n${item.connectionName}${item.filePath}`}
                  onClick={(event) => onItemClick(item, event)}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    openMenu(item, event.clientX, event.clientY)
                  }}
                >
                  <div className="cover">
                    {renderCover(item, 34)}
                    {playing ? (
                      <span className="play-badge">
                        <PlayingBars />
                      </span>
                    ) : null}
                    {multiMode ? (
                      <span className={selected ? 'pick-mark on' : 'pick-mark'}>
                        {selected ? <Icon name="check" size={11} /> : null}
                      </span>
                    ) : null}
                  </div>
                  <div className="cname">{titleOf(item)}</div>
                  <div className="reading-foot">
                    {progressStyle === 'bar' ? (
                      <span className={item.finished ? 'reading-pct finished' : 'reading-pct'}>
                        {progressText(item)}
                      </span>
                    ) : (
                      <div className="reading-progress">
                        <ProgressRing percent={item.percent} finished={item.finished} />
                        <span className={item.finished ? 'reading-pct finished' : 'reading-pct'}>
                          {progressText(item)}
                        </span>
                      </div>
                    )}
                    <span className="reading-when">{formatRelativeTime(item.updatedAt)}</span>
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className={multiMode ? 'list multi' : 'list'} style={linesStyle}>
            {reading.map((item) => {
              const key = keyOf(item)
              const selected = selection.has(key)
              const playing = playingKey === key
              return (
                <div
                  key={key}
                  className={[
                    'lrow',
                    'reading-row',
                    selected ? 'sel' : '',
                    item.finished ? 'finished' : '',
                    playing ? 'playing' : ''
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  style={
                    progressStyle === 'bar'
                      ? progressFillStyle(item.percent, item.finished)
                      : undefined
                  }
                  title={`${titleOf(item)}\n${item.connectionName}${item.filePath}`}
                  onClick={(event) => onItemClick(item, event)}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    openMenu(item, event.clientX, event.clientY)
                  }}
                >
                  {multiMode ? (
                    <span className={selected ? 'pick-mark static on' : 'pick-mark static'}>
                      {selected ? <Icon name="check" size={11} /> : null}
                    </span>
                  ) : null}
                  <div className="thumb">{renderCover(item, 23)}</div>
                  <div className="meta">
                    <div className="n">{titleOf(item)}</div>
                    <div className="s">
                      <span>
                        {item.connectionName} · {formatRelativeTime(item.updatedAt)}
                      </span>
                    </div>
                  </div>
                  <div className="reading-progress compact">
                    {progressStyle === 'ring' ? (
                      <ProgressRing percent={item.percent} finished={item.finished} size={22} />
                    ) : null}
                    <span className={item.finished ? 'reading-pct finished' : 'reading-pct'}>
                      {progressText(item)}
                    </span>
                  </div>
                  {playing ? <PlayingBars /> : null}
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
              <span className="sel-hint">单击条目进行选择</span>
              <span className="grow" />
              <button
                type="button"
                className="btn gh sm"
                disabled={reading.length === 0}
                onClick={selectAll}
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
                  onClick={() => void removeRecords(selectedItems)}
                >
                  <Icon name="trash" size={13} />
                  删除记录
                </button>
                <button
                  type="button"
                  className="btn gh sm"
                  onClick={() => void removeSources(selectedItems)}
                >
                  <Icon name="trash" size={13} />
                  删除源文件
                </button>
                <button
                  type="button"
                  className="btn gh sm"
                  disabled={selectedItems.length !== 1}
                  onClick={() => selectedItems[0] && locate(selectedItems[0])}
                >
                  <Icon name="target" size={13} />
                  定位原路径
                </button>
              </div>
              <span className="grow" />
              <button type="button" className="btn sec sm" onClick={exitMulti}>
                退出多选
              </button>
            </>
          )}
        </div>
      ) : null}

      {menu ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          entries={menuEntries(menu.item)}
          onClose={() => setMenu(null)}
        />
      ) : null}

      {properties ? (
        <Modal
          title="阅读记录属性"
          onClose={() => setProperties(null)}
          footer={
            <>
              <button type="button" className="btn gh" onClick={() => locate(properties)}>
                定位到原路径
              </button>
              <button type="button" className="btn gh" onClick={() => setProperties(null)}>
                关闭
              </button>
            </>
          }
        >
          <div className="srow" style={{ padding: '6px 0' }}>
            <span className="lb">名称</span>
            <span className="mono">{titleOf(properties)}</span>
          </div>
          <div className="srow" style={{ padding: '6px 0' }}>
            <span className="lb">连接源</span>
            <span>{properties.connectionName}</span>
          </div>
          <div className="srow" style={{ padding: '6px 0' }}>
            <span className="lb">完整路径</span>
            <span className="mono">{properties.filePath}</span>
          </div>
          <div className="srow" style={{ padding: '6px 0' }}>
            <span className="lb">类型</span>
            <span>{MEDIA_TYPE_LABEL[properties.mediaType] ?? '文件'}</span>
          </div>
          <div className="srow" style={{ padding: '6px 0' }}>
            <span className="lb">大小</span>
            <span>{formatBytes(properties.fileSize)}</span>
          </div>
          <div className="srow" style={{ padding: '6px 0' }}>
            <span className="lb">进度</span>
            <span>
              {progressText(properties)}
              {properties.finished ? '' : ` · ${resumeText(properties)}`}
            </span>
          </div>
          <div className="srow" style={{ padding: '6px 0' }}>
            <span className="lb">最后阅读</span>
            <span>{formatDateTime(properties.updatedAt)}</span>
          </div>
        </Modal>
      ) : null}
    </div>
  )
}
