/**
 * 子智能体运行的查询与管理（agent-runner 的 run 视图）：大脑工具 agent_status / agent_run_detail / cancel_agent 与
 * admin-server 的 GET /agent-runner/runs 共用这一套形状（AgentRunnerGateway.listRuns / getRun / cancelRun）。
 *
 * - 运行中 / 排队中的来自 agent-runner 进程内登记（跨会话、跨后台任务）；
 * - 历史来自 executor_runs（agent_* 列，按列存在性补列）；升级前写入的旧行只有命令行与退出码，按命令行推断档位（legacy）；
 * - CPM-o Desktop 意外退出时还没结束的运行，重启后标成 interrupted（如实显示，不当成功也不当失败）。
 */
import type { AgentCliMode } from './agent-runner';

/**
 * 运行状态：queued=排队中（等并发名额）；running=运行中；succeeded / failed / cancelled / timeout=已结束；
 * interrupted=CPM-o Desktop 意外退出（被强杀 / 崩溃 / 断电）时还没结束，结果未知。
 */
export type AgentRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timeout' | 'interrupted';

/** 还没结束的状态。 */
export const AGENT_RUN_ACTIVE_STATUSES: readonly AgentRunStatus[] = ['queued', 'running'];

export function isAgentRunActive(status: AgentRunStatus): boolean {
  return status === 'queued' || status === 'running';
}

/** 子智能体在等用户：提问（ask_user / AskUserQuestion）或授权（权限审批）。 */
export interface AgentRunWaiting {
  kind: 'question' | 'approval';
  /** 问题原文 / 待批准的操作（≤200 字）。 */
  text: string;
  since: number;
  /** user-prompt 卡片 id（拿得到时给出）。 */
  promptId?: string;
}

/** 一条进度（与父任务中间消息同一句话，不带「[子 Agent x]」前缀）。 */
export interface AgentRunProgressNote {
  at: number;
  text: string;
}

/** 是谁、在第几轮委派的（run_agent 的调用上下文；legacy / sub-agent 插件 / 另一实例的运行没有）。 */
export interface AgentRunOrigin {
  /** 委派它的大脑 ReAct 轮次（任务的第 N 轮）。 */
  iteration?: number;
  /** run_agent 这次调用的 tool_call id（与父任务 tool_call / tool_result 消息的 tool.callId 相同）。 */
  toolCallId?: string;
  /** 所属任务是子任务（run_subtask）时的父任务。 */
  parentTaskId?: string;
}

/** 运行统计（进程内随事件累加，结束时随 agent_meta 落库）。 */
export interface AgentRunStats {
  /** 子智能体发起的工具调用次数（tool_start）。 */
  toolCalls: number;
  /** 其中失败的（tool_end.isError）。 */
  toolErrors: number;
  /** 进度条数（节流后进时间线的）。 */
  notes: number;
}

/** 谁、为什么停的（cancel_agent / 界面 / 所属任务被停止 / CPM-o Desktop 关停）。 */
export interface AgentRunCancelInfo {
  /** 发起方的人话说明，如「后台任务 task_x（会话 sess_y）」「所属后台任务被停止」「CPM-o Desktop 关停」。 */
  by: string;
  reason?: string;
  at: number;
}

/** 一次子智能体运行的摘要（列表行）。 */
export interface AgentRunSummary {
  runId: string;
  /** 档位名（run_agent 的 profile）。 */
  profile: string;
  /** 展示名（Claude Code / Codex / …；自定义档位回落档位名）。 */
  label: string;
  driver?: string;
  mode?: AgentCliMode;
  status: AgentRunStatus;
  /** 任务摘要（前约 80 字，空白压平）。 */
  task: string;
  /** 所属后台任务。 */
  taskId: string;
  /** 所属会话（后台任务的会话；没有会话的任务缺省）。 */
  sessionId?: string;
  /** 受理时间（排队起点）。 */
  createdAt: number;
  /** 开始运行（拿到并发名额）的时间。 */
  startedAt?: number;
  endedAt?: number;
  /** 运行中 = 已运行时长；已结束 = 用时（ms）；没开始跑的缺省。 */
  durationMs?: number;
  /** 排队中：前面还有几个（运行中的 + 排在它前面的）。 */
  queueAhead?: number;
  /** 正在等用户回答或批准。 */
  waiting?: AgentRunWaiting;
  /** 最新一条进度。 */
  lastProgress?: AgentRunProgressNote;
  /** 结果摘要（已结束；≤200 字）。 */
  resultSummary?: string;
  /** 失败 / 取消 / 中断的原因（≤300 字）。 */
  error?: string;
  /** 可续接的 CLI 会话 id（run_agent 的 resume_session_id，同档位、同 workdir）。 */
  agentSessionId?: string;
  /** 任务工作区内的相对工作目录。 */
  workdir?: string;
  /** 升级前写入的旧记录：只有命令行与退出码，档位按命令行推断，没有结果摘要。 */
  legacy?: boolean;
  /** 在另一个 CPM-o Desktop 实例里运行（登记它的宿主进程还活着）：这里停不了。 */
  otherInstance?: boolean;
  /** 委派上下文（第几轮、哪次 tool_call、父任务）；没有的运行缺省。 */
  origin?: AgentRunOrigin;
  /** 所属后台任务的请求短名（brain_tasks.request 前 40 字；任务不在台账里时缺省）。 */
  taskRequest?: string;
  /** 工具调用 / 失败 / 进度计数。 */
  stats?: AgentRunStats;
  /** 最近一个还没结束的工具调用名（ACP title，如「Edit docs/index.md」）；运行中才有。 */
  currentTool?: string;
  /** lastProgress 去掉「说：/调用 /计划：」前缀后的一句话（≤80 字；子行用）。 */
  progressText?: string;
}

