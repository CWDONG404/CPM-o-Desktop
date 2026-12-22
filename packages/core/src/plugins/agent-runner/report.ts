/**
 * run_agent 面向大脑的呈现：工具描述（按已启用档位动态生成）与运行结果格式化（≤8KB：摘要头 + 产出正文，
 * 正文超长时保留头尾、中间注明省略，完整内容在运行日志里）。
 */
import { truncateUtf8 } from '../../services/executor';
import { AGENT_DRIVERS, type AgentDriverId, type AgentMode } from './drivers';
import { POLICY_LABELS } from './profiles';
import type { AgentPermissionPolicy } from './types';

/** run_agent 回给大脑的结果上限（后台内部工具结果；前台回填 2048B 红线不适用于此）。 */
export const RUN_AGENT_RESULT_MAX_BYTES = 8_192;

export const MODE_LABELS: Readonly<Record<AgentMode, string>> = {
  interactive: '原生双向协议',
  acp: 'ACP',
  headless: '无头单轮',
};

export interface RunAgentReport {
  ok: boolean;
  profile: string;
  /** 本次运行 id（agent_run_detail / cancel_agent 用）。 */
  runId?: string;
  driver?: AgentDriverId;
  mode?: AgentMode;
  policy?: AgentPermissionPolicy;
  durationMs: number;
  exitCode: number | null;
  resultText?: string;
  error?: string;
  sessionId?: string;
  workdir?: string;
  logPath?: string;
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
  notes?: string[];
}

function compactNumber(value: number): string {
  return value >= 10_000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

function usageText(usage: RunAgentReport['usage']): string {
  if (usage === undefined) return '';
  const parts: string[] = [];
  if (usage.inputTokens !== undefined) parts.push(`入 ${compactNumber(usage.inputTokens)}`);
  if (usage.outputTokens !== undefined) parts.push(`出 ${compactNumber(usage.outputTokens)}`);
  if (usage.costUsd !== undefined) parts.push(`$${usage.costUsd.toFixed(4)}`);
  return parts.length > 0 ? `，tokens ${parts.join(' / ')}` : '';
}

/** 正文按字节预算截取：头 70% + 尾 30%，中间注明省略。 */
export function clipMiddle(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const marker = '\n…（中间省略，完整产出见运行日志）…\n';
  const budget = Math.max(0, maxBytes - Buffer.byteLength(marker, 'utf8'));
  const head = truncateUtf8(text, Math.floor(budget * 0.7)).replace(/…\(截断\)$/, '');
  const tailBudget = budget - Buffer.byteLength(head, 'utf8');
  let tail = '';
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const next = text[i] + tail;
    if (Buffer.byteLength(next, 'utf8') > tailBudget) break;
    tail = next;
  }
  return `${head}${marker}${tail}`;
}

/** 运行结果 → 大脑可读的工具结果（≤ RUN_AGENT_RESULT_MAX_BYTES）。 */
export function formatRunAgentReport(report: RunAgentReport): string {
  const label = report.driver !== undefined ? AGENT_DRIVERS[report.driver].label : report.profile;
  const tags = [
    report.profile !== label ? `${report.profile}（${label}）` : report.profile,
    ...(report.mode !== undefined ? [MODE_LABELS[report.mode]] : []),
    ...(report.policy !== undefined ? [POLICY_LABELS[report.policy].replace(/（.*$/, '')] : []),
  ].join('｜');
  const exit = report.exitCode !== null ? `，exit=${report.exitCode}` : '';
  const lines = [`[子智能体 ${tags}] ${report.ok ? '完成' : '失败'}（用时 ${Math.round(report.durationMs / 1000)} 秒${exit}${usageText(report.usage)}）`];
  if (report.runId !== undefined) lines.push(`run_id：${report.runId}（agent_run_detail 看这次的进度与结果）`);
  if (report.error !== undefined) lines.push(`原因：${report.error}`);
  if (report.sessionId !== undefined) lines.push(`session_id：${report.sessionId}（要接着这次会话干，run_agent 传 resume_session_id 并沿用同一 workdir）`);
  if (report.workdir !== undefined) lines.push(`workdir：${report.workdir}`);
  if (report.logPath !== undefined) lines.push(`完整日志：${report.logPath}`);
  if (report.notes !== undefined && report.notes.length > 0) lines.push(`说明：${[...new Set(report.notes)].join(' ')}`);
  const header = lines.join('\n');
  const body = (report.resultText ?? '').trim();
  if (body === '') return truncateUtf8(`${header}\n（子智能体没有文本产出）`, RUN_AGENT_RESULT_MAX_BYTES);
  const separator = '\n—— 产出 ——\n';
  const budget = RUN_AGENT_RESULT_MAX_BYTES - Buffer.byteLength(header + separator, 'utf8');
  if (budget < 256) return truncateUtf8(`${header}${separator}${body}`, RUN_AGENT_RESULT_MAX_BYTES);
  return `${header}${separator}${clipMiddle(body, budget)}`;
}

export interface RunAgentProfileInfo {
  name: string;
  driver: AgentDriverId;
  mode: AgentMode;
}

/** run_agent 工具描述（按已启用档位动态生成）。 */
export function runAgentToolDescription(profiles: readonly RunAgentProfileInfo[], defaultProfile: string): string {
  const list =
    profiles.length > 0
      ? profiles
          .map((profile) => {
            const driver = AGENT_DRIVERS[profile.driver];
            const capability = driver.modes[profile.mode];
            const ask = capability?.approvals === true ? '审批可透传' : '审批按策略降级';
            const question = capability?.questions === 'none' ? '不能提问' : '可向用户提问';
            return `${profile.name}${profile.name === defaultProfile ? '（默认）' : ''}=${driver.label}·${MODE_LABELS[profile.mode]}（${ask}、${question}）`;
          })
          .join('；')
      : '当前没有启用的档位（「能力」页 › 子智能体 可开启）';
  return (
    '派发一个三方 CLI 子智能体（Claude Code / Codex / Grok / OpenCode / OpenHands / dsh 等）在任务工作区里完成多步编码、' +
    '文件操作、长文档 / 长代码生成、调研类重活；阻塞直到它结束，返回结论摘要 + run_id + session_id + workdir + 完整日志路径。' +
    '任务描述必须自包含：写清目标、输入（文件路径 / 数据来源）、交付物（产出哪些文件、结论什么格式）、约束（不能动什么、范围）——子智能体看不到你的对话。' +
    '并行派多个子智能体时给每个不同的 workdir（工作区内相对子目录），免得互相改同一批文件；接着上一次的会话干就传 resume_session_id 并沿用同一 workdir。' +
    '子智能体可以经 CPM-o Desktop 向用户提问、按用户权限档位请求审批，等用户的时间不计入超时。' +
    '管理：agent_status 查所有子智能体（跨会话、跨后台任务）哪些在跑、在排队、最近跑完的结果；agent_run_detail(run_id) 看某次的进度、' +
    '在等用户回答什么、结果正文；cancel_agent(run_id) 只停这一个（不影响所属任务）；要接着上次的会话追问，传 resume_session_id' +
    '（从本工具结果、agent_status 或 agent_run_detail 拿）并沿用同一 workdir。用户问「Claude Code / Codex 在跑什么、有几个任务」时调 agent_status' +
    '（CPM-o Desktop 派出的）或 scan_local_agents（用户自己在桌面应用 / 终端里开的会话，本机进程扫描），不要派新的子智能体去查。' +
    `可用档位：${list}。`
  );
}
