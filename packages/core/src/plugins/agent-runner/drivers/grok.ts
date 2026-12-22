/**
 * Grok 驱动。
 *
 * - acp（默认）：`grok agent --no-leader stdio`（桥接层 ACP 驱动；审批经 request_permission，MCP 桥经 mcpServers 注入）；
 * - headless：`grok [权限开关] --prompt-file <f> --output-format streaming-messages-json --cwd <d>`——单轮模式，输出是
 *   Messages API 的 stream-json 形状（system/init、assistant、user、result），与 Claude 共用解析；任务正文写进
 *   0600 临时文件（不进 argv）。headless 无法逐项审批：auto-all 加 --always-approve，其余 --permission-mode dontAsk
 *   （标准档另预放行工作目录内编辑），非放手档禁 WebSearch；GROK_FOLDER_TRUST=1 保持文件夹信任门控；
 *   grok 只从配置文件读 MCP（我们不写用户配置），headless 下没有提问通道。
 */
import path from 'node:path';
import { assertSafeSessionId, safeExtraArgs } from '../argv-safety';
import { GROK_SAFE_ENV, grokPolicyArgs } from '../bridge/agent-policy';
import { baseLaunch, lineSession } from './common';
import { emitClaudeMessage } from './claude-stream';
import type { AgentDriver, AgentSessionInput } from './types';

function buildGrokSession(input: AgentSessionInput) {
  const launch = baseLaunch();
  const promptFile = path.join(input.configDir, 'grok-prompt.md');
  launch.files.push({ path: promptFile, content: input.task, mode: 0o600 });
  const extra = safeExtraArgs('grok', input.extraArgs);
  if (extra.note !== undefined) launch.notes.push(extra.note);
  // 权限开关只认全局位：ask-all = dontAsk、workspace-auto = dontAsk + 预放行工作目录内编辑、放手档 always-approve；非放手档禁联网搜索
  launch.args.push(...extra.args, ...grokPolicyArgs(input.policy, 'headless').global, '--prompt-file', promptFile, '--output-format', 'streaming-messages-json', '--cwd', input.cwd);
  if (input.model !== undefined) launch.args.push(`--model=${input.model}`);
  // `-r <id>` 后紧跟以 - 开头的值时 id 会被当成独立开关（`-r --always-approve` = 开 YOLO）：一律等号连写
  if (input.resumeSessionId !== undefined) launch.args.push(`--resume=${assertSafeSessionId(input.resumeSessionId)}`);
  Object.assign(launch.env, GROK_SAFE_ENV);
  if (input.policy !== 'auto-all') {
    launch.notes.push('grok 单轮模式无法逐项审批：需要审批的操作会被拒绝（dontAsk）。要逐项审批请用 acp 模式（默认）。');
  }
  launch.notes.push('grok 单轮模式没有提问通道（MCP 只能写进 grok 配置文件，CPM-o Desktop 不改用户配置）；要提问请用 acp 模式。');
  return lineSession(launch, (json, io) => emitClaudeMessage(json, io));
}

export const grokDriver: AgentDriver = {
  id: 'grok',
  label: 'Grok',
  defaultBin: 'grok',
  versionArgs: ['--version'],
  installHint: '按 xAI 文档安装 grok CLI（默认装到 ~/.grok/bin），然后 grok login 或设置 XAI_API_KEY',
  defaultMode: 'acp',
  fallbackMode: 'headless',
  modes: {
    acp: { approvals: true, questions: 'mcp', mcp: true, summary: '原生 ACP（grok agent stdio）：审批经 ACP 问你，提问经 MCP 的 ask_user' },
    headless: { approvals: false, questions: 'none', mcp: false, summary: '单轮 -p：放手档 --always-approve，其余需审批的操作被拒；没有提问通道' },
  },
  createSession: buildGrokSession,
};
