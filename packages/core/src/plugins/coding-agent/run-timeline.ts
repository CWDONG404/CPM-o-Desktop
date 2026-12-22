/**
 * 一轮里 agent 的过程时间线：从子智能体运行日志（agent-runner run-log：<runDir>/<runId>.jsonl）还原。
 * coding 前台的运行都走 ACP，日志里 CLI 的 stdout 是原样的 JSON-RPC 行——取 `session/update` 通知：
 *   agent_message_chunk → message（相邻片段合并）、agent_thought_chunk → thought、tool_call / tool_call_update → tool（按 toolCallId 合并：
 *   标题、参数、状态、文本输出、终端输出增量、退出码、diff 增删行）、plan → plan（一轮一张，原地更新）。
 * 只从我方发出 `session/prompt` 之后开始记（session/load 续接时 agent 会回放历史，那些不是这一轮的事）。
 *
 * 增量读：按文件缓存读到的字节偏移与解析状态，运行中轮询只解析新追加的部分（文件变小 = 被重写，从头再来）。
 */
import fs from 'node:fs';
import type { CodingTimelineItem, CodingToolKind, CodingToolStatus } from '@cpmo/protocol';

const OUTPUT_MAX_CHARS = 6_000;
const THOUGHT_MAX_CHARS = 6_000;
const MESSAGE_MAX_CHARS = 20_000;
const INPUT_MAX_CHARS = 2_000;
/** 一次运行最多留多少条（超出丢最早的）。 */
const ITEMS_MAX = 400;
const CACHE_MAX = 64;
const READ_CHUNK = 1 << 20;

type ToolItem = Extract<CodingTimelineItem, { kind: 'tool' }>;
type PlanItem = Extract<CodingTimelineItem, { kind: 'plan' }>;

interface ParseState {
  started: boolean;
  items: CodingTimelineItem[];
  tools: Map<string, ToolItem>;
  plan?: PlanItem;
  dropped: number;
  seq: number;
}

const tail = (text: string, max: number): string => (text.length > max ? `…${text.slice(text.length - max + 1)}` : text);
const head = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

function mapStatus(status: unknown, fallback: CodingToolStatus): CodingToolStatus {
  switch (status) {
    case 'pending':
      return 'pending';
    case 'in_progress':
      return 'running';
    case 'completed':
      return 'done';
    case 'failed':
      return 'failed';
    default:
      return fallback;
  }
}

const KIND_BY_NAME: Array<[RegExp, CodingToolKind]> = [
  [/ask_user|askuserquestion/i, 'ask'],
  [/^(bash|shell|exec_command|exec|terminal|run_terminal_command|powershell|killshell|bashoutput)$/i, 'execute'],
  [/^(edit|multiedit|write|write_file|apply_patch|patch|notebookedit|search_replace|delete_file)$/i, 'edit'],
  [/^(read|read_file|notebookread|ls|list|list_dir)$/i, 'read'],
  [/^(grep|glob|search|find|codebase_search)$/i, 'search'],
  [/^(webfetch|websearch|web_fetch|web_search|fetch)$/i, 'fetch'],
];

function toolKind(kind: unknown, name: string): CodingToolKind {
  const byName = KIND_BY_NAME.find(([pattern]) => pattern.test(name))?.[1];
  if (byName === 'ask') return 'ask';
  switch (kind) {
    case 'execute':
      return 'execute';
    case 'edit':
    case 'delete':
    case 'move':
      return 'edit';
    case 'read':
      return 'read';
    case 'search':
      return 'search';
    case 'fetch':
      return 'fetch';
    case 'think':
      return 'think';
    default:
      return byName ?? 'other';
  }
}

/** 参数里最能代表这次调用的那一项（命令 / 路径 / 网址 / 查询）。 */
function mainInput(raw: unknown): string | undefined {
  const input = record(raw);
  if (input === undefined) return undefined;
  for (const key of ['command', 'cmd', 'file_path', 'path', 'notebook_path', 'url', 'query', 'pattern', 'description']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim() !== '') return head(value, INPUT_MAX_CHARS);
    if (Array.isArray(value) && value.every((part) => typeof part === 'string') && value.length > 0) return head(value.join(' '), INPUT_MAX_CHARS);
  }
  const keys = Object.keys(input);
  return keys.length > 0 ? head(JSON.stringify(input), INPUT_MAX_CHARS) : undefined;
}

