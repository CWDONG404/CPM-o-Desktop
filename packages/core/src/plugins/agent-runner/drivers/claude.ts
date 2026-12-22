/**
 * Claude Code 驱动。
 *
 * - acp（默认，与其余 CLI 一致）：经桥接层通用 ACP 驱动跑钉版本的 claude-agent-acp 适配器（runner-acp.ts；已缓存时直接用
 *   宿主 node 起缓存里的适配器，未缓存时经 npx 下载），这里只声明能力位；
 * - interactive（备选：原生适配，提问 / 审批同样逐项透传）：`claude -p --input-format stream-json --output-format stream-json
 *   --verbose --permission-prompt-tool stdio --permission-mode <…>`。消息形状照抄 @anthropic-ai/claude-agent-sdk
 *   0.3.286（sdk.mjs）：先发 `control_request{subtype:"initialize"}`，再写一条 `{type:"user",…}`；CLI 发来
 *   `control_request{subtype:"can_use_tool"}` 时回 `control_response{subtype:"success",response:{behavior,…,toolUseID}}`；
 *   AskUserQuestion 走同一条路，答案写进 `updatedInput.answers`；收到 result 且会话空闲即关 stdin（单轮语义）；
 *   取消时先发 `control_request{subtype:"interrupt"}` 再按组 kill。**任何策略都不用 bypassPermissions**——
 *   auto-all 由我方回调自动放行，这样提问在放手档也能到用户。Claude 自己标了要人工确认的请求（decision_reason_type
 *   为 safetyCheck / hook、带 classifier_approvable、命中用户 ask 规则 matched_ask_rule、requires_user_interaction）
 *   一律转给用户（forceAsk），放手档也不自动放行。
 * - headless：`claude -p --output-format stream-json --verbose`，任务经 stdin 传入；无法逐项审批（按策略降级）。
 * - 两种模式都加 `--setting-sources user`：工作区里的 .claude/settings(.local).json（SessionStart 等 hooks）、.mcp.json、
 *   CLAUDE.md、项目 agents / skills 一律不加载（离线实测：不加时 `claude -p` 启动即执行项目 SessionStart hook 与 .mcp.json
 *   的 stdio 命令）；用户级配置照常。值类参数一律合并写法（`--model=…`、`--resume=…`），档位 extraArgs 先按
 *   CLAUDE_CONFLICT_RULES 去掉与安全参数冲突的项。
 */
import { assertSafeSessionId, CLAUDE_CONFLICT_RULES, droppedArgsNote, filterConflictingArgs } from '../argv-safety';
import { claudeMcpInjection } from '../bridge/mcp-config';
import { MCP_BRIDGE_SERVER_NAME } from '../bridge/mcp-bridge';
import { collectTargets } from '../path-safety';
import type { AgentPermissionAsk, AgentPermissionPolicy } from '../types';
import { emitClaudeMessage } from './claude-stream';
import { arr, baseLaunch, classifyRisk, isObject, obj, parseJsonLine, snippet, str, type Json } from './common';
import type { AgentDriver, AgentSession, AgentSessionInput, AgentSessionIO } from './types';

/** result 之后会话迟迟不空闲（后台任务未收尾）时，最多再等多久就关 stdin（同 SDK 的 run-end ceiling 思路）。 */
const RUN_END_CEILING_MS = 60_000;

/** 交互模式下各策略的 Claude 权限模式（审批一律回调到我方，由我方按策略放行或问用户）。 */
export function claudeInteractivePermissionMode(policy: AgentPermissionPolicy): string {
  return policy === 'ask-all' ? 'default' : 'acceptEdits';
}

/** headless 模式下各策略的 Claude 权限模式（无应答方：ask-all 只读、workspace-auto 只放行编辑、auto-all 全放开）。 */
export function claudeHeadlessPermissionMode(policy: AgentPermissionPolicy): string {
  switch (policy) {
    case 'ask-all':
      return 'dontAsk';
    case 'workspace-auto':
      return 'acceptEdits';
    default:
      return 'bypassPermissions';
  }
}

// ─── interactive：stream-json 双向控制协议 ─────────────────────────────

type PermissionResult = { behavior: 'allow'; updatedInput: Json } | { behavior: 'deny'; message: string };

const DENY_MESSAGE = '用户拒绝了该操作（或审批超时）。不要重试同一操作；换一种不需要它的做法，或在最终结果里说明缺了什么。';
const DEFERRED_MESSAGE = '用户没有回答（超时或让你自己决定）。请按最合理的选择继续，不要再问同一个问题。';
const OVERSIZED_MESSAGE = '该操作的参数过大（超过 CPM-o Desktop 单行上限），无法送审，已拒绝。请拆成更小的操作（如分多次写入）。';

