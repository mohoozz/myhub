import type { ConnectionTestState } from '@shared/types'
import { settings } from '../settings/store'

const KEY = 'connectionTestStates.v1'

/**
 * 连接状态持久化缓存（PC-101）：浏览页卡片与设置页列表同源驱动。
 * 仅手动「测试连接」或应用启动后重判，浏览过程中不自动改判。
 */
class TestStateService {
  get(id: string): ConnectionTestState | undefined {
    return settings.get(KEY)[id]
  }

  getAll(): Record<string, ConnectionTestState> {
    return settings.get(KEY)
  }

  set(id: string, state: ConnectionTestState): void {
    const next = { ...settings.get(KEY), [id]: state }
    settings.set(KEY, next)
  }

  clear(id: string): void {
    const current = settings.get(KEY)
    if (!(id in current)) return
    const next = { ...current }
    delete next[id]
    settings.set(KEY, next)
  }

  clearAll(): void {
    settings.set(KEY, {})
  }
}

export const testStates = new TestStateService()
