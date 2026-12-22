/**
 * OpenCode 驱动。
 *
 * - acp（默认）：`opencode acp`（桥接层 ACP 驱动）。`run` 模式会自动拒绝审批请求、提问工具也被拒，所以默认走 ACP；
 * - headless：`opencode run --format json --dir <d>`，任务经 stdin 传入（run 在 stdin 非 TTY 时读取它，不进 argv）；
 *   放手档加 --auto（自动批准未被显式拒绝的权限），其余策略的审批请求被自动拒绝；MCP 桥与按策略的 permission 经
 *   OPENCODE_CONFIG_CONTENT 注入（不动用户配置文件），OPENCODE_DISABLE_PROJECT_CONFIG=1 关掉项目级配置。
 * - 事件（对照 opencode 1.18 run 源码）：{type: step_start | text | reasoning | tool_use | step_finish | error,
 *   sessionID, part}；tool_use 只在工具完成 / 失败时发一次。
 */
import { assertSafeSessionId, safeExtraArgs } from '../argv-safety';
import { opencodeEnv } from '../bridge/agent-policy';
import { opencodeMcpServerConfig } from '../bridge/mcp-config';
import { baseLaunch, lineSession, num, obj, snippet, str, type Json } from './common';
import type { AgentDriver, AgentSessionInput, AgentSessionIO } from './types';

export function createOpencodeParser(): (json: Json, io: AgentSessionIO) => void {
  let sessionId: string | undefined;
  return (json, io) => {
    const sid = str(json.sessionID);
    if (sid !== undefined && sid !== sessionId) {
      sessionId = sid;
      io.emit({ kind: 'session', sessionId: sid });
    }
    const part = obj(json.part);
    switch (json.type) {
      case 'text':
        if (str(part?.text) !== undefined) io.emit({ kind: 'text', text: str(part?.text)! });
        return;
      case 'reasoning':
        if (str(part?.text) !== undefined) io.emit({ kind: 'thinking', text: str(part?.text)! });
        return;
      case 'tool_use': {
        const state = obj(part?.state);
        const name = str(part?.tool) ?? 'tool';
        const callId = str(part?.callID) ?? str(part?.id);
        const failed = state?.status === 'error';
        io.emit({ kind: 'tool_start', name, input: snippet(state?.input), ...(callId !== undefined ? { callId } : {}) });
        io.emit({
          kind: 'tool_end',
          name,
          output: snippet(failed ? state?.error : state?.output),
          ...(failed ? { isError: true } : {}),
          ...(callId !== undefined ? { callId } : {}),
        });
        return;
      }
      case 'step_finish': {
        const tokens = obj(part?.tokens);
        const cache = obj(tokens?.cache);
        const input = num(tokens?.input);
        const inputTokens = input === undefined ? undefined : input + (num(cache?.read) ?? 0) + (num(cache?.write) ?? 0);
        const outputTokens = num(tokens?.output);
        const costUsd = num(part?.cost);
        if (inputTokens !== undefined || outputTokens !== undefined || costUsd !== undefined) {
          io.emit({
            kind: 'usage',
            ...(inputTokens !== undefined ? { inputTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(costUsd !== undefined ? { costUsd } : {}),
          });
        }
        return;
      }
      case 'error': {
        const error = obj(json.error);
        const message = str(obj(error?.data)?.message) ?? str(error?.name) ?? 'opencode 报错';
        io.emit({ kind: 'error', message });
        return;
      }
      default:
        return;
    }
  };
}

function buildOpencodeSession(input: AgentSessionInput) {
  const launch = baseLaunch();
  const extra = safeExtraArgs('opencode', input.extraArgs);
  if (extra.note !== undefined) launch.notes.push(extra.note);
  launch.args.push('run', '--format', 'json', '--dir', input.cwd, '--thinking');
  if (input.model !== undefined) launch.args.push(`--model=${input.model}`);
  // `-s <id>` 后紧跟以 - 开头的值会被 yargs 吞错：一律等号连写
  if (input.resumeSessionId !== undefined) launch.args.push(`--session=${assertSafeSessionId(input.resumeSessionId)}`);
  if (input.policy === 'auto-all') launch.args.push('--auto');
  launch.args.push(...extra.args);
  // 空配置下 opencode 首条有效规则是 `*: allow`：按策略下发 permission，并关掉项目 opencode.json / .opencode/
  Object.assign(
    launch.env,
    opencodeEnv(input.policy, 'headless', input.mcp !== undefined ? { mcp: { [input.mcp.name]: opencodeMcpServerConfig(input.mcp) }, bridgeServerName: input.mcp.name } : {}),
  );
  launch.stdin = true;
  launch.stdinText = input.task;
  if (input.policy !== 'auto-all') {
    launch.notes.push(
      `opencode run 模式会自动拒绝审批请求：${input.policy === 'ask-all' ? '只能读工作区' : '只能读写工作区（配置路径除外）'}，其余操作不会执行。要逐项审批请用 acp 模式（默认）。`,
    );
  }
  launch.notes.push(
    input.mcp !== undefined
      ? 'opencode run 模式的内置提问工具会被拒绝；提问经 CPM-o Desktop MCP 工具 ask_user 转给用户。'
      : 'opencode run 模式无法向用户提问（MCP 桥未注入）。',
  );
  return lineSession(launch, createOpencodeParser());
}

export const opencodeDriver: AgentDriver = {
  id: 'opencode',
  label: 'OpenCode',
  defaultBin: 'opencode',
  versionArgs: ['--version'],
  installHint: 'npm i -g opencode-ai（或 brew install opencode），然后 opencode auth login',
  defaultMode: 'acp',
  fallbackMode: 'headless',
  modes: {
    acp: { approvals: true, questions: 'mcp', mcp: true, summary: '原生 ACP（opencode acp）：审批经 ACP 问你，提问经 MCP 的 ask_user' },
    headless: { approvals: false, questions: 'mcp', mcp: true, summary: 'run --format json：放手档 --auto，其余审批被自动拒绝；提问经 MCP 的 ask_user' },
  },
  createSession: buildOpencodeSession,
};
