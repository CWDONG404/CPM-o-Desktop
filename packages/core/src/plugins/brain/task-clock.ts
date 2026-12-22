/**
 * 任务总超时时钟（可暂停）——brain.totalTimeoutMs 的计时器。
 *
 * 为什么要能暂停：等用户（ask_user 提问 / 工具授权卡）的时间不该算进任务总超时——
 * 用户想一分钟再回答，不应该让任务以「总超时」失败。等待期间 hold()，等完 release()，
 * 截止时刻顺延等待时长、计时器按剩余时间重排。可重入（并发 hold 计数），release 幂等。
 */
export class TaskClock {
  private deadline: number;
  private timer: NodeJS.Timeout | undefined;
  private holds = 0;
  private heldSince = 0;
  private disposed = false;

  constructor(
    budgetMs: number,
    private readonly onExpire: () => void,
    private readonly now: () => number = Date.now,
  ) {
    this.deadline = this.now() + budgetMs;
    this.arm();
  }

  /** 是否已过截止时刻（暂停中恒为 false：等用户期间不算超时）。 */
  get overdue(): boolean {
    return this.holds === 0 && this.now() > this.deadline;
  }

  /** 剩余预算（ms，≥0；暂停中按暂停那一刻冻结——等用户的时间不消耗预算）。子任务的时长上限据此取。 */
  get remainingMs(): number {
    const now = this.holds > 0 ? this.heldSince : this.now();
    return Math.max(0, this.deadline - now);
  }

  /** 暂停计时，返回恢复函数（幂等；多个 hold 全部释放后才恢复计时）。 */
  hold(): () => void {
    if (this.disposed) return () => {};
    if (this.holds === 0) {
      this.heldSince = this.now();
      this.clear();
    }
    this.holds += 1;
    let released = false;
    return () => {
      if (released || this.disposed) return;
      released = true;
      this.holds -= 1;
      if (this.holds > 0) return;
      this.deadline += this.now() - this.heldSince;
      this.arm();
    };
  }

  /** 任务收尾：停表（之后 hold/release 都是空操作）。 */
  dispose(): void {
    this.disposed = true;
    this.clear();
  }

  private arm(): void {
    this.clear();
    if (this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!this.disposed && this.holds === 0) this.onExpire();
    }, Math.max(0, this.deadline - this.now()));
    // 不拖住进程退出（与原 totalTimer 同口径：任务计时器只在进程活着时有意义）
    this.timer.unref?.();
  }

  private clear(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
