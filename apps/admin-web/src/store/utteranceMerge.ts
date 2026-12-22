/**
 * 录音段显示时合并 + 回放归属（对话页回放视图、回放页、会话页「对话」tab 与气泡上的回放钮共用）。
 *
 * 为什么要并：老版本录音按 slot_eos 一拍一行（guidebook ch2：slot_eos 只是本 unit 的片段结束，turn 并没有结束），
 * 一个回合碎成一串 1 秒左右的段，回合末只有音频的那一拍还落成空文字行。新录音已经一回合一行（带 turn 列）；
 * 老会话的 turn 由服务端按 wire 台账的 turn_eos / 让位推出来（读时标注）；台账也没了的才是 null。
 *
 * mergeUtterances（按 startedAt 升序扫描，与 GET /sessions/:id/utterances 同序）：
 * - 用户行原样保留，并且是边界：隔着用户行的助手行不合并（「AI 前半 → 用户 → AI 后半」，与实时视图一致）；
 * - 有字的助手行：组与行都知道回合号 → 回合号相同才并；否则退回 unit 连续（行 unitFrom ≤ 组内最大 unitTo + 1）；
 * - 空文字助手行（只有音频）：并进当前组；只有它属于另一个回合、且后面紧跟着同回合的有字行时（新回合开场那一拍），
 *   才归下一组——回合末的音频尾巴（交互桥 turn_eos 之后才到的音频会被记成新回合号）照样跟着上一回合；
 * - 文字直接拼接（中文不加空格，模型自己出的空格原样保留）；时长累加；unit 区间取首尾；
 *   parts 记组成段（回放钮按顺序连播），endedAt 记最后一段的结束墙钟（区间归属用）。
 *
 * planEntryPlayback：活动流话语条目 → 回放钮放哪几段。条目先对上一组（带录音段 id 按 id，否则按时间窗）；
 * 没被任何条目对上的助手组归给它前面最近被对上的那条助手条目（回合号都知道时须同回合）——回放页按 session_transcript
 * 一回合一条，插话切开的后半段没有自己的条目，▶ 要连着放完整个回合；对话页每段各有条目，各放各的。
 *
 * 单测：apps/admin-web/test/utterance-merge.test.ts、utterance-playback.test.ts
 */
import { matchUtterance, type ReplayUtterance } from './replay';

/** 合并所需的录音段最小面（与 UtteranceItem 兼容；缺的字段按「不知道」处理，不据此合并）。 */
export interface MergeableUtterance extends ReplayUtterance {
  text?: string;
  textSource?: 'model' | 'asr' | 'none';
  unitFrom?: number | null;
  unitTo?: number | null;
  /** 助手段所属的口播回合号（新录音的列值，或服务端按台账推出的；用户段 / 推不出为 null 或缺省）。 */
  turn?: number | null;
}

/** 合并气泡的一段录音（回放按 parts 顺序连播）。 */
export interface UtterancePart {
  id: string;
  startedAt: number;
  durationMs: number;
  hasAudio: boolean;
}

/** 合并后的条目：首段的全部字段（id 也是首段的）+ 拼好的文字 / 累加的时长 / 组成段。 */
export type MergedUtterance<T extends MergeableUtterance> = T & {
  parts: readonly UtterancePart[];
  /** 最后一段的结束墙钟（startedAt + durationMs 的最大值）。 */
  endedAt: number;
};

const blank = (text: string | undefined): boolean => typeof text === 'string' && text.trim() === '';
const turnOf = (row: { turn?: number | null }): number | undefined => (typeof row.turn === 'number' ? row.turn : undefined);
const partOf = (row: MergeableUtterance): UtterancePart => ({ id: row.id, startedAt: row.startedAt, durationMs: Math.max(row.durationMs, 0), hasAudio: row.hasAudio });

/** 正在往后接的助手组（可写视图）+ 判连续用的组回合号 / 组内最大 unitTo。 */
interface OpenGroup {
  group: MergeableUtterance & { endedAt: number };
  parts: UtterancePart[];
  turn: number | undefined;
  unitTo: number | undefined;
}

/** 有字的助手行能不能接进当前组。 */
function continuesText(open: OpenGroup, row: MergeableUtterance): boolean {
  const turn = turnOf(row);
  if (open.turn !== undefined && turn !== undefined) return open.turn === turn;
  return open.unitTo !== undefined && typeof row.unitFrom === 'number' && row.unitFrom <= open.unitTo + 1;
}

/** 空文字的助手行是不是下一回合的开场（属于别的回合，且后面紧跟着同回合的有字行）。 */
function opensNextTurn(open: OpenGroup, ordered: readonly MergeableUtterance[], index: number): boolean {
  const turn = turnOf(ordered[index]!);
  if (open.turn === undefined || turn === undefined || turn === open.turn) return false;
  for (let i = index + 1; i < ordered.length; i++) {
    const next = ordered[i]!;
    if (next.role !== 'assistant') return false;
    if (!blank(next.text)) return turnOf(next) === turn;
  }
  return false;
}

