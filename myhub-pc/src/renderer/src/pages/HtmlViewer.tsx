import { useCallback, useEffect, useRef, useState } from 'react'
import type { HtmlPreviewSession } from '@shared/types'
import { api, errorText } from '../lib/api'
import { Icon } from '../lib/icons'
import { baseName } from '../lib/paths'
import { useApp, type ViewerTarget } from '../store/app-store'

/**
 * 网页预览（参照 iOS HTMLPreviewView）：站点根 = HTML 所在目录，由主进程回环静态服务
 * 按需读取同目录资源（css/js/图片/字体等），渲染层 iframe 直接显示；不得访问 Node。
 */
export function HtmlViewer({ target }: { target: ViewerTarget }): JSX.Element {
  const closeViewer = useApp((state) => state.closeViewer)
  const isMac = api.platform.isMac
  const [session, setSession] = useState<HtmlPreviewSession | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [reloadToken, setReloadToken] = useState(0)

  const sessionIdRef = useRef<string | null>(null)
  const sequence = useRef(0)

  const start = useCallback(async (): Promise<void> => {
    const seq = ++sequence.current
    setError('')
    setLoading(true)
    try {
      const outcome = await api.htmlPreview.open(target.connId, target.path)
      if (seq !== sequence.current) {
        // StrictMode 双挂载或已切走：迟到的会话立即释放，避免端口悬挂
        if (outcome.ok) void api.htmlPreview.close(outcome.data.id)
        return
      }
      if (!outcome.ok) {
        setSession(null)
        setLoading(false)
        setError(`${outcome.error.message}（${outcome.error.code}）`)
        return
      }
      sessionIdRef.current = outcome.data.id
      setSession(outcome.data)
    } catch (startError) {
      if (seq !== sequence.current) return
      setSession(null)
      setLoading(false)
      setError(errorText(startError))
    } finally {
      // 会话已就绪（或已确定失败），撤掉「正在打开」提示，后续由查看器自身展示加载态
      if (seq === sequence.current) useApp.getState().finishOpening()
    }
  }, [target.connId, target.path])

  useEffect(() => {
    void start()
    return () => {
      sequence.current += 1
      const id = sessionIdRef.current
      sessionIdRef.current = null
      if (id) void api.htmlPreview.close(id)
    }
  }, [start])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeViewer()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [closeViewer])

  const reload = useCallback((): void => {
    if (!session) {
      void start()
      return
    }
    setError('')
    setLoading(true)
    setReloadToken((value) => value + 1)
  }, [session, start])

  return (
    <div className={isMac ? 'viewer viewer-html mac' : 'viewer viewer-html'}>
      <div className={isMac ? 'viewer-bar mac' : 'viewer-bar'}>
        <button type="button" className="tbtn" title="返回（Esc）" onClick={closeViewer}>
          <Icon name="arrow-left" size={16} />
        </button>
        <span className="viewer-title" title={target.path}>
          {baseName(target.path)}
        </span>
        <span className="faint" style={{ fontSize: 11 }}>
          网页预览
        </span>
        <span className="grow" />
        <button type="button" className="tbtn" title="刷新" disabled={!session} onClick={reload}>
          <Icon name="refresh" size={15} />
        </button>
        <button type="button" className="tbtn" title="关闭（Esc）" onClick={closeViewer}>
          <Icon name="x" size={16} />
        </button>
      </div>

      <div className="html-stage">
        {session ? (
          <>
            <iframe
              key={reloadToken}
              className="html-frame"
              title={session.name}
              src={session.url}
              sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-popups"
              onLoad={() => {
                setLoading(false)
                useApp.getState().finishOpening()
              }}
            />
            {loading ? (
              <div className="html-loading">
                <span className="spinner-ring" />
                <span>正在加载网页…</span>
              </div>
            ) : null}
          </>
        ) : error ? (
          <div className="html-error">
            <Icon name="alert" size={36} />
            <div className="html-error-title">网页打开失败</div>
            <div className="html-error-message">{error}</div>
            <div className="html-error-actions">
              <button type="button" className="btn pri sm" onClick={() => void start()}>
                重试
              </button>
              <button type="button" className="btn sm" onClick={closeViewer}>
                关闭
              </button>
            </div>
          </div>
        ) : (
          <div className="html-loading">
            <span className="spinner-ring" />
            <span>正在加载网页…</span>
          </div>
        )}
      </div>
    </div>
  )
}
