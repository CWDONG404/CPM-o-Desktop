/**
 * one-in-flight ACK 流控队列（照 Go 版 adapter.go 的 Enqueue/Acknowledge 翻译，
 * 冷启动缓冲为本仓的刻意偏离——2026-09-02 真机事故：首 ACK 停滞 17.6s 期间按
 * 容量 2 丢帧，把用户开场白 15 秒语音整段丢弃，模型从未听到问题）。
 *
 * - ACK = response.unit.committed；匹配优先 input_id（v4 的 committed 不带，由 SemanticV4Codec 按 started 补上），
 *   缺失回退 unit_index 重建（旧版 v3 后端；只在无丢帧时成立）。
 * - 兜底（noteStarted）：id 对不上、但服务端为 in-flight 报过 response.unit.started 且 committed 的 unit_index 与之相同
 *   → 照样释放。one-in-flight 下服务端手里只有这一条；不兜底的话排队期丢帧 / 队列满丢最旧 / 换代续号之后
 *   匹配的 ACK 永远不会来，in-flight 永不释放、整场失聪。
 * - 首个 ACK 之前（后端冷启动窗口）：队列上限 COLD_START_MAX_QUEUED_UNITS，缓冲不丢。
 * - 首个 ACK 之后：上限回到 MAX_QUEUED_UNITS(=2)，满则丢最旧（确定性保实时延迟）；
 *   冷启动期攒下的存量积压被豁免（随 ACK 排空，只降不升）。
 * - 调用方可按次收紧上限（enqueue 的 maxQueued）：网关排队中只留最近 QUEUE_HOLD_MAX_UNITS 个（o5-adapter 据 ws 门控态传入），
 *   收紧那一刻可能一次挤掉多个。
 * - 红线（§14.2）：plain 模式（fcDuplexEnabled=false）或 disableUnitAck 必须旁路
 *   （无 ACK 事件会让首 unit 之后全部滞留，永久卡死）。
 */
import { COLD_START_MAX_QUEUED_UNITS, MAX_QUEUED_UNITS, formatInputId, type InputAppendEvent } from '@cpmo/protocol';

export interface EnqueueOptions {
  /** 本次入队的待发队列上限（与常规上限取小；网关排队中 = QUEUE_HOLD_MAX_UNITS）。 */
  maxQueued?: number;
}

export interface AckQueueOptions {
  /** FC duplex 协商成功才启用 one-in-flight 门控。 */
  fcDuplexEnabled?: boolean;
  /** 网关协商了 fc_duplex 却从不发 ACK 时的逃生口。 */
  disableUnitAck?: boolean;
}

export interface EnqueueResult {
  /** 立刻可发送的事件（null 表示已入队等待 ACK）。 */
  send: InputAppendEvent | null;
  /** 队列满被挤掉的最旧 unit（可观测/审计）。 */
  dropped: InputAppendEvent | null;
  /** 本次挤掉的全部 unit（按从旧到新；收紧上限的那一刻可能不止一个）。 */
  droppedUnits: InputAppendEvent[];
}

export interface AckResult {
  /** 该事件是否被识别为 ACK。 */
  isAck: boolean;
  /** ACK 释放后应发送的下一个排队 unit。 */
  send: InputAppendEvent | null;
}

interface AckLikeEvent {
  type: string;
  input_id?: string;
  unit_index?: number;
}

/** response.unit.started 里 ACK 兜底要用的字段。 */
interface StartedLikeEvent {
  input_id?: string | null;
  unit_index?: number;
}

/** 合法的 0 基 unit_index。 */
function isUnitIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

const ACK_EVENT_TYPE = 'response.unit.committed';

export class AckQueue {
  private pendingId = '';
  /** 服务端为当前 in-flight 报 started 时给的 unit_index（undefined = 还没报；换 in-flight 即清）。 */
  private pendingStartedIndex: number | undefined;
  private queued: InputAppendEvent[] = [];
  private stopped = false;
  /** 是否已收到过任意 ACK（后端已证明活着，冷启动窗口结束）。 */
  private warmed = false;
  /** 冷启动期攒下、暖后豁免于容量 2 的存量积压额度（随排空只降不升）。 */
  private drainAllowance = 0;
  private readonly fcDuplexEnabled: boolean;
  private readonly disableUnitAck: boolean;

