/**
 * 子智能体运行的视图（AgentRunSummary / AgentRunDetail）：进程内登记（排队中 / 运行中）与库里的行（已结束 / 旧行 /
 * 另一实例在跑的）都折成同一形状，大脑工具与 admin-server 共用。文本都在这里截好长度（摘要 80 字、结果摘要 200 字…）。
 */
import type {
  AgentCliMode,
  AgentRunCancelInfo,
  AgentRunDetail,
  AgentRunProgressNote,
  AgentRunStats,
  AgentRunStatus,
  AgentRunSummary,
  AgentRunWaiting,
} from '@cpmo/protocol';
import type { AgentDriverId, AgentMode } from './drivers';
import type { StoredAgentRun } from './run-store';
import type { AgentPermissionPolicy, AgentRunIdentity } from './types';

/** 列表里的任务摘要长度（字）。 */
export const RUN_TASK_SUMMARY_CHARS = 80;
/** 结果摘要长度（字）。 */
export const RUN_RESULT_SUMMARY_CHARS = 200;
/** 入库 / 详情里的任务正文上限（字）。 */
export const RUN_TASK_TEXT_MAX_CHARS = 4_000;
/** 入库的结果正文上限（字节，与 run_agent 回给大脑的上限同值）。 */
export const RUN_RESULT_STORE_MAX_BYTES = 8_192;
/** 进程内保留的进度条数（详情时间线取最近的）。 */
export const RUN_TIMELINE_KEEP = 60;
/** 详情里给出的进度条数。 */
export const RUN_TIMELINE_DETAIL = 20;
/** 错误原因长度（字）。 */
const ERROR_CHARS = 300;
/** 子行用的一句话进度长度（字）。 */
export const RUN_PROGRESS_TEXT_CHARS = 80;
/** 所属任务请求短名长度（字）。 */
export const RUN_TASK_REQUEST_CHARS = 40;
/** 进度句里 CPM-o Desktop 自己加的前缀（子行只要正文）。 */
const PROGRESS_PREFIXES = ['说：', '调用 ', '计划：'];

/** 进程内一次运行的可见状态（index.ts 的 ActiveRun 在此之上加运行控制面）。 */
export interface LiveRunState {
  identity: AgentRunIdentity;
  state: 'queued' | 'running';
  label: string;
  driver: AgentDriverId;
  mode: AgentMode;
  policy: AgentPermissionPolicy;
  createdAt: number;
  startedAt?: number;
  /** 任务正文（已脱敏、截到上限；不含 run_agent 自动补的运行时上下文）。 */
  task: string;
  /** 工作目录：相对任务工作区 / 绝对路径。 */
  workdir: string;
  cwd: string;
  logPath: string;
  resumedFrom?: string;
  /** 进度（旧→新，最多 RUN_TIMELINE_KEEP 条）。 */
  timeline: AgentRunProgressNote[];
  /** 正在等用户的提问 / 授权（键 = 登记序号）。 */
  waiting: Map<number, AgentRunWaiting>;
  /** 子智能体最近说的话（尾部）。 */
  textTail: string;
  cancel?: AgentRunCancelInfo;
  /** 工具调用 / 失败 / 进度计数（随事件累加）。 */
  stats: AgentRunStats;
  /** 最近一个还没收到 tool_end 的工具调用名。 */
  currentTool?: string;
}

/** 压平空白、按字截断（超长时末尾补省略号）。 */
export function flatClip(text: string, max: number): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
}

