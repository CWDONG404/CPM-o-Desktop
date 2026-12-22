/**
 * 子智能体运行（AgentRunSummary）的纯文案 / 口径函数（任务卡子行、任务详情区块、任务列表徽标共用；无 React，可单测）：
 * 显示名、七态 → ToolCallBadge 八态、用时、一行状态与一句详情、把带 tool.runId 的 subagent 步骤从任务卡时间线里折掉、按任务计数。
 */
import type { AgentRunStatus, AgentRunSummary, BrainTaskMessage } from '@cpmo/protocol';
import type { ToolCallStatus } from '../ToolCallBadge';
import type { Messages } from '../../i18n/messages';
import { isAgentRunLive } from '../../store/agentRuns';

export { isAgentRunLive };

export type AgentRunWords = Messages['chat']['agentRuns'];

/**
 * 档位名 → 展示名的兜底（摘要里 label 一直都有，这里只防空串；真源在 packages/protocol/src/agent-aliases.ts，
 * admin-web 对 @cpmo/protocol 只做类型依赖，故不在运行时引它）。
 */
const PROFILE_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  openhands: 'OpenHands',
  grok: 'Grok',
  dsh: 'DeepSeek Harness（dsh）',
};

/** 显示名：摘要 label > 内置档位表 > 档位名。 */
export function agentRunDisplayName(run: Pick<AgentRunSummary, 'label' | 'profile'>): string {
  const label = run.label?.trim();
  if (label !== undefined && label !== '') return label;
  return PROFILE_LABELS[run.profile] ?? run.profile;
}

/** 七态 → 共享徽章八态（timeout 归失败色；interrupted 归「被打断」中性灰；cancelled 归「已停止」）。 */
export function agentRunBadgeStatus(status: AgentRunStatus): ToolCallStatus {
  switch (status) {
    case 'queued':
      return 'detected';
    case 'running':
      return 'running';
    case 'succeeded':
      return 'success';
    case 'failed':
    case 'timeout':
      return 'failed';
    case 'cancelled':
      return 'stopped';
    case 'interrupted':
      return 'aborted';
  }
}

/** 用时：运行中按 now 现算（摘要里的 durationMs 是服务端生成那一刻的）；已结束用摘要；没开始跑的缺省。 */
export function agentRunDurationMs(run: Pick<AgentRunSummary, 'status' | 'startedAt' | 'durationMs' | 'endedAt'>, now: number): number | undefined {
  if (run.status === 'running' && run.startedAt !== undefined) return Math.max(0, now - run.startedAt);
  if (run.status === 'queued') return undefined;
  return run.durationMs;
}

/** 一行状态：「运行中 2 分钟」「排队中」「已完成 48 秒」（用时文案由调用方按语言格式化好传入）。 */
export function agentRunStateText(run: Pick<AgentRunSummary, 'status'>, words: AgentRunWords, duration: string | undefined): string {
  const label = words.status[run.status];
  return duration !== undefined && duration !== '' ? `${label} ${duration}` : label;
}

/**
 * 一句详情：排队 → 前面几个；等待 → 等你回答 / 批准；运行中 → 正在哪个工具，否则最新进度；
 * 已结束 → 结果摘要 / 失败原因 / 最后一条进度。没有可说的 undefined。
 */
export function agentRunDetailText(run: AgentRunSummary, words: AgentRunWords): string | undefined {
  if (run.status === 'queued') return run.queueAhead !== undefined ? words.queueAhead(run.queueAhead) : undefined;
  if (run.waiting !== undefined) return run.waiting.kind === 'question' ? words.waiting.question(run.waiting.text) : words.waiting.approval(run.waiting.text);
  if (run.status === 'running') {
    if (run.currentTool !== undefined && run.currentTool !== '') return words.current(run.currentTool);
    return run.progressText ?? run.lastProgress?.text;
  }
  return run.resultSummary ?? run.error ?? run.progressText ?? run.lastProgress?.text;
}

/** 工具调用计数文案（0 次不说；有失败的附上）。 */
export function agentRunToolsText(run: Pick<AgentRunSummary, 'stats'>, words: AgentRunWords): string | undefined {
  const stats = run.stats;
  if (stats === undefined || stats.toolCalls <= 0) return undefined;
  return stats.toolErrors > 0 ? `${words.toolCalls(stats.toolCalls)}（${words.toolErrors(stats.toolErrors)}）` : words.toolCalls(stats.toolCalls);
}

/** 委派说明：任务卡里任务就是本卡，只说「第 N 轮委派」；没有 origin（旧行 / sub-agent 插件 / 另一实例）不说。 */
export function agentRunDelegationText(run: Pick<AgentRunSummary, 'origin'>, words: AgentRunWords): string | undefined {
  const iteration = run.origin?.iteration;
  return iteration !== undefined && iteration > 0 ? words.delegatedRound(iteration) : undefined;
}

/**
 * 任务卡步骤时间线：带 tool.runId 的 subagent 消息已折进对应子行，不再单独成行；
 * 没有 runId 的（旧消息 / 另一来源）照旧显示，免得丢信息。
 */
export function foldAgentRunSteps<T extends Pick<BrainTaskMessage, 'kind' | 'tool'>>(steps: readonly T[]): T[] {
  return steps.filter((step) => !(step.kind === 'subagent' && typeof step.tool?.runId === 'string' && step.tool.runId !== ''));
}

export interface AgentRunCounts {
  total: number;
  active: number;
  /** 已结束（含失败 / 停止 / 中断）。 */
  done: number;
  failed: number;
}

export function agentRunCounts(runs: ReadonlyArray<Pick<AgentRunSummary, 'status'>>): AgentRunCounts {
  const counts: AgentRunCounts = { total: runs.length, active: 0, done: 0, failed: 0 };
  for (const run of runs) {
    if (isAgentRunLive(run.status)) counts.active += 1;
    else counts.done += 1;
    if (run.status === 'failed' || run.status === 'timeout') counts.failed += 1;
  }
  return counts;
}

/** 列表接口返回的 active + recent 合并成按 createdAt 升序的一组（任务详情区块用）。 */
export function sortAgentRuns(runs: readonly AgentRunSummary[]): AgentRunSummary[] {
  const seen = new Set<string>();
  return runs
    .filter((run) => (seen.has(run.runId) ? false : (seen.add(run.runId), true)))
    .sort((a, b) => a.createdAt - b.createdAt || a.runId.localeCompare(b.runId));
}
