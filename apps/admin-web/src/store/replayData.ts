/**
 * 回放页纯函数层：transcript / task-events 接口（老会话回落 wire 台账）→ 活动流输入、任务分组、
 * 会话收尾状态。无 IO、无 store 依赖——取数在 hooks/useSessionReplay，渲染在 pages/SessionReplayPage。
 *
 * - 对话：transcript 一回合一行；role=think → 思考折叠块，role=system → 系统提示行；
 *   用户行带来源（typed=打字 / asr=语音转写）；超长单段被服务端分行（meta.truncated）时拼回一条；
 * - 任务：任务台账 ∪ 事件流里出现的 taskId ∪ wire delegation.update 里的委派——三者合并成一组
 *   ReplayTask（按发起时刻升序），事件按 seq 去重升序；wire 已清理时按台账合成芯片 / 返回标记，
 *   终态没上过 wire 的（会话结束后才落终态）按台账补返回标记；
 *   子任务（编排线 run_subtask 派出，台账带 parentTaskId；它的过程事件沿用父任务的会话号）折叠到父任务的
 *   subtasks 下，不作为顶层任务出现（不出芯片、不进任务清单）；父任务不在本会话里时照常成行、标「子任务」；
 * - 任务过程回落 wire 台账按任务分别判断（不按会话一刀切）：接口给的过程不完整的任务（taskEventsIncomplete）
 *   才拿台账 delegation.message 补（tasksNeedingLedger 决定拉不拉台账），与接口事件按任务合并
 *   （mergeLedgerTaskEvents：去重看 seq + 类别 + 时刻 + 正文，不只看 seq）；
 * - 「未口播」：会话结束后才落终态 / 被重启中断的任务，返回标记换文案（settledAfterEndOf）；
 * - 收尾：只有本窗口正连着的会话才算「进行中」；库里还标 active 但最近没有活动的是没收口的
 *   僵尸会话（显示「已中断」，时长按最后一次活动算，不再算到当前时刻）。
 * 单测：apps/admin-web/test/replay-data.test.ts
 */
import type { BrainTaskMessage, CancelReason, ContentBlockLike, ContentBlockMessage, DelegationCardMessage, DelegationUpdateMessage, DelegationUpdateStatus, SessionTaskEventItem, SessionTranscriptItem } from '@cpmo/protocol';
import type { TaskStatus, TaskSummary } from '../types/api';
import { toDelegationStatus } from './taskStop';

export interface ReplaySpeech {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  ts: number;
  closed: true;
  source?: 'typed' | 'asr';
  /** 助手这段口播被打断（转写落库 meta.interrupted；活动流气泡出「已打断」）。 */
  interrupted?: true;
}
export interface ReplayLine {
  id: string;
  ts: number;
  text: string;
}
export interface ReplayConversation {
  transcript: ReplaySpeech[];
  thinks: ReplayLine[];
  notices: ReplayLine[];
}

const truncated = (item: SessionTranscriptItem): boolean => item.meta !== undefined && item.meta.truncated === true;

/** transcript 接口行 → 活动流三路输入（话语 / 思考 / 系统提示）。 */
export function conversationFromTranscript(items: readonly SessionTranscriptItem[]): ReplayConversation {
  const result: ReplayConversation = { transcript: [], thinks: [], notices: [] };
  let prev: SessionTranscriptItem | undefined;
  /** 上一行落到的条目（续行往它身上拼）。 */
  let prevEntry: { text: string } | undefined;
  for (const item of [...items].sort((a, b) => a.id - b.id)) {
    if (typeof item.text !== 'string' || item.text === '') continue;
    // 服务端把超长单段分了行：同角色同来源同回合的续行拼回前一条
    const continued = prev !== undefined && truncated(prev) && prev.role === item.role && prev.source === item.source && prev.turnId === item.turnId;
    prev = item;
    if (continued && prevEntry !== undefined) {
      prevEntry.text += item.text;
      continue;
    }
    const id = `tr-${item.id}`;
    if (item.role === 'think' || item.role === 'system') {
      const line: ReplayLine = { id, ts: item.ts, text: item.text };
      (item.role === 'think' ? result.thinks : result.notices).push(line);
      prevEntry = line;
      continue;
    }
    const speech: ReplaySpeech = { id, role: item.role, text: item.text, ts: item.ts, closed: true };
    if (item.role === 'user' && (item.source === 'typed' || item.source === 'asr')) speech.source = item.source;
    // 转写聚合在打断（session.state.interrupted：用户打断 / 模型让位）时收束的助手段带 meta.interrupted
    if (item.role === 'assistant' && item.meta?.interrupted === true) speech.interrupted = true;
    result.transcript.push(speech);
    prevEntry = speech;
  }
  return result;
}

