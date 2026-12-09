import { useState } from 'react'
import type {
  ConnectionConfig,
  ConnectionDraft,
  ConnectionType,
  ConnectionView,
  SMBConfig,
  WebDAVConfig
} from '@shared/types'
import { CONNECTION_TYPE_LABEL } from '@shared/constants'
import { api } from '../lib/api'
import { Modal } from './Modal'

export const TYPE_OPTIONS: ConnectionType[] = ['local', 'webdav', 'smb']

export interface ConnectionDialogProps {
  editing: ConnectionView | null
  onClose: () => void
  onSaved: (connection: ConnectionView) => void
}

const EMPTY_WEBDAV: WebDAVConfig = {
  baseURL: '',
  username: '',
  rootPath: '/',
  allowInsecureTLS: false
}

const EMPTY_SMB: SMBConfig = {
  host: '',
  share: '',
  username: '',
  domain: '',
  guest: false
}

function toConfig(connection: ConnectionView | null, type: ConnectionType) {
  if (connection && connection.type === type) return connection.config
  if (type === 'local') return { path: '' }
  if (type === 'webdav') return { ...EMPTY_WEBDAV }
  return { ...EMPTY_SMB }
}

export function ConnectionDialog({
  editing,
  onClose,
  onSaved
}: ConnectionDialogProps): JSX.Element {
  const [type, setType] = useState<ConnectionType>(editing?.type ?? 'local')
  const [name, setName] = useState(editing?.name ?? '')
  const [enabled, setEnabled] = useState(editing?.enabled ?? true)
  const [password, setPassword] = useState('')
  const [config, setConfig] = useState(() => toConfig(editing, editing?.type ?? 'local'))
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  const switchType = (next: ConnectionType): void => {
    setType(next)
    setConfig(toConfig(editing, next))
    setError('')
  }

  const patch = (partial: Record<string, unknown>): void => {
    setConfig((current) => ({ ...current, ...partial }) as ConnectionConfig)
  }

  const pickDirectory = async (): Promise<void> => {
    const outcome = await api.app.pickDirectory()
    if (outcome.ok && outcome.data) patch({ path: outcome.data })
    else if (!outcome.ok) setError(outcome.error.message)
  }

  const submit = async (): Promise<void> => {
    setError('')
    if (!name.trim()) {
      setError('请填写连接源名称')
      return
    }
    setSaving(true)
    const draft: ConnectionDraft = {
      ...(editing ? { id: editing.id } : {}),
      name: name.trim(),
      type,
      enabled,
      config,
      ...(password ? { password } : {})
    }
    const outcome = await api.connections.save(draft)
    setSaving(false)
    if (!outcome.ok) {
      setError(outcome.error.message)
      return
    }
    onSaved(outcome.data)
    onClose()
  }

  const isWebDAV = type === 'webdav'
  const isSMB = type === 'smb'
  const webdav = config as WebDAVConfig
  const smb = config as SMBConfig
  const local = config as { path: string }

  return (
    <Modal
      title={editing ? '编辑连接源' : '添加连接源'}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn gh" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn pri" onClick={() => void submit()} disabled={saving}>
            {saving ? '保存中…' : '保存'}
          </button>
        </>
      }
    >
      <div className="fld">
        <label>类型</label>
        <div className="seg">
          {TYPE_OPTIONS.map((option) => (
            <button
              key={option}
              type="button"
              className={option === type ? 'on' : ''}
              onClick={() => switchType(option)}
            >
              {CONNECTION_TYPE_LABEL[option]}
            </button>
          ))}
        </div>
      </div>

      <div className="fld">
        <label>名称</label>
        <input
          type="text"
          value={name}
          placeholder="例如：群晖 NAS"
          onChange={(event) => setName(event.target.value)}
        />
      </div>

      {type === 'local' && (
        <div className="fld">
          <label>本地目录</label>
          <div className="row">
            <input
              type="text"
              value={local.path}
              placeholder="D:\\Media"
              onChange={(event) => patch({ path: event.target.value })}
            />
            <button type="button" className="btn gh sm" onClick={() => void pickDirectory()}>
              选择…
            </button>
          </div>
        </div>
      )}

      {isWebDAV && (
        <>
          <div className="fld">
            <label>服务器地址</label>
            <input
              type="text"
              value={webdav.baseURL}
              placeholder="https://nas.example.com/dav"
              onChange={(event) => patch({ baseURL: event.target.value })}
            />
          </div>
          <div className="fld">
            <label>内网地址（可选）</label>
            <input
              type="text"
              value={webdav.internalBaseURL ?? ''}
              placeholder="http://192.168.1.10:5005/dav"
              onChange={(event) => patch({ internalBaseURL: event.target.value })}
            />
            <div className="hint">填写后走内外网竞速：内网优先，失败自动回退外网并冷却 8s</div>
          </div>
          <div className="fld-row">
            <div className="fld">
              <label>用户名</label>
              <input
                type="text"
                value={webdav.username}
                onChange={(event) => patch({ username: event.target.value })}
              />
            </div>
            <div className="fld">
              <label>密码</label>
              <input
                type="password"
                value={password}
                placeholder={editing?.hasCredential ? '已保存，留空表示不修改' : '可留空'}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
          </div>
          <div className="fld-row">
            <div className="fld">
              <label>根路径</label>
              <input
                type="text"
                value={webdav.rootPath}
                placeholder="/"
                onChange={(event) => patch({ rootPath: event.target.value })}
              />
            </div>
            <div className="fld">
              <label>自签证书</label>
              <div className="row" style={{ height: 34 }}>
                <button
                  type="button"
                  className={webdav.allowInsecureTLS ? 'toggle on' : 'toggle'}
                  onClick={() => patch({ allowInsecureTLS: !webdav.allowInsecureTLS })}
                  aria-pressed={webdav.allowInsecureTLS}
                  aria-label="信任自签证书"
                >
                  <i />
                </button>
                <span className="muted" style={{ fontSize: 11.5 }}>
                  {webdav.allowInsecureTLS ? '已信任（仅该连接源）' : '默认校验证书'}
                </span>
              </div>
            </div>
          </div>
        </>
      )}

      {isSMB && (
        <>
          <div className="fld-row">
            <div className="fld">
              <label>服务器</label>
              <input
                type="text"
                value={smb.host}
                placeholder="192.168.1.10"
                onChange={(event) => patch({ host: event.target.value })}
              />
            </div>
            <div className="fld" style={{ maxWidth: 110 }}>
              <label>端口</label>
              <input
                type="number"
                value={smb.port ?? 445}
                onChange={(event) => patch({ port: Number(event.target.value) || undefined })}
              />
            </div>
          </div>
          <div className="fld-row">
            <div className="fld">
              <label>共享名</label>
              <input
                type="text"
                value={smb.share}
                placeholder="Media"
                onChange={(event) => patch({ share: event.target.value })}
              />
            </div>
            <div className="fld">
              <label>域（可选）</label>
              <input
                type="text"
                value={smb.domain ?? ''}
                onChange={(event) => patch({ domain: event.target.value })}
              />
            </div>
          </div>
          <div className="fld-row">
            <div className="fld">
              <label>用户名</label>
              <input
                type="text"
                value={smb.username ?? ''}
                disabled={smb.guest}
                onChange={(event) => patch({ username: event.target.value })}
              />
            </div>
            <div className="fld">
              <label>密码</label>
              <input
                type="password"
                value={password}
                disabled={smb.guest}
                placeholder={editing?.hasCredential ? '已保存，留空表示不修改' : '可留空'}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
          </div>
          <div className="srow" style={{ padding: '4px 0' }}>
            <span className="lb">
              访客登录
              <small>无需账号密码（部分共享需开启来宾访问）</small>
            </span>
            <button
              type="button"
              className={smb.guest ? 'toggle on' : 'toggle'}
              onClick={() => patch({ guest: !smb.guest })}
              aria-pressed={smb.guest}
              aria-label="访客登录"
            >
              <i />
            </button>
          </div>
        </>
      )}

      <div className="srow" style={{ padding: '4px 0' }}>
        <span className="lb">
          启用该连接源
          <small>停用后浏览页不展示，路由与快捷键不占位</small>
        </span>
        <button
          type="button"
          className={enabled ? 'toggle on' : 'toggle'}
          onClick={() => setEnabled(!enabled)}
          aria-pressed={enabled}
          aria-label="启用连接源"
        >
          <i />
        </button>
      </div>

      {error ? (
        <div className="hint" style={{ color: 'var(--danger)', marginTop: 10 }}>
          {error}
        </div>
      ) : (
        <div className="hint" style={{ marginTop: 10 }}>
          保存后会自动执行一次连接测试；之后仅在手动测试或重启时重判。
        </div>
      )}
    </Modal>
  )
}
