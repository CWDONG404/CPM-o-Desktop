/**
 * 过程组（Codex 式收纳）的纯函数层：把活动流里的过程项——模型思考（think）、「已转入后台任务」芯片（delegated）、
 * 后台中间消息（backstage）、「后台已返回」标记（returned）——收纳成一组一行；话语 / 语音段 / 卡片 / 内容块 /
 * 画布 / 系统提示 / 时间分隔线原样保留。渲染（三态组头 + 展开体）在 components/workspace/ProcessGroupView.tsx。
 *
 * 归组规则：
 * 1. 同一 delegationId 的 delegated / backstage / returned 归一组，组 id `g-<delegationId>`，位置 = 首条的位置
 *    （通常是芯片；200 条截断丢了芯片时以首条中间消息建组）。后到的中间消息并入组内，不在流尾另起行。
 * 2. think 与其后紧邻（中间无非过程项）**新建**的委派组合并（「想→派」同一回合）；中间若只是已有组的后续消息
 *    （交错到达），思考继续等下一个新组；遇到非过程项或流尾则自成思考组 `g-think-<首条 think id>`。
 * 3. 组状态：latestStatusById 优先 → 否则 returned.status → 有芯片 / 中间消息（委派存在）按 running →
 *    有 open 的 think 为 thinking → 其余 idle。live = queued / running / cancelling / thinking。
 * 4. 耗时：终态 = 终态时刻（返回标记 ts，缺则末条 ts）− 首条 ts；live = now − 首条 ts。
 *
 * 单测：apps/admin-web/test/process-groups.test.ts
 */
import type { BrainTaskProgress, DelegationUpdateStatus } from '@cpmo/protocol';
import type { ActivityBackstage, ActivityDelegated, ActivityEntry, ActivityReturned, ActivityThink, ProcessItem } from './activity';

export type ProcessGroupStatus = DelegationUpdateStatus | 'thinking' | 'idle';

const LIVE_STATUSES: ReadonlySet<ProcessGroupStatus> = new Set(['queued', 'running', 'cancelling', 'thinking']);

/** 展开体里一行一步的条目（思考与中间消息按流内顺序交错）。 */
export type ProcessStep = ActivityThink | ActivityBackstage;

export interface ProcessGroup {
  kind: 'process';
  /** `g-<delegationId>` 或 `g-think-<首条 think id>`。 */
  id: string;
  /** 组锚点 = 首条过程项时刻（流内位置据此排序；后到的消息不让组浮动）。 */
  ts: number;
  /** 组内最后一条的时刻（时间轴定位落在组内时命中本组）。 */
  endTs: number;
  /** 委派组才有；思考组缺省。 */
  delegationId?: string;
  /** 任务原话（芯片摘要）；缺芯片时为 ''，由调用方按 delegationEvents 补。 */
  title: string;
  status: ProcessGroupStatus;
  live: boolean;
  /** 步骤（思考 + 中间消息，按流内顺序）。 */
  steps: ProcessStep[];
  /** 最后一条中间消息（折叠态实时摘要用）。 */
  lastStep?: ActivityBackstage;
  /** 最新结构化进度（阶段 / 工具 / 轮次 / 子任务）。 */
  progress?: BrainTaskProgress;
  elapsedMs: number;
  /** 终态结论（返回标记：摘要 / 状态 / 是否会话结束后才落终态=未口播）。 */
  conclusion?: { summary: string; status: ActivityReturned['status']; afterEnd: boolean };
  /** 组里有仍在流式到达的思考。 */
  thinkingOpen: boolean;
}

export type FeedEntry = Exclude<ActivityEntry, ProcessItem> | ProcessGroup;

export function isProcessItem(item: ActivityEntry): item is ProcessItem {
  return item.kind === 'think' || item.kind === 'delegated' || item.kind === 'backstage' || item.kind === 'returned';
}

/** 组装中的可变组（输出前定型）。 */
interface Draft {
  id: string;
  ts: number;
  endTs: number;
  delegationId?: string;
  delegated?: ActivityDelegated;
  returned?: ActivityReturned;
  steps: ProcessStep[];
}

export interface GroupProcessOptions {
  /** 缺芯片的委派组补标题（通常 = delegationTitleOf(delegationEvents, id) ?? 最新态摘要）。 */
  titleOf?: (delegationId: string) => string | undefined;
}