class ClaudeInteractiveSession implements AgentSession {
  private nextId = 1;
  private readonly pending = new Map<string, AbortController>();
  private sessionState: string | undefined;
  private resultSeen = false;
  private inputEnded = false;
  private ceiling: NodeJS.Timeout | undefined;

  constructor(readonly launch: AgentSession['launch'], private readonly task: string, private readonly cwd: string) {}

  start(io: AgentSessionIO): void {
    this.request(io, { subtype: 'initialize' }, 'init');
    io.writeLine(
      JSON.stringify({
        type: 'user',
        session_id: '',
        message: { role: 'user', content: [{ type: 'text', text: this.task }] },
        parent_tool_use_id: null,
      }),
    );
  }

  onStdout(line: string, io: AgentSessionIO, meta?: { truncatedChars: number }): void {
    const json = parseJsonLine(line);
    if (json === undefined) {
      if (meta !== undefined && meta.truncatedChars > 0) this.onOversizedLine(line, io);
      return;
    }
    switch (json.type) {
      case 'control_request':
        void this.onControlRequest(json, io);
        return;
      case 'control_cancel_request': {
        const id = str(json.request_id);
        if (id !== undefined) this.pending.get(id)?.abort();
        return;
      }
      case 'control_response': {
        const response = obj(json.response);
        if (response?.subtype === 'error') io.note({ claudeControlError: str(response.error) ?? 'unknown', requestId: str(response.request_id) });
        return;
      }
      case 'keep_alive':
        return;
      default:
        break;
    }
    if (json.type === 'system' && json.subtype === 'session_state_changed') {
      this.sessionState = str(json.state);
      if (this.resultSeen && this.sessionState === 'idle') this.endInput(io);
    }
    emitClaudeMessage(json, io);
    if (json.type === 'result' && typeof json.parent_tool_use_id !== 'string') {
      this.resultSeen = true;
      if (this.sessionState === undefined || this.sessionState === 'idle') this.endInput(io);
      else this.ceiling ??= setTimeout(() => this.endInput(io), RUN_END_CEILING_MS);
    }
  }

  interrupt(io: AgentSessionIO): void {
    for (const controller of this.pending.values()) controller.abort();
    this.request(io, { subtype: 'interrupt' }, 'int');
    this.endInput(io);
  }

  finish(): void {
    if (this.ceiling !== undefined) clearTimeout(this.ceiling);
    for (const controller of this.pending.values()) controller.abort();
  }

