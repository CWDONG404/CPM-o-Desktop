/**
 * 刷新回灌（hydrate）纯函数层：把服务端已落账的数据重建成工作台视图状态。
 *
 * 数据源（全部只读 API）：
 * - /api/v1/wire/sessions        → 最近一个交互会话（sessionId 前缀 interaction）；
 * - /api/v1/wire/events          → unit.tick 重建时间轴、transcript.delta 重建转写、
 *                                  session.state 提取 core 侧 sessionId；
 * - /api/v1/metrics/delegations + /api/v1/tasks → 重建委派气泡（会话结束后才落终态的委派，
 *                                  台账里没有终态帧，由 store/delegationSync.ts 按任务表补上）。
 *
 * 纯函数（无 IO、无 store 依赖）——store.hydrateFromServer() 负责取数与落 state，
 * 本文件负责形状重建，便于喂假 wire events 做单测。
 * 护栏：最多 HYDRATE_MAX_UNITS 个 unit / HYDRATE_MAX_TRANSCRIPT 条转写（对话页回灌）；回放页传 max=Infinity 取全量。
 */
import type {
  BrainTaskMessage,
  CardUpdateMessage,
  ContentBlockMessage,
  DelegationCardMessage,
  DelegationUpdateMessage,
  DelegationUpdateStatus,
  SessionListItem,
  UnitTickMessage,
  WireEventRecord,
  WireSessionSummary,
} from '@cpmo/protocol';
import type { DelegationTrace, TaskSummary, TaskStatus } from '../types/api';
import { normalizeCard } from './cards';
import { normalizeContentBlock } from './contentBlocks';
import { segmentTurnDeltas, type TurnDelta } from './turns';
import { mergeUtterances, type MergeableUtterance } from './utteranceMerge';
import { toDelegationStatus } from './taskStop';

/** 回灌护栏：时间轴最多 300 unit。 */
export const HYDRATE_MAX_UNITS = 300;
/** 回灌护栏：转写最多 100 条（同角色连续增量合并后计数）。 */
export const HYDRATE_MAX_TRANSCRIPT = 100;
/** 回灌委派气泡上限（与实时侧 DELEGATIONS_MAX 对齐）。 */
export const HYDRATE_MAX_DELEGATIONS = 20;
/** wire events 拉取上限（服务端 WIRE_EVENTS_MAX_LIMIT=2000；超长会话取账本前段的尾部）。 */
export const HYDRATE_FETCH_LIMIT = 2_000;

/** 交互会话在 wire 台账中的 sessionId 前缀（admin-server INTERACTION_WIRE_SESSION_PREFIX）。 */
const INTERACTION_SESSION_PREFIX = 'interaction';

/** 回灌来源信息（UI 顶部浅色条「上一会话（已结束）· HH:mm–HH:mm」）。 */
export interface HydratedSessionInfo {
  wireSessionId: string;
  /** core 会话号（session.state 事件里提取；画布/任务等按它归属。老台账可能缺）。 */
  coreSessionId?: string;
  /** 会话标题（session.state 里自动起的名；没起名缺省）——头部显示回灌会话自己的标题。 */
  title?: string;
  firstAt: number;
  lastAt: number;
}

/** 重建出的转写条目（与 store TranscriptEntry 结构一致；避免循环依赖不做类型引用）。 */
export interface HydratedTranscriptEntry {
  id: number;
  role: 'assistant' | 'user';
  text: string;
  /** 条目起点（首条增量的台账落账时刻）——活动流按此排序穿插。 */
  ts: number;
  /** 回灌条目恒为已收口（会话已结束，气泡不出打字光标）。 */
  closed: true;
}

/** 台账会话列表（新→旧）里挑最近的交互会话；无则 undefined（不回灌）。 */
export function pickLatestInteractionSession(sessions: WireSessionSummary[]): WireSessionSummary | undefined {
  return sessions.find((session) => session.sessionId.startsWith(INTERACTION_SESSION_PREFIX));
}

/**
 * 切回对话页时，store 里留着的空闲视图要不要在回灌前先清掉。
 * 视图里的会话（刚结束的实时会话 / 上次回灌的会话）已经不是会话列表里最近的那个——别的窗口 / 客户端后来又开过：
 * 回灌一定会换成别的会话，先清掉，切回来时就不会先露一下上一会话的内容。
 * 视图里没有会话、会话列表还没取到、最近的就是它 → 不清（照常回灌；同一会话内容等价，不闪）。
 */
export function shouldDiscardIdleView(viewSessionId: string | undefined, sessions: readonly SessionListItem[] | undefined): boolean {
  if (viewSessionId === undefined || sessions === undefined) return false;
  let latest: SessionListItem | undefined;
  for (const item of sessions) if (latest === undefined || item.startedAt > latest.startedAt) latest = item;
  return latest !== undefined && latest.sessionId !== viewSessionId;
}