/** 对话里有没有可看的东西（空=老会话，回落 wire 重建）。 */
export function hasConversation(conversation: ReplayConversation): boolean {
  return conversation.transcript.length + conversation.thinks.length + conversation.notices.length > 0;
}

/** task-events 接口行 → taskId → 消息（seq 去重升序；与 wire 回灌 rebuildDelegationMessages 同形状）。 */
export function groupTaskEvents(items: readonly SessionTaskEventItem[]): Record<string, BrainTaskMessage[]> {
  const byTask = new Map<string, Map<number, BrainTaskMessage>>();
  for (const item of items) {
    if (typeof item.taskId !== 'string' || item.taskId === '') continue;
    const bucket = byTask.get(item.taskId) ?? new Map<number, BrainTaskMessage>();
    bucket.set(item.seq, item);
    byTask.set(item.taskId, bucket);
  }
  const result: Record<string, BrainTaskMessage[]> = {};
  for (const [taskId, bucket] of byTask) result[taskId] = [...bucket.values()].sort((a, b) => a.seq - b.seq);
  return result;
}

/** 进度快照的终态阶段（任务收口时那一条进度）。 */
const TERMINAL_PHASES: readonly string[] = ['done', 'failed', 'cancelled'];

/**
 * 接口（brain_task_events）给的这个任务的过程不完整、要拿 wire 台账补（按任务判断）：
 * - 没有事件：升级前的老任务（库里从没落过过程）；
 * - 最早一条 seq > 1：开头不在库里（单任务超上限时保留期清理删最旧的 / 个别行没落上库）；
 * - 最早一条就是终态进度（progress.phase = done / failed / cancelled）：库里只有收口那一条——典型是升级前的
 *   老任务在升级后重启时被收口为「重启中断」、brain 给它补的那条 failed 进度（库里没有它的事件，所以 seq=1，
 *   和台账里的 seq 1 撞号）。
 * 正常落库的任务最早一条是 seq=1 的过程事件（心跳进度 / 工具调用 / 思考……），不会命中。
 */
export function taskEventsIncomplete(events: readonly BrainTaskMessage[] | undefined): boolean {
  let first: BrainTaskMessage | undefined;
  for (const event of events ?? []) if (first === undefined || event.seq < first.seq) first = event;
  if (first === undefined) return true;
  if (first.seq > 1) return true;
  return first.kind === 'progress' && first.progress !== undefined && TERMINAL_PHASES.includes(first.progress.phase);
}

/**
 * 要拿 wire 台账补过程的任务（id 升序；为空 → 不拉 delegation.message，全量很贵）：wire 里有它的委派记录
 * （delegation.update——桥在转发中间消息之前必先发一条 running，没有委派记录的任务台账里也不会有中间消息；
 * 子任务的过程从不上 wire），且接口给的过程不完整（taskEventsIncomplete）。
 */
export function tasksNeedingLedger(apiEvents: Readonly<Record<string, readonly BrainTaskMessage[]>>, delegationEvents: readonly DelegationUpdateMessage[]): string[] {
  return [...new Set(delegationEvents.map((event) => event.delegationId))].filter((id) => taskEventsIncomplete(apiEvents[id])).sort();
}

/**
 * 同一条中间消息的两份（接口一份、台账一份）：seq / 类别 / 时刻都一致，正文一方是另一方的前缀（台账帧截到
 * 2000 字、库内留 ≤8KB，都是同一原文的截断）。只比 seq 不够：重启补的那条和台账里的老消息 seq 撞号。
 */
function sameTaskMessage(a: BrainTaskMessage, b: BrainTaskMessage): boolean {
  return a.seq === b.seq && a.kind === b.kind && a.ts === b.ts && (a.content.startsWith(b.content) || b.content.startsWith(a.content));
}

/**
 * 接口事件 + wire 台账重建的中间消息，按任务合并：
 * - 接口给的过程完整的任务：原样用接口（库内正文更全），台账不掺进来；
 * - 接口没有事件：用台账的；
 * - 接口有、但不完整：台账里接口没有的那些 + 接口事件，按时刻升序（同刻台账的在前——收口那条排最后）；
 *   同一条（sameTaskMessage）只留接口那份，seq 撞号的两条不同消息都留。
 * fromLedger：最终过程里用上了台账数据的任务（id 升序；右栏「过程来自台账」提示据此出）。
 */
