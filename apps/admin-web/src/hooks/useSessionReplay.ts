/**
 * 回放页取数（全部只读）：
 * - 会话详情 / 录音段（▶ 回放）；
 * - transcript + task-events 接口全量（after 翻页）——对话与任务过程的主数据源；
 * - wire 台账（按 core 会话反查交互台账，sinceOrdinal 翻页全量）：时间轴五轨（unit.tick / media.summary /
 *   delegation.update）、show_card 卡片、大段内容块、交互卡最新态、前台委派动作（delegation.action；老台账没有这一型时
 *   按「追加：」状态帧与任务过程留痕重建，store/delegationActions.ts）；
 * - 回落：transcript 为空（升级前的老会话）→ 台账 transcript.delta / transcript.think 重建对话；
 *   任务过程按任务分别判断——wire 里有委派记录、接口给的过程不完整（没有事件 / 开头缺了 / 只有重启收口补的
 *   那一条，判据见 store/replayData 的 taskEventsIncomplete）的任务才去拉台账 delegation.message，与接口事件
 *   按任务合并（mergeLedgerTaskEvents）；
 * - 任务台账：GET /tasks 内存列表 ∪ GET /tasks?sessionId= 按会话翻库（已移出内存台账的老任务——终态淘汰 /
 *   重启回灌之外——也拿得全）；两边都没有的 → 逐个 GET /tasks/:id。
 * 拼装（纯函数）在 store/replayData.ts。
 */
import { useMemo } from 'react';
import { queryOptions, useQuery } from '@tanstack/react-query';
import type { BrainTaskMessage, CardUpdateMessage, ContentBlockMessage, DelegationActionMessage, DelegationCardMessage, DelegationUpdateMessage, UtteranceItem } from '@cpmo/protocol';
import { fetchSessionDetail, fetchSessionUtterances, lookupWireSession } from '../api/sessions';
import { fetchSessionTaskEvents, fetchSessionTranscript, type SessionTaskEventItem, type SessionTranscriptItem } from '../api/history';
import { fetchAllWireEvents } from '../api/wire';
import { apiGet } from '../api/http';
import { fetchAllTaskPages } from '../api/admin';
import type { TaskSummary } from '../types/api';
import { rebuildContentBlocks, rebuildDelegationCards, rebuildDelegationEvents, rebuildDelegationMessages, rebuildInteractiveCards, rebuildTranscript, rebuildUnits } from '../store/hydrate';
import { rebuildThinks } from '../store/thinking';
import { effectiveDelegationActions, rebuildDelegationActions } from '../store/delegationActions';
import { attachTrackData, parseMediaBuckets, type WorkspaceUnit } from '../store/unitTracks';
import { buildReplayTasks, chipEvents, conversationFromTranscript, groupTaskEvents, hasConversation, latestDelegations, mergeLedgerTaskEvents, sessionTasksOf, tasksNeedingLedger, type ReplayConversation, type ReplayTask } from '../store/replayData';
import { useTaskList } from './useSessions';

/** 逐个补查任务详情的上限（任务列表与按会话翻库都没拿到的任务）。 */
const MISSING_TASK_LOOKUP_MAX = 50;
const EMPTY_UTTERANCES: UtteranceItem[] = [];

interface WireBundle {
  wireSessionId: string;
  units: WorkspaceUnit[];
  delegationUpdates: DelegationUpdateMessage[];
  cards: DelegationCardMessage[];
  contentBlocks: ContentBlockMessage[];
  interactiveCards: Record<string, CardUpdateMessage>;
  actions: DelegationActionMessage[];
}

