/**
 * generic 驱动：自定义可执行文件（档位名 / 二进制名都推断不出内置 CLI 时使用）。
 *
 * 参数 = [...extraArgs, 任务正文]（正文作为单个 argv 元素、标记为载荷）：CPM-o Desktop 不知道自定义 CLI 认不认 stdin / 文件，
 * 只能走命令行参数——正文以 `-` 开头时补一个前导空格（不被当成选项），超过 AGENT_RUNNER_ARGV_PAYLOAD_MAX_BYTES 直接拒绝
 * 并说明（而不是 spawn 报 E2BIG）；正文在 ps 里对本机其他用户可见（docs/sub-agents.md §4.7 注明）。解析宽松：
 * - Claude 风格 stream-json（type=system/assistant/user/result）按 Claude 解析；
 * - 其余 JSON 行只算进度；纯文本行作为文本输出（最后一段非空文本兜底成最终产出）。
 */
import { AGENT_RUNNER_ARGV_PAYLOAD_MAX_BYTES } from '../../../constants';
import { positionalPayload } from '../argv-safety';
import { AgentLaunchError, baseLaunch, parseJsonLine } from './common';
import { emitClaudeMessage } from './claude-stream';
import type { AgentDriver, AgentSession, AgentSessionInput } from './types';

const CLAUDE_STYLE_TYPES = new Set(['system', 'assistant', 'user', 'result']);

function buildGenericSession(input: AgentSessionInput): AgentSession {
  const launch = baseLaunch();
  const bytes = Buffer.byteLength(input.task, 'utf8');
  if (bytes > AGENT_RUNNER_ARGV_PAYLOAD_MAX_BYTES) {
    throw new AgentLaunchError(
      `自定义 CLI 的任务正文只能经命令行参数传入，${bytes} 字节超过上限 ${AGENT_RUNNER_ARGV_PAYLOAD_MAX_BYTES}（系统对单个参数约 128KB）。` +
        '请缩短任务描述（长内容先写进工作区文件、任务里只引用路径），或改用内置驱动（任务经 stdin / 文件传入）。',
    );
  }
  launch.args.push(...input.extraArgs, positionalPayload(input.task));
  launch.payloadArgs.push(launch.args.length - 1);
  if (input.policy !== 'auto-all') launch.notes.push('自定义 CLI：CPM-o Desktop 无法逐项审批其内部操作。');
  return {
    launch,
    onStdout(line, io) {
      const json = parseJsonLine(line);
      if (json === undefined) {
        if (line.trim() !== '') io.emit({ kind: 'text', text: line });
        return;
      }
      if (typeof json.type === 'string' && CLAUDE_STYLE_TYPES.has(json.type)) emitClaudeMessage(json, io);
    },
  };
}

export const genericDriver: AgentDriver = {
  id: 'generic',
  label: '自定义 CLI',
  defaultBin: '',
  versionArgs: ['--version'],
  installHint: '在档位 binPath 里写可执行文件路径',
  defaultMode: 'headless',
  fallbackMode: 'headless',
  modes: {
    headless: { approvals: false, questions: 'none', mcp: false, summary: '[...extraArgs, 任务正文]：宽松解析 stdout，无法逐项审批' },
  },
  createSession: buildGenericSession,
};
