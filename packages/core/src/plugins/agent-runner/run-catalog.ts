/**
 * 子智能体运行目录：列表 / 详情 / 单独取消（AgentRunnerGateway.listRuns / getRun / cancelRun 的实现，大脑工具与 admin-server 共用）。
 *
 * - 排队中 / 运行中：本进程登记（跨会话、跨后台任务）；库里登记宿主是另一个还活着的进程的行 = 另一个实例在跑（只读）；
 * - 最近结束：executor_runs（含升级前的旧行、上次意外中断的行）；
 * - 每次列表 / 详情顺手核对一遍「登记宿主已经不在」的行并标成 interrupted（不只在启动时）。
 * 取消只停这一个运行：排队中的出队，运行中的走现有取消链路（ACP session/cancel、进程组 SIGINT → SIGTERM → SIGKILL），
 * 挂起的提问卡 / 授权卡当场撤回；所属后台任务不受影响（它的 run_agent 拿到「被单独停止」的结果）。
 */
import type {
  AgentRunCancelInfo,
  AgentRunCancelOptions,
  AgentRunCancelResult,
  AgentRunCountsByTask,
  AgentRunDetail,
  AgentRunList,
  AgentRunListQuery,
  AgentRunSummary,
  AgentRunTaskCounts,
} from '@cpmo/protocol';
import { processAlive } from '../../services/executor';
import type { AgentRunStore, StoredAgentRun } from './run-store';
import { liveDetail, liveSummary, RUN_STATUS_LABELS, storedDetail, storedSummary, type LiveRunState } from './run-views';

/** 「最近结束」默认 / 最多条数。 */
export const RECENT_RUNS_DEFAULT = 10;
export const RECENT_RUNS_MAX = 50;

export interface RunCatalogHost {
  /** 本进程登记的运行（排队中 + 运行中）。 */
  live(): Iterable<LiveRunState>;
  liveRun(runId: string): LiveRunState | undefined;
  /** 排队中的前面还有几个。 */
  queueAhead(runId: string): number | undefined;
  store: AgentRunStore;
  /** 档位名 → 展示名。 */
  labelOf(profile: string): string;
  /** 后台任务派出的子任务 id（scope=task 时把子任务里的运行也算进来）。 */
  subtaskIds(taskId: string): string[];
  maxConcurrent(): number;
  /** 停掉一个运行（登记取消信息、中止、撤回卡片、进度里说明）。 */
  stop(runId: string, cancel: AgentRunCancelInfo): void;
  /** 所属后台任务的请求原文（进程内的运行：brain.observe；任务不在台账里 undefined）。 */
  requestOf?(taskId: string): string | undefined;
  now?(): number;
}

function matches(run: { profile: string; taskId: string; sessionId?: string }, query: AgentRunListQuery, taskIds: Set<string> | undefined): boolean {
  if (query.profile !== undefined && run.profile !== query.profile) return false;
  if (query.sessionId !== undefined && run.sessionId !== query.sessionId) return false;
  if (taskIds !== undefined && !taskIds.has(run.taskId)) return false;
  return true;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return RECENT_RUNS_DEFAULT;
  return Math.max(1, Math.min(RECENT_RUNS_MAX, Math.floor(limit)));
}

export class RunCatalog {
  constructor(private readonly host: RunCatalogHost) {}

  private now(): number {
    return this.host.now?.() ?? Date.now();
  }

  private requestOf(run: LiveRunState): string | undefined {
    return this.host.requestOf?.(run.identity.taskId);
  }

  /** 标记登记宿主已不在的未结束行；返回另一实例在跑的行。 */
  private foreignActive(): StoredAgentRun[] {
    const owned = (runId: string): boolean => this.host.liveRun(runId) !== undefined;
    this.host.store.sweepInterrupted(owned, processAlive, this.now());
    return this.host.store.listActive().filter((run) => !owned(run.runId));
  }

