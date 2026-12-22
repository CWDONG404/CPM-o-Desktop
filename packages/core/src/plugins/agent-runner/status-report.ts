/**
 * 子智能体查询 / 管理结果 → 大脑可直接转述的文本（agent_status / agent_run_detail / cancel_agent）。
 * 第一行是一句话结论（「CPM-o Desktop 派出的子智能体——Claude Code 可用、正在跑 0 个；Codex 未启用。本机另有（非 CPM-o Desktop 派出）：…」），
 * 后面是逐条细节；本机其它进程一节由 local-scan-report 提供；长度在这里收口。
 */
import path from 'node:path';
import { truncateUtf8 } from '../../services/executor';
import type { AgentCliStatus, AgentRunCancelResult, AgentRunDetail, AgentRunList, AgentRunSummary } from '@cpmo/protocol';
import { clipMiddle, MODE_LABELS } from './report';
import { flatClip, RUN_STATUS_LABELS } from './run-views';

/** agent_status / agent_run_detail 结果上限（字节；后台内部工具结果）。 */
export const AGENT_STATUS_MAX_BYTES = 6_144;
export const AGENT_DETAIL_MAX_BYTES = 8_192;
/** 列表里最多列几个进行中的运行。 */
const ACTIVE_SHOWN = 20;

export interface ProfileStatusInput {
  status: AgentCliStatus;
  /** 本机 CLI（binPath）的 --version；ACP 适配器档位也探测一次，告诉用户本机装的是哪个版本。 */
  cliVersion?: string;
  cliFound?: boolean;
  running: number;
  queued: number;
}