  constructor(options: AckQueueOptions = {}) {
    this.fcDuplexEnabled = options.fcDuplexEnabled ?? true;
    this.disableUnitAck = options.disableUnitAck ?? false;
  }

  get bypassed(): boolean { return !this.fcDuplexEnabled || this.disableUnitAck; }

  get isIdle(): boolean {
    return this.pendingId === '' && this.queued.length === 0;
  }

  /** 当前 in-flight 的 input_id（''=空闲）；监控侧据此配对 ACK 计算往返时延。 */
  get pendingInputId(): string {
    return this.pendingId;
  }

  /** 排队等 ACK 放行的 unit 数（不含 in-flight 那一条；旁路时恒为 0）。只读观测——bridge 据此判断冷启动积压追平没有。 */
  get queuedCount(): number {
    return this.queued.length;
  }

  stop(): void {
    this.stopped = true;
    this.queued = [];
  }

  /** one-in-flight 门控入队。 */
  enqueue(event: InputAppendEvent, options: EnqueueOptions = {}): EnqueueResult {
    if (this.stopped) {
      return { send: null, dropped: null, droppedUnits: [] };
    }
    if (!this.fcDuplexEnabled || this.disableUnitAck) {
      return { send: event, dropped: null, droppedUnits: [] };
    }
    const inputId = event.input_id;
    if (!inputId) {
      return { send: event, dropped: null, droppedUnits: [] };
    }
    if (this.pendingId === '') {
      this.setPending(inputId);
      return { send: event, dropped: null, droppedUnits: [] };
    }
    let capacity = this.warmed
      ? MAX_QUEUED_UNITS + this.drainAllowance
      : COLD_START_MAX_QUEUED_UNITS;
    if (options.maxQueued !== undefined) capacity = Math.min(capacity, Math.max(1, options.maxQueued));
    const droppedUnits: InputAppendEvent[] = [];
    while (this.queued.length >= capacity) {
      const oldest = this.queued.shift();
      if (oldest === undefined) break;
      droppedUnits.push(oldest);
    }
    this.queued.push(event);
    return { send: null, dropped: droppedUnits[0] ?? null, droppedUnits };
  }

  /**
   * response.unit.started（服务端开始处理某条 input；v4 每条都带 input_id + unit_index）：是当前 in-flight 就记下
   * 它的 unit_index——committed 的 id 对不上时据此兜底释放（见文件头）。
   */
  noteStarted(event: StartedLikeEvent): void {
    if (this.pendingId === '' || event.input_id !== this.pendingId || !isUnitIndex(event.unit_index)) return;
    this.pendingStartedIndex = event.unit_index;
  }

  /** 处理服务端事件：若为匹配的 ACK，释放并返回下一个待发 unit。 */
  acknowledge(event: AckLikeEvent): AckResult {
    if (event.type !== ACK_EVENT_TYPE) {
      return { isAck: false, send: null };
    }
    if (!this.warmed) {
      // 首个 ACK：冷启动窗口结束，存量积压豁免额度定格为当前队长（此后只降不升）
      this.warmed = true;
      this.drainAllowance = this.queued.length;
    }
    let inputId = event.input_id ?? '';
    if (inputId === '' && isUnitIndex(event.unit_index)) {
      // 旧版 semantic 后端不回显 input_id：从 0 基 unit_index 重建（仅在无丢帧时成立）
      inputId = formatInputId(event.unit_index + 1);
    }
    // 兜底：服务端为 in-flight 报过 started，这条 committed 的 unit_index 就是那一拍——它就是 in-flight 的 ACK
    const startedMatch = this.pendingStartedIndex !== undefined && event.unit_index === this.pendingStartedIndex;
    if (this.pendingId === '' || (inputId !== this.pendingId && !startedMatch)) {
      return { isAck: true, send: null };
    }
    this.setPending('');
    if (this.stopped) {
      this.queued = [];
      return { isAck: true, send: null };
    }
    const next = this.queued.shift();
    this.drainAllowance = Math.min(this.drainAllowance, this.queued.length);
    if (!next) {
      return { isAck: true, send: null };
    }
    this.setPending(next.input_id);
    return { isAck: true, send: next };
  }

  /** 换 in-flight（'' = 空闲）：上一条的 started 证据一并作废。 */
  private setPending(inputId: string): void {
    this.pendingId = inputId;
    this.pendingStartedIndex = undefined;
  }
}
