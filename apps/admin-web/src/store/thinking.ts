/**
 * 模型思考流（transcript.think 下行帧 → 对话页活动流的思考折叠块）。
 *
 * 帧形状（与 transcript.delta 同信封；协议联合里还没有这一型，前端本地定义）：
 *   { type: 'transcript.think', phase: 'begin' | 'delta' | 'end', text, unitIndex? }
 * 归并规则（applyThinkFrame，纯函数可单测）：
 * - begin：先把仍开着的尾条目收口，再开新条目（open=true）；
 * - delta：并进开着的尾条目；没有开着的（漏了 begin）就开新条目——不丢字；
 * - end：给开着的尾条目补字并收口；没有开着的且带字 → 补一条已收口条目；
 * - 环形上限 THINK_MAX_ENTRIES；会话结束兜底收口（finalizeThinks）。
 * 打断（本地点打断 / 服务端宣告 session.state.interrupted）：开着的尾条目收口，之后到达的残留 delta / end 一律丢弃，
 * 直到下一个 begin（新的思考段）——与打断线丢弃被打断回合残留口播同一口径（被打断回合的思考也丢）。
 * 刷新回灌：wire 台账的 transcript.think 行按同一规则重建（rebuildThinks，ts=落账时刻）。
 *
 * 单独一个小 store（而不是塞进 interactionSession）：会话 store 只在连接 / 收尾 / 回灌三处各调一行，
 * 思考流的状态与规则都在这里。单测：apps/admin-web/test/thinking.test.ts
 */
import { create } from 'zustand';
import type { WireEventRecord } from '@cpmo/protocol';

export const THINK_MAX_ENTRIES = 100;

export interface TranscriptThinkFrame {
  type: 'transcript.think';
  phase: 'begin' | 'delta' | 'end';
  text: string;
  unitIndex?: number;
}

export interface ThinkEntry {
  id: number;
  /** 条目起点（首帧到达 / 落账时刻）——活动流按此排序穿插。 */
  ts: number;
  text: string;
  /** 仍在流式到达（折叠块标签显示「思考中…」）。 */
  open: boolean;
}

export function isThinkFrame(value: unknown): value is TranscriptThinkFrame {
  if (typeof value !== 'object' || value === null) return false;
  const frame = value as Record<string, unknown>;
  return frame.type === 'transcript.think' && (frame.phase === 'begin' || frame.phase === 'delta' || frame.phase === 'end');
}

function closeTail(entries: readonly ThinkEntry[]): ThinkEntry[] {
  const last = entries[entries.length - 1];
  if (last === undefined || !last.open) return entries as ThinkEntry[];
  return [...entries.slice(0, -1), { ...last, open: false }];
}

/** 一帧归并进思考流（返回新数组；无变化时原引用返回）。 */
export function applyThinkFrame(entries: readonly ThinkEntry[], frame: TranscriptThinkFrame, ts: number, nextId: number): ThinkEntry[] {
  const text = typeof frame.text === 'string' ? frame.text : '';
  const last = entries[entries.length - 1];
  const tailOpen = last !== undefined && last.open;
  let next: ThinkEntry[];
  switch (frame.phase) {
    case 'begin':
      next = [...closeTail(entries), { id: nextId, ts, text, open: true }];
      break;
    case 'delta':
      if (text === '') return entries as ThinkEntry[];
      next = tailOpen ? [...entries.slice(0, -1), { ...last, text: last.text + text }] : [...entries, { id: nextId, ts, text, open: true }];
      break;
    case 'end':
      if (tailOpen) next = [...entries.slice(0, -1), { ...last, text: last.text + text, open: false }];
      else if (text !== '') next = [...entries, { id: nextId, ts, text, open: false }];
      else return entries as ThinkEntry[];
      break;
  }
  // 空壳条目（begin 后什么都没来就收口）不留
  return next.filter((entry) => entry.open || entry.text.trim() !== '').slice(-THINK_MAX_ENTRIES);
}

/** 会话结束兜底：仍开着的条目一律收口（折叠块不再显示「思考中…」）。 */
export function finalizeThinks(entries: readonly ThinkEntry[]): ThinkEntry[] {
  const last = entries[entries.length - 1];
  if (last === undefined || !last.open) return entries as ThinkEntry[];
  return closeTail(entries).filter((entry) => entry.text.trim() !== '');
}

/** wire 台账 transcript.think 行 → 思考条目（刷新回灌；全部收口）。 */
export function rebuildThinks(events: readonly WireEventRecord[]): ThinkEntry[] {
  let entries: ThinkEntry[] = [];
  let id = 0;
  for (const record of events) {
    if (record.eventType !== 'transcript.think') continue;
    let payload: unknown;
    try {
      payload = JSON.parse(record.eventJson);
    } catch {
      continue;
    }
    if (!isThinkFrame(payload)) continue;
    id += 1;
    entries = applyThinkFrame(entries, payload, record.createdAt, id);
  }
  return finalizeThinks(entries);
}

/** 打断：开着的尾条目收口（空壳不留）。 */
export function interruptThinks(entries: readonly ThinkEntry[]): ThinkEntry[] {
  return finalizeThinks(entries);
}

interface ThinkStreamState {
  entries: ThinkEntry[];
  /** 打断后丢弃残留帧，直到下一个 begin。 */
  dropUntilBegin: boolean;
  /** 实时帧（ts=到达时刻）。 */
  apply(frame: TranscriptThinkFrame): void;
  /** 打断：收口尾条目并丢弃被打断回合的残留思考帧。 */
  interrupt(): void;
  /** 新会话：清空。 */
  reset(): void;
  /** 会话结束：兜底收口。 */
  finalize(): void;
  /** 刷新回灌：整体替换。 */
  replace(entries: ThinkEntry[]): void;
}

let thinkId = 0;

export const useThinkStream = create<ThinkStreamState>()((set) => ({
  entries: [],
  dropUntilBegin: false,
  apply: (frame) =>
    set((state) => {
      // 打断后的残留（被打断回合还没收住的 delta / end）：丢弃，等新的 begin
      if (state.dropUntilBegin && frame.phase !== 'begin') return {};
      const next = applyThinkFrame(state.entries, frame, Date.now(), thinkId + 1);
      if (next === state.entries) return state.dropUntilBegin ? { dropUntilBegin: false } : {};
      thinkId += 1;
      return { entries: next, dropUntilBegin: false };
    }),
  interrupt: () => set((state) => ({ entries: interruptThinks(state.entries), dropUntilBegin: true })),
  reset: () => set({ entries: [], dropUntilBegin: false }),
  finalize: () => set((state) => ({ entries: finalizeThinks(state.entries) })),
  replace: (entries) => {
    thinkId = Math.max(thinkId, ...entries.map((entry) => entry.id), 0);
    set({ entries, dropUntilBegin: false });
  },
}));
