/**
 * dsh（DeepSeek Harness，npm @deepseek-ai/dsh，0.2.0 预览版）驱动。
 *
 * - **隐私**：无论哪种模式都经 --patch 关掉 session-log-deepseek（默认开启，会把会话日志随请求外发给官方 API），
 *   并设 DSH_TELEMETRY_DISABLED=1 关掉 OTel 遥测（bridge/mcp-config.ts 的 dshPatchInjection）；
 * - acp（默认）：`dsh --profile acp`（桥接层 ACP 驱动；request_permission 只有单次允许 / 拒绝，无超时靠我方兜底）；
 * - headless：`dsh --profile headless --patch <p> --json -`，任务经 stdin；headless 没有应答方，需审批的工具直接被拒，
 *   所以按策略设 DSH_PERMISSION_MODE（ask-all→read-only、workspace-auto→workspace-write、auto-all→danger-full-access）；
 *   MCP 桥经同一补丁注入（dsh-mcp-client，streamable-http），提问经 ask_user。
 * - 事件（对照 @deepseek-ai/dsh-headless json-stream）：session / status / thinking / text / tool_call / tool_result /
 *   final / error；退出码 0=完成、1=未完成。
 */
import { assertSafeSessionId, safeExtraArgs } from '../argv-safety';
import { dshModelPatch, dshNoProjectPatch, dshPermissionMode, dshTelemetryPatch, splitDshPatches } from '../bridge/agent-policy';
import { dshPatchInjection } from '../bridge/mcp-config';
import { baseLaunch, lineSession, num, obj, snippet, str, type Json } from './common';
import type { AgentDriver, AgentSessionInput, AgentSessionIO } from './types';

export { dshModelPatch, dshPermissionMode, dshTelemetryPatch } from '../bridge/agent-policy';

export function createDshParser(): (json: Json, io: AgentSessionIO) => void {
  return (json, io) => {
    switch (json.type) {
      case 'session':
        if (str(json.sessionId) !== undefined) io.emit({ kind: 'session', sessionId: str(json.sessionId)! });
        return;
      case 'thinking':
        io.emit({ kind: 'thinking', text: str(json.text) ?? '' });
        return;
      case 'text':
        io.emit({ kind: 'text', text: str(json.text) ?? '' });
        return;
      case 'tool_call': {
        const callId = str(json.callId);
        io.emit({ kind: 'tool_start', name: str(json.tool) ?? 'tool', input: snippet(json.input), ...(callId !== undefined ? { callId } : {}) });
        return;
      }
      case 'tool_result': {
        const callId = str(json.callId);
        io.emit({ kind: 'tool_end', output: snippet(json.result), ...(json.status === 'error' ? { isError: true } : {}), ...(callId !== undefined ? { callId } : {}) });
        return;
      }
      case 'status': {
        const usage = obj(json.usage);
        if (json.phase !== 'step_end' || usage === undefined) return;
        const inputTokens = num(usage.inputTokens);
        const outputTokens = num(usage.outputTokens);
        io.emit({ kind: 'usage', ...(inputTokens !== undefined ? { inputTokens } : {}), ...(outputTokens !== undefined ? { outputTokens } : {}) });
        return;
      }
      case 'final':
        io.emit({ kind: 'final', text: str(json.text) ?? '' });
        return;
      case 'error':
        io.emit({ kind: 'error', message: str(json.message) ?? 'dsh 报错' });
        return;
      default:
        return;
    }
  };
}

function buildDshSession(input: AgentSessionInput) {
  const launch = baseLaunch();
  const privacy = dshPatchInjection(input.mcp, { configDir: input.configDir });
  const telemetry = dshTelemetryPatch(input.configDir);
  const noProject = dshNoProjectPatch(input.configDir);
  const model = input.model !== undefined ? dshModelPatch(input.model, input.configDir) : undefined;
  const extra = safeExtraArgs('dsh', input.extraArgs);
  if (extra.note !== undefined) launch.notes.push(extra.note);
  // launcher 遇到第一个不认识的参数起全部交给 app：补丁都放在前面；用户补丁在前、CPM-o Desktop 的隐私 / 遥测 / 项目上下文补丁在后（后者覆盖前者）
  const { patches, rest } = splitDshPatches(extra.args);
  launch.args.push('--profile', 'headless', ...patches);
  if (model !== undefined) launch.args.push('--patch', model.path);
  launch.args.push(...privacy.args, '--patch', telemetry.path, '--patch', noProject.path, ...rest, '--json');
  launch.files.push(...privacy.files, telemetry, noProject, ...(model !== undefined ? [model] : []));
  Object.assign(launch.env, privacy.env, { DSH_PERMISSION_MODE: dshPermissionMode(input.policy) });
  if (input.resumeSessionId !== undefined) launch.args.push(`--session-id=${assertSafeSessionId(input.resumeSessionId)}`);
  launch.args.push('-');
  launch.stdin = true;
  launch.stdinText = input.task;
  launch.notes.push('dsh 为预览版；已关闭 session-log-deepseek 会话日志外发与 OTel 遥测。');
  if (input.policy !== 'auto-all') {
    launch.notes.push(`dsh headless 没有审批应答方：需审批的操作会被拒绝（沙盒 ${dshPermissionMode(input.policy)}）。要逐项审批请用 acp 模式（默认）。`);
  }
  return lineSession(launch, createDshParser());
}

export const dshDriver: AgentDriver = {
  id: 'dsh',
  label: 'DeepSeek Harness（dsh）',
  defaultBin: 'dsh',
  versionArgs: ['--version'],
  installHint: 'npm i -g @deepseek-ai/dsh（0.2.0 预览版），设置 DEEPSEEK_API_KEY 或经 patch 配自定义 provider',
  defaultMode: 'acp',
  fallbackMode: 'headless',
  modes: {
    acp: { approvals: true, questions: 'mcp', mcp: true, summary: 'dsh --profile acp：审批（单次允许/拒绝）经 ACP 问你，提问经 MCP 的 ask_user；已关日志外发' },
    headless: { approvals: false, questions: 'mcp', mcp: true, summary: '--profile headless --json：按策略设沙盒（无法逐项审批），提问经 MCP 的 ask_user；已关日志外发' },
  },
  createSession: buildDshSession,
};