function finalize(draft: Draft, latestStatusById: ReadonlyMap<string, DelegationUpdateStatus>, now: number, options: GroupProcessOptions): ProcessGroup {
  const thinkingOpen = draft.steps.some((step) => step.kind === 'think' && step.open === true);
  const latest = draft.delegationId !== undefined ? latestStatusById.get(draft.delegationId) : undefined;
  const status: ProcessGroupStatus = latest ?? draft.returned?.status ?? (draft.delegationId !== undefined ? 'running' : thinkingOpen ? 'thinking' : 'idle');
  const live = LIVE_STATUSES.has(status);
  const settledAt = draft.returned?.ts ?? draft.endTs;
  let lastStep: ActivityBackstage | undefined;
  let progress: BrainTaskProgress | undefined;
  for (const step of draft.steps) {
    if (step.kind !== 'backstage') continue;
    lastStep = step;
    if (step.progress !== undefined) progress = step.progress;
  }
  const title = draft.delegated?.summary ?? (draft.delegationId !== undefined ? (options.titleOf?.(draft.delegationId) ?? '') : '');
  return {
    kind: 'process',
    id: draft.id,
    ts: draft.ts,
    endTs: draft.endTs,
    ...(draft.delegationId !== undefined ? { delegationId: draft.delegationId } : {}),
    title,
    status,
    live,
    steps: draft.steps,
    ...(lastStep !== undefined ? { lastStep } : {}),
    ...(progress !== undefined ? { progress } : {}),
    elapsedMs: Math.max(0, (live ? now : settledAt) - draft.ts),
    ...(draft.returned !== undefined ? { conclusion: { summary: draft.returned.summary, status: draft.returned.status, afterEnd: draft.returned.afterEnd === true } } : {}),
    thinkingOpen,
  };
}

/**
 * 过程项收纳：输入 = insertTimeGaps(buildActivityFeed(...))（已按 ts 升序），输出保持原顺序，组落在首条过程项的位置。
 * now 只用于 live 组的耗时（回放页所有组都是终态，传什么都不影响）。
 */
export function groupProcess(
  entries: readonly ActivityEntry[],
  latestStatusById: ReadonlyMap<string, DelegationUpdateStatus>,
  now: number,
  options: GroupProcessOptions = {},
): FeedEntry[] {
  const out: Array<Exclude<ActivityEntry, ProcessItem> | Draft> = [];
  const byDelegation = new Map<string, Draft>();
  /** 还没找到归宿的连续思考（遇到新建的委派组并入，否则自成一组）。 */
  let pendingThinks: ActivityThink[] = [];

  const flushThinks = (): void => {
    const first = pendingThinks[0];
    if (first === undefined) return;
    out.push({ id: `g-think-${first.id}`, ts: first.ts, endTs: pendingThinks[pendingThinks.length - 1]!.ts, steps: pendingThinks });
    pendingThinks = [];
  };
  const groupFor = (delegationId: string, item: ProcessItem): Draft => {
    const existing = byDelegation.get(delegationId);
    if (existing !== undefined) return existing;
    // 新建组：紧邻其前的思考并进来（「想→派」），组锚点取思考的时刻
    const draft: Draft = { id: `g-${delegationId}`, ts: pendingThinks[0]?.ts ?? item.ts, endTs: item.ts, delegationId, steps: [...pendingThinks] };
    pendingThinks = [];
    byDelegation.set(delegationId, draft);
    out.push(draft);
    return draft;
  };

  for (const entry of entries) {
    if (!isProcessItem(entry)) {
      flushThinks();
      out.push(entry);
      continue;
    }
    if (entry.kind === 'think') {
      pendingThinks.push(entry);
      continue;
    }
    const draft = groupFor(entry.delegationId, entry);
    draft.endTs = Math.max(draft.endTs, entry.ts);
    if (entry.kind === 'delegated') draft.delegated ??= entry;
    else if (entry.kind === 'returned') draft.returned ??= entry;
    else draft.steps.push(entry);
  }
  flushThinks();

  return out.map((entry) => ('kind' in entry ? entry : finalize(entry, latestStatusById, now, options)));
}

/** 展开体里思考步数（组头「N 段」）。 */
export function thinkCount(group: ProcessGroup): number {
  return group.steps.filter((step) => step.kind === 'think').length;
}