async function fetchWireBundle(coreSessionId: string): Promise<WireBundle | null> {
  const wire = await lookupWireSession(coreSessionId).catch(() => undefined);
  if (wire === undefined) return null;
  const id = wire.sessionId;
  const [unitEvents, mediaEvents, updateEvents, cardEvents, blockEvents, cardUpdateEvents, actionEvents] = await Promise.all(
    ['unit.tick', 'media.summary', 'delegation.update', 'delegation.card', 'content.block', 'card.update', 'delegation.action'].map((type) => fetchAllWireEvents(id, type)),
  );
  const delegationUpdates = rebuildDelegationEvents(updateEvents ?? []);
  return {
    wireSessionId: id,
    units: attachTrackData(rebuildUnits(unitEvents ?? [], Number.POSITIVE_INFINITY), parseMediaBuckets(mediaEvents ?? []), delegationUpdates),
    delegationUpdates,
    cards: rebuildDelegationCards(cardEvents ?? []),
    contentBlocks: rebuildContentBlocks(blockEvents ?? []),
    interactiveCards: rebuildInteractiveCards(cardUpdateEvents ?? []),
    actions: rebuildDelegationActions(actionEvents ?? []),
  };
}

export interface ReplayHistory {
  transcript: SessionTranscriptItem[];
  taskEvents: SessionTaskEventItem[];
}

/**
 * 接口给的数据是否够用：转写为空 → 对话回落台账；有任务要拿台账补过程（tasksNeedingLedger：wire 里有它的委派
 * 记录、接口给的过程不完整）→ 拉 delegation.message。wire 还没取到 / 没有台账 → 任务过程不回落。
 */
export function replayFallbackNeeds(
  history: ReplayHistory,
  wire: { delegationUpdates: readonly DelegationUpdateMessage[] } | null | undefined,
): { needConversation: boolean; needTaskEvents: boolean } {
  return {
    needConversation: !hasConversation(conversationFromTranscript(history.transcript)),
    needTaskEvents: wire !== undefined && wire !== null && tasksNeedingLedger(groupTaskEvents(history.taskEvents), wire.delegationUpdates).length > 0,
  };
}

/** 回放页各查询（hook 与测试共用同一份 key / 取数函数）。 */
export const replayQueries = {
  detail: (id: string) => queryOptions({ queryKey: ['session', id], queryFn: () => fetchSessionDetail(id), retry: false }),
  utterances: (id: string) => queryOptions({ queryKey: ['session', id, 'utterances'], queryFn: () => fetchSessionUtterances(id), retry: false }),
  // 接口失败（老服务端没有这两个接口）按空处理 → 走台账回落
  history: (id: string) =>
    queryOptions({
      queryKey: ['session', id, 'history'],
      retry: false,
      staleTime: 30_000,
      queryFn: async (): Promise<ReplayHistory> => {
        const [transcript, taskEvents] = await Promise.all([fetchSessionTranscript(id).catch(() => []), fetchSessionTaskEvents(id).catch(() => [])]);
        return { transcript, taskEvents };
      },
    }),
  wire: (id: string) => queryOptions({ queryKey: ['session', id, 'wire'], retry: false, staleTime: 60_000, queryFn: () => fetchWireBundle(id) }),
  fallback: (id: string, wireSessionId: string | undefined, needConversation: boolean, needTaskEvents: boolean) =>
    queryOptions({
      queryKey: ['session', id, 'wire-fallback', wireSessionId, needConversation, needTaskEvents],
      retry: false,
      staleTime: 60_000,
      queryFn: async () => {
        const sessionId = wireSessionId as string;
        const [deltas, thinks, messages] = await Promise.all([
          needConversation ? fetchAllWireEvents(sessionId, 'transcript.delta') : Promise.resolve([]),
          needConversation ? fetchAllWireEvents(sessionId, 'transcript.think') : Promise.resolve([]),
          needTaskEvents ? fetchAllWireEvents(sessionId, 'delegation.message') : Promise.resolve([]),
        ]);
        return { deltas, thinks, messages };
      },
    }),
  // 本会话的全部任务（含子任务）按会话翻库：已移出内存台账的老任务（终态淘汰 / 重启回灌之外）也拿得全。
  // 接口失败（老服务端）按空处理——回到只靠任务列表 + 逐个补查
  sessionTasks: (id: string) =>
    queryOptions({
      queryKey: ['session', id, 'tasks'],
      retry: false,
      staleTime: 30_000,
      queryFn: (): Promise<TaskSummary[]> => fetchAllTaskPages({ sessionId: id }).catch(() => []),
    }),
  missingTasks: (id: string, taskIds: readonly string[]) =>
    queryOptions({
      queryKey: ['session', id, 'missing-tasks', taskIds.join(',')],
      retry: false,
      staleTime: 60_000,
      queryFn: async () =>
        (await Promise.all(taskIds.map((taskId) => apiGet<TaskSummary>(`/tasks/${encodeURIComponent(taskId)}`).catch(() => undefined)))).filter((task): task is TaskSummary => task !== undefined),
    }),
};

