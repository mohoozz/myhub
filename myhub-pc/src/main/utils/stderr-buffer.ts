/**
 * 子进程 stderr 环形缓冲（§1.5）：只保留尾部 N 行，进程失败时随错误快照落盘。
 * 同时兼容 `\n`、`\r\n` 与 ffmpeg 进度输出使用的单独 `\r`；跨分片的半行会拼接完整。
 */
export const STDERR_TAIL_LINES = 200

export class StderrRingBuffer {
  private readonly lines: string[] = []
  private pending = ''

  constructor(readonly capacity: number = STDERR_TAIL_LINES) {
    if (!Number.isInteger(capacity) || capacity <= 0) {
      throw new Error('stderr 环形缓冲容量必须是正整数')
    }
  }

  /** 追加一段 stderr 文本（可多次分片到达） */
  push(chunk: string): void {
    if (!chunk) return
    const parts = (this.pending + chunk).split(/\r\n|\n|\r/)
    this.pending = parts.pop() ?? ''
    for (const line of parts) this.append(line)
  }

  /**
   * 取尾部若干行（默认整个缓冲）。
   * `includePending` 为 true 时带上尚未换行的最后一段，便于失败现场看到最后一条输出。
   */
  snapshot(count: number = this.capacity, includePending = true): string[] {
    const size = Math.max(1, Math.min(this.capacity, Math.floor(count) || 1))
    const tail = this.lines.slice(-size)
    if (includePending && this.pending) tail.push(this.pending)
    return tail.slice(-size)
  }

  get size(): number {
    return this.lines.length
  }

  clear(): void {
    this.lines.length = 0
    this.pending = ''
  }

  private append(line: string): void {
    const text = line.trimEnd()
    if (!text) return
    this.lines.push(text)
    if (this.lines.length > this.capacity) {
      this.lines.splice(0, this.lines.length - this.capacity)
    }
  }
}

/** 生成可直接拼进错误日志的 stderr 快照（含原因说明与行数） */
export function formatStderrSnapshot(buffer: StderrRingBuffer, reason: string): string {
  const lines = buffer.snapshot()
  return [`--- stderr 尾部 ${lines.length} 行（${reason}）---`, ...lines].join('\n')
}
