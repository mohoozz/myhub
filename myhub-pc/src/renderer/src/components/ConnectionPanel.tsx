import { forwardRef, useImperativeHandle, useState } from 'react'
import type { ConnectionView } from '@shared/types'
import { CONNECTION_TYPE_LABEL } from '@shared/constants'
import { api, errorText } from '../lib/api'
import { Icon, type IconName } from '../lib/icons'
import { useApp } from '../store/app-store'
import { ConnectionDialog } from './ConnectionDialog'
import { ContextMenu, type MenuEntry } from './ContextMenu'
import { Modal } from './Modal'

export interface ConnectionPanelHandle {
  openAdd(): void
}

interface ConnectionPanelProps {
  onOpen?: (connection: ConnectionView) => void
  activeId?: string | null
  onlyEnabled?: boolean
  emptyHint?: string
}

const TYPE_ICON: Record<ConnectionView['type'], IconName> = {
  local: 'hard-drive',
  webdav: 'cloud',
  smb: 'database'
}

function routeText(connection: ConnectionView): string {
  const state = connection.testState
  if (!state) return '未测试'
  if (state.ok) {
    if (state.route === 'internal') return '内网可达'
    if (state.route === 'external') return '外网可达'
    return '可达'
  }
  return state.message ? '连接失败' : '连接失败'
}

function routeDetail(connection: ConnectionView): string | null {
  const state = connection.testState
  if (!state || state.ok) return null
  return state.message ?? state.errorCode ?? null
}

function dotClass(connection: ConnectionView): string {
  const state = connection.testState
  if (!state) return 'dot'
  return state.ok ? 'dot ok' : 'dot bad'
}

function configHint(connection: ConnectionView): string {
  if (connection.type === 'local' && 'path' in connection.config) return connection.config.path
  if (connection.type === 'webdav' && 'baseURL' in connection.config) {
    return connection.config.baseURL
  }
  if (connection.type === 'smb' && 'share' in connection.config) {
    const smb = connection.config
    return `\\\\${smb.host}\\${smb.share}`
  }
  return ''
}

