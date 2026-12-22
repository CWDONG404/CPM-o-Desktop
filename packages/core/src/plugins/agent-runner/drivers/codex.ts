/**
 * Codex 驱动。
 *
 * 默认走 acp（与其余 CLI 一致：钉版本的 codex-acp 适配器，审批逐项经 ACP 透传，见 runner-acp.ts）；
 * 本文件是备选的原生适配 headless：`codex exec --json`。
 *
 * - 参数形状对照 @openai/codex-sdk 0.159.3：选项全部放在 `resume -- <id>` 之前（`--` 必须有：resume 子命令自己声明了
 *   --dangerously-bypass-approvals-and-sandbox，离线实测不隔开时 id 写成它即提权成 danger-full-access），任务正文经 stdin 传入；
 *   `--skip-git-repo-check`（工作区不是 git 仓库）、`-C <cwd>`；
 * - exec 模式不支持审批 / 提问请求（二进制原文 "…approval is not supported in exec mode"）：按策略选沙盒档
 *   （ask-all→read-only、workspace-auto→workspace-write、auto-all→danger-full-access）+ approval_policy="never"，
 *   提问只能经 CPM-o Desktop MCP 桥的 ask_user；要逐项审批请把档位切到 acp（codex-acp 适配器）；
 * - 断网时 codex 会无限 Reconnecting…：靠外部超时兜底（档位 timeoutMs）。
 */
import { assertSafeSessionId, safeExtraArgs } from '../argv-safety';
import { codexMcpInjection } from '../bridge/mcp-config';
import type { AgentPermissionPolicy } from '../types';
import { arr, baseLaunch, isObject, lineSession, num, obj, snippet, str, type Json } from './common';
import type { AgentDriver, AgentSessionInput, AgentSessionIO } from './types';

export function codexSandbox(policy: AgentPermissionPolicy): string {
  switch (policy) {
    case 'ask-all':
      return 'read-only';
    case 'workspace-auto':
      return 'workspace-write';
    default:
      return 'danger-full-access';
  }
}

function itemName(item: Json): string {
  switch (item.type) {
    case 'command_execution':
      return 'shell';
    case 'file_change':
      return 'apply_patch';
    case 'mcp_tool_call':
      return `${str(item.server) ?? 'mcp'}.${str(item.tool) ?? 'tool'}`;
    case 'web_search':
      return 'web_search';
    default:
      return str(item.type) ?? 'tool';
  }
}

function itemInput(item: Json): string {
  switch (item.type) {
    case 'command_execution':
      return snippet(item.command);
    case 'mcp_tool_call':
      return snippet(item.arguments);
    case 'web_search':
      return snippet(item.query);
    case 'file_change':
      return arr(item.changes).map((change) => (isObject(change) ? `${str(change.kind) ?? ''} ${str(change.path) ?? ''}`.trim() : '')).filter(Boolean).join(', ');
    default:
      return '';
  }
}

function emitTodo(item: Json, io: AgentSessionIO): void {
  const steps = arr(item.items).map((todo) => (isObject(todo) ? (str(todo.text) ?? '') : '')).filter(Boolean);
  if (steps.length > 0) io.emit({ kind: 'plan', steps });
}