/** 单次运行的详情（agent_run_detail / GET /agent-runner/runs/:id）。 */
export interface AgentRunDetail extends AgentRunSummary {
  /** 任务正文（截到上限）。 */
  taskText?: string;
  /** 子智能体权限策略（ask-all / workspace-auto / auto-all）。 */
  policy?: string;
  /** 进度时间线（旧→新，最近 N 条；重启后只剩库里的最新一条）。 */
  timeline: AgentRunProgressNote[];
  /** 结果正文（截到上限；完整内容在运行日志）。 */
  resultText?: string;
  /** 结果正文被截断过。 */
  resultTruncated?: boolean;
  /** 运行中：子智能体最近说的话（尾部 ≤400 字；结束后看 resultText）。 */
  outputTail?: string;
  /** 正在等用户的全部提问 / 授权（waiting 是其中最早的一条）。 */
  waitingAll?: AgentRunWaiting[];
  /** 完整运行日志（<workdir>/.cpm-agent/<runId>.jsonl）。 */
  logPath?: string;
  /** 工作目录绝对路径。 */
  workdirAbs?: string;
  exitCode?: number | null;
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
  /** 这次是续接哪个会话起的（resume_session_id）。 */
  resumedFrom?: string;
  /** 被谁、为什么停的。 */
  cancel?: AgentRunCancelInfo;
  /** 运行说明（降级 / 回退 / 被忽略的参数等）。 */
  notes?: string[];
  /** 旧记录的原始命令行（legacy 时给出，已脱敏）。 */
  command?: string;
}

/** 列表查询：都可选；profile / taskId / sessionId 只筛选，limit 只管「最近结束」条数（默认 10，上限 50）。 */
export interface AgentRunListQuery {
  profile?: string;
  taskId?: string;
  sessionId?: string;
  limit?: number;
}

export interface AgentRunList {
  /** 排队中 + 运行中（跨会话、跨后台任务；先运行中后排队，各按开始 / 受理时间）。 */
  active: AgentRunSummary[];
  /** 最近结束（新→旧）。 */
  recent: AgentRunSummary[];
  /** 全局并发上限（agent-runner.maxConcurrent）。 */
  maxConcurrent: number;
  generatedAt: number;
}

/**
 * 运行生命周期事件（AgentRunnerGateway.subscribe → 管理 WS `agent_run.event` 帧，data 为 AgentRunEvent）：
 * queued=受理进队；started=拿到名额开跑；progress=进度（已 ≥2s 节流 + 同一运行 1s 尾沿合并，帧里不带时间线）；
 * waiting=等待态变化（run.waiting 为准，撤销时 waiting 缺省）；finished=已结束（run 与 GET /agent-runner/runs/:id 的摘要一致）。
 */
export type AgentRunEventType = 'queued' | 'started' | 'progress' | 'waiting' | 'finished';

export interface AgentRunEvent {
  type: AgentRunEventType;
  run: AgentRunSummary;
  ts: number;
}

/** 管理 WS `/ws` 推送子智能体运行事件的帧型（`{ type: 'agent_run.event', data: AgentRunEvent }`）。 */
export const WS_MSG_AGENT_RUN_EVENT = 'agent_run.event';

/** 某个后台任务名下的运行计数（任务列表徽标用）。 */
export interface AgentRunTaskCounts {
  /** 排队中 + 运行中。 */
  active: number;
  total: number;
  /** 失败 + 超时。 */
  failed: number;
}

/** GET /agent-runner/runs/by-task：按所属任务聚合（一条 GROUP BY + 进程内登记合并；只含有运行的任务）。 */
export interface AgentRunCountsByTask {
  counts: Record<string, AgentRunTaskCounts>;
  generatedAt: number;
}

export interface AgentRunCancelOptions {
  /** 发起方（人话）：大脑工具填调用它的后台任务 / 会话，界面填「管理界面」。 */
  by: string;
  reason?: string;
}

/**
 * 取消结果：dequeued=排队中直接出队；stopping=运行中，已发停止（ACP session/cancel → 进程组 SIGINT → SIGTERM → SIGKILL）。
 * 失败：not-found=没有这个 run_id；finished=已经结束；other-instance=在另一个 CPM-o Desktop 实例里跑。
 */
export type AgentRunCancelResult =
  | { ok: true; state: 'dequeued' | 'stopping'; run: AgentRunSummary }
  | { ok: false; reason: 'not-found' | 'finished' | 'other-instance'; message: string; run?: AgentRunSummary };