export const ConnectionPanel = forwardRef<ConnectionPanelHandle, ConnectionPanelProps>(
  function ConnectionPanel({ onOpen, activeId, onlyEnabled, emptyHint }, ref) {
    const connections = useApp((state) => state.connections)
    const refreshConnections = useApp((state) => state.refreshConnections)
    const toast = useApp((state) => state.toast)

    const [dialog, setDialog] = useState<{ editing: ConnectionView | null } | null>(null)
    const [deleting, setDeleting] = useState<ConnectionView | null>(null)
    const [menu, setMenu] = useState<{ x: number; y: number; connection: ConnectionView } | null>(
      null
    )
    const [testingId, setTestingId] = useState<string | null>(null)

    useImperativeHandle(ref, () => ({ openAdd: () => setDialog({ editing: null }) }), [])

    const visible = onlyEnabled
      ? connections.filter((connection) => connection.enabled)
      : connections

    const runTest = async (connection: ConnectionView): Promise<void> => {
      setTestingId(connection.id)
      try {
        const outcome = await api.connections.test(connection.id)
        if (!outcome.ok) throw new Error(outcome.error.message)
        toast(
          outcome.data.ok
            ? `${connection.name}：${routeText({ ...connection, testState: outcome.data })}（${outcome.data.latencyMs}ms）`
            : `${connection.name}：${outcome.data.message ?? '连接失败'}`
        )
      } catch (error) {
        toast(errorText(error), 'error')
      } finally {
        setTestingId(null)
      }
    }

    const toggleEnabled = async (connection: ConnectionView): Promise<void> => {
      const outcome = await api.connections.setEnabled(connection.id, !connection.enabled)
      if (!outcome.ok) toast(outcome.error.message, 'error')
      else await refreshConnections()
    }

    const confirmDelete = async (): Promise<void> => {
      if (!deleting) return
      const outcome = await api.connections.remove(deleting.id)
      setDeleting(null)
      if (!outcome.ok) {
        toast(outcome.error.message, 'error')
        return
      }
      toast(`已删除连接源「${deleting.name}」`)
      await refreshConnections()
    }

    const menuEntries = (connection: ConnectionView): MenuEntry[] => [
      {
        label: '编辑',
        icon: 'edit',
        onClick: () => setDialog({ editing: connection })
      },
      {
        label: '测试连接',
        icon: 'wifi',
        onClick: () => void runTest(connection)
      },
      {
        label: connection.enabled ? '停用' : '启用',
        icon: 'check',
        onClick: () => void toggleEnabled(connection)
      },
      { separator: true },
      {
        label: '删除',
        icon: 'trash',
        danger: true,
        onClick: () => setDeleting(connection)
      }
    ]

    return (
      <>
        <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 10 }}>
          <button type="button" className="btn sec sm" onClick={() => setDialog({ editing: null })}>
            <Icon name="plus" size={14} />
            添加连接源
          </button>
        </div>

        {visible.length === 0 ? (
          <div className="state-box">
            <span className="big">
              <Icon name="server" size={38} />
            </span>
            <div>{emptyHint ?? '还没有连接源'}</div>
            <div className="detail">
              添加本地目录、WebDAV 或 SMB 共享后即可开始浏览。所有凭据只保存在本机。
            </div>
          </div>
        ) : (
          visible.map((connection) => {
            const detail = routeDetail(connection)
            return (
              <div
                key={connection.id}
                className={[
                  'conn-card',
                  onOpen && connection.enabled ? 'clickable' : '',
                  connection.enabled ? '' : 'disabled',
                  activeId === connection.id ? 'active' : ''
                ]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => {
                  if (!onOpen || !connection.enabled) return
                  onOpen(connection)
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  setMenu({ x: event.clientX, y: event.clientY, connection })
                }}
              >
                <div className="ci">
                  <Icon name={TYPE_ICON[connection.type]} size={19} />
                </div>
                <div className="cbody">
                  <div className="cname">{connection.name}</div>
                  <div className="cmeta">
                    <span className={dotClass(connection)} />
                    <span>{CONNECTION_TYPE_LABEL[connection.type]}</span>
                    <span className="netchip">
                      {testingId === connection.id ? '测试中…' : routeText(connection)}
                    </span>
                    {connection.testState?.ok ? (
                      <span className="faint">{connection.testState.latencyMs}ms</span>
                    ) : null}
                    {!connection.enabled ? <span className="netchip">已停用</span> : null}
                  </div>
                  {detail ? (
                    <div className="faint" style={{ fontSize: 10.5, marginTop: 3 }}>
                      {detail}
                    </div>
                  ) : (
                    <div className="faint" style={{ fontSize: 10.5, marginTop: 3 }}>
                      {configHint(connection)}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="tbtn"
                  title="更多操作"
                  onClick={(event) => {
                    event.stopPropagation()
                    const rect = event.currentTarget.getBoundingClientRect()
                    setMenu({ x: rect.left, y: rect.bottom + 4, connection })
                  }}
                >
                  <Icon name="more" size={15} />
                </button>
              </div>
            )
          })
        )}

        {dialog ? (
          <ConnectionDialog
            editing={dialog.editing}
            onClose={() => setDialog(null)}
            onSaved={() => void refreshConnections()}
          />
        ) : null}

        {deleting ? (
          <Modal
            title="删除连接源"
            onClose={() => setDeleting(null)}
            footer={
              <>
                <button type="button" className="btn gh" onClick={() => setDeleting(null)}>
                  取消
                </button>
                <button type="button" className="btn danger" onClick={() => void confirmDelete()}>
                  删除
                </button>
              </>
            }
          >
            <div style={{ fontSize: 12.5, lineHeight: 1.8 }}>
              确定删除「{deleting.name}
              」？该连接的凭据、收藏、阅读记录与缓存将一并清除，且不可恢复。
            </div>
          </Modal>
        ) : null}

        {menu ? (
          <ContextMenu
            x={menu.x}
            y={menu.y}
            entries={menuEntries(menu.connection)}
            onClose={() => setMenu(null)}
          />
        ) : null}
      </>
    )
  }
)
