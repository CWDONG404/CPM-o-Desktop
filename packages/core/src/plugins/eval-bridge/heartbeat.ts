/**
 * 心跳判死：按「本进程观察到的 ping 周期」计数，而不是比较墙钟。
 *
 * 为什么不用 Date.now() 差值：宿主机休眠（合盖 / 电池）时两端进程都冻结，醒来后墙钟一下跳过去几分钟，
 * 按「距上次入站活动超过 2 个周期」判死会在醒来的第一拍就把一条好端端的连接掐掉（10-13 本机联调实测：
 * 睡 14 分钟醒来即报「40000ms 无入站活动」，退出码 3）。改成：每个 ping 周期看一眼「这个周期内有没有入站活动
 * （pong / 任意帧）」，连续 deadAfterIdleTicks 个周期都没有才判死——定时器不在休眠期间走，所以休眠不计入。
 */

export const DEFAULT_DEAD_AFTER_IDLE_TICKS = 2;

export class HeartbeatMonitor {
  private activeSinceTick = false;
  private idle = 0;

  constructor(private readonly deadAfterIdleTicks: number = DEFAULT_DEAD_AFTER_IDLE_TICKS) {}

  /** 任何入站活动（pong / 帧）。 */
  noteActivity(): void {
    this.activeSinceTick = true;
  }

  /** 连续无活动的周期数（诊断用）。 */
  get idleTicks(): number {
    return this.idle;
  }

  /** 一个 ping 周期到点：返回 true 表示该判死（连续 N 个周期无入站活动）。 */
  tick(): boolean {
    if (this.activeSinceTick) {
      this.activeSinceTick = false;
      this.idle = 0;
      return false;
    }
    this.idle += 1;
    return this.idle >= this.deadAfterIdleTicks;
  }

  /** 新连接从零计。 */
  reset(): void {
    this.activeSinceTick = false;
    this.idle = 0;
  }
}