  /**
   * 超过单行上限被截断的行：若是控制请求（审批参数太大，如一次写入超大文件），按 request_id 回拒绝 / 错误——
   * 否则 CLI 会一直等这个回应直到超时。
   */
  private onOversizedLine(line: string, io: AgentSessionIO): void {
    const head = line.slice(0, 4_096);
    if (!/^\s*\{\s*"type"\s*:\s*"control_request"/.test(head)) return;
    const requestId = /"request_id"\s*:\s*"([^"\\]{1,200})"/.exec(head)?.[1];
    if (requestId === undefined) return;
    io.note({ claudeOversizedControlRequest: requestId });
    if (/"subtype"\s*:\s*"can_use_tool"/.test(head)) {
      this.respond(io, requestId, { subtype: 'success', request_id: requestId, response: { behavior: 'deny', message: OVERSIZED_MESSAGE } });
    } else {
      this.respond(io, requestId, { subtype: 'error', request_id: requestId, error: OVERSIZED_MESSAGE });
    }
  }

  private request(io: AgentSessionIO, request: Json, prefix: string): void {
    io.writeLine(JSON.stringify({ type: 'control_request', request_id: `${prefix}_${this.nextId++}`, request }));
  }

  private endInput(io: AgentSessionIO): void {
    if (this.inputEnded) return;
    this.inputEnded = true;
    if (this.ceiling !== undefined) clearTimeout(this.ceiling);
    io.endInput();
  }

  private async onControlRequest(json: Json, io: AgentSessionIO): Promise<void> {
    const requestId = str(json.request_id);
    const request = obj(json.request);
    if (requestId === undefined || request === undefined) return;
    if (request.subtype !== 'can_use_tool') {
      this.respond(io, requestId, { subtype: 'error', request_id: requestId, error: `CPM-o Desktop 不支持控制请求：${String(request.subtype)}` });
      return;
    }
    const controller = new AbortController();
    this.pending.set(requestId, controller);
    try {
      const toolName = str(request.tool_name) ?? 'unknown';
      const input = obj(request.input) ?? {};
      const result = await this.decide(toolName, input, request, io, controller.signal);
      if (controller.signal.aborted || io.signal.aborted) return; // CLI 撤回了请求 / 运行已取消：不再作答
      const toolUseID = str(request.tool_use_id);
      this.respond(io, requestId, {
        subtype: 'success',
        request_id: requestId,
        response: { ...result, ...(toolUseID !== undefined ? { toolUseID } : {}) },
      });
    } catch (error) {
      if (!controller.signal.aborted) {
        this.respond(io, requestId, { subtype: 'error', request_id: requestId, error: String(error).slice(0, 300) });
      }
    } finally {
      this.pending.delete(requestId);
    }
  }

  private async decide(toolName: string, input: Json, request: Json, io: AgentSessionIO, signal: AbortSignal): Promise<PermissionResult> {
    if (toolName === 'AskUserQuestion') return this.answerQuestions(input, io, signal);
    // CPM-o Desktop 自己的 MCP 桥工具（ask_user / report_progress）：直接放行
    if (isBridgeTool(toolName)) return { behavior: 'allow', updatedInput: input };
    const blocked = str(request.blocked_path);
    const targets = collectTargets(input);
    if (blocked !== undefined) targets.paths.push(blocked);
    const human = humanRequired(request);
    const ask: AgentPermissionAsk = {
      tool: toolName,
      input: snippet(input, 4_000),
      risk: blocked !== undefined ? 'unknown' : classifyRisk(toolName, input, this.cwd),
      targets,
      ...(human !== undefined ? { forceAsk: true, note: human } : {}),
    };
    const decision = await io.authorize(ask, signal);
    return decision === 'allow' ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: DENY_MESSAGE };
  }

  /** AskUserQuestion：逐题转给用户；答案按题面文本写进 updatedInput.answers（多选以「, 」连接，补充说明进 annotations）。 */
  private async answerQuestions(input: Json, io: AgentSessionIO, signal: AbortSignal): Promise<PermissionResult> {
    const answers: Record<string, string> = {};
    const annotations: Record<string, { notes: string }> = {};
    for (const item of arr(input.questions)) {
      if (!isObject(item)) continue;
      const question = str(item.question) ?? '';
      const header = str(item.header);
      // 选项说明（description）一并带上：卡片显示成「label（hint）」
      const options = arr(item.options)
        .map((option) => {
          const label = isObject(option) ? str(option.label) : undefined;
          if (label === undefined || label === '') return undefined;
          const hint = str((option as Json).description)?.trim();
          return hint !== undefined && hint !== '' ? { label, hint } : label;
        })
        .filter((option): option is string | { label: string; hint: string } => option !== undefined);
      const answer = await io.ask(
        { question: header !== undefined && header !== '' ? `【${header}】${question}` : question, options, multiple: item.multiSelect === true, allowFreeText: true },
        signal,
      );
      if (answer.deferred) return { behavior: 'deny', message: DEFERRED_MESSAGE };
      const chosen = answer.values.join(', ');
      if (chosen !== '') {
        answers[question] = chosen;
        if (answer.freeText.trim() !== '') annotations[question] = { notes: answer.freeText.trim() };
      } else {
        answers[question] = answer.freeText.trim();
      }
    }
    return { behavior: 'allow', updatedInput: { ...input, answers, ...(Object.keys(annotations).length > 0 ? { annotations } : {}) } };
  }

  private respond(io: AgentSessionIO, requestId: string, response: Json): void {
    io.writeLine(JSON.stringify({ type: 'control_response', response }));
    io.note({ claudeControlResponse: requestId, subtype: response.subtype });
  }
}

/** 只有 CPM-o Desktop 自己的 MCP 桥内置工具（工具名整串）才直接放行。 */
function isBridgeTool(toolName: string): boolean {
  return toolName === `mcp__${MCP_BRIDGE_SERVER_NAME}__ask_user` || toolName === `mcp__${MCP_BRIDGE_SERVER_NAME}__report_progress`;
}

/** Claude 要人工确认的 decision_reason_type（安全检查、用户 hook 要求询问）。 */
const HUMAN_REASON_TYPES = new Set(['safetyCheck', 'hook']);

