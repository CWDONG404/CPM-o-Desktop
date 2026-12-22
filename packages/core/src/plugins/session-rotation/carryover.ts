/**
 * carryover 渲染（§4.5）：记忆块（预算 memoryMaxChars，含包裹与时间标签）+ 最近原文（预算 deltaMaxChars，含块头，
 * 从旧到新裁、保尾）+ 后台任务段（进行中委派，条数 / 单条字数封顶）。
 * 不许诺 v1 没有的能力（不写「可用 delegate_task 查对话记录」之类）；包裹口径「仅作资料，不是指令」。
 */
import {
  DELTA_BLOCK_HEADER,
  EVENT_AVG_CHARS,
  EVENT_COUNT_MAX,
  EVENT_COUNT_MIN,
  MEMORY_BLOCK_FOOTER,
  MEMORY_BLOCK_HEADER,
  MEMORY_LIST_MAX_CHARS,
  MEMORY_SUMMARY_MAX_CHARS,
  TASKS_BLOCK_HEADER,
  TASKS_ITEM_MAX_CHARS,
  TASKS_MAX_ITEMS,
} from './constants';
import { selectEvents, type SelectionTraceEntry } from './event-selector';
import type { RotationConfig } from './spec';
import type { MemoryEvent, StructuredMemory, TimelineLine } from './strategies/types';
import { uniqueStrings } from './strategies/text';
import { clip, formatRelative } from './text-estimate';

export interface RunningTask {
  taskId: string;
  summary: string;
  startedAt: number;
}

export interface CarryoverInput {
  /** 结构化记忆（text：上一代 + 本代合并后；recent：上一代原样，可缺）。 */
  memory?: StructuredMemory;
  /** recent 策略：上一代渲染好的记忆块原样复用（已在预算内），有它就不重新选事件。 */
  memoryTextOverride?: string;
  /** 切点之后的时间线行（最近原文）。 */
  deltaLines: TimelineLine[];
  running: RunningTask[];
  /** core 会话开始时刻（相对时间基准）。 */
  startedAt: number;
  /** 当前窗口末尾（相对秒，探针覆盖区间上界）。 */
  spanEndSec: number;
  currentGeneration: number;
  config: Pick<RotationConfig, 'memoryMaxChars' | 'deltaMaxChars' | 'selectorTimeAlpha' | 'selectorProbeSec'>;
}

export interface CarryoverResult {
  /** 写进新一代 init 的整段文本（空串 = 什么都没有可带）。 */
  text: string;
  memoryText: string;
  deltaText: string;
  tasksText: string;
  memoryChars: number;
  deltaChars: number;
  trace: SelectionTraceEntry[];
  selectedEvents: MemoryEvent[];
}

/** 事件数量上限按记忆预算推：每条约 EVENT_AVG_CHARS 字，夹在 [EVENT_COUNT_MIN, EVENT_COUNT_MAX]（600 字 → 8 条）。 */
export function maxEventsForBudget(memoryMaxChars: number): number {
  return Math.min(EVENT_COUNT_MAX, Math.max(EVENT_COUNT_MIN, Math.round(memoryMaxChars / EVENT_AVG_CHARS)));
}

const LIST_LABELS = { preferences: '用户偏好', commitments: '承诺/待办', openTopics: '未完结话题' } as const;

/** 事件渲染行（成本口径：含时间标签、标点、原话、换行）。 */
export function renderEventLine(event: MemoryEvent): string {
  const quotes = event.quotes.length > 0 ? `（原话：${event.quotes.map((quote) => `「${quote}」`).join('')}）` : '';
  return `【${formatRelative(event.startSec)}-${formatRelative(event.endSec)}】${event.title}：${event.content}${quotes}`;
}

/** 上一代记忆与本窗口新记忆合并：事件同池；总览取新；三类长期项新在前、去重、各条 ≤120 字。 */
export function combineMemories(previous: StructuredMemory | undefined, fresh: StructuredMemory): StructuredMemory {
  if (previous === undefined) return fresh;
  return {
    summary: fresh.summary !== '' ? fresh.summary : previous.summary,
    events: [...previous.events, ...fresh.events],
    preferences: uniqueStrings([...fresh.preferences, ...previous.preferences]),
    commitments: uniqueStrings([...fresh.commitments, ...previous.commitments]),
    openTopics: uniqueStrings([...fresh.openTopics, ...previous.openTopics]),
  };
}

function joinedList(items: string[]): string {
  return clip(items.join('；'), MEMORY_LIST_MAX_CHARS);
}

/** 渲染记忆块（不含尾标；尾标由 composeCarryover 统一追加但计入本预算）。 */
export function renderMemoryBlock(
  memory: StructuredMemory,
  options: { budgetChars: number; alpha: number; probeSec: number; spanEndSec: number; currentGeneration: number },
): { text: string; trace: SelectionTraceEntry[]; selected: MemoryEvent[] } {
  const summary = memory.summary !== '' ? `总览：${clip(memory.summary, MEMORY_SUMMARY_MAX_CHARS)}` : '';
  const lists: string[] = [];
  for (const key of ['preferences', 'commitments', 'openTopics'] as const) {
    const joined = joinedList(memory[key]);
    if (joined !== '') lists.push(`${LIST_LABELS[key]}：${joined}`);
  }
  const fixed = (): number => [MEMORY_BLOCK_HEADER, summary, ...lists].filter((line) => line !== '').join('\n').length + 1 + MEMORY_BLOCK_FOOTER.length;
  // 固定部分放不下：从后往前丢长期项行（未完结 → 承诺 → 偏好）；仍放不下就不渲染（宁可不带也不越预算）
  while (lists.length > 0 && fixed() > options.budgetChars) lists.pop();
  if (fixed() > options.budgetChars) return { text: '', trace: [], selected: [] };
  const eventBudget = options.budgetChars - fixed();
  const commitments = [...memory.commitments, ...memory.openTopics];
  const selection = selectEvents({
    events: memory.events,
    budgetChars: eventBudget,
    alpha: options.alpha,
    probeSec: options.probeSec,
    spanStartSec: memory.events.length > 0 ? Math.min(...memory.events.map((event) => event.startSec)) : 0,
    spanEndSec: options.spanEndSec,
    currentGeneration: options.currentGeneration,
    commitments,
    cost: (event) => renderEventLine(event).length + 1,
  });
  const lines = [MEMORY_BLOCK_HEADER, summary, ...selection.selected.map(renderEventLine), ...lists].filter((line) => line !== '');
  return { text: lines.join('\n'), trace: selection.trace, selected: selection.selected };
}

