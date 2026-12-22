/**
 * 桥时钟：插件自己的单调时钟，相对「连接就绪（收到 ready）」起算，span / t_ms 全部用它。
 *
 * 05 文档 §5：平台把 harness 自报的 t_ms 当对账用，自己按收到时刻重打——所以这里只要求单调与自洽，
 * 不与平台时钟对齐。指标事件（metrics）带的是 epoch ms，fromEpochMs 把它换算到桥时钟。
 */

export class BridgeClock {
  private originPerf = performance.now();
  private originEpoch = Date.now();

  /** 把原点重置到此刻（连接就绪时调用；重连不重置，保持 span 单调）。 */
  reset(): void {
    this.originPerf = performance.now();
    this.originEpoch = Date.now();
  }

  /** 距原点的毫秒数（整数，≥0）。 */
  nowMs(): number {
    return Math.max(0, Math.round(performance.now() - this.originPerf));
  }

  /** epoch ms → 桥时钟 ms（原点之前的时刻截到 0）。 */
  fromEpochMs(ts: number): number {
    return Math.max(0, Math.round(ts - this.originEpoch));
  }
}
