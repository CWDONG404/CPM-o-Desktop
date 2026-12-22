/**
 * 子智能体 → 用户的回调实现（AgentBridgeHandlers：原生控制协议 / ACP / MCP 桥共用）：
 * - ask → user-prompt 提问卡（taskId = 父任务，选项 ≤8、默认允许自由作答；超时 / 撤回按「让它自己定」）；
 * - authorize → 按策略自动放行，否则 user-prompt 授权卡（toolName = run_agent:<档位>:<工具>，「本会话都允许」复用会话级授权；
 *   'once' / 'session' 视为 allow，超时 / 撤回按 deny）；放行判定前先按参数里的路径做一次「越出工作区」二次判定；
 * - 等用户期间暂停该运行的超时计时；progress → center 的节流进度。
 */
import type { UserPromptCenter } from '../user-prompt';
import { clip, escalateRisk } from './drivers/common';
import type { AgentAnswer, AgentBridgeHandlers, AgentPermissionAsk, AgentPermissionPolicy, AgentQuestion, AgentRunIdentity } from './types';
import { approvalVoiceRisk } from './voice-approval-risk';

export interface UserHandlerHost {
  userPrompt(): UserPromptCenter | undefined;
  /** 运行的工作目录（越出工作区判定）。 */
  runCwd(runId: string): string | undefined;
  /** 暂停该运行的超时计时，返回恢复函数。 */
  pauseRun(runId: string): (() => void) | undefined;
  /** 立即发一条进度（等你回答 / 批准）。 */
  note(runId: string, text: string): void;
  /** 子智能体主动上报的进度（节流）。 */
  progress(runId: string, note: string): void;
  /** 登记「在等用户」（提问 / 授权）：拿到卡片 id 时回填，结束时撤销（agent_status 据此报「在等你回答 / 批准」）。 */
  waitFor?(runId: string, wait: { kind: 'question' | 'approval'; text: string }): RunWaitHandle | undefined;
}

/** 一次「在等用户」的登记句柄。 */
export interface RunWaitHandle {
  prompt(promptId: string): void;
  done(): void;
}

export function createUserHandlers(host: UserHandlerHost): AgentBridgeHandlers {
  return {
    ask: (run, question, signal) => askUser(host, run, question, signal),
    authorize: (run, request, signal) => authorizeRequest(host, run, request, signal),
    progress: (run, note) => host.progress(run.runId, note),
  };
}

