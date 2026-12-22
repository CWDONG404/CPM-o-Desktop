/**
 * spoken turn 切分纯函数层（会话活动流气泡化的数据规则，可单测）：
 *
 * 实时（store/interactionSession 消费）：
 * - transcript.delta 同角色连续增量并进尾条目，但只并入「未收口」的尾条目；
 * - 收口规则 closeTailTurn：每拍 unit.tick 检查——助手条目在 lane 离开 speak 时
 *   收口；用户条目在 lane 离开 listen（模型开始想/说/静音）时收口。收口后的
 *   条目不再接增量，下一条增量另起新气泡（=新 spoken turn）。
 * - 不变量：至多尾条目一条处于未收口态（追加新条目时先把旧尾收口）。
 *
 * 回灌（store/hydrate 消费）：wire 台账的 transcript.delta 无 lane 上下文，
 * 改用 utterance 区间切分 segmentTurnDeltas——每条增量按落账时刻归属到
 * 录音段区间（同一段=同一 turn；录音段先经 store/utteranceMerge.ts 按回合并好）；助手增量带 turn（口播回合号）
 * 时换回合必分、同回合不按静默切；两侧都无归属时退化为静默切分
 * （相邻增量间隔 > TURN_SILENCE_GAP_MS 即视为 turn 边界）。
 *
 * 单测：apps/admin-web/test/turns.test.ts
 */
import { REPLAY_MATCH_TOLERANCE_MS, utteranceEnd, type ReplayUtterance } from './replay';

/** 静默切分阈值：相邻增量落账间隔超过此值视为 turn 边界（回灌无 utterance 时的退化规则）。 */
export const TURN_SILENCE_GAP_MS = 2_000;

/** 收口所需的条目最小面（与 TranscriptEntry / HydratedTranscriptEntry 兼容）。 */
export interface TurnLikeEntry {
  role: 'assistant' | 'user';
  /** true=已收口（不再接增量；气泡不显示打字光标）。 */
  closed?: boolean;
}

/**
 * 实时收口：按当前拍 lane 判定尾条目的 turn 是否结束。
 * - 助手条目：lane 离开 speak → 收口（口播结束）；
 * - 用户条目：lane 离开 listen → 收口（模型转入想/说/静音，用户这轮说完了）。
 * 无需收口时原引用返回（每秒一拍，不无谓换引用触发重渲染）。
 */
export function closeTailTurn<T extends TurnLikeEntry>(transcript: readonly T[], lane: string): T[] {
  const last = transcript[transcript.length - 1];
  if (last === undefined || last.closed === true) return transcript as T[];
  const stillSpeaking = last.role === 'assistant' ? lane === 'speak' : lane === 'listen';
  if (stillSpeaking) return transcript as T[];
  return [...transcript.slice(0, -1), { ...last, closed: true }];
}

/** 会话结束/断开时的兜底收口（尾条目无论 lane 一律收口，打字光标停止）。 */
export function finalizeTurns<T extends TurnLikeEntry>(transcript: readonly T[]): T[] {
  const last = transcript[transcript.length - 1];
  if (last === undefined || last.closed === true) return transcript as T[];
  return [...transcript.slice(0, -1), { ...last, closed: true }];
}

/** 回灌切分的输入：单条 transcript.delta（ts=台账落账时刻；用户语音识别结果可由调用方换成说话时刻）。 */
export interface TurnDelta {
  role: 'assistant' | 'user';
  text: string;
  ts: number;
  /** 助手口播回合号（帧上的 turn；老台账没有）。 */
  turn?: number;
  /** 用户语音识别结果对应的录音段 id（帧上的 utteranceId；有就按 id 归属，不靠时间窗）。 */
  utteranceId?: string;
}

/** 切分出的 spoken turn（ts=首条增量时刻；id 由调用方分配）。 */
export interface SegmentedTurn {
  role: 'assistant' | 'user';
  text: string;
  ts: number;
}

/**
 * 增量时刻 → 归属的 utterance 区间 id：
 * - 优先取「ts 落在 [startedAt, startedAt+durationMs] 区间内」的段（防止长 turn
 *   尾部增量被邻段起点吸走）；
 * - 区间外时容忍 REPLAY_MATCH_TOLERANCE_MS 的边缘偏差取最近段；
 * - 无候选 undefined（交给静默切分兜底）。
 */
export function utteranceKeyForDelta(
  delta: { role: 'assistant' | 'user'; ts: number },
  utterances: readonly ReplayUtterance[],
): string | undefined {
  let inside: string | undefined;
  let insideDistance = Number.POSITIVE_INFINITY;
  let near: string | undefined;
  let nearDistance = Number.POSITIVE_INFINITY;
  for (const utterance of utterances) {
    if (utterance.role !== delta.role) continue;
    const end = utteranceEnd(utterance);
    if (delta.ts >= utterance.startedAt && delta.ts <= end) {
      const distance = delta.ts - utterance.startedAt;
      if (distance < insideDistance) {
        inside = utterance.id;
        insideDistance = distance;
      }
    } else {
      const edge = delta.ts < utterance.startedAt ? utterance.startedAt - delta.ts : delta.ts - end;
      if (edge <= REPLAY_MATCH_TOLERANCE_MS && edge < nearDistance) {
        near = utterance.id;
        nearDistance = edge;
      }
    }
  }
  return inside ?? near;
}

/** 两条都是助手增量且都带回合号时，是否同一回合（不知道回合号 → undefined）。 */
function sameAssistantTurn(prev: TurnDelta, delta: TurnDelta): boolean | undefined {
  if (prev.role !== 'assistant' || delta.role !== 'assistant' || prev.turn === undefined || delta.turn === undefined) return undefined;
  return prev.turn === delta.turn;
}

/**
 * 回灌 turn 切分：增量流 → spoken turn 列表。边界判定（按序扫描）：
 * 1. 角色切换必开新 turn；
 * 2. 助手增量回合号不同 → 新 turn（与实时视图同口径：换回合另起气泡）；
 * 3. 两侧都有 utterance 归属且归属不同 → 新 turn（utterance 区间是权威边界：同一回合被用户插话切成前后两段时也分开）；
 * 4. 任一侧无归属：同一回合不切；回合号也不知道 → 退化静默切分（间隔 > TURN_SILENCE_GAP_MS 开新 turn）。
 * 归属：带 utteranceId 且列表里有这一段的按 id，其余按时间区间（utteranceKeyForDelta）。
 */
export function segmentTurnDeltas(
  deltas: readonly TurnDelta[],
  utterances: readonly ReplayUtterance[] = [],
): SegmentedTurn[] {
  const turns: SegmentedTurn[] = [];
  const ids = new Set(utterances.map((utterance) => utterance.id));
  let prev: TurnDelta | undefined;
  let prevKey: string | undefined;
  for (const delta of deltas) {
    const key = delta.utteranceId !== undefined && ids.has(delta.utteranceId) ? delta.utteranceId : utteranceKeyForDelta(delta, utterances);
    const sameTurn = prev !== undefined ? sameAssistantTurn(prev, delta) : undefined;
    const boundary =
      prev === undefined ||
      prev.role !== delta.role ||
      sameTurn === false ||
      (key !== undefined && prevKey !== undefined
        ? key !== prevKey
        : sameTurn !== true && delta.ts - prev.ts > TURN_SILENCE_GAP_MS);
    const tail = turns[turns.length - 1];
    if (boundary || tail === undefined) {
      turns.push({ role: delta.role, text: delta.text, ts: delta.ts });
    } else {
      tail.text += delta.text;
    }
    prev = delta;
    prevKey = key;
  }
  return turns;
}