function lineCount(text: unknown): number {
  return typeof text === 'string' && text !== '' ? text.split('\n').length : 0;
}

/** content 数组里的文本输出与 diff。 */
function readContent(content: unknown): { text?: string; diff?: ToolItem['diff'] } {
  if (!Array.isArray(content)) return {};
  const texts: string[] = [];
  let diff: ToolItem['diff'];
  for (const entry of content) {
    const item = record(entry);
    if (item === undefined) continue;
    if (item.type === 'content') {
      const inner = record(item.content);
      if (inner?.type === 'text' && typeof inner.text === 'string') texts.push(inner.text);
    } else if (item.type === 'diff' && typeof item.path === 'string') {
      const added = lineCount(item.newText);
      const removed = lineCount(item.oldText);
      diff = diff === undefined ? { path: item.path, added, removed } : { path: diff.path, added: diff.added + added, removed: diff.removed + removed };
    }
  }
  return { ...(texts.length > 0 ? { text: texts.join('\n') } : {}), ...(diff !== undefined ? { diff } : {}) };
}

function push(state: ParseState, item: CodingTimelineItem): void {
  state.items.push(item);
  if (state.items.length > ITEMS_MAX) {
    const removed = state.items.shift()!;
    state.dropped += 1;
    if (removed.kind === 'tool') state.tools.delete(removed.id);
    if (removed === state.plan) state.plan = undefined;
  }
}

function appendText(state: ParseState, kind: 'message' | 'thought', text: string): void {
  if (text === '') return;
  const last = state.items[state.items.length - 1];
  const max = kind === 'message' ? MESSAGE_MAX_CHARS : THOUGHT_MAX_CHARS;
  if (last !== undefined && last.kind === kind) {
    last.text = kind === 'message' ? head(last.text + text, max) : tail(last.text + text, max);
    return;
  }
  // 只有空白的新片段不单起一条（agent 常在段落间推 "\n\n"）
  if (text.trim() === '') return;
  state.seq += 1;
  push(state, { kind, id: `${kind[0]}${state.seq}`, text });
}

function applyTool(state: ParseState, update: Record<string, unknown>, created: boolean): void {
  const id = str(update.toolCallId);
  if (id === undefined) return;
  const meta = record(update._meta);
  const claudeName = str(record(meta?.claudeCode)?.toolName);
  let tool = state.tools.get(id);
  if (tool === undefined) {
    const name = str(update.name) ?? claudeName ?? str(update.title) ?? 'tool';
    tool = { kind: 'tool', id, tool: name, toolKind: toolKind(update.kind, name), title: str(update.title) ?? name, status: mapStatus(update.status, created ? 'running' : 'running') };
    state.tools.set(id, tool);
    push(state, tool);
  }
  const title = str(update.title);
  if (title !== undefined && title.trim() !== '') tool.title = head(title, INPUT_MAX_CHARS);
  if (update.kind !== undefined) tool.toolKind = toolKind(update.kind, tool.tool);
  const input = mainInput(update.rawInput);
  if (input !== undefined) tool.input = input;
  if (update.status !== undefined) tool.status = mapStatus(update.status, tool.status);
  const content = readContent(update.content);
  if (content.text !== undefined) tool.output = tail(content.text, OUTPUT_MAX_CHARS);
  if (content.diff !== undefined) tool.diff = content.diff;
  const delta = str(record(meta?.terminal_output_delta)?.data);
  if (delta !== undefined) tool.output = tail((tool.output ?? '') + delta, OUTPUT_MAX_CHARS);
  const exit = record(meta?.terminal_exit);
  if (exit !== undefined && typeof exit.exit_code === 'number') {
    tool.exitCode = exit.exit_code;
    if (exit.exit_code !== 0 && tool.status === 'done') tool.status = 'failed';
  }
}