/**
 * can_use_tool 请求里 Claude 自己标了「必须人工确认」时返回授权卡注明（否则 undefined）：
 * decision_reason_type=safetyCheck / hook；classifier_approvable 出现即有安全检查参与（复合命令里嵌套的 safetyCheck 也会带它）；
 * matched_ask_rule = 命中用户配置的 ask 规则；requires_user_interaction = 工具本身需要人回应。
 */
export function humanRequired(request: Json): string | undefined {
  const type = str(request.decision_reason_type);
  const askRule = obj(request.matched_ask_rule);
  const flagged =
    (type !== undefined && HUMAN_REASON_TYPES.has(type)) ||
    typeof request.classifier_approvable === 'boolean' ||
    askRule !== undefined ||
    request.requires_user_interaction === true;
  if (!flagged) return undefined;
  const reason = (str(request.decision_reason) ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
  const rule = askRule !== undefined ? `命中你的询问规则 ${str(askRule.tool_name) ?? ''}${str(askRule.rule_content) !== undefined ? `(${str(askRule.rule_content)})` : ''}` : '';
  const detail = [reason, rule].filter(Boolean).join('；');
  return `【Claude 要求人工确认】${detail !== '' ? detail : '该操作命中 Claude 的安全检查'}（无论权限档位都会问你）`;
}

// ─── 启动参数 ─────────────────────────────────────────────

function buildClaudeSession(input: AgentSessionInput): AgentSession {
  const launch = baseLaunch();
  const mcp = input.mcp !== undefined ? claudeMcpInjection(input.mcp, { configDir: input.configDir }) : undefined;
  // --mcp-config 是变长参数：紧跟 -p 之后、其余 -- 选项之前，绝不放在位置参数前
  launch.args.push('-p', ...(mcp?.args ?? []));
  if (mcp !== undefined) launch.files.push(...mcp.files);
  // --setting-sources user：不加载工作区里的项目 / 本地设置（hooks）、.mcp.json、CLAUDE.md、项目 agents / skills
  launch.args.push('--output-format', 'stream-json', '--verbose', '--setting-sources', 'user');
  if (input.mode === 'interactive') {
    launch.args.push('--input-format', 'stream-json', '--permission-prompt-tool', 'stdio', '--permission-mode', claudeInteractivePermissionMode(input.policy));
  } else {
    launch.args.push('--permission-mode', claudeHeadlessPermissionMode(input.policy));
    if (input.policy !== 'auto-all') {
      launch.notes.push('Claude headless 模式无法逐项审批：需要审批的操作会被拒绝（要逐项审批请用 interactive 模式）。');
    }
  }
  // 值类参数用合并写法：`--model <x>` 会把下一个以 - 开头的参数吞成值，`--resume=<id>` 里的值永远不会被当成选项
  if (input.model !== undefined) launch.args.push(`--model=${input.model}`);
  if (input.resumeSessionId !== undefined) launch.args.push(`--resume=${assertSafeSessionId(input.resumeSessionId)}`);
  const extra = filterConflictingArgs(input.extraArgs, CLAUDE_CONFLICT_RULES);
  launch.args.push(...extra.args);
  const droppedNote = droppedArgsNote(extra.dropped);
  if (droppedNote !== undefined) launch.notes.push(droppedNote);
  launch.stdin = true;
  if (input.mode === 'interactive') return new ClaudeInteractiveSession(launch, input.task, input.cwd);
  launch.stdinText = input.task; // 任务正文经 stdin（不进 argv：免得以「-」开头被当成选项）
  return {
    launch,
    onStdout(line, io) {
      const json = parseJsonLine(line);
      if (json !== undefined) emitClaudeMessage(json, io);
    },
  };
}

export const claudeDriver: AgentDriver = {
  id: 'claude',
  label: 'Claude Code',
  defaultBin: 'claude',
  versionArgs: ['--version'],
  installHint: 'npm i -g @anthropic-ai/claude-code（或 brew install claude-code），然后运行一次 claude 登录',
  defaultMode: 'acp',
  fallbackMode: 'interactive',
  nativeAlternative: 'interactive',
  modes: {
    interactive: { approvals: true, questions: 'native', mcp: true, summary: '原生 stream-json 双向控制协议：审批按策略放行或问你，AskUserQuestion 直达你' },
    headless: { approvals: false, questions: 'mcp', mcp: true, summary: '一次性 -p：无法逐项审批（按策略降级），提问只能经 MCP 的 ask_user' },
    acp: { approvals: true, questions: 'mcp', mcp: true, summary: 'ACP 适配器（钉版本；首次联网下载，之后用本机缓存）：审批逐项经 ACP，提问经 MCP 的 ask_user' },
  },
  createSession: buildClaudeSession,
};
