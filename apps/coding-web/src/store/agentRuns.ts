/**
 * 子智能体运行（后台任务用 run_agent 派出的三方 CLI）的前端台账：按运行 id 存摘要，按所属任务归组（createdAt 升序）。
 * 数据两路：管理 WS `agent_run.event`（queued / started / progress / waiting / finished，hooks/useAgentRunSync）实时回写；
 * GET /agent-runner/runs?taskId= 对账 / 首屏回灌（hydrateTask）。已结束的运行保留在台账里（子行要显示「已完成 48s」）。
 * 归组键 = 运行自己的 taskId（子任务里派出的运行归在子任务名下，列表接口按父任务查时会把它们一起带回来，各归各的）。
 * 纯函数（upsertRun / applyEvent / parseAgentRunEventFrame）可单测；zustand 只做容器。
 */
import { create } from 'zustand';
import type { AgentRunEvent, AgentRunEventType, AgentRunList, AgentRunStatus, AgentRunSummary } from '@cpmo/protocol';

/** 管理 WS 推子智能体运行事件的帧型（与 @cpmo/protocol WS_MSG_AGENT_RUN_EVENT 一致；前端只做类型依赖，常量写死）。 */
export const WS_MSG_AGENT_RUN_EVENT = 'agent_run.event';

const EVENT_TYPES: readonly AgentRunEventType[] = ['queued', 'started', 'progress', 'waiting', 'finished'];
const STATUSES: readonly AgentRunStatus[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'timeout', 'interrupted'];

/** 还没结束（排队中 / 运行中）。 */
export function isAgentRunLive(status: AgentRunStatus): boolean {
  return status === 'queued' || status === 'running';
}

export interface AgentRunsIndex {
  byRun: Record<string, AgentRunSummary>;
  /** 所属任务 → 运行 id（createdAt 升序，同刻按 runId）。 */
  byTask: Record<string, string[]>;
}

export const EMPTY_AGENT_RUNS: AgentRunsIndex = { byRun: {}, byTask: {} };

/** 新摘要能否覆盖旧的：已结束的不被迟到的「运行中」帧 / 旧对账结果打回去（finished 帧与 REST 对账可能交错到达）。 */
export function mergeAgentRun(prev: AgentRunSummary | undefined, next: AgentRunSummary): AgentRunSummary {
  if (prev === undefined) return next;
  if (!isAgentRunLive(prev.status) && isAgentRunLive(next.status)) return prev;
  return next;
}

function sortIds(byRun: Record<string, AgentRunSummary>, ids: readonly string[]): string[] {
  return [...new Set(ids)].sort((a, b) => {
    const left = byRun[a];
    const right = byRun[b];
    return (left?.createdAt ?? 0) - (right?.createdAt ?? 0) || a.localeCompare(b);
  });
}

/** 写入 / 更新一条运行（纯函数：返回新索引；内容没变时返回原索引）。 */
export function upsertAgentRun(index: AgentRunsIndex, run: AgentRunSummary): AgentRunsIndex {
  const merged = mergeAgentRun(index.byRun[run.runId], run);
  if (merged === index.byRun[run.runId]) return index;
  const byRun = { ...index.byRun, [run.runId]: merged };
  const ids = index.byTask[merged.taskId] ?? [];
  const byTask = ids.includes(merged.runId) ? index.byTask : { ...index.byTask, [merged.taskId]: sortIds(byRun, [...ids, merged.runId]) };
  return { byRun, byTask };
}

/** 一批运行写入（对账 / 首屏回灌）。 */
export function upsertAgentRuns(index: AgentRunsIndex, runs: readonly AgentRunSummary[]): AgentRunsIndex {
  let next = index;
  for (const run of runs) next = upsertAgentRun(next, run);
  return next;
}

/** 某任务名下的运行（createdAt 升序）。 */
export function agentRunsOfTask(index: AgentRunsIndex, taskId: string): AgentRunSummary[] {
  return (index.byTask[taskId] ?? []).map((id) => index.byRun[id]).filter((run): run is AgentRunSummary => run !== undefined);
}

/**
 * 管理 WS 帧 → 运行事件（`{ type: 'agent_run.event', data: AgentRunEvent }`）；
 * 非 JSON / 别的帧型 / 缺 run.runId、run.taskId、run.status 或状态 / 事件类型不认识的残帧一律 undefined（同一 socket 上还有别的推送）。
 */
export function parseAgentRunEventFrame(raw: unknown): AgentRunEvent | undefined {
  let frame: unknown = raw;
  if (typeof raw === 'string') {
    try {
      frame = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  if (typeof frame !== 'object' || frame === null) return undefined;
  const { type, data } = frame as { type?: unknown; data?: unknown };
  if (type !== WS_MSG_AGENT_RUN_EVENT || typeof data !== 'object' || data === null) return undefined;
  const event = data as Partial<AgentRunEvent>;
  if (typeof event.type !== 'string' || !EVENT_TYPES.includes(event.type as AgentRunEventType)) return undefined;
  const run = event.run;
  if (typeof run !== 'object' || run === null) return undefined;
  if (typeof run.runId !== 'string' || run.runId === '' || typeof run.taskId !== 'string' || run.taskId === '') return undefined;
  if (typeof run.status !== 'string' || !STATUSES.includes(run.status as AgentRunStatus)) return undefined;
  if (typeof run.createdAt !== 'number') return undefined;
  return { type: event.type as AgentRunEventType, run, ts: typeof event.ts === 'number' ? event.ts : Date.now() };
}

interface AgentRunsState extends AgentRunsIndex {
  upsertRun(run: AgentRunSummary): void;
  applyEvent(event: AgentRunEvent): void;
  /** GET /agent-runner/runs?taskId= 的结果回灌（active + recent 一并写入）。 */
  hydrateTask(taskId: string, list: Pick<AgentRunList, 'active' | 'recent'>): void;
  reset(): void;
}

export const useAgentRunsStore = create<AgentRunsState>()((set) => ({
  ...EMPTY_AGENT_RUNS,
  upsertRun: (run) => set((state) => upsertAgentRun(state, run)),
  applyEvent: (event) => set((state) => upsertAgentRun(state, event.run)),
  hydrateTask: (_taskId, list) => set((state) => upsertAgentRuns(state, [...list.active, ...list.recent])),
  reset: () => set({ ...EMPTY_AGENT_RUNS }),
}));

/** 某任务名下的运行（组件里用；选 byTask 条目与 byRun 两个稳定引用，再组装）。 */
export function useAgentRunsOfTask(taskId: string): AgentRunSummary[] {
  const ids = useAgentRunsStore((state) => state.byTask[taskId]);
  const byRun = useAgentRunsStore((state) => state.byRun);
  return (ids ?? []).map((id) => byRun[id]).filter((run): run is AgentRunSummary => run !== undefined);
}
