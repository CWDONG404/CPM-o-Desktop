/**
 * 回合边界与模型状态跟踪（session-relay 的子部件）。
 *
 * - 回合：以回路下发的助手回合号（audio.out.turn / transcript.delta.turn）为准——首个音频或口播文字开 speech.start，
 *   turn_eos / 让位 / 打断 / 会话结束收 speech.end，收尾时把该回合口播全文作一条 final transcript；
 * - 状态：unit.tick 的 lane（listen / speak / tool_call / think / muted）映射到 listen / speak / thinking，
 *   回合开闭与模型思考流（transcript.think）即时修正；连续相同状态只发一次。
 */
import type { InteractionLane } from '@cpmo/protocol';
import type { BridgeClock } from './clock';
import type { AudioOutFrame, BridgeState, OutboundFrame } from './frames';

interface OpenSegment {
  id: string;
  turn: number;
  text: string[];
}

export function stateOfLane(lane: InteractionLane): BridgeState {
  if (lane === 'speak') return 'speak';
  if (lane === 'tool_call' || lane === 'think') return 'thinking';
  return 'listen';
}

export interface SegmentTrackerDeps {
  clock: BridgeClock;
  send: (frame: Exclude<OutboundFrame, AudioOutFrame>) => void;
  log: (line: string) => void;
  /** 新回合已开（speech.start 与 state 已发出）；tMs 即 speech.start.t_ms。bridge-v1 面在此报逐回合 first_response。 */
  onOpen?: (segment: { id: string; turn: number }, tMs: number) => void;
}

export class SegmentTracker {
  private segment: OpenSegment | undefined;
  private lastState: BridgeState | undefined;
  private lastLane: InteractionLane = 'listen';
  private thinking = false;
  private turnCount = 0;
  private interruptedCount = 0;

  constructor(private readonly deps: SegmentTrackerDeps) {}

  get isOpen(): boolean {
    return this.segment !== undefined;
  }

  get segmentId(): string | undefined {
    return this.segment?.id;
  }

  /** 当前回合号（无进行中回合为 undefined）。 */
  get turn(): number | undefined {
    return this.segment?.turn;
  }

  get turns(): number {
    return this.turnCount;
  }

  get interruptedTurns(): number {
    return this.interruptedCount;
  }

  /** 新回合号到达（音频或口播文字）：开新回合；同号幂等；换号先收上一回合。 */
  open(turn: number | undefined): void {
    const turnNo = turn ?? (this.segment?.turn ?? 0);
    if (this.segment !== undefined) {
      if (this.segment.turn === turnNo) return;
      this.close('superseded');
    }
    this.segment = { id: `seg_${turnNo}`, turn: turnNo, text: [] };
    this.turnCount += 1;
    const tMs = this.deps.clock.nowMs();
    this.deps.send({ type: 'speech.start', segment_id: this.segment.id, t_ms: tMs });
    this.emitState('speak');
    this.deps.onOpen?.({ id: this.segment.id, turn: turnNo }, tMs);
  }

  /** 口播文字增量归入当前回合（调用方已 open）。 */
  appendText(text: string): void {
    this.segment?.text.push(text);
  }

  /** 收回合：final transcript（有文字才发）+ speech.end；之后状态回到 lane 推导值。 */
  close(reason: string): void {
    const segment = this.segment;
    if (segment === undefined) return;
    this.segment = undefined;
    if (reason === 'interrupted') this.interruptedCount += 1;
    const text = segment.text.join('');
    if (text !== '') this.deps.send({ type: 'transcript', role: 'assistant', text, final: true, segment_id: segment.id });
    this.deps.send({ type: 'speech.end', segment_id: segment.id, t_ms: this.deps.clock.nowMs() });
    this.deps.log(`回合 ${segment.id} 结束（${reason}，${text.length} 字）`);
    // 会话结束不再报状态；被新回合顶替时紧接着就是 speech.start + speak，不先闪一下 listen
    if (reason !== 'session_end' && reason !== 'superseded') this.emitState(this.derivedState());
  }

  /** unit.tick：记 lane；没在思考流里时按 lane 更新状态。 */
  noteLane(lane: InteractionLane): void {
    this.lastLane = lane;
    if (!this.thinking) this.emitState(this.segment !== undefined ? 'speak' : stateOfLane(lane));
  }

  /** 模型非口播思考流：begin→thinking，end→回到推导状态。 */
  noteThinking(active: boolean): void {
    this.thinking = active;
    this.emitState(active ? 'thinking' : this.derivedState());
  }

  private derivedState(): BridgeState {
    if (this.segment !== undefined) return 'speak';
    if (this.thinking || this.lastLane === 'think' || this.lastLane === 'tool_call') return 'thinking';
    return 'listen';
  }

  private emitState(state: BridgeState): void {
    if (this.lastState === state) return;
    this.lastState = state;
    this.deps.send({ type: 'state', state, t_ms: this.deps.clock.nowMs() });
  }
}