function applyPlan(state: ParseState, update: Record<string, unknown>): void {
  if (!Array.isArray(update.entries)) return;
  const entries = update.entries
    .map((entry) => record(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== undefined && typeof entry.content === 'string')
    .map((entry) => ({
      text: head(entry.content as string, 300),
      status: entry.status === 'completed' || entry.status === 'in_progress' ? (entry.status as 'completed' | 'in_progress') : ('pending' as const),
    }));
  if (state.plan !== undefined) {
    state.plan.entries = entries;
    return;
  }
  state.seq += 1;
  state.plan = { kind: 'plan', id: `p${state.seq}`, entries };
  push(state, state.plan);
}

function applyLine(state: ParseState, line: string): void {
  if (line.trim() === '') return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  const entry = record(parsed);
  if (entry === undefined) return;
  if (entry._cpm === 'stdin') {
    if (!state.started && typeof entry.line === 'string' && entry.line.includes('"session/prompt"')) state.started = true;
    return;
  }
  if (!state.started || entry.method !== 'session/update') return;
  const update = record(record(entry.params)?.update);
  if (update === undefined) return;
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk': {
      const content = record(update.content);
      if (content?.type === 'text' && typeof content.text === 'string') appendText(state, update.sessionUpdate === 'agent_message_chunk' ? 'message' : 'thought', content.text);
      return;
    }
    case 'tool_call':
      applyTool(state, update, true);
      return;
    case 'tool_call_update':
      applyTool(state, update, false);
      return;
    case 'plan':
      applyPlan(state, update);
      return;
    default:
      return;
  }
}

/** 纯函数版：整份日志文本 → 时间线（单测用）。 */
export function parseRunTimeline(text: string): { items: CodingTimelineItem[]; truncated: boolean } {
  const state = freshState();
  for (const line of text.split('\n')) applyLine(state, line);
  return { items: state.items, truncated: state.dropped > 0 };
}

function freshState(): ParseState {
  return { started: false, items: [], tools: new Map(), dropped: 0, seq: 0 };
}

interface CacheEntry {
  offset: number;
  rest: Buffer;
  state: ParseState;
}

/** 按文件增量解析的读取器（进程内缓存最近 64 个日志）。 */
export class RunTimelineReader {
  private readonly cache = new Map<string, CacheEntry>();

  read(logPath: string): { items: CodingTimelineItem[]; truncated: boolean } {
    let size: number;
    try {
      size = fs.statSync(logPath).size;
    } catch {
      this.cache.delete(logPath);
      return { items: [], truncated: false };
    }
    let entry = this.cache.get(logPath);
    if (entry === undefined || size < entry.offset) entry = { offset: 0, rest: Buffer.alloc(0), state: freshState() };
    // 最近用过的排到最后（Map 按插入序淘汰最早的）
    this.cache.delete(logPath);
    this.cache.set(logPath, entry);
    if (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
    if (size > entry.offset) {
      const fd = fs.openSync(logPath, 'r');
      try {
        while (entry.offset < size) {
          const length = Math.min(READ_CHUNK, size - entry.offset);
          const chunk = Buffer.alloc(length);
          const got = fs.readSync(fd, chunk, 0, length, entry.offset);
          if (got <= 0) break;
          entry.offset += got;
          let buffer = entry.rest.length > 0 ? Buffer.concat([entry.rest, chunk.subarray(0, got)]) : chunk.subarray(0, got);
          let newline = buffer.indexOf(0x0a);
          while (newline !== -1) {
            applyLine(entry.state, buffer.subarray(0, newline).toString('utf8'));
            buffer = buffer.subarray(newline + 1);
            newline = buffer.indexOf(0x0a);
          }
          entry.rest = Buffer.from(buffer);
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    // 拷一份出去：缓存里的条目会被后续增量原地改
    return { items: entry.state.items.map((item) => (item.kind === 'plan' ? { ...item, entries: [...item.entries] } : { ...item })), truncated: entry.state.dropped > 0 };
  }
}