export function mergeLedgerTaskEvents(
  apiEvents: Readonly<Record<string, BrainTaskMessage[]>>,
  ledgerEvents: Readonly<Record<string, readonly BrainTaskMessage[]>>,
): { eventsByTask: Record<string, BrainTaskMessage[]>; fromLedger: string[] } {
  const eventsByTask: Record<string, BrainTaskMessage[]> = { ...apiEvents };
  const fromLedger: string[] = [];
  for (const [taskId, ledger] of Object.entries(ledgerEvents)) {
    const own = apiEvents[taskId] ?? [];
    if (!taskEventsIncomplete(own)) continue;
    const ownBySeq = new Map<number, BrainTaskMessage[]>();
    for (const event of own) ownBySeq.set(event.seq, [...(ownBySeq.get(event.seq) ?? []), event]);
    const extra = ledger.filter((message) => !(ownBySeq.get(message.seq) ?? []).some((event) => sameTaskMessage(event, message)));
    if (extra.length === 0) continue;
    // sort 稳定：同刻按入列先后（台账的在前，两边各自 seq 升序）
    eventsByTask[taskId] = own.length === 0 ? [...extra] : [...extra, ...own].sort((a, b) => a.ts - b.ts);
    fromLedger.push(taskId);
  }
  return { eventsByTask, fromLedger: fromLedger.sort() };
}

/** 归属某任务的展示产物（前台 show_card 转发的卡片 / 大段内容块，按 delegationId 归入任务过程）。 */
export type ReplayTaskArtifact = { kind: 'card'; key: string; ts: number; card: unknown } | { kind: 'contentBlock'; key: string; ts: number; block: ContentBlockLike };

export interface ReplayTask {
  id: string;
  /** 请求原文 / 委派摘要 / 任务号（依次兜底）。 */
  title: string;
  /** 任务台账状态（pending / running / … / destroyed）；只在 wire 里见过的按委派状态折算。 */
  status: string;
  active: boolean;
  createdAt: number;
  endedAt?: number;
  result?: string;
  error?: string;
  /** 停止原因（打断线 cancel_reason：用户停止 / 口头取消 / 会话结束 / 前台放弃 / 超时 / 重启中断）。 */
  cancelReason?: CancelReason;
  /** 前台已不再等待此结果（全部委派调用被模型放弃）。 */
  frontDetached?: boolean;
  rounds?: number;
  events: BrainTaskMessage[];
  /** 归属本任务的卡片 / 内容块（时间升序；与事件按时刻穿插渲染）。 */
  artifacts: ReplayTaskArtifact[];
  /** 子任务所属的父任务（台账 parentTaskId；顶层任务缺省）。 */
  parentTaskId?: string;
  /** 本任务派出的子任务（发起时刻升序；折叠在父任务下展示）。 */
  subtasks?: ReplayTask[];
}

/** 未落终态的台账状态（cancelling=已决定停止、在等后台退出，同样算进行中）。 */
const ACTIVE_TASK: readonly string[] = ['pending', 'running', 'waiting_tool', 'paused', 'cancelling'];
const TERMINAL_UPDATE: readonly string[] = ['done', 'failed', 'cancelled'];

/** 委派状态 → 任务台账状态（只在 wire 里见过的任务用）。 */
function taskStatusOf(status: DelegationUpdateStatus): string {
  return status === 'queued' ? 'pending' : status;
}

/**
 * 任务台账状态 → 委派状态（芯片 / 返回标记口径）：以打断线 store/taskStop.ts 的 toDelegationStatus 为准
 * （cancelling 是正在停止、destroyed 记已停止）；未知字符串按失败。
 */
export function delegationStatusOf(status: string): DelegationUpdateStatus {
  return (toDelegationStatus(status as TaskStatus) as DelegationUpdateStatus | undefined) ?? 'failed';
}

/**
 * 本会话的任务台账：内存任务列表（GET /tasks，5 秒刷新，最新鲜）优先；库翻页（GET /tasks?sessionId=）补上已移出内存台账的
 * 老任务（终态淘汰 / 重启回灌之外）。按 id 去重，两边都只认本会话的。
 */
export function sessionTasksOf(sessionId: string, listed: readonly TaskSummary[], stored: readonly TaskSummary[]): TaskSummary[] {
  const own = listed.filter((task) => task.sessionId === sessionId);
  const known = new Set(own.map((task) => task.id));
  return [...own, ...stored.filter((task) => task.sessionId === sessionId && !known.has(task.id))];
}

