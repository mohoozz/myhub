/**
 * 资源池并发限制器（封面 / 解压 / 预取 / 目录列举共用）。
 *
 * 许可获取与归还必须成对：`run` 内部用 `try/finally` 保证异常分支也归还，
 * 避免「4 个挂死任务即让全应用排队停摆」（§4.7 PC-709）。
 */
export interface LimiterStats {
  /** 当前持有许可数 */
  active: number
  /** 排队等待数 */
  pending: number
  /** 池容量 */
  max: number
}

export class ConcurrencyLimiter {
  private activeCount = 0
  private readonly queue: Array<() => void> = []

  constructor(
    private readonly max: number,
    readonly name = 'pool'
  ) {}

  stats(): LimiterStats {
    return { active: this.activeCount, pending: this.queue.length, max: this.max }
  }

  async acquire(): Promise<void> {
    if (this.activeCount < this.max) {
      this.activeCount += 1
      return
    }
    await new Promise<void>((resolve) => this.queue.push(resolve))
    this.activeCount += 1
  }

  release(): void {
    if (this.activeCount > 0) this.activeCount -= 1
    const next = this.queue.shift()
    if (next) next()
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire()
    try {
      return await task()
    } finally {
      this.release()
    }
  }
}