/** 截到总长 ≤ max（超长时末尾一个字符换成省略号）。 */
function clipTotal(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

async function askUser(host: UserHandlerHost, run: AgentRunIdentity, question: AgentQuestion, signal?: AbortSignal): Promise<AgentAnswer> {
  const prompt = host.userPrompt();
  if (prompt === undefined || !prompt.enabled) return { values: [], freeText: '', deferred: true };
  const options = (question.options ?? []).slice(0, 8).map((option, index) => {
    const label = typeof option === 'string' ? option : option.label;
    const hint = typeof option === 'string' ? undefined : option.hint?.trim();
    // 卡片协议 label / hint 都限 120 字（含省略号）
    return { value: `opt_${index + 1}`, label: clipTotal(label, 120), ...(hint !== undefined && hint !== '' ? { hint: clipTotal(hint, 120) } : {}) };
  });
  if (signal?.aborted === true) return { values: [], freeText: '', deferred: true };
  host.note(run.runId, `等你回答：${question.question}`);
  const resume = host.pauseRun(run.runId);
  const wait = host.waitFor?.(run.runId, { kind: 'question', text: question.question });
  try {
    const answer = await withPromptSignal(prompt, run.taskId, signal, (id) => wait?.prompt(id), () =>
      prompt.ask({
        taskId: run.taskId,
        ...(run.sessionId !== undefined ? { sessionId: run.sessionId } : {}),
        question: clip(`【子 Agent ${run.profile}】${question.question}`, 400),
        options,
        multiple: question.multiple === true,
        allowFreeText: question.allowFreeText !== false,
      }),
    );
    return { ...answer, values: answer.values.map((value) => options.find((option) => option.value === value)?.label ?? value) };
  } finally {
    wait?.done();
    resume?.();
  }
}

/**
 * 发起一个 user-prompt 请求，signal 中止时撤回它（user-prompt 的请求不收 signal：靠同步发出的 opened 事件拿到卡片 id，
 * 中止时 cancel(id)——授权按拒绝、提问按未回答返回）。
 */
async function withPromptSignal<T>(
  prompt: UserPromptCenter,
  taskId: string,
  signal: AbortSignal | undefined,
  onOpened: (promptId: string) => void,
  start: () => Promise<T>,
): Promise<T> {
  let promptId: string | undefined;
  const off = prompt.subscribe((event) => {
    if (promptId === undefined && event.type === 'opened' && event.prompt.taskId === taskId) {
      promptId = event.prompt.id;
      try {
        onOpened(promptId);
      } catch {
        // 登记失败不影响提问本身
      }
    }
  });
  let pending: Promise<T>;
  try {
    pending = start();
  } finally {
    off();
  }
  const onAbort = (): void => {
    if (promptId !== undefined) prompt.cancel(promptId);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await pending;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

async function authorizeRequest(host: UserHandlerHost, run: AgentRunIdentity, request: AgentPermissionAsk, signal?: AbortSignal): Promise<'allow' | 'deny'> {
  const cwd = host.runCwd(run.runId);
  // 越界 / 配置路径二次判定用未截断的 targets；拿不到工作目录时读写一律按需问
  const risk = cwd !== undefined ? escalateRisk(request.risk, request.input, cwd, request.targets) : request.risk === 'read' || request.risk === 'write' ? 'unknown' : request.risk;
  // forceAsk（CLI 自己要求人工确认 / 代理只给「一直允许」）：不走策略自动放行，也不复用会话级授权
  if (request.forceAsk !== true && autoDecision(run.policy, risk, request) === 'allow') return 'allow';
  const prompt = host.userPrompt();
  if (prompt === undefined || !prompt.enabled) return 'deny';
  const toolName = `run_agent:${run.profile}:${request.tool}`;
  if (request.forceAsk !== true && prompt.hasSessionGrant(toolName, run.sessionId ?? run.taskId)) return 'allow';
  if (signal?.aborted === true) return 'deny';
  host.note(run.runId, `等你批准：${RISK_LABELS[risk]}（${request.tool}）`);
  const resume = host.pauseRun(run.runId);
  const target = request.input.replace(/\s+/g, ' ').trim();
  const wait = host.waitFor?.(run.runId, { kind: 'approval', text: `${RISK_LABELS[risk]}（${request.tool}${target !== '' ? `：${clip(target, 120)}` : ''}）` });
  try {
    const decision = await withPromptSignal(prompt, run.taskId, signal, (id) => wait?.prompt(id), () =>
      prompt.requestAuthorization({
        taskId: run.taskId,
        ...(run.sessionId !== undefined ? { sessionId: run.sessionId } : {}),
        toolName,
        argsRaw: request.note !== undefined ? `${request.note}\n${request.input}` : request.input,
        risk: approvalVoiceRisk({ risk, tool: request.tool, input: request.input, ...(request.forceAsk === true ? { forceAsk: true } : {}), ...(prompt.tier !== undefined ? { tier: prompt.tier } : {}) }),
      }),
    );
    return decision === 'deny' ? 'deny' : 'allow';
  } finally {
    wait?.done();
    resume?.();
  }
}

const RISK_LABELS: Readonly<Record<AgentPermissionAsk['risk'], string>> = {
  read: '读取文件',
  write: '写入文件',
  config: '改写会被自动加载 / 执行的配置（如 .claude/、.git/、opencode.json）',
  exec: '执行命令',
  network: '联网',
  unknown: '执行一项需要确认的操作',
};

/**
 * 策略下是否不打扰用户直接放行（undefined = 需要问用户）。risk 是 escalateRisk 之后的（越界已是 unknown、配置路径已是 config）。
 * smart-auto 要看工具名与命令原文（删除 / push 等）：没给 request 时按最保守算（问）。
 */
export function autoDecision(policy: AgentPermissionPolicy, risk: AgentPermissionAsk['risk'], request?: Pick<AgentPermissionAsk, 'tool' | 'input'>): 'allow' | undefined {
  if (policy === 'auto-all') return 'allow';
  if (policy === 'workspace-auto' && (risk === 'read' || risk === 'write')) return 'allow';
  if (policy === 'smart-auto' && request !== undefined && approvalVoiceRisk({ risk, tool: request.tool, input: request.input }) !== 'high') return 'allow';
  return undefined;
}