/** 三路合并成本会话的任务组（发起时刻升序）。 */
export function buildReplayTasks(input: {
  sessionTasks: readonly TaskSummary[];
  eventsByTask: Readonly<Record<string, BrainTaskMessage[]>>;
  delegationEvents: readonly DelegationUpdateMessage[];
  cards?: readonly DelegationCardMessage[];
  contentBlocks?: readonly ContentBlockMessage[];
}): ReplayTask[] {
  const ids = new Set<string>([...input.sessionTasks.map((task) => task.id), ...Object.keys(input.eventsByTask), ...input.delegationEvents.map((event) => event.delegationId)]);
  const tasks: ReplayTask[] = [];
  for (const id of ids) {
    const task = input.sessionTasks.find((item) => item.id === id);
    const updates = input.delegationEvents.filter((event) => event.delegationId === id).sort((a, b) => a.ts - b.ts);
    const events = input.eventsByTask[id] ?? [];
    const lastUpdate = updates[updates.length - 1];
    const status = task?.status ?? (lastUpdate !== undefined ? taskStatusOf(lastUpdate.status) : 'running');
    const createdAt = task?.createdAt ?? updates[0]?.ts ?? events[0]?.ts ?? 0;
    const terminalUpdate = updates.find((event) => TERMINAL_UPDATE.includes(event.status));
    const endedAt = task !== undefined ? (ACTIVE_TASK.includes(task.status) ? undefined : task.updatedAt) : terminalUpdate?.ts;
    const artifacts: ReplayTaskArtifact[] = [
      ...(input.cards ?? []).filter((item) => item.delegationId === id).map((item, index): ReplayTaskArtifact => ({ kind: 'card', key: `c-${item.ts}-${index}`, ts: item.ts, card: item.card })),
      ...(input.contentBlocks ?? []).filter((item) => item.delegationId === id).map((item): ReplayTaskArtifact => ({ kind: 'contentBlock', key: `b-${item.block.blockId}`, ts: item.ts, block: item.block })),
    ].sort((a, b) => a.ts - b.ts);
    tasks.push({
      id,
      title: task?.request ?? updates[0]?.summary ?? id,
      status,
      active: ACTIVE_TASK.includes(status),
      createdAt,
      ...(endedAt !== undefined ? { endedAt } : {}),
      ...(task?.result !== undefined ? { result: task.result } : {}),
      ...(task?.error !== undefined ? { error: task.error } : {}),
      ...(task?.cancelReason !== undefined ? { cancelReason: task.cancelReason } : {}),
      ...(task?.frontDetached === true ? { frontDetached: true } : {}),
      ...(task !== undefined ? { rounds: task.rounds } : {}),
      ...(task?.parentTaskId !== undefined ? { parentTaskId: task.parentTaskId } : {}),
      events,
      artifacts,
    });
  }
  return foldSubtasks(tasks.sort((a, b) => a.createdAt - b.createdAt));
}

/**
 * 子任务折叠到父任务下（深度 1）：父任务在同一组里时挂进它的 subtasks、不再作为顶层任务；
 * 父任务不在（台账里查不到 / 不属于本会话）时照常成行（带 parentTaskId，由界面标「子任务」）。
 */
function foldSubtasks(tasks: ReplayTask[]): ReplayTask[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const children = new Map<string, ReplayTask[]>();
  for (const task of tasks) {
    if (task.parentTaskId === undefined || !byId.has(task.parentTaskId)) continue;
    children.set(task.parentTaskId, [...(children.get(task.parentTaskId) ?? []), task]);
  }
  if (children.size === 0) return tasks;
  return tasks
    .filter((task) => task.parentTaskId === undefined || !byId.has(task.parentTaskId))
    .map((task) => {
      const own = children.get(task.id);
      return own !== undefined ? { ...task, subtasks: own } : task;
    });
}

/**
 * 活动流芯片 / 返回标记的数据源：wire delegation.update 原样（时刻最准）；wire 里没有记录的任务
 * （台账已清理 / 老会话）按任务台账合成发起时刻一条 running；终态没上过 wire 的（wire 已清理，或会话结束后
 * 才落终态——让后台做完 / 随会话停止 / 重启中断，那时已没有连接可推）按任务台账补一条终态（结束时刻），
 * 与对话页回灌（reconcileDelegationsWithTasks：台账里没有终态帧的按任务表补进全历史）同口径。
 */