/** eventJson 安全解析（脏行返回 undefined，跳过不炸）。 */
function parsePayload(record: WireEventRecord): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(record.eventJson) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** 尾部截断（max 非有限值 = 不截）。 */
function tail<T>(items: T[], max: number): T[] {
  return Number.isFinite(max) ? items.slice(-max) : items;
}

/** unit.tick wire 行 → 时间轴（尾部最多 max 个，缺省 HYDRATE_MAX_UNITS；按 ordinal 升序进入）。 */
export function rebuildUnits(events: WireEventRecord[], max: number = HYDRATE_MAX_UNITS): UnitTickMessage[] {
  const units: UnitTickMessage[] = [];
  for (const record of events) {
    if (record.eventType !== 'unit.tick') continue;
    const payload = parsePayload(record);
    if (payload === undefined || payload.type !== 'unit.tick') continue;
    const { unitIndex, lane, ts, interrupted } = payload as Partial<UnitTickMessage>;
    if (typeof unitIndex !== 'number' || typeof lane !== 'string' || typeof ts !== 'number') continue;
    units.push({
      type: 'unit.tick',
      unitIndex,
      lane: lane as UnitTickMessage['lane'],
      ts,
      ...(interrupted === true ? { interrupted: true } : {}),
    });
  }
  return tail(units, max);
}

/**
 * transcript.delta wire 行 → spoken turn 条目（切分规则 store/turns.ts：
 * utterance 区间权威、助手回合号换回合必分、静默间隔兜底、角色切换必分；尾部最多 HYDRATE_MAX_TRANSCRIPT 条）。
 * - 录音段先按回合显示合并（store/utteranceMerge.ts）：老录音按 slot_eos 一拍一行，不并的话区间切分会把一个回合
 *   切成每秒一个气泡；
 * - 用户语音识别结果总比说话晚到（收段后才识别）：帧带录音段 id、列表里有这一段的，按该段的开口时刻排位，
 *   回合进行中插的话落在「AI 前半 → 用户 → AI 后半」之间，与实时视图一致。
 * utterances 缺省（录音未启用）时纯靠角色切换 + 回合号 + 静默间隔。
 */
export function rebuildTranscript(
  events: WireEventRecord[],
  utterances: readonly MergeableUtterance[] = [],
  max: number = HYDRATE_MAX_TRANSCRIPT,
): HydratedTranscriptEntry[] {
  const spokenAt = new Map<string, number>();
  for (const utterance of utterances) if (utterance.role === 'user') spokenAt.set(utterance.id, utterance.startedAt);
  const deltas: TurnDelta[] = [];
  for (const record of events) {
    if (record.eventType !== 'transcript.delta') continue;
    const payload = parsePayload(record);
    if (payload === undefined || payload.type !== 'transcript.delta') continue;
    const role = payload.role;
    const text = payload.text;
    if ((role !== 'assistant' && role !== 'user') || typeof text !== 'string') continue;
    const turn = role === 'assistant' && typeof payload.turn === 'number' && Number.isFinite(payload.turn) ? payload.turn : undefined;
    const utteranceId = role === 'user' && typeof payload.utteranceId === 'string' && payload.utteranceId !== '' ? payload.utteranceId : undefined;
    const at = utteranceId !== undefined ? spokenAt.get(utteranceId) : undefined;
    deltas.push({ role, text, ts: at ?? record.createdAt, ...(turn !== undefined ? { turn } : {}), ...(utteranceId !== undefined ? { utteranceId } : {}) });
  }
  // 识别结果换成开口时刻后重新按时间排（同一时刻保持台账先后）
  const ordered = deltas
    .map((delta, index) => ({ delta, index }))
    .sort((a, b) => a.delta.ts - b.delta.ts || a.index - b.index)
    .map((item) => item.delta);
  return tail(
    segmentTurnDeltas(ordered, mergeUtterances(utterances)).map(
      (turn, index): HydratedTranscriptEntry => ({ id: index + 1, role: turn.role, text: turn.text, ts: turn.ts, closed: true }),
    ),
    max,
  );
}

/**
 * delegation.update wire 行 → 事件全历史（活动流芯片/返回标记 + 五轨工具落点的数据源）。
 * 与 rebuildDelegations（气泡：每委派一条最新态）互补：本函数保留状态迁移过程。
 */
