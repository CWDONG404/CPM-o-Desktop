/**
 * OpenHands 驱动（CLI 自 2026-08 起标注停止维护，短期可用）。
 *
 * - acp（默认）：`openhands acp`（桥接层 ACP 驱动；待执行动作合并成一次确认请求；MCP 桥经 mcpServers 注入）；
 * - headless：`openhands --headless --json --file=<0600 任务文件>`——**headless 强制全部自动批准、不能改**，所以只在放手档
 *   （auto-all）下允许；谨慎 / 标准档下拒绝运行并说明（默认安全：不让子智能体越过用户的权限档位）。
 *   自定义模型：档位 model → LLM_MODEL，配 env 里的 LLM_BASE_URL / LLM_API_KEY，并加 --override-with-envs。
 * - 事件：每行一个 SDK Event.model_dump()（kind = MessageEvent / ActionEvent / ObservationEvent / AgentErrorEvent …）；
 *   stdout 还混有 rich 汇总与 `Conversation ID: <hex>` 纯文本行（据此取会话 id）。
 */
import path from 'node:path';
import { assertSafeSessionId, safeExtraArgs } from '../argv-safety';
import { arr, baseLaunch, contentText, isObject, lineSession, obj, snippet, str, type Json } from './common';
import type { AgentDriver, AgentSessionInput, AgentSessionIO } from './types';

/** headless 强制自动批准：非放手档拒绝运行时的说明。 */
export const OPENHANDS_HEADLESS_POLICY_ERROR =
  'OpenHands headless 模式会自动批准全部操作，与当前权限档位（谨慎 / 标准）不符，已拒绝运行。请使用 acp 模式（默认），或把该档位的 permission 显式设为 auto-all。';

function messageText(message: Json | undefined): string {
  return contentText(message?.content);
}

function observationText(observation: Json | undefined): string {
  if (observation === undefined) return '';
  const text = contentText(observation.content);
  return text !== '' ? text : snippet(observation);
}

export function createOpenhandsParser(): {
  parse: (json: Json, io: AgentSessionIO) => void;
  plain: (line: string, io: AgentSessionIO) => void;
} {
  let finished = false;
  return {
    parse(json, io) {
      const kind = str(json.kind);
      if (kind === 'MessageEvent') {
        if (json.source !== 'agent') return;
        const text = messageText(obj(json.llm_message));
        if (text !== '') io.emit({ kind: 'text', text });
        return;
      }
      if (kind === 'ActionEvent') {
        const thought = arr(json.thought).map((block) => (isObject(block) ? (str(block.text) ?? '') : '')).join('');
        if (thought.trim() !== '') io.emit({ kind: 'thinking', text: thought });
        const action = obj(json.action);
        if (action?.kind === 'FinishAction') {
          finished = true;
          io.emit({ kind: 'final', text: str(action.message) ?? '' });
          return;
        }
        const callId = str(json.tool_call_id);
        io.emit({ kind: 'tool_start', name: str(json.tool_name) ?? 'tool', input: snippet(action), ...(callId !== undefined ? { callId } : {}) });
        return;
      }
      if (kind === 'ObservationEvent' || kind === 'UserRejectObservation' || kind === 'AgentErrorEvent') {
        const callId = str(json.tool_call_id);
        const isError = kind !== 'ObservationEvent';
        const output = kind === 'AgentErrorEvent' ? (str(json.error) ?? '') : kind === 'UserRejectObservation' ? (str(json.rejection_reason) ?? '已拒绝') : observationText(obj(json.observation));
        if (str(json.tool_name) === 'finish' && kind === 'ObservationEvent') return;
        io.emit({ kind: 'tool_end', name: str(json.tool_name) ?? 'tool', output: snippet(output), ...(isError ? { isError: true } : {}), ...(callId !== undefined ? { callId } : {}) });
        return;
      }
      if (kind === 'ConversationErrorEvent') {
        io.emit({ kind: 'error', message: str(json.detail) ?? str(json.code) ?? 'OpenHands 会话出错' });
      }
    },
    plain(line, io) {
      const match = /Conversation ID:\s*([0-9a-f-]{8,})/i.exec(line);
      if (match?.[1] !== undefined) io.emit({ kind: 'session', sessionId: match[1] });
      else if (!finished && /^Error:/i.test(line.trim())) io.emit({ kind: 'error', message: line.trim().slice(0, 300) });
    },
  };
}

function buildOpenhandsSession(input: AgentSessionInput) {
  const launch = baseLaunch();
  // 任务正文写进 0600 文件经 --file 传入（不进 argv：ps 可见、超长 E2BIG）
  const taskFile = path.join(input.configDir, 'openhands-task.md');
  launch.files.push({ path: taskFile, content: input.task, mode: 0o600 });
  launch.args.push('--headless', '--json', `--file=${taskFile}`);
  // 裸 `--resume` 后紧跟 `--yolo` 会被 argparse 当成开关（开 NeverConfirm）：一律等号连写
  if (input.resumeSessionId !== undefined) launch.args.push(`--resume=${assertSafeSessionId(input.resumeSessionId)}`);
  launch.env.OPENHANDS_SUPPRESS_BANNER = '1';
  if (input.model !== undefined) launch.env.LLM_MODEL = input.model;
  // 自定义模型（LLM_* 环境变量）只有加 --override-with-envs 才生效、且不落盘（此时 LLM_API_KEY / LLM_MODEL 必填）
  if (input.model !== undefined || Object.keys(input.env).some((key) => key.startsWith('LLM_'))) launch.args.push('--override-with-envs');
  const extra = safeExtraArgs('openhands', input.extraArgs);
  if (extra.note !== undefined) launch.notes.push(extra.note);
  launch.args.push(...extra.args);
  launch.notes.push('OpenHands headless 模式强制自动批准全部操作，也没有提问通道。');
  const parser = createOpenhandsParser();
  return lineSession(launch, parser.parse, { onPlain: parser.plain });
}

export const openhandsDriver: AgentDriver = {
  id: 'openhands',
  label: 'OpenHands',
  defaultBin: 'openhands',
  versionArgs: ['--version'],
  installHint: 'uv tool install openhands --python 3.12（CLI 已标注停止维护，短期可用）',
  defaultMode: 'acp',
  fallbackMode: 'headless',
  modes: {
    acp: { approvals: true, questions: 'mcp', mcp: true, summary: '原生 ACP（openhands acp）：待执行动作合并成一次确认问你，提问经 MCP 的 ask_user' },
    headless: { approvals: false, questions: 'none', mcp: false, summary: '--headless --json：强制自动批准全部操作（仅放手档允许），没有提问通道' },
  },
  createSession: buildOpenhandsSession,
};
