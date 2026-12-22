/**
 * 打断闸门纯函数层（打断体验）：打断后丢弃被打断回合的残留口播音频与转写、新回合照常播放；
 * 助手气泡按口播回合切分，被打断的回合标「已打断」并收口。store/interactionSession 只做接线。
 *
 * 规则：
 * - 记录最近见到的助手回合号 lastTurn（audio.out / assistant transcript.delta 的 turn，会话内单调递增）；
 * - 本地点「打断」：droppedTurn = max(droppedTurn, lastTurn)；
 * - 收到 session.state{interrupted:true}（用户点打断 / 模型被插话让位都会发）：
 *   droppedTurn = max(droppedTurn, interruptedTurn ?? lastTurn)；
 * - 此后回合号 ≤ droppedTurn 的 audio.out 一律丢弃（不入播放队列），更大的回合号 = 新回合，正常播放；
 * - 旧服务端（不带 turn）回退：打断后丢弃不带回合号的口播，直到收到一个 lane≠speak 的 unit.tick
 *   （模型已让位，之后的口播属于新回合）再放行。不带回合号的助手转写同此规则。
 *
 * 单测：test/interrupt-gate.test.ts
 */
import { finalizeTurns } from './turns';

export interface InterruptGate {
  /** 最近见到的助手回合号（undefined = 服务端不带回合号 / 还没开口）。 */
  lastTurn: number | undefined;
  /** 已打断的最大回合号：回合号 ≤ 它的残留音频 / 转写一律丢弃。 */
  droppedTurn: number | undefined;
  /** 旧服务端回退闸：打断后丢弃不带回合号的口播，直到 lane 离开 speak。 */
  holdUntilNonSpeak: boolean;
}

export const INITIAL_INTERRUPT_GATE: InterruptGate = { lastTurn: undefined, droppedTurn: undefined, holdUntilNonSpeak: false };

function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

/** 见到一个助手回合号（音频 / 转写）；无变化原引用返回。 */
export function noteTurn(gate: InterruptGate, turn: number | undefined): InterruptGate {
  const lastTurn = maxDefined(gate.lastTurn, turn);
  return lastTurn === gate.lastTurn ? gate : { ...gate, lastTurn };
}

/** 本地点「打断」：丢弃到最近见到的回合，并合上旧服务端回退闸。 */
export function interruptLocally(gate: InterruptGate): InterruptGate {
  return { ...gate, droppedTurn: maxDefined(gate.droppedTurn, gate.lastTurn), holdUntilNonSpeak: true };
}

/** 服务端宣告打断（session.state.interrupted=true，interruptedTurn=被打断的回合号，旧服务端缺省）。 */
export function interruptedByServer(gate: InterruptGate, interruptedTurn: number | undefined): InterruptGate {
  return { ...gate, droppedTurn: maxDefined(gate.droppedTurn, interruptedTurn ?? gate.lastTurn), holdUntilNonSpeak: true };
}

/** unit.tick：lane 离开 speak → 放开旧服务端回退闸；无变化原引用返回。 */
export function onUnitLane(gate: InterruptGate, lane: string): InterruptGate {
  if (!gate.holdUntilNonSpeak || lane === 'speak') return gate;
  return { ...gate, holdUntilNonSpeak: false };
}

/** 一段助手口播（音频 / 转写）是否放行：带回合号走回合规则，缺省走旧服务端回退闸。 */
export function admitsTurn(gate: InterruptGate, turn: number | undefined): boolean {
  if (turn !== undefined) return gate.droppedTurn === undefined || turn > gate.droppedTurn;
  return !gate.holdUntilNonSpeak;
}

/** audio.out：记下回合号并判定是否入播放队列。 */
export function gateAudio(gate: InterruptGate, turn: number | undefined): { gate: InterruptGate; play: boolean } {
  const next = noteTurn(gate, turn);
  return { gate: next, play: admitsTurn(next, turn) };
}

