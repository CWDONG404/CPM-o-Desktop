/**
 * MCP 桥的工具定义与调用逻辑（与 HTTP / 会话管理解耦，便于单测）：
 * - 内置 ask_user：提问透传给 handlers.ask，阻塞到回答 / 超时 / 运行取消；
 * - 内置 report_progress：一句进度给 handlers.progress（截 200 字）；
 * - 额外工具（McpBridgeExtraTool）：agent-runner 选择性暴露的 CPM-o Desktop 能力，默认一个都不暴露。
 */
import { z } from 'zod';
import type { AgentAnswer, AgentBridgeHandlers, AgentQuestion, AgentRunIdentity } from '../types';

/** MCP tools/call 结果（只用文本块；type 别名以便赋给 SDK 的 CallToolResult）。 */
export type McpToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

/** 工具入参的 JSON Schema（顶层必须是 object）。 */
export interface McpToolInputSchema {
  type: 'object';
  properties?: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
}

/** MCP ToolAnnotations（提示性；codex 等据 readOnlyHint 决定要不要为它弹审批）。 */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** tools/list 里的一项。 */
export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: McpToolInputSchema;
  annotations?: McpToolAnnotations;
}

/** 内置工具不改动任何环境（只是问人 / 报进度）：如实标成只读、无破坏性。 */
const SIDE_EFFECT_FREE: McpToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false };

/** 额外工具：由 agent-runner 注册，按运行选择性暴露（如待办、定时任务、画布卡片）。 */
export interface McpBridgeExtraTool extends McpToolDescriptor {
  /** 返回字符串即文本结果；抛错转为 isError 结果（不会打断子智能体）。 */
  call(run: AgentRunIdentity, args: Record<string, unknown>, signal: AbortSignal): Promise<string | McpToolResult>;
}

export const ASK_USER_TOOL_NAME = 'ask_user';
export const REPORT_PROGRESS_TOOL_NAME = 'report_progress';
export const BUILTIN_TOOL_NAMES: readonly string[] = [ASK_USER_TOOL_NAME, REPORT_PROGRESS_TOOL_NAME];
/** 工具名约束（兼容各家 CLI 的 MCP 工具命名规则）。 */
export const MCP_TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** report_progress 的字数上限（与契约 AgentBridgeHandlers.progress 一致）。 */
export const PROGRESS_NOTE_MAX_CHARS = 200;

export const ANSWER_DEFERRED_TEXT =
  '[用户未回答] 不要编造必需信息：有合理默认值就按默认值继续并在产出里注明假设；没有就停下并说明还缺什么。';
export const ANSWER_CANCELLED_TEXT = '[提问已取消] 本次运行已取消或已结束：停止当前工作，不要再提问。';

export const ASK_USER_TOOL: McpToolDescriptor = {
  name: ASK_USER_TOOL_NAME,
  description: [
    '向用户提问并等待回答（会阻塞，最长约 2 分钟）。只在缺少必需信息、或必须由用户确认 / 拍板时调用；不要为琐事或你能合理假设的事打扰用户。可给 options 供选择，multiple=true 允许多选；用户未回答时按返回文本的指引继续。',
    'Ask the user a question and wait for the answer (blocking, up to ~2 min). Call it only when required information is missing or the user must confirm / decide; do not bother the user with trivia or anything you can reasonably assume. Offer `options` for choices (`multiple: true` for multi-select); if unanswered, follow the guidance in the returned text.',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: {
      question: { type: 'string', description: '要问用户的问题，一句话说清需要什么 / The question, stating exactly what you need' },
      options: {
        type: 'array',
        items: { type: 'string' },
        description: '可选：候选答案（用户也可以自由作答）/ Optional choices (free-form answers are still allowed)',
      },
      multiple: { type: 'boolean', description: '可选：是否允许多选 / Optional: allow selecting several options' },
    },
    required: ['question'],
  },
  annotations: { title: 'Ask the user', ...SIDE_EFFECT_FREE },
};

export const REPORT_PROGRESS_TOOL: McpToolDescriptor = {
  name: REPORT_PROGRESS_TOOL_NAME,
  description: [
    '向用户汇报一句当前进度（≤200 字，不阻塞、无需回复）。在完成阶段性步骤或开始耗时操作时调用；不要每一步都报。',
    'Report a one-line progress note to the user (≤200 chars, non-blocking, no reply). Use it at milestones or before long operations; do not report every step.',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: { note: { type: 'string', description: '一句话进度 / One-line progress note' } },
    required: ['note'],
  },
  annotations: { title: 'Report progress', ...SIDE_EFFECT_FREE },
};

/** MCP 服务说明（Claude Code / Codex 等会把它放进子智能体的系统提示）。 */
export const MCP_BRIDGE_INSTRUCTIONS = [
  'CPM-o Desktop 桥：需要用户确认或补充必需信息时调用 ask_user，阶段性进展用 report_progress；不要为琐事打扰用户。',
  'CPM-o Desktop bridge: call ask_user only when the user must confirm or supply required information, and report_progress at milestones; do not bother the user with trivia.',
].join('\n');

const askUserArgsSchema = z.object({
  question: z.string().trim().min(1).max(4000),
  options: z.array(z.string().trim().min(1).max(500)).max(30).optional(),
  multiple: z.boolean().optional(),
});
const reportProgressArgsSchema = z.object({ note: z.string().trim().min(1) });