export function rebuildDelegationEvents(events: WireEventRecord[]): DelegationUpdateMessage[] {
  const updates: DelegationUpdateMessage[] = [];
  for (const record of events) {
    if (record.eventType !== 'delegation.update') continue;
    const payload = parsePayload(record);
    if (payload === undefined || payload.type !== 'delegation.update') continue;
    const { delegationId, status, summary, ts } = payload as Partial<DelegationUpdateMessage>;
    if (typeof delegationId !== 'string' || typeof status !== 'string' || typeof summary !== 'string') continue;
    updates.push({
      type: 'delegation.update',
      delegationId,
      status: status as DelegationUpdateStatus,
      summary,
      ts: typeof ts === 'number' ? ts : record.createdAt,
    });
  }
  return updates;
}

/** delegation.message wire 行 → delegationId → 中间消息列表（seq 去重升序）。 */
export function rebuildDelegationMessages(events: WireEventRecord[]): Record<string, BrainTaskMessage[]> {
  const byDelegation = new Map<string, Map<number, BrainTaskMessage>>();
  for (const record of events) {
    if (record.eventType !== 'delegation.message') continue;
    const payload = parsePayload(record);
    if (payload === undefined || payload.type !== 'delegation.message') continue;
    const { delegationId, seq, role, kind, content, card, progress, tool, iteration, ts } = payload as Record<string, unknown>;
    if (typeof delegationId !== 'string' || typeof seq !== 'number' || typeof content !== 'string') continue;
    if (role !== 'assistant' && role !== 'user' && role !== 'tool') continue;
    // 类别按字符串收（tool_call / thinking / subagent / question / answer 等新类别照样回灌；
    // 渲染侧按 components/workspace/taskEvents.ts 口径认，未知类别原样显示）
    if (typeof kind !== 'string' || kind === '') continue;
    // 卡片经 normalizeCard 归一化：历史 wire 行里的坏卡片直接丢弃，不带进渲染
    const coerced = card !== undefined ? normalizeCard(card) : null;
    const bucket = byDelegation.get(delegationId) ?? new Map<number, BrainTaskMessage>();
    bucket.set(seq, {
      seq,
      taskId: delegationId,
      role,
      kind: kind as BrainTaskMessage['kind'],
      content,
      ...(coerced !== null ? { card: coerced } : {}),
      ...(progress !== undefined ? { progress: progress as BrainTaskMessage['progress'] } : {}),
      ...(tool && typeof tool === 'object' && 'name' in tool && typeof tool.name === 'string' ? {
        tool: {
          name: tool.name,
          ...('callId' in tool && typeof tool.callId === 'string' ? { callId: tool.callId } : {}),
          ...('runId' in tool && typeof tool.runId === 'string' ? { runId: tool.runId } : {}),
        },
      } : {}),
      iteration: typeof iteration === 'number' ? iteration : 0,
      ts: typeof ts === 'number' ? ts : record.createdAt,
    });
    byDelegation.set(delegationId, bucket);
  }
  const result: Record<string, BrainTaskMessage[]> = {};
  for (const [delegationId, bucket] of byDelegation) {
    result[delegationId] = [...bucket.values()].sort((a, b) => a.seq - b.seq);
  }
  return result;
}

/** delegation.card wire 行 → 独立卡片列表（时间升序；坏卡片经 normalizeCard 丢弃）。 */
export function rebuildDelegationCards(events: WireEventRecord[]): DelegationCardMessage[] {
  const cards: DelegationCardMessage[] = [];
  for (const record of events) {
    if (record.eventType !== 'delegation.card') continue;
    const payload = parsePayload(record);
    if (payload === undefined || payload.type !== 'delegation.card') continue;
    const { delegationId, card, iteration, ts } = payload as Record<string, unknown>;
    const coerced = normalizeCard(card);
    if (coerced === null) continue;
    cards.push({
      type: 'delegation.card',
      ...(typeof delegationId === 'string' && delegationId !== '' ? { delegationId } : {}),
      card: coerced,
      ...(typeof iteration === 'number' ? { iteration } : {}),
      ts: typeof ts === 'number' ? ts : record.createdAt,
    });
  }
  return cards.sort((a, b) => a.ts - b.ts);
}

/** 交互卡片更新（card.update wire 行 → cardId 最新态 map；回灌重建，点选后刷新用）。 */
export function rebuildInteractiveCards(events: WireEventRecord[]): Record<string, CardUpdateMessage> {
  const byCard = new Map<string, CardUpdateMessage>();
  for (const record of events) {
    if (record.eventType !== 'card.update') continue;
    const payload = parsePayload(record);
    if (payload === undefined || payload.type !== 'card.update') continue;
    const { cardId, eventId, card, ts } = payload as Record<string, unknown>;
    const coerced = normalizeCard(card);
    if (coerced === null) continue;
    const key = typeof cardId === 'string' && cardId !== '' ? cardId : `evt-${typeof eventId === 'string' ? eventId : 'x'}-${typeof ts === 'number' ? ts : record.createdAt}`;
    byCard.set(key, {
      type: 'card.update',
      ...(typeof cardId === 'string' && cardId !== '' ? { cardId } : {}),
      ...(typeof eventId === 'string' && eventId !== '' ? { eventId } : {}),
      card: coerced,
      ts: typeof ts === 'number' ? ts : record.createdAt,
    });
  }
  const result: Record<string, CardUpdateMessage> = {};
  for (const [key, value] of byCard) result[key] = value;
  return result;
}

