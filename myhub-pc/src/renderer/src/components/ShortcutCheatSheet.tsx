import {
  SHORTCUTS,
  SHORTCUT_CONTEXT_LABEL,
  displayCombo,
  type ShortcutContext
} from '@shared/shortcuts'
import { useApp } from '../store/app-store'
import { api } from '../lib/api'
import { Modal } from './Modal'

const CONTEXT_ORDER: ShortcutContext[] = ['global', 'browse', 'player', 'novel', 'comic', 'browser']

/** F1 / ? 唤起的独立速查面板（§1.3），与设置页快捷键分区同源 */
export function ShortcutCheatSheet(): JSX.Element | null {
  const open = useApp((state) => state.cheatSheetOpen)
  const setOpen = useApp((state) => state.setCheatSheetOpen)

  if (!open) return null

  const isMac = api.platform.isMac
  const groups = CONTEXT_ORDER.map((context) => ({
    context,
    items: SHORTCUTS.filter((item) => item.context === context)
  })).filter((group) => group.items.length > 0)

  return (
    <Modal title="快捷键速查" wide onClose={() => setOpen(false)}>
      <div className="cheat-grid">
        {groups.map((group) => (
          <section className="cheat-group" key={group.context}>
            <h4>{SHORTCUT_CONTEXT_LABEL[group.context]}</h4>
            {group.items.map((item) => (
              <div className="cheat-row" key={item.id}>
                <span className="cheat-label">{item.label}</span>
                <kbd>{displayCombo(item.combo, isMac)}</kbd>
              </div>
            ))}
          </section>
        ))}
      </div>
      <p className="cheat-tip">
        按 <kbd>F1</kbd> 或 <kbd>?</kbd> 随时打开，<kbd>Esc</kbd> 关闭
      </p>
    </Modal>
  )
}