export function textResult(text: string, isError = false): McpToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

/** 按字符（码点）截断，不切坏代理对。 */
export function truncateChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

/** 用户回答 → 给子智能体的文本。 */
export function formatAnswer(answer: AgentAnswer): string {
  const values = answer.values.map((v) => v.trim()).filter((v) => v !== '');
  const free = answer.freeText.trim();
  if (answer.deferred || (values.length === 0 && free === '')) return ANSWER_DEFERRED_TEXT;
  if (values.length === 0) return `[用户回答] ${free}`;
  const picked = `选择：${values.join('、')}`;
  return free !== '' && !values.includes(free) ? `[用户回答] ${picked}；补充：${free}` : `[用户回答] ${picked}`;
}

function describeIssues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type AskOutcome = { kind: 'answer'; answer: AgentAnswer } | { kind: 'cancelled' } | { kind: 'timeout' };

/**
 * ask_user：调用 handlers.ask，并以 signal（运行取消 / MCP 请求取消）与安全超时兜底——
 * 无论 handlers 如何实现，取消时都立即返回「已取消」，超时按「未回答」处理并通知 handlers 收卡。
 */
export async function callAskUser(
  run: AgentRunIdentity,
  handlers: AgentBridgeHandlers,
  rawArgs: Record<string, unknown>,
  opts: { signal: AbortSignal; safetyTimeoutMs: number },
): Promise<McpToolResult> {
  const parsed = askUserArgsSchema.safeParse(rawArgs);
  if (!parsed.success) return textResult(`ask_user 参数无效：${describeIssues(parsed.error)}`, true);
  if (opts.signal.aborted) return textResult(ANSWER_CANCELLED_TEXT, true);
  const { question, options, multiple } = parsed.data;
  const q: AgentQuestion = {
    question,
    ...(options !== undefined && options.length > 0 ? { options } : {}),
    ...(multiple !== undefined ? { multiple } : {}),
  };

  const askController = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<AskOutcome>((resolve) => {
    onAbort = () => resolve({ kind: 'cancelled' });
    opts.signal.addEventListener('abort', onAbort, { once: true });
  });
  const timedOut = new Promise<AskOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'timeout' }), opts.safetyTimeoutMs);
  });
  try {
    const answered = handlers
      .ask(run, q, askController.signal)
      .then((answer): AskOutcome => ({ kind: 'answer', answer }));
    const outcome = await Promise.race([answered, cancelled, timedOut]);
    if (outcome.kind === 'answer') return textResult(formatAnswer(outcome.answer));
    askController.abort(new Error(outcome.kind === 'cancelled' ? 'agent run cancelled' : 'ask_user timed out'));
    answered.catch(() => undefined); // 已不再等待，吞掉迟到的拒绝
    return outcome.kind === 'cancelled' ? textResult(ANSWER_CANCELLED_TEXT, true) : textResult(ANSWER_DEFERRED_TEXT);
  } catch (err) {
    return textResult(`[提问失败] ${errorMessage(err)}。${ANSWER_DEFERRED_TEXT}`, true);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) opts.signal.removeEventListener('abort', onAbort);
  }
}

/** report_progress：一句进度（空白折叠、截 200 字），不阻塞。 */
export function callReportProgress(
  run: AgentRunIdentity,
  handlers: AgentBridgeHandlers,
  rawArgs: Record<string, unknown>,
): McpToolResult {
  const parsed = reportProgressArgsSchema.safeParse(rawArgs);
  if (!parsed.success) return textResult(`report_progress 参数无效：${describeIssues(parsed.error)}`, true);
  const note = truncateChars(parsed.data.note.replace(/\s+/g, ' '), PROGRESS_NOTE_MAX_CHARS);
  try {
    handlers.progress(run, note);
  } catch (err) {
    return textResult(`进度上报失败：${errorMessage(err)}`, true);
  }
  return textResult('已记录进度 / Progress noted.');
}

/** 额外工具：字符串结果包成文本块，抛错转 isError 结果。 */
export async function callExtraTool(
  tool: McpBridgeExtraTool,
  run: AgentRunIdentity,
  rawArgs: Record<string, unknown>,
  signal: AbortSignal,
): Promise<McpToolResult> {
  try {
    const out = await tool.call(run, rawArgs, signal);
    return typeof out === 'string' ? textResult(out) : out;
  } catch (err) {
    return textResult(`工具 ${tool.name} 执行失败：${errorMessage(err)}`, true);
  }
}

/** 校验额外工具定义（名字合法、不与内置工具撞名、schema 顶层为 object）。 */
export function assertValidExtraTool(tool: McpBridgeExtraTool): void {
  if (!MCP_TOOL_NAME_PATTERN.test(tool.name)) throw new Error(`MCP 桥工具名不合法：${tool.name}`);
  if (BUILTIN_TOOL_NAMES.includes(tool.name)) throw new Error(`MCP 桥工具名与内置工具冲突：${tool.name}`);
  if (tool.inputSchema?.type !== 'object') throw new Error(`MCP 桥工具 ${tool.name} 的 inputSchema 顶层必须是 object`);
}
