import { useCallback, useEffect, useMemo, useState } from 'react'
import type { FileEntry } from '@shared/types'
import { CONNECTION_TYPE_LABEL } from '@shared/constants'
import { api, errorText } from '../lib/api'
import { Icon } from '../lib/icons'
import { baseName, parentPath } from '../lib/paths'
import { useApp } from '../store/app-store'
import { handleRemovedMedia } from '../store/player-store'
import { Modal } from './Modal'

interface TargetPickerProps {
  mode: 'move' | 'copy'
  sourceConnId: string
  sources: string[]
  onClose: () => void
  onDone: () => void
}

/** 目标目录选择器（PC-104）：可切连接源、可新建文件夹 */
export function TargetPicker({
  mode,
  sourceConnId,
  sources,
  onClose,
  onDone
}: TargetPickerProps): JSX.Element {
  const connections = useApp((state) => state.connections)
  const toast = useApp((state) => state.toast)

  const [connId, setConnId] = useState(sourceConnId)
  const [dir, setDir] = useState('/')
  const [entries, setEntries] = useState<FileEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [newName, setNewName] = useState('')

  const enabled = useMemo(() => connections.filter((item) => item.enabled), [connections])
  const current = enabled.find((item) => item.id === connId) ?? null
  const dirs = useMemo(() => entries.filter((entry) => entry.isDir), [entries])

  const load = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError('')
    try {
      const outcome = await api.files.list(connId, dir, false)
      if (!outcome.ok) {
        setEntries([])
        setError(outcome.error.message)
        return
      }
      setEntries(outcome.data.entries)
    } catch (loadError) {
      setError(errorText(loadError))
    } finally {
      setLoading(false)
    }
  }, [connId, dir])

  useEffect(() => {
    void load()
  }, [load])

  const createFolder = async (): Promise<void> => {
    const name = newName.trim()
    if (!name) return
    const outcome = await api.files.mkdir(connId, dir, name)
    if (!outcome.ok) {
      toast(outcome.error.message, 'error')
      return
    }
    setNewName('')
    await load()
  }

  const confirm = async (): Promise<void> => {
    setBusy(true)
    try {
      const outcome =
        mode === 'move'
          ? await api.files.move(sourceConnId, sources, connId, dir)
          : await api.files.copy(sourceConnId, sources, connId, dir)
      if (!outcome.ok) {
        toast(outcome.error.message, 'error')
        return
      }
      if (mode === 'move') handleRemovedMedia(sourceConnId, sources)
      toast(`${mode === 'move' ? '移动' : '复制'}完成 ${outcome.data.count} 项`)
      onDone()
      onClose()
    } finally {
      setBusy(false)
    }
  }

  const title = dir === '/' ? (current?.name ?? '根目录') : baseName(dir)

  return (
    <Modal
      title={mode === 'move' ? '移动到…' : '复制到…'}
      wide
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn gh" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn pri" onClick={() => void confirm()} disabled={busy}>
            {busy ? '处理中…' : mode === 'move' ? '移动到此' : '复制到此'}
          </button>
        </>
      }
    >
      <div className="row" style={{ marginBottom: 10 }}>
        <select
          className="picker-select"
          value={connId}
          onChange={(event) => {
            setConnId(event.target.value)
            setDir('/')
          }}
        >
          {enabled.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name} · {CONNECTION_TYPE_LABEL[item.type]}
            </option>
          ))}
        </select>
        <span className="grow" />
        <button
          type="button"
          className="tbtn"
          title="上一级"
          disabled={dir === '/'}
          onClick={() => setDir(parentPath(dir))}
        >
          <Icon name="arrow-left" size={15} />
        </button>
        <button type="button" className="tbtn" title="根目录" onClick={() => setDir('/')}>
          <Icon name="hard-drive" size={15} />
        </button>
      </div>

      <div className="picker-path mono">
        {dir === '/' ? (current?.name ?? '/') : `${current?.name ?? ''}${dir}`}
      </div>

      <div className="picker-list">
        {loading ? (
          <div className="picker-empty">正在加载…</div>
        ) : error ? (
          <div className="picker-empty" style={{ color: 'var(--danger)' }}>
            {error}
          </div>
        ) : dirs.length === 0 ? (
          <div className="picker-empty">此目录下没有子文件夹，可直接选择当前位置</div>
        ) : (
          dirs.map((entry) => (
            <button
              key={entry.path}
              type="button"
              className="picker-row"
              onClick={() => setDir(entry.path)}
            >
              <Icon name="folder" size={16} />
              <span>{entry.name}</span>
            </button>
          ))
        )}
      </div>

      <div className="row" style={{ marginTop: 10 }}>
        <input
          className="picker-input"
          type="text"
          placeholder="新建文件夹名称"
          value={newName}
          onChange={(event) => setNewName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void createFolder()
          }}
        />
        <button
          type="button"
          className="btn gh sm"
          onClick={() => void createFolder()}
          disabled={!newName.trim()}
        >
          <Icon name="plus" size={13} />
          新建
        </button>
      </div>

      <div className="hint" style={{ marginTop: 10 }}>
        当前位置：{title}
      </div>
    </Modal>
  )
}