export function chipEvents(tasks: readonly ReplayTask[], wireEvents: readonly DelegationUpdateMessage[]): DelegationUpdateMessage[] {
  const seen = new Set(wireEvents.map((event) => event.delegationId));
  const settledOnWire = new Set(wireEvents.filter((event) => TERMINAL_UPDATE.includes(event.status)).map((event) => event.delegationId));
  const synthesized: DelegationUpdateMessage[] = [];
  for (const task of tasks) {
    if (!seen.has(task.id)) synthesized.push({ type: 'delegation.update', delegationId: task.id, status: 'running', summary: task.title, ts: task.createdAt });
    const status = delegationStatusOf(task.status);
    if (TERMINAL_UPDATE.includes(status) && !settledOnWire.has(task.id)) synthesized.push({ type: 'delegation.update', delegationId: task.id, status, summary: task.title, ts: task.endedAt ?? task.createdAt });
  }
  return [...wireEvents, ...synthesized].sort((a, b) => a.ts - b.ts);
}

/**
 * 结论没有口播的顶层任务（delegationId → true；活动流「后台已返回」标记换「会话已结束，未口播」的文案，
 * 与对话页 settledAfterEnd 同口径）：
 * - 落终态的时刻晚于会话结束时刻：会话关了才做完（让后台做完 / 随会话停止），已没有连接可以口播。时刻取返回
 *   标记那一刻（活动流据以出标记的最早一条终态委派事件），没有就取任务的结束时刻；endAt 缺省（会话还在进行）
 *   不按时刻标；
 * - 停止原因是服务重启（restart）：重启中断的任务从来没被口播过。
 * 子任务折叠在父任务下、不出芯片，只看传进来的顶层任务。
 */
export function settledAfterEndOf(tasks: readonly ReplayTask[], events: readonly DelegationUpdateMessage[], endAt: number | undefined): Record<string, true> {
  const settledAt = new Map<string, number>();
  for (const event of events) {
    if (!TERMINAL_UPDATE.includes(event.status)) continue;
    const prev = settledAt.get(event.delegationId);
    if (prev === undefined || event.ts < prev) settledAt.set(event.delegationId, event.ts);
  }
  const result: Record<string, true> = {};
  for (const task of tasks) {
    const at = settledAt.get(task.id) ?? task.endedAt;
    if (task.cancelReason === 'restart' || (endAt !== undefined && at !== undefined && at > endAt)) result[task.id] = true;
  }
  return result;
}

/** 每任务最新态（芯片展开区 active 判据）。 */
export function latestDelegations(tasks: readonly ReplayTask[]): DelegationUpdateMessage[] {
  return tasks.map((task) => ({ type: 'delegation.update', delegationId: task.id, status: delegationStatusOf(task.status), summary: task.title, ts: task.endedAt ?? task.createdAt }));
}

export type ReplayLiveness = 'live' | 'ended' | 'interrupted';

/** 库里标 active、本窗口没连着：最后一次活动在这个窗口内算「别处还连着」，否则算没收口的僵尸会话。 */
export const LIVE_ACTIVITY_WINDOW_MS = 120_000;

/** 会话收尾状态 + 结束时刻 + 时长（非直播会话绝不算到当前时刻）。 */
export function replayLiveness(input: {
  status: string;
  endReason?: string;
  startedAt: number;
  endedAt?: number;
  lastActivityAt?: number;
  /** 本窗口正连着这条会话。 */
  liveHere: boolean;
  now: number;
}): { state: ReplayLiveness; endAt?: number; durationMs: number } {
  const { startedAt, now } = input;
  const settle = (state: ReplayLiveness, endAt: number): { state: ReplayLiveness; endAt: number; durationMs: number } => ({ state, endAt, durationMs: Math.max(0, endAt - startedAt) });
  if (input.liveHere) return { state: 'live', durationMs: Math.max(0, now - startedAt) };
  if (input.endReason === 'interrupted') return settle('interrupted', input.endedAt ?? input.lastActivityAt ?? startedAt);
  if (input.status === 'active') {
    if (input.lastActivityAt !== undefined && now - input.lastActivityAt <= LIVE_ACTIVITY_WINDOW_MS) return { state: 'live', durationMs: Math.max(0, now - startedAt) };
    return settle('interrupted', input.lastActivityAt ?? startedAt);
  }
  return settle('ended', input.endedAt ?? input.lastActivityAt ?? startedAt);
}

/** 最后一次活动时刻（各数据源取最大；都没有 → undefined）。 */
export function lastActivityOf(...sources: ReadonlyArray<ReadonlyArray<{ ts: number }> | undefined>): number | undefined {
  let latest: number | undefined;
  for (const list of sources) {
    for (const item of list ?? []) {
      if (Number.isFinite(item.ts) && (latest === undefined || item.ts > latest)) latest = item.ts;
    }
  }
  return latest;
}
