/**
 * ACP session/update → 归一化 AgentEvent（纯函数 + 每轮状态）：
 * agent_message_chunk→text（并累计本轮最终文本）、agent_thought_chunk→thinking、
 * tool_call / tool_call_update→tool_start / tool_end（每个 callId 恰好一对）、plan→plan、usage_update→usage（仅美元成本）。
 * 其余变体（命令列表、模式切换、会话标题、用户消息回放等）不产出事件。
 */
import { AGENT_RUNNER_TURN_TEXT_MAX_CHARS } from '../../../constants';
import { collectTargets, collectTargetsFromText, type CollectedTargets } from '../path-safety';
import type { AgentEvent } from '../types';
import type { AcpContentBlock, AcpPlanEntry, AcpSessionUpdate, AcpToolCallFields } from './acp-types';

/** 每会话最多记住的工具调用数（超出丢最早的）。 */
const REMEMBERED_TOOL_CALLS_MAX = 256;
/** 记住的参数摘要长度（授权卡用；判定一律用 targets）。 */
const REMEMBERED_INPUT_MAX_CHARS = 4_000;

/**
 * 从 tool_call / tool_call_update 记下的工具调用信息：有的代理发 session/request_permission 时 toolCall 只带
 * toolCallId（dsh；codex-acp 关联到已有调用时），标题 / kind / 参数要从这里补，越界判定的路径也从这里来。
 */
export interface RememberedToolCall {
  title?: string;
  name?: string;
  kind?: string;
  /** 参数摘要（≤4000 字）。 */
  input?: string;
  /** 从截断前的 rawInput / locations / diff 收集的目标路径。 */
  targets: CollectedTargets;
  /** 结构化的 MCP 身份（代理自己报的，不是模型写的标题）：codex-acp 的 rawInput.server/tool、claude-acp 的 _meta.claudeCode.toolName。 */
  mcp?: { server: string; tool: string };
}

/** 工具调用里结构化的 MCP 身份（没有返回 undefined）。 */
export function mcpIdentity(fields: AcpToolCallFields): { server: string; tool: string } | undefined {
  const meta = fields._meta;
  if (meta !== null && meta !== undefined && typeof meta === 'object') {
    const claude = (meta as { claudeCode?: { toolName?: unknown } }).claudeCode?.toolName;
    if (typeof claude === 'string') {
      const match = /^mcp__([^_].*?)__(.+)$/.exec(claude);
      if (match?.[1] !== undefined && match[2] !== undefined) return { server: match[1], tool: match[2] };
    }
    if ((meta as { is_mcp_tool_call?: unknown }).is_mcp_tool_call === true && typeof fields.rawInput === 'object' && fields.rawInput !== null) {
      const raw = fields.rawInput as { server?: unknown; tool?: unknown };
      if (typeof raw.server === 'string' && typeof raw.tool === 'string') return { server: raw.server, tool: raw.tool };
    }
  }
  return undefined;
}

/** 代理发来的字段不可信：只有字符串才取（去首尾空白），其它一律空串。 */
export function plainText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function mergeTargets(a: CollectedTargets, b: CollectedTargets): CollectedTargets {
  return { paths: [...new Set([...a.paths, ...b.paths])], complete: a.complete && b.complete };
}

/** 记下 / 合并一次 tool_call(_update) 的信息（字段后到的覆盖先到的，路径取并集）。 */
export function rememberToolCall(state: AcpTurnState, callId: string, update: AcpToolCallFields): void {
  const previous = state.toolCalls.get(callId);
  const hasInput = update.rawInput !== undefined && update.rawInput !== null;
  const input = hasInput ? stringifyValue(update.rawInput) : undefined;
  const targets = collectTargets({
    locations: update.locations ?? [],
    content: update.content ?? [],
    ...(hasInput ? { rawInput: typeof update.rawInput === 'string' ? undefined : update.rawInput } : {}),
  });
  const textTargets = typeof update.rawInput === 'string' ? collectTargetsFromText(update.rawInput) : undefined;
  const mcp = mcpIdentity(update) ?? previous?.mcp;
  const title = plainText(update.title);
  const name = plainText(update.name);
  const kind = plainText(update.kind);
  const next: RememberedToolCall = {
    ...(title !== '' ? { title } : previous?.title !== undefined ? { title: previous.title } : {}),
    ...(name !== '' ? { name } : previous?.name !== undefined ? { name: previous.name } : {}),
    ...(kind !== '' ? { kind } : previous?.kind !== undefined ? { kind: previous.kind } : {}),
    ...(input !== undefined ? { input: truncate(input, REMEMBERED_INPUT_MAX_CHARS) } : previous?.input !== undefined ? { input: previous.input } : {}),
    targets: mergeTargets(previous?.targets ?? { paths: [], complete: true }, textTargets !== undefined ? mergeTargets(targets, textTargets) : targets),
    ...(mcp !== undefined ? { mcp } : {}),
  };
  state.toolCalls.delete(callId);
  state.toolCalls.set(callId, next);
  while (state.toolCalls.size > REMEMBERED_TOOL_CALLS_MAX) {
    const oldest = state.toolCalls.keys().next().value;
    if (oldest === undefined) break;
    state.toolCalls.delete(oldest);
  }
}

/** 工具入参 / 产出进事件时的截断长度。 */
export const ACP_EVENT_FIELD_MAX_CHARS = 2000;
const TOOL_NAME_MAX_CHARS = 120;