/** 转写条目里与闸门相关的最小面（与 store TranscriptEntry 兼容）。 */
export interface GateTranscriptEntry {
  role: 'assistant' | 'user';
  text: string;
  /** 已收口（不再接增量）。 */
  closed?: boolean;
  /** 助手口播回合号（服务端带时才有）。 */
  turn?: number;
  /** 该回合被打断（气泡出「已打断」小标签）。 */
  interrupted?: boolean;
  /** 这条承载的录音段 id（用户语音定稿 / 临时字带）。 */
  utteranceIds?: string[];
  /** 临时字气泡（两遍式第一遍；规则见 store/partialTranscript.ts）：定稿只原位替换它，绝不并进去。 */
  partial?: boolean;
}

/** transcript.delta 的最小面。 */
export interface GateTranscriptDelta {
  role: 'assistant' | 'user';
  text: string;
  turn?: number;
  /** 用户语音定稿对应的录音段 id。 */
  utteranceId?: string;
}

/**
 * transcript.delta 入转写（实时）：
 * - 助手增量：被打断回合（回合号 ≤ droppedTurn）的残留丢弃；不带回合号时受回退闸约束；
 * - 并入规则：同角色、尾条目未收口、且回合号相同（任一侧缺回合号视为相同）→ 并入尾条目；
 *   否则先把旧尾收口再另起新气泡（不变量：至多尾条目一条未收口）。
 * 丢弃时原引用返回；create 由调用方分配 id / 时刻。
 */
export function appendTranscriptDelta<T extends GateTranscriptEntry>(
  transcript: readonly T[],
  delta: GateTranscriptDelta,
  gate: InterruptGate,
  create: (fields: Omit<GateTranscriptDelta, 'utteranceId'> & { utteranceIds?: string[] }) => T,
): T[] {
  if (delta.role === 'assistant' && !admitsTurn(gate, delta.turn)) return transcript as T[];
  const last = transcript[transcript.length - 1];
  const sameTurn = last?.turn === undefined || delta.turn === undefined || last.turn === delta.turn;
  if (last !== undefined && last.role === delta.role && last.closed !== true && last.partial !== true && sameTurn) {
    const utteranceIds = delta.utteranceId !== undefined ? [...(last.utteranceIds ?? []), delta.utteranceId] : last.utteranceIds;
    return [...transcript.slice(0, -1), { ...last, text: last.text + delta.text, ...(utteranceIds !== undefined ? { utteranceIds } : {}) }];
  }
  return [
    ...finalizeTurns(transcript),
    create({
      role: delta.role,
      text: delta.text,
      ...(delta.turn !== undefined ? { turn: delta.turn } : {}),
      ...(delta.utteranceId !== undefined ? { utteranceIds: [delta.utteranceId] } : {}),
    }),
  ];
}

/**
 * 打断时给对应回合的助手气泡标「已打断」并收口：
 * - 有回合号：标最后一条同回合号的助手气泡（该回合还没出字就不标）；
 * - 无回合号 / 气泡不带回合号（旧服务端）：退回尾部助手气泡；
 * - 只标「确实还在说」的气泡：未收口，或本地仍有残留音频在播（wasPlaying）——早已说完的回合不误标。
 * 无可标时原引用返回。
 */
export function markTurnInterrupted<T extends GateTranscriptEntry>(transcript: readonly T[], turn: number | undefined, wasPlaying: boolean): T[] {
  let index = -1;
  if (turn !== undefined) {
    for (let i = transcript.length - 1; i >= 0; i -= 1) {
      const entry = transcript[i];
      if (entry !== undefined && entry.role === 'assistant' && entry.turn === turn) {
        index = i;
        break;
      }
    }
  }
  if (index < 0) {
    const tail = transcript[transcript.length - 1];
    if (tail !== undefined && tail.role === 'assistant' && (turn === undefined || tail.turn === undefined)) index = transcript.length - 1;
  }
  const target = transcript[index];
  if (target === undefined || target.interrupted === true) return transcript as T[];
  if (target.closed === true && !wasPlaying) return transcript as T[];
  return [...transcript.slice(0, index), { ...target, interrupted: true, closed: true }, ...transcript.slice(index + 1)];
}