  list(query: AgentRunListQuery = {}): AgentRunList {
    const now = this.now();
    const taskIds = query.taskId !== undefined ? new Set([query.taskId, ...this.host.subtaskIds(query.taskId)]) : undefined;
    const live = [...this.host.live()].filter((run) => matches({ ...run.identity }, query, taskIds));
    const running = live.filter((run) => run.state === 'running').sort((a, b) => (a.startedAt ?? a.createdAt) - (b.startedAt ?? b.createdAt));
    const queued = live.filter((run) => run.state === 'queued').sort((a, b) => a.createdAt - b.createdAt);
    const active: AgentRunSummary[] = [
      ...running.map((run) => liveSummary(run, now, undefined, this.requestOf(run))),
      ...queued.map((run) => liveSummary(run, now, this.host.queueAhead(run.identity.runId), this.requestOf(run))),
      ...this.foreignActive()
        .filter((run) => matches(run, query, taskIds))
        .map((run) => storedSummary(run, now, this.host.labelOf, true)),
    ];
    const recent = this.host.store
      .listRecent({
        limit: clampLimit(query.limit),
        ...(query.profile !== undefined ? { profile: query.profile } : {}),
        ...(query.sessionId !== undefined ? { sessionId: query.sessionId } : {}),
        ...(taskIds !== undefined ? { taskIds: [...taskIds] } : {}),
      })
      .map((run) => storedSummary(run, now, this.host.labelOf));
    return { active, recent, maxConcurrent: this.host.maxConcurrent(), generatedAt: now };
  }

  /**
   * 按所属任务聚合计数：库里一条 GROUP BY（本进程登记的运行受理时就落了行，已含在内；另一实例的行也算）；
   * 库不可用时只按进程内登记数。顺手把登记宿主已不在的行标成 interrupted，免得「在跑」虚高。
   */
  countsByTask(): AgentRunCountsByTask {
    const now = this.now();
    this.foreignActive();
    const stored = this.host.store.countsByTask();
    const counts: Record<string, AgentRunTaskCounts> = {};
    if (stored !== undefined) {
      for (const [taskId, entry] of stored) counts[taskId] = { ...entry };
    } else {
      for (const run of this.host.live()) {
        const entry = (counts[run.identity.taskId] ??= { active: 0, total: 0, failed: 0 });
        entry.total += 1;
        entry.active += 1;
      }
    }
    return { counts, generatedAt: now };
  }

  get(runId: string): AgentRunDetail | undefined {
    const now = this.now();
    const live = this.host.liveRun(runId);
    if (live !== undefined) return liveDetail(live, now, this.host.queueAhead(runId), this.requestOf(live));
    const foreign = this.foreignActive().find((run) => run.runId === runId);
    if (foreign !== undefined) return storedDetail(foreign, now, this.host.labelOf, true);
    const stored = this.host.store.get(runId);
    return stored !== undefined ? storedDetail(stored, now, this.host.labelOf) : undefined;
  }

  cancel(runId: string, options: AgentRunCancelOptions): AgentRunCancelResult {
    const now = this.now();
    const live = this.host.liveRun(runId);
    if (live !== undefined) {
      const state = live.state === 'queued' ? 'dequeued' : 'stopping';
      // 已经在停（重复调用）：不再改写「谁停的」
      if (live.cancel === undefined) {
        const reason = options.reason?.trim();
        this.host.stop(runId, { by: options.by, ...(reason !== undefined && reason !== '' ? { reason: reason.slice(0, 300) } : {}), at: now });
      }
      return { ok: true, state, run: liveSummary(live, now, this.host.queueAhead(runId), this.requestOf(live)) };
    }
    const foreign = this.foreignActive().find((run) => run.runId === runId);
    if (foreign !== undefined) {
      return {
        ok: false,
        reason: 'other-instance',
        message: `${runId} 在另一个 CPM-o Desktop 实例里运行（宿主进程 ${foreign.hostPid ?? '未知'}），这里停不了；请到那个实例里停。`,
        run: storedSummary(foreign, now, this.host.labelOf, true),
      };
    }
    const stored = this.host.store.get(runId);
    if (stored === undefined) {
      return { ok: false, reason: 'not-found', message: `没有找到子智能体运行 ${runId}（run_id 形如 ar_xxxxxxxx，可以先用 agent_status 查看）。` };
    }
    return {
      ok: false,
      reason: 'finished',
      message: `${runId} 已经结束（${RUN_STATUS_LABELS[stored.status]}），不用再停。`,
      run: storedSummary(stored, now, this.host.labelOf),
    };
  }
}