export interface SessionReplayData {
  utterances: UtteranceItem[];
  conversation: ReplayConversation;
  /** 对话是从 wire 台账重建的（老会话；接口没有转写）。 */
  conversationFromLedger: boolean;
  tasks: ReplayTask[];
  eventsByTask: Record<string, BrainTaskMessage[]>;
  /** 至少一个任务的过程用上了 wire 台账数据（接口给的过程不完整，按任务从台账补）。 */
  taskEventsFromLedger: boolean;
  /** 时间轴（wire 重建含五轨；台账已清理时为 undefined，由页面回落 units 表）。 */
  wireUnits: WorkspaceUnit[] | undefined;
  chipEvents: DelegationUpdateMessage[];
  delegations: DelegationUpdateMessage[];
  delegationCards: DelegationCardMessage[];
  /** 前台委派动作（对话流在发生时刻的标记；老台账按已有帧重建）。 */
  delegationActions: DelegationActionMessage[];
  contentBlocks: ContentBlockMessage[];
  interactiveCards: Record<string, CardUpdateMessage>;
  /** 对话的主数据还在取（接口；要回落时连同台账）。任务过程的台账补齐不算在内（到达后就地补上）。 */
  loading: boolean;
}

export function useSessionReplay(id: string) {
  const enabled = id !== '';
  const detail = useQuery({ ...replayQueries.detail(id), enabled });
  const utterances = useQuery({ ...replayQueries.utterances(id), enabled });
  const tasks = useTaskList();
  const storedTasks = useQuery({ ...replayQueries.sessionTasks(id), enabled });
  const history = useQuery({ ...replayQueries.history(id), enabled });
  const wire = useQuery({ ...replayQueries.wire(id), enabled });

  const conversation = useMemo(() => conversationFromTranscript(history.data?.transcript ?? []), [history.data]);
  const eventsFromApi = useMemo(() => groupTaskEvents(history.data?.taskEvents ?? []), [history.data]);
  // 与 replayFallbackNeeds 同口径（这里复用已算好的分组，不每次渲染重算）
  const needConversation = history.data !== undefined && !hasConversation(conversation);
  const wireUpdates = wire.data?.delegationUpdates;
  const needTaskEvents = useMemo(() => history.data !== undefined && wireUpdates !== undefined && tasksNeedingLedger(eventsFromApi, wireUpdates).length > 0, [history.data, eventsFromApi, wireUpdates]);
  const wireSessionId = wire.data?.wireSessionId;
  const fallback = useQuery({ ...replayQueries.fallback(id, wireSessionId, needConversation, needTaskEvents), enabled: wireSessionId !== undefined && (needConversation || needTaskEvents) });

  const recordings = utterances.data ?? EMPTY_UTTERANCES;
  const data = useMemo((): SessionReplayData => {
    const ledgerConversation: ReplayConversation | undefined =
      needConversation && fallback.data !== undefined
        ? {
            transcript: rebuildTranscript(fallback.data.deltas, recordings, Number.POSITIVE_INFINITY).map((entry) => ({ ...entry, id: `w-${entry.id}` })),
            thinks: rebuildThinks(fallback.data.thinks).map((entry) => ({ id: `wt-${entry.id}`, ts: entry.ts, text: entry.text })),
            notices: [],
          }
        : undefined;
    // 任务过程按任务回落：接口完整的照用接口，不完整的拿台账补（规则见 mergeLedgerTaskEvents）
    const ledgerMerge = needTaskEvents && fallback.data !== undefined ? mergeLedgerTaskEvents(eventsFromApi, rebuildDelegationMessages(fallback.data.messages)) : undefined;
    const eventsByTask = ledgerMerge?.eventsByTask ?? eventsFromApi;
    const delegationUpdates = wire.data?.delegationUpdates ?? [];
    const sessionTasks = sessionTasksOf(id, tasks.data ?? [], storedTasks.data ?? []);
    const replayTasks = buildReplayTasks({ sessionTasks, eventsByTask, delegationEvents: delegationUpdates, cards: wire.data?.cards ?? [], contentBlocks: wire.data?.contentBlocks ?? [] });
    return {
      utterances: recordings,
      conversation: ledgerConversation ?? conversation,
      conversationFromLedger: ledgerConversation !== undefined && hasConversation(ledgerConversation),
      tasks: replayTasks,
      eventsByTask,
      taskEventsFromLedger: ledgerMerge !== undefined && ledgerMerge.fromLedger.length > 0,
      wireUnits: wire.data?.units,
      chipEvents: chipEvents(replayTasks, delegationUpdates),
      delegations: latestDelegations(replayTasks),
      delegationCards: wire.data?.cards ?? [],
      // 委派动作：新台账直接用 delegation.action；老台账按 wire 状态帧 + 任务过程（接口 / 台账补齐后的）里的 control 留痕重建
      delegationActions: effectiveDelegationActions(wire.data?.actions ?? [], delegationUpdates, eventsByTask),
      contentBlocks: wire.data?.contentBlocks ?? [],
      interactiveCards: wire.data?.interactiveCards ?? {},
      // 对话要回落台账时，等台账定下来再出空态（不先闪一下「没有对话记录」）。任务过程的台账补齐不挡对话：
      // 要不要补得等 wire 到了才知道，挡的话会先出对话再转圈——右栏 / 芯片展开区随台账到达就地补上
      loading: history.isLoading || (needConversation && (wire.isLoading || (fallback.isFetching && fallback.data === undefined))),
    };
  }, [id, recordings, conversation, eventsFromApi, needConversation, needTaskEvents, fallback.data, fallback.isFetching, wire.data, wire.isLoading, tasks.data, storedTasks.data, history.isLoading]);

  // 任务列表与按会话翻库都没拿到的任务（事件 / wire 里出现、台账里却没登记到本会话）：逐个补查详情（GET /tasks/:id 有库回落）
  const missingIds = useMemo(() => {
    if (tasks.data === undefined || storedTasks.data === undefined) return [];
    const known = new Set([...tasks.data, ...storedTasks.data].map((task) => task.id));
    return data.tasks.filter((task) => !known.has(task.id)).map((task) => task.id).sort().slice(0, MISSING_TASK_LOOKUP_MAX);
  }, [data.tasks, tasks.data, storedTasks.data]);
  const missing = useQuery({ ...replayQueries.missingTasks(id, missingIds), enabled: missingIds.length > 0 });
  const merged = useMemo((): SessionReplayData => {
    const extra = missing.data ?? [];
    if (extra.length === 0) return data;
    const sessionTasks = [...sessionTasksOf(id, tasks.data ?? [], storedTasks.data ?? []), ...extra];
    const replayTasks = buildReplayTasks({ sessionTasks, eventsByTask: data.eventsByTask, delegationEvents: wire.data?.delegationUpdates ?? [], cards: wire.data?.cards ?? [], contentBlocks: wire.data?.contentBlocks ?? [] });
    return { ...data, tasks: replayTasks, chipEvents: chipEvents(replayTasks, wire.data?.delegationUpdates ?? []), delegations: latestDelegations(replayTasks) };
  }, [data, missing.data, tasks.data, storedTasks.data, wire.data, id]);

  return { detail, replay: merged, wireLoading: wire.isLoading };
}
