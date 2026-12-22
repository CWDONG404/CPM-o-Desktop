/**
 * 事件选择（改自 dev_mem mceval/temporal_select.py 的两阶段预算；Span 换成文本事件，成本=渲染后字数）：
 * - 池 = 上一代结构化事件 + 本代新事件；成本 = 渲染行字数（含【MM:SS-MM:SS】与标点、换行）；
 * - 价值 = 1 + 有原话 +1 + 命中承诺/待办 +1 + 新近度(0..1) + 本代事件 +0.5；
 * - 阶段一：按 价值/成本 贪心装入 (1-α)·预算；阶段二：时间探针（每 probeSec 一个）按覆盖收益/成本贪心补完整事件，
 *   收益 ≤ 0 即停（阶段一剩余预算流入阶段二；α=0 时阶段一已把能装的都装了，退化为纯价值）；
 * - 不截断事件、宁可用不满；输出 trace（真机 A/B 复盘）。
 */
import { COMMITMENT_MATCH_GRAM } from './constants';
import type { MemoryEvent } from './strategies/types';

export interface SelectionTraceEntry {
  eventId: string;
  gain: number;
  cost: number;
  cumulative: number;
  stage: 'value' | 'time';
}

export interface SelectorInput {
  events: MemoryEvent[];
  budgetChars: number;
  /** 时间覆盖阶段占预算比例（rotation.selectorTimeAlpha）。 */
  alpha: number;
  /** 探针格宽（秒，rotation.selectorProbeSec）。 */
  probeSec: number;
  /** 覆盖区间（相对秒）：通常 = 池内最早事件起点 .. 当前窗口末尾。 */
  spanStartSec: number;
  spanEndSec: number;
  currentGeneration: number;
  /** 承诺 / 待办 / 未完结话题文本（命中 +1）。 */
  commitments: string[];
  /** 渲染成本（字数，含换行）。 */
  cost: (event: MemoryEvent) => number;
}

export interface SelectorResult {
  /** 按时间排序的选中事件。 */
  selected: MemoryEvent[];
  trace: SelectionTraceEntry[];
  usedChars: number;
}

const EPSILON = 1e-9;

function grams(text: string, size: number): Set<string> {
  const flat = text.replace(/\s+/g, '');
  const out = new Set<string>();
  for (let index = 0; index + size <= flat.length; index += 1) out.add(flat.slice(index, index + size));
  return out;
}

/** 事件文本与任一承诺 / 待办共享 ≥ COMMITMENT_MATCH_GRAM 字的连续片段。 */
export function hitsCommitment(event: MemoryEvent, commitments: string[]): boolean {
  if (commitments.length === 0) return false;
  const eventGrams = grams(`${event.title}${event.content}`, COMMITMENT_MATCH_GRAM);
  if (eventGrams.size === 0) return false;
  return commitments.some((item) => {
    for (const gram of grams(item, COMMITMENT_MATCH_GRAM)) if (eventGrams.has(gram)) return true;
    return false;
  });
}

export function eventValue(event: MemoryEvent, input: SelectorInput, minStart: number, maxEnd: number): number {
  const recency = maxEnd > minStart ? (event.endSec - minStart) / (maxEnd - minStart) : 1;
  return (
    1 +
    (event.quotes.length > 0 ? 1 : 0) +
    (hitsCommitment(event, input.commitments) ? 1 : 0) +
    Math.min(1, Math.max(0, recency)) +
    (event.generation === input.currentGeneration ? 0.5 : 0)
  );
}

/** 探针到事件集合的最近距离（落在某事件区间内为 0）。 */
function probeDistance(probe: number, selected: MemoryEvent[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (const event of selected) {
    const distance = probe < event.startSec ? event.startSec - probe : probe > event.endSec ? probe - event.endSec : 0;
    if (distance < best) best = distance;
  }
  return best;
}

function coverage(probes: number[], selected: MemoryEvent[], span: number): number {
  if (selected.length === 0) return 0;
  let total = 0;
  for (const probe of probes) total += 1 - Math.min(1, probeDistance(probe, selected) / span);
  return total;
}

export function selectEvents(input: SelectorInput): SelectorResult {
  const budget = Math.max(0, Math.floor(input.budgetChars));
  const trace: SelectionTraceEntry[] = [];
  const selected: MemoryEvent[] = [];
  const chosen = new Set<string>();
  let used = 0;
  if (budget === 0 || input.events.length === 0) return { selected, trace, usedChars: 0 };

  const minStart = Math.min(...input.events.map((event) => event.startSec));
  const maxEnd = Math.max(...input.events.map((event) => event.endSec));
  const costs = new Map(input.events.map((event) => [event.id, Math.max(1, input.cost(event))] as const));
  const costOf = (event: MemoryEvent): number => costs.get(event.id) ?? 1;

  // 阶段一：价值/成本贪心（预算 (1-α)·budget；放不下的跳过，继续试更小的——宁可用不满也不截断）
  const alpha = Math.min(1, Math.max(0, input.alpha));
  const valueBudget = Math.floor((1 - alpha) * budget);
  const ranked = input.events
    .map((event) => ({ event, value: eventValue(event, input, minStart, maxEnd) }))
    .sort((a, b) => b.value / costOf(b.event) - a.value / costOf(a.event) || a.event.startSec - b.event.startSec);
  for (const { event, value } of ranked) {
    const cost = costOf(event);
    if (used + cost > valueBudget) continue;
    used += cost;
    chosen.add(event.id);
    selected.push(event);
    trace.push({ eventId: event.id, gain: round(value), cost, cumulative: used, stage: 'value' });
  }

  // 阶段二：时间探针覆盖（剩余预算 = budget − used）
  const spanStart = Math.min(input.spanStartSec, minStart);
  const spanEnd = Math.max(input.spanEndSec, maxEnd, spanStart);
  const span = Math.max(1, spanEnd - spanStart);
  const step = Math.max(1, input.probeSec);
  const probes: number[] = [];
  for (let probe = spanStart; probe <= spanEnd + EPSILON; probe += step) probes.push(probe);
  let current = coverage(probes, selected, span);
  for (;;) {
    let best: { event: MemoryEvent; gain: number; cost: number } | undefined;
    for (const event of input.events) {
      if (chosen.has(event.id)) continue;
      const cost = costOf(event);
      if (used + cost > budget) continue;
      const gain = coverage(probes, [...selected, event], span) - current;
      if (gain <= EPSILON) continue;
      if (best === undefined || gain / cost > best.gain / best.cost + EPSILON) best = { event, gain, cost };
    }
    if (best === undefined) break;
    used += best.cost;
    current += best.gain;
    chosen.add(best.event.id);
    selected.push(best.event);
    trace.push({ eventId: best.event.id, gain: round(best.gain), cost: best.cost, cumulative: used, stage: 'time' });
  }

  selected.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  return { selected, trace, usedChars: used };
}

function round(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}
