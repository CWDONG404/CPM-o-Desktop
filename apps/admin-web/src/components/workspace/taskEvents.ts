/**
 * 后台任务中间消息（GET /delegations/:id/messages、WS delegation.message、GET /sessions/:id/task-events）
 * 的类别词表与展示口径——纯数据层，任务页输出流、活动流紧凑行、委派展开面板、回放页任务过程共用一份
 * （以前三处各写一张 KIND_META，新类别一来就各炸各的）。
 *
 * kind 一律按 string 收：后端先升级出新类别、前端还不认识时按「未知类别」原样显示，不炸渲染。
 * 单测：apps/admin-web/test/task-events.test.ts
 */
import type { BrainTaskProgress } from '@cpmo/protocol';

/** 已知类别（与后端 task-events 契约同序）。 */
export const TASK_EVENT_KINDS = [
  'progress',
  'tool_call',
  'tool_result',
  'control',
  'assistant',
  'thinking',
  'subagent',
  'question',
  'answer',
] as const;
export type TaskEventKind = (typeof TASK_EVENT_KINDS)[number];

export function isTaskEventKind(value: unknown): value is TaskEventKind {
  return typeof value === 'string' && (TASK_EVENT_KINDS as readonly string[]).includes(value);
}

/** 渲染所需最小面（BrainTaskMessage 与 task-events 接口条目都满足）。 */
export interface TaskEventLike {
  seq: number;
  kind: string;
  role?: string;
  content: string;
  card?: unknown;
  progress?: BrainTaskProgress;
  iteration?: number;
  ts: number;
}

/** 徽标色系（具体色值在 TaskEventView 里按配色取）。 */
export type TaskEventTone = 'neutral' | 'tool' | 'result' | 'warning' | 'accent' | 'weak' | 'agent' | 'ok';

export interface TaskEventStyle {
  tone: TaskEventTone;
  /** 正文按 Markdown 渲染（工具调用 / 结果多为 YAML、JSON 摘要，原样保留）。 */
  markdown: boolean;
  /** 默认折叠（思考：弱化、点开才看全文）。 */
  folded: boolean;
}

const STYLES: Record<TaskEventKind, TaskEventStyle> = {
  progress: { tone: 'neutral', markdown: true, folded: false },
  tool_call: { tone: 'tool', markdown: false, folded: false },
  tool_result: { tone: 'result', markdown: false, folded: false },
  control: { tone: 'warning', markdown: true, folded: false },
  assistant: { tone: 'accent', markdown: true, folded: false },
  thinking: { tone: 'weak', markdown: false, folded: true },
  subagent: { tone: 'agent', markdown: true, folded: false },
  question: { tone: 'warning', markdown: true, folded: false },
  answer: { tone: 'ok', markdown: true, folded: false },
};

/** 未知类别：中性色、原样文本、不折叠。 */
const UNKNOWN_STYLE: TaskEventStyle = { tone: 'neutral', markdown: false, folded: false };

export function taskEventStyle(kind: string): TaskEventStyle {
  return isTaskEventKind(kind) ? STYLES[kind] : UNKNOWN_STYLE;
}

/** 类别徽标文案：已知类别取文案包，未知类别原样显示类别名。 */
export function taskEventLabel(kind: string, labels: Readonly<Record<TaskEventKind, string>>): string {
  return isTaskEventKind(kind) ? labels[kind] : kind;
}

/** 一行一步的条目口径（右栏任务卡步骤时间线 / 对话流过程组展开体共用）。 */
export interface TaskStep {
  label: string;
  /** 一行详情（已压掉换行与连续空白；可为 ''）。 */
  detail: string;
  /** 步骤点色系：工具橙 / 追加指令琥珀 / 其余推理蓝。 */
  kind: 'think' | 'tool' | 'control';
}

/**
 * 中间消息 → 一行一步：工具结果=工具名、追加指令照旧；其余类别（进度 / 调用工具 / 后台回复 / 思考 / 子 Agent /
 * 提问 / 回答…）一律按任务事件词表（activity.taskKinds）出标签，不再全落成「思考」；后端先升级出的未知类别
 * 原样显示类别名。
 */
export function taskStepOf(
  item: { kind: string; content: string },
  words: { tool: string; control: string },
  kinds: Readonly<Record<TaskEventKind, string>>,
): TaskStep {
  if (item.kind === 'tool_result') {
    const match = item.content.match(/^\[([a-zA-Z0-9_]+)\]\s*(.*)$/s);
    return { label: match?.[1] ?? words.tool, detail: (match?.[2] ?? item.content).replace(/\s+/g, ' ').trim(), kind: 'tool' };
  }
  if (item.kind === 'control') return { label: words.control, detail: item.content.replace(/\s+/g, ' ').trim(), kind: 'control' };
  const kind = item.kind === 'tool_call' ? 'tool' : item.kind === 'question' ? 'control' : 'think';
  return { label: taskEventLabel(item.kind, kinds), detail: item.content.replace(/\s+/g, ' ').trim(), kind };
}
