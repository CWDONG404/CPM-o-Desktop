/**
 * 抓帧锁相：每个 unit 抓一帧，抓在「凑满下一个 unit 的那块上行音频」发出之前。
 *
 * core 每攒满 16000 个样本（1 秒）切一个 unit，切的那一刻附上「最后收到的那一帧」。以前浏览器按 1fps 定时器抓帧，
 * 和切点不同步：切点时那一帧平均已经旧了约半秒；页面在后台时定时器还会被节流（Chrome 隐藏久了可降到一分钟一跳），
 * 而共享屏幕时本页恰恰常在后台。改成跟着上行音频块走——AudioWorklet 每 128ms 回调一次，后台照样准时：
 *
 * - unit.tick 带回 audioSeq（凑满该 unit 的那块）与 pendingSamples（切完的余量）→ 下一个切点在 audioSeq 之后
 *   再收 UNIT_SAMPLES − pendingSamples 个样本时；
 * - 每次发块之前问 beforeChunk(seq, samples)：这一块会越过预测切点就先抓帧（帧先于块上行，core 按序消费），
 *   帧在切点时只旧一次合成+编码的耗时；
 * - 越过预测切点后按整 unit 外推下一个切点，真实 tick 到了再校正（锚点是绝对 seq：tick 晚于后续块到达也不乱）；
 * - 还没有锚点（会话刚开始 / 老服务端 / 后端没在分帧）时退回按样本计数每 UNIT_SAMPLES 抓一帧，同样不靠定时器。
 *
 * 判定到期后，调用方真的发出了帧才 markCaptured()；没发出（还没连上 / 画面没就绪）就保持到期，下一块再试。
 */

/** 一个 unit 的样本数（16kHz × 1 秒；与 @cpmo/protocol UNIT_SAMPLES 同口径）。 */
export const FRAME_CLOCK_UNIT_SAMPLES = 16_000;
/** 记住最近多少块的样本数（tick 晚到时据此补算锚点之后已发的样本；64 块 ≈ 8 秒）。 */
const SENT_HISTORY_CHUNKS = 64;

export class UnitFrameClock {
  /** 最近发出的块：seq → 样本数（按发出顺序）。 */
  private readonly sent = new Map<number, number>();
  /** 锚点：块 seq 之后还需要 need 个样本凑满下一个 unit；since = seq 之后已经发出的样本数。 */
  private anchor: { seq: number; need: number; since: number } | undefined;
  /** 上一帧之后发出的样本数（兜底：无论如何不让画面旧过两个 unit）。 */
  private sinceCapture = 0;
  /** 没有锚点时的虚拟 unit 时钟（与 core 分帧同周期、相位未知）：攒满一个 unit 的样本就到期，余量带到下一轮。 */
  private freeRun = 0;
  /** 最近一次 beforeChunk 的块样本数（markCaptured 用：帧在这一块之前）。 */
  private lastChunkSamples = 0;
  /** 已到期但还没发出帧（下一块继续到期）。 */
  private due = true;

  constructor(private readonly unitSamples: number = FRAME_CLOCK_UNIT_SAMPLES) {}

  /** 新连接：清掉锚点与历史，第一块就抓。 */
  reset(): void {
    this.sent.clear();
    this.anchor = undefined;
    this.sinceCapture = 0;
    this.freeRun = 0;
    this.lastChunkSamples = 0;
    this.due = true;
  }

  /** 画面来源变了（开 / 换 / 关）：下一块就抓，不等切点——core 下一个 unit 就换上新画面。 */
  requestFrame(): void {
    this.due = true;
  }

  /** 收到 unit.tick：有锚点字段就重新锚定（老服务端不带 → 忽略，继续按外推 / 计数走）。 */
  onTick(audioSeq: number | undefined, pendingSamples: number | undefined): void {
    if (audioSeq === undefined || pendingSamples === undefined) return;
    if (!Number.isInteger(audioSeq) || !Number.isInteger(pendingSamples) || pendingSamples < 0 || pendingSamples >= this.unitSamples) return;
    if (!this.sent.has(audioSeq)) return; // 不是本连接发过的块（或早已滚出历史）：算不出锚点之后发了多少，不锚
    let since = 0;
    for (const [seq, samples] of this.sent) if (seq > audioSeq) since += samples;
    const anchor = { seq: audioSeq, need: this.unitSamples - pendingSamples, since };
    // tick 晚到、下一个切点已经过去了：外推到还没到的那个
    while (anchor.since >= anchor.need) anchor.need += this.unitSamples;
    this.anchor = anchor;
  }

  /** 发 seq 号块（samples 个样本）之前调用：返回这一块之前是否该先发一帧。 */
  beforeChunk(seq: number, samples: number): boolean {
    let due = this.due;
    const anchor = this.anchor;
    if (anchor !== undefined && seq > anchor.seq) {
      // 这一块会越过预测切点 → 帧要赶在它之前
      if (anchor.since < anchor.need && anchor.since + samples >= anchor.need) due = true;
      anchor.since += samples;
      while (anchor.since >= anchor.need) anchor.need += this.unitSamples;
    } else if (anchor === undefined) {
      // 没有锚点：按虚拟 unit 时钟每 UNIT_SAMPLES 个样本一帧（同样抓在越过虚拟切点的那一块之前）
      if (this.freeRun + samples >= this.unitSamples) {
        due = true;
        this.freeRun += samples - this.unitSamples;
      } else {
        this.freeRun += samples;
      }
    }
    // 兜底：无论如何不让画面旧过两个 unit
    if (this.sinceCapture + samples > 2 * this.unitSamples) due = true;
    this.record(seq, samples);
    this.sinceCapture += samples;
    this.lastChunkSamples = samples;
    this.due = due;
    return due;
  }

  /** 调用方在这一块之前真的发出了帧。 */
  markCaptured(): void {
    this.due = false;
    this.sinceCapture = this.lastChunkSamples;
  }

  private record(seq: number, samples: number): void {
    this.sent.set(seq, samples);
    while (this.sent.size > SENT_HISTORY_CHUNKS) {
      const oldest = this.sent.keys().next().value;
      if (oldest === undefined) break;
      this.sent.delete(oldest);
    }
  }
}
