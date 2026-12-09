import { useEffect, useState } from 'react'
import { Modal } from './Modal'

interface PromptDialogProps {
  title: string
  label: string
  initialValue?: string
  confirmText?: string
  placeholder?: string
  /** 返回错误文案则保持弹窗并提示；返回 null 表示成功 */
  onSubmit: (value: string) => Promise<string | null> | string | null
  onClose: () => void
}

/** 单输入弹窗（重命名 / 新建文件夹），回车提交、Esc 关闭 */
export function PromptDialog({
  title,
  label,
  initialValue = '',
  confirmText = '确定',
  placeholder,
  onSubmit,
  onClose
}: PromptDialogProps): JSX.Element {
  const [value, setValue] = useState(initialValue)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setValue(initialValue)
  }, [initialValue])

  const submit = async (): Promise<void> => {
    if (busy) return
    if (!value.trim()) {
      setError('请输入名称')
      return
    }
    setBusy(true)
    setError('')
    try {
      const message = await onSubmit(value.trim())
      if (message) setError(message)
      else onClose()
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : String(submitError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn gh" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn pri" onClick={() => void submit()} disabled={busy}>
            {busy ? '处理中…' : confirmText}
          </button>
        </>
      }
    >
      <div className="fld">
        <label htmlFor="prompt-input">{label}</label>
        <input
          id="prompt-input"
          type="text"
          value={value}
          placeholder={placeholder}
          autoFocus
          spellCheck={false}
          onChange={(event) => {
            setValue(event.target.value)
            setError('')
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              void submit()
            }
          }}
        />
        {error ? (
          <div className="hint" style={{ color: 'var(--danger)' }}>
            {error}
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
