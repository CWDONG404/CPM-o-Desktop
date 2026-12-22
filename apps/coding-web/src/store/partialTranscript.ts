/**
 * 两遍式转写在对话页的合并规则（纯函数，store/interactionSession 接线；单测 test/partial-transcript.test.ts）：
 *
 * - transcript.partial（说话期间的临时全文，替换语义）：按录音段 id 找条目——
 *   - 找不到：另起一条「临时」用户气泡（partial=true，弱化显示 + 打字光标），先把旧尾收口（与用户定稿另起气泡同口径）；
 *   - 找到且还是临时：原位换成新的全文（文字没变原引用返回，不触发重渲染）；
 *   - 找到但已定稿：迟到的临时字作废（绝不把定稿改回临时字）；
 *   - discard=true（这一段没有定稿）：撤掉这条临时气泡；已定稿的不动。
 * - transcript.delta（user，带 utteranceId 的定稿）：同一段已有临时气泡 → 原位换成定稿（partial 去掉），位置不动、不另起气泡；
 *   同一段已有定稿 → 重复帧作废；都没有 → 交回旧规则（appendTranscriptDelta：并进未收口的用户尾条目或另起），
 *   并把这一段的 id 记到那条上（之后再来的迟到临时字据此作废）。
 * 条目上的 utteranceIds 是它承载的全部录音段（旧规则把相邻几段并成一个气泡时有多个）。
 */
import { finalizeTurns } from './turns';

/** 合并规则关心的条目字段（与 store TranscriptEntry 兼容）。 */
export interface PartialAwareEntry {
  role: 'assistant' | 'user';
  text: string;
  closed?: boolean;
  /** 这条承载的录音段 id。 */
  utteranceIds?: string[];
  /** 临时字（流式小模型出的，等离线定稿替换）。 */
  partial?: boolean;
}

export interface PartialFrame {
  utteranceId: string;
  text: string;
  discard?: boolean;
}

function indexOfUtterance<T extends PartialAwareEntry>(transcript: readonly T[], utteranceId: string): number {
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    if (transcript[index]?.utteranceIds?.includes(utteranceId) === true) return index;
  }
  return -1;
}

function replaceAt<T>(list: readonly T[], index: number, next: T): T[] {
  return [...list.slice(0, index), next, ...list.slice(index + 1)];
}

/** transcript.partial 入转写；没有变化时原引用返回。create 由调用方分配 id / 时刻。 */
export function applyTranscriptPartial<T extends PartialAwareEntry>(
  transcript: readonly T[],
  frame: PartialFrame,
  create: (fields: { role: 'user'; text: string; partial: true; utteranceIds: string[] }) => T,
): T[] {
  const index = indexOfUtterance(transcript, frame.utteranceId);
  if (index >= 0) {
    const entry = transcript[index] as T;
    if (entry.partial !== true) return transcript as T[];
    if (frame.discard === true) return [...transcript.slice(0, index), ...transcript.slice(index + 1)];
    if (entry.text === frame.text) return transcript as T[];
    return replaceAt(transcript, index, { ...entry, text: frame.text });
  }
  if (frame.discard === true || frame.text.trim() === '') return transcript as T[];
  return [...finalizeTurns(transcript), create({ role: 'user', text: frame.text, partial: true, utteranceIds: [frame.utteranceId] })];
}

/**
 * 带 utteranceId 的用户定稿：同一段已有临时气泡 → 原位换成定稿；已有定稿 → 重复帧，原引用返回；
 * 都没有 → undefined（调用方交回 appendTranscriptDelta）。
 */
export function applyFinalTranscript<T extends PartialAwareEntry>(transcript: readonly T[], final: { utteranceId?: string; text: string }): T[] | undefined {
  if (final.utteranceId === undefined) return undefined;
  const index = indexOfUtterance(transcript, final.utteranceId);
  if (index < 0) return undefined;
  const entry = transcript[index] as T;
  if (entry.partial !== true) return transcript as T[];
  const { partial: _partial, ...rest } = entry;
  return replaceAt(transcript, index, { ...(rest as T), text: final.text });
}
