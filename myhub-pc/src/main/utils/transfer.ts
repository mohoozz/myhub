import { randomUUID } from 'node:crypto'
import type { TransferKind, TransferState } from '@shared/types'
import { broadcast } from '../ipc/events'

/**
 * 传输进度与取消登记（PC-103）：
 * 进度按 ~120ms 节流广播，避免字节级回调把 IPC 打满；
 * 取消通过 id 置位，传输循环在每个分片边界检查。
 */
class TransferRegistry {
  private readonly cancelled = new Set<string>()

  begin(kind: TransferKind, label: string, total = 0): TransferTracker {
    return new TransferTracker(this, kind, label, total)
  }

  cancel(id: string): void {
    this.cancelled.add(id)
  }

  isCancelled(id: string): boolean {
    return this.cancelled.has(id)
  }

  clear(id: string): void {
    this.cancelled.delete(id)
  }
}

export class TransferTracker {
  readonly id = randomUUID()
  private transferred = 0
  private total: number
  private lastEmit = 0
  private finished = false

  constructor(
    private readonly registry: TransferRegistry,
    private readonly kind: TransferKind,
    private readonly label: string,
    total: number
  ) {
    this.total = total
    this.emit()
  }

  /** 累加已传输字节；`total` 可在文件切换时更新 */
  advance(delta: number, total?: number): void {
    if (this.finished) return
    this.transferred += delta
    if (total !== undefined) this.total = total
    const now = Date.now()
    if (now - this.lastEmit >= 120) {
      this.lastEmit = now
      this.emit()
    }
  }

  setTotal(total: number): void {
    this.total = total
    this.emit()
  }

  cancelled(): boolean {
    return this.registry.isCancelled(this.id)
  }

  done(): void {
    if (this.finished) return
    this.finished = true
    this.transferred = this.total > 0 ? this.total : this.transferred
    this.emit('done')
    this.registry.clear(this.id)
  }

  fail(error: string): void {
    if (this.finished) return
    this.finished = true
    this.emit('error', error)
    this.registry.clear(this.id)
  }

  cancel(): void {
    if (this.finished) return
    this.finished = true
    this.emit('cancelled')
    this.registry.clear(this.id)
  }

  private emit(status: TransferState['status'] = 'running', error?: string): void {
    const state: TransferState = {
      id: this.id,
      kind: this.kind,
      label: this.label,
      total: this.total,
      transferred: this.transferred,
      status,
      ...(error ? { error } : {})
    }
    broadcast('evt:transfer', state)
  }
}

export const transfers = new TransferRegistry()