/** 结果摘要：取结论正文的开头（Markdown 标记去掉一层，免得摘要里全是 # 与 *）。 */
export function resultSummaryOf(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const plain = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`>]+/g, '')
    .trim();
  return plain === '' ? undefined : flatClip(plain, RUN_RESULT_SUMMARY_CHARS);
}

/** 进度句 → 子行用的一句话：去掉「说：/调用 /计划：」前缀，压平空白，≤80 字。 */
export function progressTextOf(note: AgentRunProgressNote | undefined): string | undefined {
  if (note === undefined) return undefined;
  let text = note.text.trim();
  for (const prefix of PROGRESS_PREFIXES) {
    if (text.startsWith(prefix)) {
      text = text.slice(prefix.length);
      break;
    }
  }
  const clipped = flatClip(text, RUN_PROGRESS_TEXT_CHARS);
  return clipped === '' ? undefined : clipped;
}

/** 任务请求原文 → 短名（≤40 字）。 */
export function taskRequestOf(request: string | undefined): string | undefined {
  if (request === undefined) return undefined;
  const clipped = flatClip(request, RUN_TASK_REQUEST_CHARS);
  return clipped === '' ? undefined : clipped;
}

function oldestWaiting(waiting: Map<number, AgentRunWaiting>): AgentRunWaiting | undefined {
  let oldest: AgentRunWaiting | undefined;
  for (const item of waiting.values()) if (oldest === undefined || item.since < oldest.since) oldest = item;
  return oldest;
}

function assignDefined<T extends object>(target: T, extra: Record<string, unknown>): T {
  for (const [key, value] of Object.entries(extra)) if (value !== undefined) (target as Record<string, unknown>)[key] = value;
  return target;
}

/**
 * 进程内登记 → 摘要。queueAhead：排队中的前面还有几个（调用方从并发闸取）；taskRequest：所属任务的请求原文
 * （调用方从 brain.observe 取，这里截短名）。
 */
export function liveSummary(run: LiveRunState, now: number, queueAhead?: number, taskRequest?: string): AgentRunSummary {
  const lastProgress = run.timeline[run.timeline.length - 1];
  const summary: AgentRunSummary = {
    runId: run.identity.runId,
    profile: run.identity.profile,
    label: run.label,
    driver: run.driver,
    mode: run.mode as AgentCliMode,
    status: run.state,
    task: flatClip(run.task, RUN_TASK_SUMMARY_CHARS),
    taskId: run.identity.taskId,
    createdAt: run.createdAt,
    workdir: run.workdir,
    stats: { ...run.stats },
  };
  return assignDefined(summary, {
    sessionId: run.identity.sessionId,
    startedAt: run.startedAt,
    durationMs: run.startedAt !== undefined ? Math.max(0, now - run.startedAt) : undefined,
    queueAhead: run.state === 'queued' ? queueAhead : undefined,
    waiting: oldestWaiting(run.waiting),
    lastProgress,
    progressText: progressTextOf(lastProgress),
    origin: run.identity.origin,
    taskRequest: taskRequestOf(taskRequest),
    currentTool: run.state === 'running' ? run.currentTool : undefined,
  });
}

export function liveDetail(run: LiveRunState, now: number, queueAhead?: number, taskRequest?: string): AgentRunDetail {
  const waitingAll = [...run.waiting.values()].sort((a, b) => a.since - b.since);
  const tail = run.textTail.trim();
  return assignDefined<AgentRunDetail>(
    { ...liveSummary(run, now, queueAhead, taskRequest), timeline: run.timeline.slice(-RUN_TIMELINE_DETAIL), taskText: run.task, policy: run.policy, logPath: run.logPath, workdirAbs: run.cwd },
    {
      outputTail: tail !== '' ? tail : undefined,
      waitingAll: waitingAll.length > 0 ? waitingAll : undefined,
      resumedFrom: run.resumedFrom,
      cancel: run.cancel,
    },
  );
}

/** 库里的行 → 摘要（labelOf：档位名 → 展示名；档位已删时回落档位名）。 */
export function storedSummary(run: StoredAgentRun, now: number, labelOf: (profile: string) => string, otherInstance = false): AgentRunSummary {
  const active = run.status === 'queued' || run.status === 'running';
  const duration =
    run.startedAt !== undefined
      ? Math.max(0, (active ? now : (run.endedAt ?? run.startedAt)) - run.startedAt)
      : run.legacy === true
        ? run.execDurationMs
        : undefined;
  const summary: AgentRunSummary = {
    runId: run.runId,
    profile: run.profile,
    label: run.meta.label ?? labelOf(run.profile),
    status: run.status,
    task: flatClip(run.task, RUN_TASK_SUMMARY_CHARS),
    taskId: run.taskId,
    createdAt: run.createdAt,
  };
  return assignDefined(summary, {
    driver: run.meta.driver,
    mode: run.meta.mode as AgentCliMode | undefined,
    sessionId: run.sessionId,
    startedAt: run.startedAt,
    endedAt: active ? undefined : run.endedAt,
    durationMs: duration,
    lastProgress: run.lastProgress,
    progressText: progressTextOf(run.lastProgress),
    resultSummary: resultSummaryOf(run.result),
    error: run.error !== undefined ? flatClip(run.error, ERROR_CHARS) : undefined,
    agentSessionId: run.agentSessionId,
    workdir: run.workdir,
    legacy: run.legacy === true ? true : undefined,
    otherInstance: otherInstance ? true : undefined,
    origin: run.meta.origin,
    stats: run.meta.stats,
    taskRequest: taskRequestOf(run.taskRequest),
  });
}

export function storedDetail(run: StoredAgentRun, now: number, labelOf: (profile: string) => string, otherInstance = false): AgentRunDetail {
  return assignDefined<AgentRunDetail>(
    { ...storedSummary(run, now, labelOf, otherInstance), timeline: run.meta.timeline ?? (run.lastProgress !== undefined ? [run.lastProgress] : []) },
    {
      taskText: run.task !== '' ? run.task : undefined,
      policy: run.meta.policy,
      resultText: run.result,
      resultTruncated: run.meta.resultTruncated === true ? true : undefined,
      error: run.error,
      logPath: run.meta.logPath,
      workdirAbs: run.meta.workdirAbs,
      exitCode: run.legacy === true || run.status !== 'queued' ? run.exitCode : undefined,
      usage: run.meta.usage,
      resumedFrom: run.meta.resumedFrom,
      cancel: run.meta.cancel,
      notes: run.meta.notes !== undefined && run.meta.notes.length > 0 ? run.meta.notes : undefined,
      command: run.legacy === true ? run.cmd : undefined,
    },
  );
}

/** 运行结果 → 结束状态。 */
export function finalStatus(outcome: { ok: boolean; killed?: 'timeout' | 'cancelled' }, aborted: boolean): AgentRunStatus {
  if (outcome.ok) return 'succeeded';
  if (outcome.killed === 'timeout') return 'timeout';
  if (outcome.killed === 'cancelled' || aborted) return 'cancelled';
  return 'failed';
}

/** 状态的中文说法（列表 / 大脑工具输出用）。 */
export const RUN_STATUS_LABELS: Readonly<Record<AgentRunStatus, string>> = {
  queued: '排队中',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
  cancelled: '已取消',
  timeout: '超时',
  interrupted: '意外中断',
};