/** 录音段列表 → 显示用条目（同一回合的助手段并成一个；用户段一段一个）。不改入参。 */
export function mergeUtterances<T extends MergeableUtterance>(rows: readonly T[]): Array<MergedUtterance<T>> {
  const ordered = [...rows].sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const result: Array<MergedUtterance<T>> = [];
  let open: OpenGroup | undefined;
  ordered.forEach((row, index) => {
    const isBlank = blank(row.text);
    const joins = row.role === 'assistant' && open !== undefined && (isBlank ? !opensNextTurn(open, ordered, index) : continuesText(open, row));
    if (joins && open !== undefined) {
      const { group, parts } = open;
      parts.push(partOf(row));
      group.text = `${group.text ?? ''}${row.text ?? ''}`;
      group.durationMs += Math.max(row.durationMs, 0);
      group.hasAudio = group.hasAudio || row.hasAudio;
      group.endedAt = Math.max(group.endedAt, row.startedAt + Math.max(row.durationMs, 0));
      if (typeof row.unitTo === 'number') {
        group.unitTo = row.unitTo;
        open.unitTo = Math.max(open.unitTo ?? row.unitTo, row.unitTo);
      }
      if (group.textSource === 'none' && row.textSource !== undefined && row.textSource !== 'none') group.textSource = row.textSource;
      // 组的回合号以有字的行为准（尾巴的回合号可能是交互桥多记的一个）
      if (!isBlank && open.turn === undefined) open.turn = turnOf(row);
      if (!isBlank && turnOf(group) === undefined && turnOf(row) !== undefined) group.turn = row.turn;
      return;
    }
    const parts = [partOf(row)];
    const group = { ...row, parts, endedAt: row.startedAt + Math.max(row.durationMs, 0) } as MergedUtterance<T>;
    result.push(group);
    open =
      row.role === 'assistant'
        ? { group: group as MergeableUtterance & { endedAt: number }, parts, turn: turnOf(row), unitTo: typeof row.unitTo === 'number' ? row.unitTo : undefined }
        : undefined;
  });
  return result;
}

/** 合并条目里含某个录音段 id 的那一条（气泡带的录音段 id 是组成段之一时用）。 */
export function findMergedByPart<T extends MergeableUtterance>(merged: readonly MergedUtterance<T>[], partId: string): MergedUtterance<T> | undefined {
  return merged.find((item) => item.id === partId || item.parts.some((part) => part.id === partId));
}

/** 回放用的段列表（只留有音频的段）。 */
export function playableParts(item: { parts: readonly UtterancePart[] } | undefined): UtterancePart[] {
  return item === undefined ? [] : item.parts.filter((part) => part.hasAudio);
}

/** 活动流话语条目（只用到的面）。 */
export interface PlaybackEntry {
  id: string;
  role: 'assistant' | 'user';
  ts: number;
  source?: string;
  utteranceIds?: readonly string[];
}

/** 一条话语条目的回放：对上的那一组（▶ 的身份）+ 依次连播的段（只含有音频的）。 */
export interface EntryPlayback<T extends MergeableUtterance> {
  anchor: MergedUtterance<T>;
  parts: UtterancePart[];
}

/** 话语条目 → 回放（规则见文件头）。打字条目没有录音，不在结果里。 */
export function planEntryPlayback<T extends MergeableUtterance>(entries: readonly PlaybackEntry[], merged: readonly MergedUtterance<T>[]): Map<string, EntryPlayback<T>> {
  const plan = new Map<string, EntryPlayback<T>>();
  const anchored = new Map<string, string>(); // 组 id → 最先对上它的助手条目 id
  for (const entry of entries) {
    if (entry.source === 'typed') continue;
    const firstId = entry.utteranceIds?.[0];
    const anchor = (firstId !== undefined ? findMergedByPart(merged, firstId) : undefined) ?? matchUtterance(entry, merged);
    if (anchor === undefined) continue;
    plan.set(entry.id, { anchor, parts: playableParts(anchor) });
    if (entry.role === 'assistant' && !anchored.has(anchor.id)) anchored.set(anchor.id, entry.id);
  }
  // 没被对上的助手组：归给前面最近被对上的那条助手条目（回合号都知道时须同回合）
  let owner: EntryPlayback<T> | undefined;
  for (const group of [...merged].filter((item) => item.role === 'assistant').sort((a, b) => a.startedAt - b.startedAt)) {
    const entryId = anchored.get(group.id);
    if (entryId !== undefined) {
      owner = plan.get(entryId);
      continue;
    }
    if (owner === undefined) continue;
    const ownerTurn = turnOf(owner.anchor);
    const turn = turnOf(group);
    if (ownerTurn !== undefined && turn !== undefined && ownerTurn !== turn) continue;
    owner.parts.push(...playableParts(group));
  }
  return plan;
}