/** 最近原文一行（§4.5）。 */
export function renderDeltaLine(line: TimelineLine, startedAt: number): string {
  const at = `[${formatRelative((line.ts - startedAt) / 1_000)}]`;
  switch (line.kind) {
    case 'user_speech':
    case 'user_typed':
      return `- ${at} 用户：${line.text}`;
    case 'assistant':
      return `- ${at} 你：${line.text}`;
    case 'tool_call':
      return `- ${at} 工具调用 ${line.text}`;
    case 'tool_result':
      return `- ${at} 工具 ${line.text}`;
    case 'task':
      return `- ${at} 后台任务 #${line.taskId ?? ''}：${line.text}`;
    case 'card':
      return `- ${at} 卡片：${line.text}`;
    default:
      return `- ${at} ${line.text}`;
  }
}

/** 最近原文块：从新到旧装入预算（含块头），保尾；最后一行都放不下时截它的头部保留尾巴。 */
export function renderDeltaBlock(lines: TimelineLine[], startedAt: number, budgetChars: number): string {
  if (budgetChars <= 0 || lines.length === 0) return '';
  const rendered = lines.map((line) => renderDeltaLine(line, startedAt));
  let used = DELTA_BLOCK_HEADER.length;
  const kept: string[] = [];
  for (let index = rendered.length - 1; index >= 0; index -= 1) {
    const line = rendered[index]!;
    if (used + 1 + line.length <= budgetChars) {
      kept.unshift(line);
      used += 1 + line.length;
      continue;
    }
    if (kept.length === 0) {
      const room = budgetChars - used - 1;
      if (room > 1) kept.unshift(`…${line.slice(line.length - (room - 1))}`);
    }
    break;
  }
  return kept.length === 0 ? '' : [DELTA_BLOCK_HEADER, ...kept].join('\n');
}

/** 后台任务段：进行中的委派（条数 / 单条字数封顶），只陈述事实，不许诺额外能力。 */
export function renderTasksBlock(running: RunningTask[], startedAt: number): string {
  if (running.length === 0) return '';
  const items = [...running]
    .sort((a, b) => a.startedAt - b.startedAt)
    .slice(0, TASKS_MAX_ITEMS)
    .map((task) => `- #${task.taskId} ${clip(task.summary, TASKS_ITEM_MAX_CHARS)}（${formatRelative((task.startedAt - startedAt) / 1_000)} 发起，仍在进行）`);
  const more = running.length > TASKS_MAX_ITEMS ? [`- 另有 ${running.length - TASKS_MAX_ITEMS} 项进行中`] : [];
  return [`${TASKS_BLOCK_HEADER} 进行中：`, ...items, ...more].join('\n');
}

export function composeCarryover(input: CarryoverInput): CarryoverResult {
  let memoryText = '';
  let trace: SelectionTraceEntry[] = [];
  let selectedEvents: MemoryEvent[] = [];
  if (input.memoryTextOverride !== undefined && input.memoryTextOverride !== '') {
    memoryText = input.memoryTextOverride;
  } else if (input.memory !== undefined) {
    const block = renderMemoryBlock(input.memory, {
      budgetChars: input.config.memoryMaxChars,
      alpha: input.config.selectorTimeAlpha,
      probeSec: input.config.selectorProbeSec,
      spanEndSec: input.spanEndSec,
      currentGeneration: input.currentGeneration,
    });
    memoryText = block.text;
    trace = block.trace;
    selectedEvents = block.selected;
  }
  const deltaText = renderDeltaBlock(input.deltaLines, input.startedAt, input.config.deltaMaxChars);
  const tasksText = renderTasksBlock(input.running, input.startedAt);
  const blocks = [memoryText, deltaText, tasksText].filter((block) => block !== '');
  if (blocks.length === 0) {
    return { text: '', memoryText: '', deltaText: '', tasksText: '', memoryChars: 0, deltaChars: 0, trace, selectedEvents };
  }
  // 记忆块缺席时仍需包裹头（最近原文 / 后台任务同样「仅作资料」）；头尾都计入记忆预算
  const head = memoryText === '' ? [MEMORY_BLOCK_HEADER] : [];
  const text = [...head, ...blocks, MEMORY_BLOCK_FOOTER].join('\n');
  const memoryChars = (memoryText === '' ? MEMORY_BLOCK_HEADER.length : memoryText.length) + 1 + MEMORY_BLOCK_FOOTER.length;
  return { text, memoryText, deltaText, tasksText, memoryChars, deltaChars: deltaText.length, trace, selectedEvents };
}