export interface AcpTurnState {
  /** callId → 展示名（tool_end 沿用 tool_start 的名字）。 */
  toolNames: Map<string, string>;
  /** 已产出 tool_end 的 callId。 */
  ended: Set<string>;
  /** callId → 记下的工具调用信息（审批请求只带 toolCallId 时用来补全）。 */
  toolCalls: Map<string, RememberedToolCall>;
  /** 本轮 agent_message_chunk 文本（按序拼接即最终文本；累计 ≤ textLimit 字符，超出的只计数）。 */
  text: string[];
  textChars: number;
  /** 超出上限被丢掉的字符数。 */
  textDropped: number;
  textLimit: number;
}

export function createTurnState(textLimit = AGENT_RUNNER_TURN_TEXT_MAX_CHARS): AcpTurnState {
  return { toolNames: new Map(), ended: new Set(), toolCalls: new Map(), text: [], textChars: 0, textDropped: 0, textLimit };
}

/** 开始新的一轮：清空本轮文本（工具名跨轮保留）。 */
export function resetTurnText(state: AcpTurnState): void {
  state.text = [];
  state.textChars = 0;
  state.textDropped = 0;
}

function appendTurnText(state: AcpTurnState, text: string): void {
  const room = state.textLimit - state.textChars;
  if (room <= 0) {
    state.textDropped += text.length;
    return;
  }
  const kept = text.length <= room ? text : text.slice(0, room);
  state.text.push(kept);
  state.textChars += kept.length;
  state.textDropped += text.length - kept.length;
}

export function truncate(text: string, max = ACP_EVENT_FIELD_MAX_CHARS): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/** 任意值 → 事件里的字符串（字符串原样，其它 JSON 化）。 */
export function stringifyValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function blockText(block: AcpContentBlock | undefined): string | undefined {
  if (block === undefined) return undefined;
  if (block.type === 'text' && typeof block.text === 'string') return block.text;
  if (block.type === 'resource_link' && typeof block.uri === 'string') return String(block.uri);
  return undefined;
}

/** tool_call_update 的 content 里的文本（content / diff / terminal 三类只取文本内容）。 */
function contentText(update: AcpSessionUpdate): string | undefined {
  const parts: string[] = [];
  for (const item of update.content ?? []) {
    if (item.type === 'content') {
      const t = blockText(item.content);
      if (t !== undefined) parts.push(t);
    } else if (item.type === 'diff' && typeof item.path === 'string') {
      parts.push(`diff ${item.path}`);
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

/** 工具展示名：title（人读）> name（工具 id）> kind。 */
export function toolDisplayName(fields: { title?: string | null; name?: string | null; kind?: string | null }): string {
  const raw = fields.title?.trim() || fields.name?.trim() || fields.kind?.trim() || 'tool';
  return truncate(raw.replace(/\s+/g, ' '), TOOL_NAME_MAX_CHARS);
}

function planStep(entry: AcpPlanEntry): string {
  const mark = entry.status === 'completed' ? '[x]' : entry.status === 'in_progress' ? '[~]' : '[ ]';
  return `${mark} ${entry.content}`;
}

function isTerminal(status: unknown): status is 'completed' | 'failed' {
  return status === 'completed' || status === 'failed';
}

function toolEnd(update: AcpSessionUpdate, callId: string, state: AcpTurnState): AgentEvent {
  state.ended.add(callId);
  const output = stringifyValue(update.rawOutput) ?? contentText(update);
  return {
    kind: 'tool_end',
    callId,
    name: state.toolNames.get(callId) ?? toolDisplayName(update),
    ...(output !== undefined ? { output: truncate(output) } : {}),
    ...(update.status === 'failed' ? { isError: true } : {}),
  };
}

function toolStart(update: AcpSessionUpdate, callId: string, state: AcpTurnState): AgentEvent {
  const name = toolDisplayName(update);
  state.toolNames.set(callId, name);
  const input = stringifyValue(update.rawInput);
  return { kind: 'tool_start', callId, name, ...(input !== undefined ? { input: truncate(input) } : {}) };
}

/** 一条 session/update → 0..n 个事件（并更新本轮状态）。 */
export function normalizeSessionUpdate(update: AcpSessionUpdate, state: AcpTurnState): AgentEvent[] {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      const text = blockText(update.content);
      if (text === undefined || text === '') return [];
      appendTurnText(state, text);
      return [{ kind: 'text', text }];
    }
    case 'agent_thought_chunk': {
      const text = blockText(update.content);
      return text === undefined || text === '' ? [] : [{ kind: 'thinking', text }];
    }
    case 'tool_call':
    case 'tool_call_update': {
      const callId = update.toolCallId;
      if (typeof callId !== 'string' || callId === '') return [];
      rememberToolCall(state, callId, update);
      const events: AgentEvent[] = [];
      if (!state.toolNames.has(callId)) events.push(toolStart(update, callId, state));
      if (isTerminal(update.status) && !state.ended.has(callId)) events.push(toolEnd(update, callId, state));
      return events;
    }
    case 'plan': {
      const steps = (update.entries ?? []).filter((e) => typeof e?.content === 'string').map(planStep);
      return [{ kind: 'plan', steps }];
    }
    case 'usage_update': {
      const cost = update.cost;
      if (cost === null || cost === undefined || cost.currency.toUpperCase() !== 'USD') return [];
      return [{ kind: 'usage', costUsd: cost.amount }];
    }
    default:
      return [];
  }
}

/** 本轮最终文本（agent_message_chunk 按序拼接；超过上限时末尾注明截断了多少）。 */
export function finalText(state: AcpTurnState): string {
  const text = state.text.join('');
  return state.textDropped > 0 ? `${text}\n…（本轮文本超过 ${state.textLimit} 字符，其后 ${state.textDropped} 字符已截断，完整内容见运行日志）` : text;
}
