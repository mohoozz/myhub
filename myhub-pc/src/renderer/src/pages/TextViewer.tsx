import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { TextEncoding } from '@shared/types'
import { TEXT_EDIT_MAX_BYTES, extOf } from '@shared/constants'
import { formatBytes } from '@shared/format'
import { api, errorText } from '../lib/api'
import { Icon } from '../lib/icons'
import { baseName } from '../lib/paths'
import { useApp, type ViewerTarget } from '../store/app-store'

const ENCODING_LABEL: Record<TextEncoding, string> = {
  'utf-8': 'UTF-8',
  gbk: 'GBK',
  gb18030: 'GB18030',
  big5: 'Big5',
  'utf-16le': 'UTF-16 LE',
  'utf-16be': 'UTF-16 BE'
}

/**
 * 纯文本查看 / 编辑（PC-108）：512KB 分块懒加载、选中复制、Ctrl+F、字号调节；
 * 不计入阅读记录、不建章节索引。
 */
export function TextViewer({ target }: { target: ViewerTarget }): JSX.Element {
  const closeViewer = useApp((state) => state.closeViewer)
  const openViewer = useApp((state) => state.openViewer)
  const toast = useApp((state) => state.toast)
  const initialFont = useApp((state) => state.settings['reader.fontSize'])
  const isMac = api.platform.isMac
  const novelable = extOf(baseName(target.path)) === 'txt'

  const [segments, setSegments] = useState<string[]>([])
  const [total, setTotal] = useState(0)
  const [encoding, setEncoding] = useState<TextEncoding>('utf-8')
  const [eof, setEof] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [fontSize, setFontSize] = useState(initialFont)
  const [query, setQuery] = useState('')
  const [findOpen, setFindOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)

  const scrollRef = useRef<HTMLDivElement | null>(null)
  const findRef = useRef<HTMLInputElement | null>(null)
  const offsetRef = useRef(0)
  const loadingRef = useRef(false)
  const sequence = useRef(0)

  const reset = useCallback(() => {
    sequence.current += 1
    offsetRef.current = 0
    setSegments([])
    setTotal(0)
    setEof(false)
    setError('')
    setQuery('')
    setFindOpen(false)
    setEditing(false)
    setDraft('')
    setDirty(false)
  }, [])

  const loadNext = useCallback(async (): Promise<void> => {
    if (loadingRef.current) return
    const seq = sequence.current
    loadingRef.current = true
    setLoading(true)
    try {
      const outcome = await api.files.textChunk(target.connId, target.path, offsetRef.current)
      if (seq !== sequence.current) return
      if (!outcome.ok) {
        setError(`${outcome.error.message}（${outcome.error.code}）`)
        setEof(true)
        return
      }
      const chunk = outcome.data
      setEncoding(chunk.encoding)
      setTotal(chunk.total)
      setSegments((current) => (chunk.text ? [...current, chunk.text] : current))
      offsetRef.current = chunk.nextOffset
      setEof(chunk.eof || chunk.nextOffset <= chunk.offset)
    } catch (loadError) {
      if (seq === sequence.current) setError(errorText(loadError))
    } finally {
      if (seq === sequence.current) {
        setLoading(false)
        // 首块内容已到位（或已确定失败），撤掉「正在打开」提示
        useApp.getState().finishOpening()
      }
      loadingRef.current = false
    }
  }, [target.connId, target.path])

  useEffect(() => {
    reset()
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    const timer = window.setTimeout(() => void loadNext(), 0)
    return () => window.clearTimeout(timer)
  }, [target.connId, target.path, reset, loadNext])

  const loadAll = useCallback(async (): Promise<string> => {
    let text = segments.join('')
    let eofFlag = eof
    let offset = offsetRef.current
    while (!eofFlag) {
      const outcome = await api.files.textChunk(target.connId, target.path, offset)
      if (!outcome.ok) throw new Error(outcome.error.message)
      const chunk = outcome.data
      text += chunk.text
      offset = chunk.nextOffset
      eofFlag = chunk.eof || chunk.nextOffset <= chunk.offset
    }
    return text
  }, [segments, eof, target.connId, target.path])

  const toggleEdit = async (): Promise<void> => {
    if (editing) {
      setEditing(false)
      setDraft('')
      setDirty(false)
      return
    }
    if (total > TEXT_EDIT_MAX_BYTES) {
      toast(
        `文件 ${formatBytes(total)} 超过在线编辑上限 ${formatBytes(TEXT_EDIT_MAX_BYTES)}，仅支持查看`,
        'error'
      )
      return
    }
    try {
      const full = await loadAll()
      setDraft(full)
      setSegments([full])
      setEditing(true)
      setDirty(false)
    } catch (loadError) {
      toast(errorText(loadError), 'error')
    }
  }

  const openAsNovel = (): void => {
    if (dirty) {
      toast('有未保存的修改，请先保存或退出编辑', 'error')
      return
    }
    openViewer({ kind: 'novel', connId: target.connId, path: target.path })
  }

  const save = async (): Promise<void> => {
    setSaving(true)
    try {
      const outcome = await api.files.textSave(target.connId, target.path, draft, encoding)
      if (!outcome.ok) {
        toast(outcome.error.message, 'error')
        return
      }
      setSegments([draft])
      setDirty(false)
      setEditing(false)
      toast('已保存回源')
    } finally {
      setSaving(false)
    }
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (findOpen) {
          setFindOpen(false)
          setQuery('')
        } else if (!editing || !dirty) {
          closeViewer()
        }
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        setFindOpen(true)
        window.requestAnimationFrame(() => {
          findRef.current?.focus()
          findRef.current?.select()
        })
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [closeViewer, findOpen, editing, dirty])

  const matches = useMemo(() => {
    const needle = query.trim()
    if (!needle) return { count: 0 }
    let count = 0
    const lower = needle.toLowerCase()
    for (const segment of segments) {
      const hay = segment.toLowerCase()
      let index = hay.indexOf(lower)
      while (index >= 0) {
        count += 1
        index = hay.indexOf(lower, index + lower.length)
      }
    }
    return { count }
  }, [segments, query])

  useEffect(() => {
    if (!query.trim()) return
    window.requestAnimationFrame(() => {
      scrollRef.current?.querySelector('.tv-mark')?.scrollIntoView({ block: 'center' })
    })
  }, [query, segments.length])

  const onScroll = (): void => {
    const element = scrollRef.current
    if (!element || editing) return
    if (element.scrollHeight - element.scrollTop - element.clientHeight < 320) void loadNext()
  }

  const text = segments.join('')

  return (
    <div className={isMac ? 'viewer viewer-text mac' : 'viewer viewer-text'}>
      <div className={isMac ? 'viewer-bar mac' : 'viewer-bar'}>
        <button type="button" className="tbtn" title="返回（Esc）" onClick={closeViewer}>
          <Icon name="arrow-left" size={16} />
        </button>
        <span className="viewer-title" title={target.path}>
          {baseName(target.path)}
        </span>
        <span className="faint" style={{ fontSize: 11 }}>
          {ENCODING_LABEL[encoding]} · {formatBytes(total)}
          {dirty ? ' · 未保存' : ''}
        </span>
        <span className="grow" />
        {findOpen ? (
          <div className="tv-find">
            <Icon name="search" size={13} />
            <input
              ref={findRef}
              value={query}
              placeholder="查找…"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  setFindOpen(false)
                  setQuery('')
                }
              }}
            />
            <span className="faint" style={{ fontSize: 10.5 }}>
              {query.trim() ? `${matches.count} 处` : ''}
            </span>
          </div>
        ) : null}
        <div className="tv-font">
          <button
            type="button"
            className="tbtn"
            title="缩小字号"
            onClick={() => setFontSize((size) => Math.max(11, size - 1))}
          >
            <Icon name="minus" size={14} />
          </button>
          <span className="tv-font-size">{fontSize}</span>
          <button
            type="button"
            className="tbtn"
            title="放大字号"
            onClick={() => setFontSize((size) => Math.min(32, size + 1))}
          >
            <Icon name="plus" size={14} />
          </button>
        </div>
        <button
          type="button"
          className="tbtn"
          title="查找（Ctrl+F）"
          onClick={() => {
            setFindOpen(true)
            window.requestAnimationFrame(() => findRef.current?.focus())
          }}
        >
          <Icon name="search" size={15} />
        </button>
        {novelable ? (
          <button
            type="button"
            className="tbtn"
            title="以小说阅读器打开（分章 / 记忆进度）"
            onClick={openAsNovel}
          >
            <Icon name="book-open" size={15} />
          </button>
        ) : null}
        <button
          type="button"
          className={editing ? 'tbtn on' : 'tbtn'}
          title={editing ? '退出编辑' : '编辑'}
          onClick={() => void toggleEdit()}
        >
          <Icon name="edit" size={15} />
        </button>
        {editing ? (
          <button
            type="button"
            className="btn pri sm"
            onClick={() => void save()}
            disabled={saving || !dirty}
          >
            {saving ? '保存中…' : '保存'}
          </button>
        ) : null}
        <button type="button" className="tbtn" title="关闭（Esc）" onClick={closeViewer}>
          <Icon name="x" size={16} />
        </button>
      </div>

      {error ? <div className="viewer-error">{error}</div> : null}

      {editing ? (
        <textarea
          className="tv-editor"
          style={{ fontSize }}
          value={draft}
          spellCheck={false}
          onChange={(event) => {
            setDraft(event.target.value)
            setDirty(true)
          }}
        />
      ) : (
        <div className="viewer-scroll" ref={scrollRef} onScroll={onScroll}>
          {segments.length === 0 && loading ? (
            <div className="viewer-loading">正在加载…</div>
          ) : null}
          {segments.length > 0 ? (
            <pre className="tv-content" style={{ fontSize }}>
              {renderHighlighted(text, query)}
            </pre>
          ) : null}
          {loading && segments.length > 0 ? <div className="viewer-more">正在加载更多…</div> : null}
          {!loading && eof && segments.length === 0 && !error ? (
            <div className="viewer-loading">文件为空</div>
          ) : null}
        </div>
      )}
    </div>
  )
}

/** 查找高亮：只在有查询时切分，最多标记前 500 处避免极端文件卡顿 */
function renderHighlighted(text: string, query: string): JSX.Element | string {
  const needle = query.trim()
  if (!needle) return text
  const lowerText = text.toLowerCase()
  const lowerNeedle = needle.toLowerCase()
  const parts: JSX.Element[] = []
  let cursor = 0
  let index = lowerText.indexOf(lowerNeedle)
  let count = 0
  while (index >= 0 && count < 500) {
    if (index > cursor) parts.push(<span key={`t-${cursor}`}>{text.slice(cursor, index)}</span>)
    parts.push(
      <mark className="tv-mark" key={`m-${index}`}>
        {text.slice(index, index + needle.length)}
      </mark>
    )
    cursor = index + needle.length
    index = lowerText.indexOf(lowerNeedle, cursor)
    count += 1
  }
  if (cursor < text.length) parts.push(<span key="tail">{text.slice(cursor)}</span>)
  return <>{parts}</>
}