export interface StatusFormatOptions {
  /** 总开关关了（agent-runner.enabled=false）时的说明。 */
  disabledNotice?: string;
  /** 调用方所在的后台任务（标「本任务」）。 */
  currentTaskId?: string;
  /** 只看了某个档位 / 只看了当前任务。 */
  profileFilter?: string;
  scope: 'all' | 'task';
  timeZone?: string;
  now?: number;
  /** 本机其它 CLI 进程（非 CPM-o Desktop 派出）的扫描摘要：headline 接在一句话后面，lines 单独成一节；扫描不可用时缺省。 */
  local?: { headline: string; lines: string[] };
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

/** 时刻：同一天只给「15:18」，否则「10-03 15:18」（按用户时区；时区不合法回落本机）。 */
export function formatClock(at: number, timeZone?: string, now = Date.now()): string {
  const make = (zone?: string): Intl.DateTimeFormat =>
    new Intl.DateTimeFormat('zh-CN', { ...(zone !== undefined ? { timeZone: zone } : {}), month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  let format: Intl.DateTimeFormat;
  try {
    format = make(timeZone);
  } catch {
    format = make();
  }
  const parts = (ts: number): Record<string, string> => Object.fromEntries(format.formatToParts(new Date(ts)).map((part) => [part.type, part.value]));
  const at$ = parts(at);
  const now$ = parts(now);
  const clock = `${at$.hour}:${at$.minute}`;
  return at$.month === now$.month && at$.day === now$.day ? clock : `${at$.month}-${at$.day} ${clock}`;
}

function adapterText(status: AgentCliStatus): string | undefined {
  const adapter = status.adapter;
  if (adapter === undefined) return undefined;
  const warmup = adapter.warmup;
  if (warmup?.state === 'running') return `适配器 ${adapter.spec} 正在预热${warmup.percent !== undefined ? ` ${warmup.percent}%` : ''}`;
  if (adapter.cached) return `适配器 ${adapter.spec} 已缓存（不用联网）`;
  const failed = warmup?.state === 'failed' ? `；上次预热失败：${flatClip(warmup.message ?? '', 80)}` : '';
  return `适配器 ${adapter.spec} 还没缓存（首次运行要联网下载约 ${adapter.downloadMb} MB，可在设置页点「预热适配器」）${failed}`;
}

/** 档位不可用的原因（可用返回 undefined）。 */
function unavailableReason(input: ProfileStatusInput): string | undefined {
  const { status } = input;
  if (status.found) return undefined;
  return status.error ?? `本机没找到 ${status.binPath}（${status.installHint}）`;
}

function profileHeadline(input: ProfileStatusInput): string {
  const { status } = input;
  if (!status.enabled) return `${status.label} 未启用`;
  const reason = unavailableReason(input);
  const counts = `正在跑 ${input.running} 个${input.queued > 0 ? `、排队 ${input.queued} 个` : ''}`;
  return reason !== undefined ? `${status.label} 不可用（${flatClip(reason, 60)}）${input.running + input.queued > 0 ? `，${counts}` : ''}` : `${status.label} 可用、${counts}`;
}

/** 「Claude Code（claude，默认）」；展示名里已带档位名的（DeepSeek Harness（dsh））不重复。 */
function nameTag(status: AgentCliStatus): string {
  const suffix = `（${status.name}）`;
  if (status.label.endsWith(suffix)) return status.isDefault ? `${status.label.slice(0, -suffix.length)}（${status.name}，默认）` : status.label;
  return `${status.label}（${status.name}${status.isDefault ? '，默认' : ''}）`;
}

function profileLine(input: ProfileStatusInput): string {
  const { status } = input;
  const bin = path.basename(status.binPath);
  const tags = [`${nameTag(status)}：${status.enabled ? '已启用' : '未启用'}`];
  if (status.enabled) {
    tags.push(`${MODE_LABELS[status.mode]}${status.adapter === undefined ? '' : '（经适配器）'}`);
    const adapter = adapterText(status);
    if (adapter !== undefined) tags.push(adapter);
    const reason = unavailableReason(input);
    if (reason !== undefined) tags.push(`不可用：${flatClip(reason, 120)}`);
  }
  if (input.cliFound === true) tags.push(`本机装了 ${bin}${input.cliVersion !== undefined ? `，版本 ${flatClip(input.cliVersion, 40)}` : ''}`);
  else if (input.cliFound === false && status.adapter === undefined) tags.push('本机没装');
  else if (input.cliFound === false) tags.push(`本机没装 ${bin}（ACP 用适配器自带的 CLI，不影响）`);
  if (status.version !== undefined && status.adapter === undefined && input.cliVersion === undefined) tags.push(`版本 ${flatClip(status.version, 40)}`);
  if (status.enabled) tags.push(`正在跑 ${input.running}、排队 ${input.queued}`);
  else tags.push('要用先在「能力」页 › 子智能体 开启');
  return `- ${tags.join('｜')}`;
}

function owner(run: AgentRunSummary, currentTaskId?: string): string {
  if (currentTaskId !== undefined && run.taskId === currentTaskId) return '本任务';
  return `后台任务 ${run.taskId}${run.sessionId !== undefined ? `（会话 ${run.sessionId}）` : ''}`;
}

export function activeRunLine(run: AgentRunSummary, options: StatusFormatOptions): string {
  const now = options.now ?? Date.now();
  const state =
    run.status === 'queued'
      ? `排队中 ${formatDuration(now - run.createdAt)}${run.queueAhead !== undefined ? `（前面还有 ${run.queueAhead} 个）` : ''}`
      : `运行中 ${formatDuration(run.durationMs ?? 0)}`;
  const parts = [`- ${run.runId}｜${run.label}｜${state}`, `任务：${run.task || '（无摘要）'}`, `所属：${owner(run, options.currentTaskId)}`];
  if (run.otherInstance === true) parts.push('在另一个 CPM-o Desktop 实例里运行（这里停不了）');
  if (run.waiting !== undefined) parts.push(`在等用户${run.waiting.kind === 'question' ? '回答' : '批准'}：${flatClip(run.waiting.text, 80)}`);
  if (run.lastProgress !== undefined) parts.push(`最新（${formatClock(run.lastProgress.at, options.timeZone, now)}）：${flatClip(run.lastProgress.text, 100)}`);
  return parts.join('｜');
}

export function recentRunLine(run: AgentRunSummary, options: StatusFormatOptions): string {
  const now = options.now ?? Date.now();
  const parts = [`- ${run.runId}｜${run.label}｜${RUN_STATUS_LABELS[run.status]}${run.legacy === true ? '（旧版记录）' : ''}`];
  if (run.durationMs !== undefined) parts.push(`用时 ${formatDuration(run.durationMs)}`);
  if (run.endedAt !== undefined) parts.push(`${formatClock(run.endedAt, options.timeZone, now)} 结束`);
  if (run.task !== '') parts.push(`任务：${run.task}`);
  if (run.status === 'succeeded' && run.resultSummary !== undefined) parts.push(`结果：${flatClip(run.resultSummary, 120)}`);
  if (run.status !== 'succeeded' && run.error !== undefined) parts.push(`原因：${flatClip(run.error, 120)}`);
  if (run.agentSessionId !== undefined) parts.push(`session_id=${run.agentSessionId}${run.workdir !== undefined ? `（workdir=${run.workdir}）` : ''}`);
  parts.push(`所属：${owner(run, options.currentTaskId)}`);
  return parts.join('｜');
}

/** agent_status 的输出。 */
export function formatAgentStatus(profiles: readonly ProfileStatusInput[], list: AgentRunList, options: StatusFormatOptions): string {
  const now = options.now ?? Date.now();
  const lines: string[] = [];
  if (options.disabledNotice !== undefined) {
    const localTail = options.local !== undefined && options.local.headline !== '' ? `${options.local.headline}。` : '';
    lines.push(`一句话：子智能体总开关已关——${options.disabledNotice}${localTail}`);
  }
  else {
    const shown = profiles.filter((item) => item.status.enabled || item.running + item.queued > 0 || options.profileFilter !== undefined);
    const disabled = profiles.filter((item) => !item.status.enabled && item.running + item.queued === 0 && options.profileFilter === undefined);
    const installedOff = disabled.filter((item) => item.cliFound === true).map((item) => item.status.label);
    const head = shown.map(profileHeadline);
    if (installedOff.length > 0) head.push(`${installedOff.join('、')} 未启用（本机已安装）`);
    if (head.length === 0) head.push('没有启用的子智能体档位（「能力」页 › 子智能体 可开启）');
    const localTail = options.local !== undefined && options.local.headline !== '' ? `${options.local.headline}。` : '';
    lines.push(`一句话：CPM-o Desktop 派出的子智能体——${head.join('；')}。${localTail}`);
  }
  const scope = [options.scope === 'task' ? '只看本任务' : '跨会话、跨后台任务', ...(options.profileFilter !== undefined ? [`只看 ${options.profileFilter}`] : [])].join('，');
  lines.push(`档位（并发上限 ${list.maxConcurrent}，现在 ${formatClock(now, options.timeZone, now)}）：`);
  for (const item of profiles) lines.push(profileLine(item));
  const active = list.active.slice(0, ACTIVE_SHOWN);
  lines.push(`运行中 / 排队中（${scope}）：${list.active.length === 0 ? '无' : `共 ${list.active.length} 个`}`);
  for (const run of active) lines.push(activeRunLine(run, options));
  if (list.active.length > active.length) lines.push(`- ……另有 ${list.active.length - active.length} 个没列出`);
  lines.push(`最近结束（${list.recent.length === 0 ? '无' : `${list.recent.length} 条，新→旧`}）：`);
  for (const run of list.recent) lines.push(recentRunLine(run, options));
  if (options.local !== undefined) lines.push(...options.local.lines);
  lines.push('（看某次的进度、在等用户回答什么、结果正文：agent_run_detail(run_id)；只停其中一个：cancel_agent(run_id)；接着某次的会话追问：run_agent 传 resume_session_id 并沿用同一 workdir。）');
  return truncateUtf8(lines.join('\n'), AGENT_STATUS_MAX_BYTES);
}

/** agent_run_detail 的输出。 */
export function formatRunDetail(run: AgentRunDetail, options: { timeZone?: string; now?: number; currentTaskId?: string } = {}): string {
  const now = options.now ?? Date.now();
  const clock = (at: number): string => formatClock(at, options.timeZone, now);
  const state =
    run.status === 'running'
      ? `运行中，已运行 ${formatDuration(run.durationMs ?? 0)}`
      : run.status === 'queued'
        ? `排队中 ${formatDuration(now - run.createdAt)}${run.queueAhead !== undefined ? `（前面还有 ${run.queueAhead} 个）` : ''}`
        : `${RUN_STATUS_LABELS[run.status]}${run.durationMs !== undefined ? `，用时 ${formatDuration(run.durationMs)}` : ''}${run.endedAt !== undefined ? `，${clock(run.endedAt)} 结束` : ''}`;
  const tags = [`${run.label}（${run.profile}）`, ...(run.mode !== undefined ? [MODE_LABELS[run.mode]] : []), ...(run.policy !== undefined ? [`策略 ${run.policy}`] : [])];
  const lines = [`[${run.runId}] ${tags.join('｜')}｜${state}${run.legacy === true ? '（旧版记录：只有命令行与退出码）' : ''}`];
  lines.push(`所属：${owner(run, options.currentTaskId)}；受理 ${clock(run.createdAt)}${run.startedAt !== undefined ? `，开始 ${clock(run.startedAt)}` : ''}`);
  if (run.otherInstance === true) lines.push('在另一个 CPM-o Desktop 实例里运行：这里只能看，停不了。');
  if (run.taskText !== undefined) lines.push(`任务：${flatClip(run.taskText, 600)}`);
  for (const wait of run.waitingAll ?? (run.waiting !== undefined ? [run.waiting] : [])) {
    lines.push(`在等用户${wait.kind === 'question' ? '回答' : '批准'}（${clock(wait.since)} 起）：${wait.text}${wait.promptId !== undefined ? `（卡片 ${wait.promptId}）` : ''}`);
  }
  if (run.cancel !== undefined) lines.push(`停止：${run.cancel.by}${run.cancel.reason !== undefined ? `，原因：${run.cancel.reason}` : ''}（${clock(run.cancel.at)}）`);
  if (run.error !== undefined && run.status !== 'succeeded') lines.push(`原因：${flatClip(run.error, 400)}`);
  if (run.timeline.length > 0) {
    lines.push(`进度（${run.timeline.length} 条，旧→新）：`);
    for (const note of run.timeline) lines.push(`- ${clock(note.at)} ${flatClip(note.text, 200)}`);
  }
  if (run.outputTail !== undefined) lines.push(`目前的输出（尾部）：${flatClip(run.outputTail, 400)}`);
  if (run.agentSessionId !== undefined) lines.push(`session_id：${run.agentSessionId}（续接：run_agent 传 resume_session_id，并沿用 workdir=${run.workdir ?? '.'}）`);
  if (run.resumedFrom !== undefined) lines.push(`这次续接自 session_id：${run.resumedFrom}`);
  if (run.workdir !== undefined) lines.push(`workdir：${run.workdir}${run.workdirAbs !== undefined ? `（${run.workdirAbs}）` : ''}`);
  if (run.logPath !== undefined) lines.push(`完整日志：${run.logPath}`);
  if (run.command !== undefined) lines.push(`命令行：${flatClip(run.command, 300)}`);
  if (run.exitCode !== undefined && run.exitCode !== null) lines.push(`退出码：${run.exitCode}`);
  if (run.usage !== undefined) {
    const usage = [run.usage.inputTokens !== undefined ? `入 ${run.usage.inputTokens}` : '', run.usage.outputTokens !== undefined ? `出 ${run.usage.outputTokens}` : '', run.usage.costUsd !== undefined ? `$${run.usage.costUsd.toFixed(4)}` : ''].filter(Boolean);
    if (usage.length > 0) lines.push(`用量：tokens ${usage.join(' / ')}`);
  }
  if (run.notes !== undefined) lines.push(`说明：${flatClip(run.notes.join(' '), 400)}`);
  const header = lines.join('\n');
  const body = (run.resultText ?? '').trim();
  if (body === '') return truncateUtf8(`${header}${run.status === 'succeeded' ? '\n（没有文本产出）' : ''}`, AGENT_DETAIL_MAX_BYTES);
  const separator = `\n—— 结果${run.resultTruncated === true ? '（入库时已截断，完整内容看日志）' : ''} ——\n`;
  const budget = AGENT_DETAIL_MAX_BYTES - Buffer.byteLength(header + separator, 'utf8');
  if (budget < 256) return truncateUtf8(`${header}${separator}${body}`, AGENT_DETAIL_MAX_BYTES);
  return `${header}${separator}${clipMiddle(body, budget)}`;
}

/** cancel_agent 的输出。 */
export function formatCancelResult(result: AgentRunCancelResult): string {
  if (!result.ok) return `[未停止] ${result.message}`;
  const run = result.run;
  const who = `${run.label} 的 ${run.runId}${run.task !== '' ? `（${flatClip(run.task, 40)}）` : ''}`;
  return result.state === 'dequeued'
    ? `已把 ${who} 移出队列，它还没开始运行。所属后台任务 ${run.taskId} 照常继续，它的 run_agent 会收到「被单独停止」。`
    : `已停止 ${who}：正在收尾（ACP 先发 session/cancel，再按进程组 SIGINT → SIGTERM → SIGKILL），挂起的提问卡 / 授权卡已撤回。` +
        `所属后台任务 ${run.taskId} 照常继续，它的 run_agent 会收到「被单独停止」。`;
}