/**
 * 内容块下行帧（content.block wire 行 → 时间升序列表；坏块经 normalizeContentBlock 丢弃）。
 * 与 rebuildDelegationCards 并列的独立重建器——两条通路互不引用（子卡通路纪律）。
 */
export function rebuildContentBlocks(events: WireEventRecord[]): ContentBlockMessage[] {
  const blocks: ContentBlockMessage[] = [];
  for (const record of events) {
    if (record.eventType !== 'content.block') continue;
    const payload = parsePayload(record);
    if (payload === undefined || payload.type !== 'content.block') continue;
    const { delegationId, toolCallId, seq, block, ts } = payload as Record<string, unknown>;
    const coerced = normalizeContentBlock(block);
    if (coerced === null) continue;
    blocks.push({
      type: 'content.block',
      ...(typeof delegationId === 'string' && delegationId !== '' ? { delegationId } : {}),
      ...(typeof toolCallId === 'string' && toolCallId !== '' ? { toolCallId } : {}),
      seq: typeof seq === 'number' ? seq : 0,
      block: coerced,
      ts: typeof ts === 'number' ? ts : record.createdAt,
    });
  }
  // 同 blockId 去重（后到者胜）——回灌与重放幂等，与实时分支同口径
  const byId = new Map<string, ContentBlockMessage>();
  for (const item of blocks.sort((a, b) => a.ts - b.ts)) byId.set(item.block.blockId, item);
  return [...byId.values()];
}

/** session.state wire 行里提取 core 侧 sessionId（取最后一条携带者；会话未建立（报错拒绝）时无 → undefined）。 */
export function extractCoreSessionId(events: WireEventRecord[]): string | undefined {
  let found: string | undefined;
  for (const record of events) {
    if (record.eventType !== 'session.state') continue;
    const payload = parsePayload(record);
    const sessionId = payload?.sessionId;
    if (typeof sessionId === 'string' && sessionId !== '') found = sessionId;
  }
  return found;
}

/** session.state wire 行里提取会话标题（自动起名随 session.state 下发，取最后一条非空的；没起名 → undefined）。 */
export function extractSessionTitle(events: WireEventRecord[]): string | undefined {
  let found: string | undefined;
  for (const record of events) {
    if (record.eventType !== 'session.state') continue;
    const title = parsePayload(record)?.title;
    if (typeof title === 'string' && title.trim() !== '') found = title;
  }
  return found;
}

/**
 * brain 任务状态 → 委派气泡状态词表：以打断线 store/taskStop.ts 的 toDelegationStatus 为准
 * （waiting_tool 是仍在跑、cancelling 是正在停止、destroyed 记已停止——不再一律落成「失败」）；
 * 缺省 / 未知字符串按失败。
 */
export function delegationStatusOf(status: TaskStatus | string | undefined): DelegationUpdateStatus {
  return (status !== undefined ? (toDelegationStatus(status as TaskStatus) as DelegationUpdateStatus | undefined) : undefined) ?? 'failed';
}

/**
 * 委派气泡重建：metrics 委派拆分（trace）为骨架，tasks 表补 request 文案与最终状态。
 * coreSessionId 已知时只留本会话的委派；未知（会话未建立）时不回灌委派（宁缺毋滥）。
 * 新→旧排序，上限 HYDRATE_MAX_DELEGATIONS。
 */
export function rebuildDelegations(
  traces: DelegationTrace[],
  tasks: TaskSummary[],
  coreSessionId: string | undefined,
): DelegationUpdateMessage[] {
  if (coreSessionId === undefined) return [];
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  return traces
    // 子任务（run_subtask 派出）不出对话页任务卡（后台本就不给它记委派 trace，这里再守一道）
    .filter((trace) => trace.sessionId === coreSessionId && taskById.get(trace.delegationId)?.parentTaskId === undefined)
    .map((trace): DelegationUpdateMessage => {
      const task = taskById.get(trace.delegationId);
      return {
        type: 'delegation.update',
        delegationId: trace.delegationId,
        status: delegationStatusOf(task?.status ?? trace.status),
        summary: task?.request ?? trace.delegationId,
        ts: trace.startedAt + (trace.totalMs ?? 0),
      };
    })
    .sort((a, b) => b.ts - a.ts)
    .slice(0, HYDRATE_MAX_DELEGATIONS);
}