/** codex exec --json 的 ThreadEvent → 归一化事件（有状态：记最后一条 agent_message 作最终产出）。 */
export function createCodexParser(): (json: Json, io: AgentSessionIO) => void {
  let lastMessage = '';
  const started = new Set<string>();
  return (json, io) => {
    const type = str(json.type);
    const item = obj(json.item);
    if (type === 'thread.started') {
      const threadId = str(json.thread_id);
      if (threadId !== undefined) io.emit({ kind: 'session', sessionId: threadId });
      return;
    }
    if ((type === 'item.started' || type === 'item.updated' || type === 'item.completed') && item !== undefined) {
      const id = str(item.id);
      if (item.type === 'todo_list') {
        emitTodo(item, io);
        return;
      }
      if (type !== 'item.completed') {
        if (type === 'item.started' && id !== undefined && !['agent_message', 'reasoning', 'error'].includes(String(item.type))) {
          started.add(id);
          io.emit({ kind: 'tool_start', name: itemName(item), input: itemInput(item), callId: id });
        }
        return;
      }
      switch (item.type) {
        case 'agent_message':
          lastMessage = str(item.text) ?? lastMessage;
          io.emit({ kind: 'text', text: str(item.text) ?? '' });
          return;
        case 'reasoning':
          io.emit({ kind: 'thinking', text: str(item.text) ?? '' });
          return;
        case 'error':
          io.emit({ kind: 'error', message: str(item.message) ?? 'codex 报告了一个非致命错误' });
          return;
        default: {
          if (id !== undefined && !started.has(id)) io.emit({ kind: 'tool_start', name: itemName(item), input: itemInput(item), callId: id });
          const exitCode = num(item.exit_code);
          const failed = item.status === 'failed' || (exitCode !== undefined && exitCode !== 0) || obj(item.error) !== undefined;
          const output =
            item.type === 'command_execution'
              ? snippet(item.aggregated_output)
              : item.type === 'mcp_tool_call'
                ? snippet(obj(item.error)?.message ?? obj(item.result)?.content)
                : itemInput(item);
          io.emit({ kind: 'tool_end', name: itemName(item), output, ...(failed ? { isError: true } : {}), ...(id !== undefined ? { callId: id } : {}) });
        }
      }
      return;
    }
    if (type === 'turn.completed') {
      const usage = obj(json.usage);
      const inputTokens = num(usage?.input_tokens);
      const outputTokens = num(usage?.output_tokens);
      io.emit({
        kind: 'usage',
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
      });
      io.emit({ kind: 'final', text: lastMessage });
      return;
    }
    if (type === 'turn.failed') {
      const message = str(obj(json.error)?.message) ?? 'codex 本轮失败';
      io.emit({ kind: 'error', message });
      io.emit({ kind: 'final', text: lastMessage !== '' ? lastMessage : message, isError: true });
      return;
    }
    if (type === 'error') io.emit({ kind: 'error', message: str(json.message) ?? 'codex 报错' });
  };
}

function buildCodexSession(input: AgentSessionInput) {
  const launch = baseLaunch();
  // 旧配置的 extraArgs 以 exec 开头（老默认值 ['exec']）：驱动自己会加，去重；再去掉与沙盒 / 审批安全参数冲突的项
  const legacy = input.extraArgs[0] === 'exec' ? input.extraArgs.slice(1) : [...input.extraArgs];
  const extra = safeExtraArgs('codex', legacy);
  if (extra.note !== undefined) launch.notes.push(extra.note);
  launch.args.push('exec', '--json', '--skip-git-repo-check', '-C', input.cwd, '--sandbox', codexSandbox(input.policy), '-c', 'approval_policy="never"');
  if (input.model !== undefined) launch.args.push(`--model=${input.model}`);
  if (input.mcp !== undefined) {
    const mcp = codexMcpInjection(input.mcp);
    launch.args.push(...mcp.args);
    Object.assign(launch.env, mcp.env);
  }
  launch.args.push(...extra.args);
  // `resume -- <id>`：resume 子命令自己声明了 --dangerously-bypass-approvals-and-sandbox，id 不用 -- 隔开就可能被当成它
  if (input.resumeSessionId !== undefined) launch.args.push('resume', '--', assertSafeSessionId(input.resumeSessionId));
  launch.stdin = true;
  launch.stdinText = input.task; // 不给位置参数：codex exec 从 stdin 读任务（同官方 SDK）
  if (input.policy === 'ask-all') {
    launch.notes.push('codex exec 不支持逐项审批：已降级为只读沙盒（read-only）。要逐项审批请把该档位 mode 切到 acp。');
  } else if (input.policy === 'workspace-auto') {
    launch.notes.push('codex exec 不支持逐项审批：工作区可写沙盒（workspace-write），越界写入 / 联网会被沙盒拒绝。要逐项审批请把该档位 mode 切到 acp。');
  }
  launch.notes.push(
    input.mcp !== undefined ? 'codex 的提问经 CPM-o Desktop MCP 工具 ask_user 转给用户。' : 'codex exec 无法向用户提问（MCP 桥未注入）。',
  );
  return lineSession(launch, createCodexParser());
}

export const codexDriver: AgentDriver = {
  id: 'codex',
  label: 'Codex',
  defaultBin: 'codex',
  versionArgs: ['--version'],
  installHint: 'npm i -g @openai/codex（或 brew install codex），然后 codex login',
  defaultMode: 'acp',
  fallbackMode: 'headless',
  nativeAlternative: 'headless',
  modes: {
    headless: { approvals: false, questions: 'mcp', mcp: true, summary: 'exec --json：按策略选沙盒档（无法逐项审批），提问经 MCP 的 ask_user' },
    acp: { approvals: true, questions: 'mcp', mcp: true, summary: 'codex-acp 适配器（钉版本；首次联网下载，之后用本机缓存）：审批逐项经 ACP，提问经 MCP 的 ask_user' },
  },
  createSession: buildCodexSession,
};
