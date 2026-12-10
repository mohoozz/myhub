import { useEffect, useRef, useState } from 'react'
import type { SecurityStatus } from '@shared/types'
import { api } from '../lib/api'
import { Icon } from '../lib/icons'
import { useApp } from '../store/app-store'

/** 全屏锁定遮罩（PC-505）：PIN 解锁，macOS 可走 Touch ID */
export function LockScreen(): JSX.Element {
  const setLocked = useApp((state) => state.setLocked)
  const [status, setStatus] = useState<SecurityStatus | null>(null)
  const [pin, setPin] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let cancelled = false
    void api.security.status().then((outcome) => {
      if (!cancelled && outcome.ok) setStatus(outcome.data)
    })
    inputRef.current?.focus()
    return () => {
      cancelled = true
    }
  }, [])

  const unlock = async (): Promise<void> => {
    if (busy) return
    if (!pin) {
      setError('请输入 PIN')
      return
    }
    setBusy(true)
    setError('')
    try {
      const outcome = await api.security.verify(pin)
      if (!outcome.ok) {
        setError(outcome.error.message)
        return
      }
      if (outcome.data.ok) {
        setPin('')
        setLocked(false)
      } else {
        setPin('')
        setError('PIN 不正确')
        inputRef.current?.focus()
      }
    } finally {
      setBusy(false)
    }
  }

  const unlockBiometric = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const outcome = await api.security.verifyBiometric()
      if (outcome.ok && outcome.data.ok) {
        setPin('')
        setLocked(false)
      } else {
        setError(outcome.ok ? (outcome.data.message ?? '验证未通过') : outcome.error.message)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="lock-screen" role="dialog" aria-modal="true" aria-label="应用已锁定">
      <div className="lock-card">
        <span className="lock-logo">
          <Icon name="logo" size={34} />
        </span>
        <div className="lock-title">MyHub 已锁定</div>
        <div className="lock-hint">
          {status && !status.hasPin ? 'PIN 记录缺失，请退出应用后重新设置应用锁' : '输入 PIN 解锁'}
        </div>
        {status?.hasPin ? (
          <form
            className="lock-form"
            onSubmit={(event) => {
              event.preventDefault()
              void unlock()
            }}
          >
            <input
              ref={inputRef}
              className="lock-pin"
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={12}
              placeholder="••••"
              value={pin}
              onChange={(event) => {
                setPin(event.target.value.replace(/\D/g, '').slice(0, 12))
                setError('')
              }}
              aria-label="PIN"
            />
            <button type="submit" className="btn pri lock-submit" disabled={busy}>
              <Icon name="unlock" size={15} />
              解锁
            </button>
          </form>
        ) : null}
        {error ? <div className="lock-error">{error}</div> : null}
        <div className="lock-actions">
          {status?.biometricAvailable ? (
            <button type="button" className="btn gh sm" onClick={() => void unlockBiometric()}>
              <Icon name="shield" size={14} />
              使用 Touch ID
            </button>
          ) : null}
          <button type="button" className="btn gh sm" onClick={() => void api.app.closeWindow()}>
            退出应用
          </button>
        </div>
      </div>
    </div>
  )
}
