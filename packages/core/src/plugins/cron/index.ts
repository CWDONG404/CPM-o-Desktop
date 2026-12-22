/**
 * cron 插件 —— 定时任务中心（三种任务形态 + 常驻调度；到点由任务模型以 prompt 发起后台任务）。
 *
 * 任务形态（三选一）：
 * - expr：cron 表达式（croner 解析，nextRun 计算）；
 * - intervalMs（+ 可选 startAt）：固定间隔，触发槽位恒为 startAt + n×intervalMs
 *   —— 绝对时间对齐：last_run_at 记录"计划槽位时刻"而非实际触发墙钟，防漂移；
 * - onceAt：一次性任务，触发后自动停用。
 *
 * 常驻调度：单 timer 链 —— 每次臂定时到最近槽位（上限 CRON_MAX_TIMER_DELAY_MS 定期
 * 醒来对账），到点触发全部到期任务后重臂；长停机漏掉多个槽位时只补触发一次
 * （对齐到最近一个 ≤ now 的槽位，不重放历史）。
 *
 * 启动恢复：start() 时把"已过期且未触发的一次性任务"标记停用（missed，不补触发），
 * 其余任务照常进调度；周期任务按 last_run_at 无缝续跑。自动启动挂在 cordis 'ready' 上——
 * 开机补触发发生在所有插件（brain、rule-gate）就位之后，不会因装配顺序漏执行、漏规则。
 *
 * 到点执行：任务模型（brain.delegateCron）以 prompt 发起一个后台任务——来源标 cron、挂 jobId（last_task_id 记最近一次）；
 * 不挂会话、没有前台调用可回填（红线 §14.8）。会话进行中做完时由前台通知器「无管道收尾」念一句
 * （standalone 方言 × 总开关），否则只在界面提醒；没有会话时界面在下次会话提醒。
 * 同一定时任务上一轮发起的任务还没收尾 → 本轮跳过不叠跑（槽位照样消耗）；brain 缺席 / 发起失败只记账，不重试。
 *
 * 触发产物：AgentBus topic 'cron'（summary 一句话，body_ref = job id；执行与否都照发，供 schedule 规则叠加）+
 * metrics 'cron_fired'（可选注入，value = 触发延迟 ms，payload = { outcome, taskId? }）+ 流水账 cron.fired。
 */
import { randomUUID } from 'node:crypto';
import { Context } from 'cordis';
import { Cron } from 'croner';
import { z } from 'zod';
import { BUS_PRIORITY, toAdminValidationError, type CronGateway } from '@cpmo/protocol';
import {
  BUS_TOPIC_CRON,
  CRON_CATCHUP_SCAN_LIMIT,
  CRON_MAX_TIMER_DELAY_MS,
  METRIC_KIND_CRON_FIRED,
} from '../../constants';
// 类型侧引入以激活 Context 模块增强（ctx.brain / ctx.traceLog；两者都是可选依赖，调用时现取）
import type {} from '../brain';
import type {} from '../trace-log';

declare module 'cordis' {
  interface Context {
    cron: CronCenter;
  }
}

export interface CronJob {
  id: string;
  /** cron 表达式（与 onceAt / intervalMs 三选一）。 */
  expr: string | null;
  /** 一次性任务触发时刻（epoch ms）。 */
  onceAt: number | null;
  /** 固定间隔（ms）；槽位 = startAt + n×intervalMs（n ≥ 1）。 */
  intervalMs: number | null;
  /** 间隔任务对齐基点（epoch ms；缺省为创建时刻）。 */
  startAt: number | null;
  prompt: string;
  enabled: boolean;
  /** 上次触发对应的"计划槽位时刻"（非实际墙钟——绝对对齐防漂移）。 */
  lastRunAt: number | null;
  /** 最近一次到点发起的后台任务（上一轮没做完而跳过的那次不改它）；还没发起过时缺省。 */
  lastTaskId?: string;
  createdAt: number;
}

/**
 * 一次到点的执行结果（metrics cron_fired 的 payload.outcome / 流水账 cron.fired）：
 * started = 已发起后台任务；skipped = 上一轮发起的任务还没收尾，本轮不叠跑；
 * no_brain = 任务模型未装配；failed = 发起时出错（只记账，不重试——槽位已消耗）。
 */
export type CronFireOutcome = 'started' | 'skipped' | 'no_brain' | 'failed';

const cronJobInputSchema = z
  .object({
    expr: z.string().min(1).optional(),
    onceAt: z.number().int().positive().optional(),
    intervalMs: z.number().int().positive().optional(),
    startAt: z.number().int().positive().optional(),
    prompt: z.string().min(1),
  })
  .refine((v) => [v.expr, v.onceAt, v.intervalMs].filter((x) => x !== undefined).length === 1, {
    message: 'expr / onceAt / intervalMs 三选一',
  })
  .refine((v) => v.startAt === undefined || v.intervalMs !== undefined, {
    message: 'startAt 仅配合 intervalMs 使用',
  });

export type CronJobInput = z.input<typeof cronJobInputSchema>;

interface CronRow {
  id: string;
  expr: string | null;
  once_at: number | null;
  interval_ms: number | null;
  start_at: number | null;
  prompt: string;
  enabled: number;
  last_run_at: number | null;
  /** 插件私有列（migrateColumns 补列；老库行为 NULL）。 */
  last_task_id: string | null;
  created_at: number;
}

function toJob(row: CronRow): CronJob {
  return {
    id: row.id,
    expr: row.expr,
    onceAt: row.once_at,
    intervalMs: row.interval_ms,
    startAt: row.start_at,
    prompt: row.prompt,
    enabled: row.enabled === 1,
    lastRunAt: row.last_run_at,
    ...(row.last_task_id !== null && row.last_task_id !== undefined ? { lastTaskId: row.last_task_id } : {}),
    createdAt: row.created_at,
  };
}

export class CronCenter {
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  /** cron 表达式解析缓存（表达式 → croner 实例，仅作 nextRun 计算，不自调度）。 */
  private readonly patterns = new Map<string, Cron>();

  constructor(private readonly ctx: Context) {
    this.migrateColumns();
  }

  /** 插件私有列迁移（interval_ms / start_at / last_task_id；幂等，老库无损）。 */
  private migrateColumns(): void {
    const cols = new Set(
      (this.ctx.sqlite.db.prepare('PRAGMA table_info(cron_jobs)').all() as Array<{ name: string }>).map(
        (col) => col.name,
      ),
    );
    if (!cols.has('interval_ms')) this.ctx.sqlite.db.exec('ALTER TABLE cron_jobs ADD COLUMN interval_ms INTEGER');
    if (!cols.has('start_at')) this.ctx.sqlite.db.exec('ALTER TABLE cron_jobs ADD COLUMN start_at INTEGER');
    if (!cols.has('last_task_id')) this.ctx.sqlite.db.exec('ALTER TABLE cron_jobs ADD COLUMN last_task_id TEXT');
  }

  /** 表达式解析（缓存复用）；非法表达式抛错（croner 构造即校验）。 */
  private pattern(expr: string): Cron {
    const cached = this.patterns.get(expr);
    if (cached) return cached;
    let parsed: Cron;
    try {
      parsed = new Cron(expr); // 无回调：仅作 nextRun 计算器，不自调度
    } catch (error) {
      throw new Error(`非法 cron 表达式 "${expr}"：${String(error instanceof Error ? error.message : error)}`);
    }
    this.patterns.set(expr, parsed);
    return parsed;
  }

  // ─── CRUD ───────────────────────────────────────────────

  create(input: CronJobInput): CronJob {
    const parsed = cronJobInputSchema.parse(input);
    if (parsed.expr !== undefined) this.pattern(parsed.expr); // 建任务前先校验表达式
    const now = Date.now();
    const job: CronJob = {
      id: `cron_${randomUUID().slice(0, 8)}`,
      expr: parsed.expr ?? null,
      onceAt: parsed.onceAt ?? null,
      intervalMs: parsed.intervalMs ?? null,
      startAt: parsed.intervalMs !== undefined ? (parsed.startAt ?? now) : null,
      prompt: parsed.prompt,
      enabled: true,
      lastRunAt: null,
      createdAt: now,
    };
    this.ctx.sqlite.db
      .prepare(
        `INSERT INTO cron_jobs (id, expr, once_at, interval_ms, start_at, prompt, enabled, last_run_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, NULL, ?)`,
      )
      .run(job.id, job.expr, job.onceAt, job.intervalMs, job.startAt, job.prompt, job.createdAt);
    this.arm();
    return job;
  }

  remove(id: string): boolean {
    const removed = this.ctx.sqlite.db.prepare('DELETE FROM cron_jobs WHERE id = ?').run(id).changes > 0;
    if (removed) this.arm();
    return removed;
  }

  /**
   * 更新任务定义（管理面 PUT）：schedule 三选一重校验；enabled/created_at 保持不动，
   * last_run_at 归零 —— 触发槽位按新定义重新对齐（旧账不迁移，防新旧定义混算）。
   */
  update(id: string, input: CronJobInput): CronJob | undefined {
    if (this.get(id) === undefined) return undefined;
    const parsed = cronJobInputSchema.parse(input);
    if (parsed.expr !== undefined) this.pattern(parsed.expr); // 落库前先校验表达式
    const startAt = parsed.intervalMs !== undefined ? (parsed.startAt ?? Date.now()) : null;
    this.ctx.sqlite.db
      .prepare(
        `UPDATE cron_jobs SET expr = ?, once_at = ?, interval_ms = ?, start_at = ?, prompt = ?, last_run_at = NULL
         WHERE id = ?`,
      )
      .run(parsed.expr ?? null, parsed.onceAt ?? null, parsed.intervalMs ?? null, startAt, parsed.prompt, id);
    this.arm();
    return this.get(id);
  }

  get(id: string): CronJob | undefined {
    const row = this.ctx.sqlite.db.prepare('SELECT * FROM cron_jobs WHERE id = ?').get(id) as CronRow | undefined;
    return row ? toJob(row) : undefined;
  }

  list(): CronJob[] {
    const rows = this.ctx.sqlite.db.prepare('SELECT * FROM cron_jobs ORDER BY created_at DESC').all() as CronRow[];
    return rows.map(toJob);
  }

  // ─── 暂停 / 恢复 ────────────────────────────────────────

  pause(id: string): boolean {
    const changed =
      this.ctx.sqlite.db.prepare('UPDATE cron_jobs SET enabled = 0 WHERE id = ? AND enabled = 1').run(id).changes > 0;
    if (changed) this.arm();
    return changed;
  }

  resume(id: string): boolean {
    const job = this.get(id);
    if (!job || job.enabled) return false;
    if (job.onceAt !== null && job.lastRunAt !== null) return false; // 已触发的一次性任务不可恢复
    this.ctx.sqlite.db.prepare('UPDATE cron_jobs SET enabled = 1 WHERE id = ?').run(id);
    this.arm();
    return true;
  }

  // ─── next-run 计算（绝对时间对齐） ──────────────────────

  /**
   * 任务的下一个计划槽位（epoch ms；不含 enabled 判断之外的墙钟状态）。
   * 已过期未触发的槽位返回其本身（≤ now 即"到期"）。
   */
  private candidateAt(job: CronJob): number | null {
    if (job.onceAt !== null) {
      return job.lastRunAt !== null ? null : job.onceAt;
    }
    const from = job.lastRunAt ?? job.createdAt;
    if (job.intervalMs !== null) {
      const base = job.startAt ?? job.createdAt;
      const n = from < base ? 1 : Math.floor((from - base) / job.intervalMs) + 1;
      return base + n * job.intervalMs;
    }
    if (job.expr !== null) {
      return this.pattern(job.expr).nextRun(new Date(from))?.getTime() ?? null;
    }
    return null;
  }

  /** 下一次触发时刻（enabled 任务；from 仅用于测试观察，缺省取任务自身状态）。 */
  nextRun(id: string): number | null {
    const job = this.get(id);
    if (!job || !job.enabled) return null;
    return this.candidateAt(job);
  }

  /** 长停机补算：对齐到最近一个 ≤ now 的槽位（不重放历史，只补触发一次）。 */
  private latestDueSlot(job: CronJob, now: number): number | null {
    const first = this.candidateAt(job);
    if (first === null || first > now) return null;
    if (job.onceAt !== null) return first;
    if (job.intervalMs !== null) {
      const base = job.startAt ?? job.createdAt;
      return base + Math.floor((now - base) / job.intervalMs) * job.intervalMs;
    }
    // expr：沿 nextRun 前进到最后一个 ≤ now 的槽位（迭代有上限）
    const pattern = this.pattern(job.expr!);
    let slot: number = first;
    for (let i = 0; i < CRON_CATCHUP_SCAN_LIMIT; i++) {
      const next: number | undefined = pattern.nextRun(new Date(slot))?.getTime();
      if (next === undefined || next > now) break;
      slot = next;
    }
    return slot;
  }

  // ─── 常驻调度 ───────────────────────────────────────────

  /** 启动调度（含启动恢复：过期未触发的一次性任务标记停用，不补触发）。 */
  start(now: number = Date.now()): void {
    this.ctx.sqlite.db
      .prepare('UPDATE cron_jobs SET enabled = 0 WHERE once_at IS NOT NULL AND once_at <= ? AND last_run_at IS NULL AND enabled = 1')
      .run(now);
    this.started = true;
    this.arm();
  }

  stop(): void {
    this.started = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * 重臂：定时到最近槽位（绝对时刻差，非固定 interval —— 防漂移）。
   * 算不出槽位的坏任务（库里手改出的非法表达式）跳过，不挡别的任务；到点那一拍不管 runDue 出什么事都重臂，定时器链不断。
   */
  private arm(): void {
    if (!this.started) return;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const now = Date.now();
    let earliest: number | null = null;
    for (const job of this.list()) {
      if (!job.enabled) continue;
      let at: number | null;
      try {
        at = this.candidateAt(job);
      } catch {
        continue;
      }
      if (at !== null && (earliest === null || at < earliest)) earliest = at;
    }
    if (earliest === null) return;
    const delay = Math.min(Math.max(earliest - now, 0), CRON_MAX_TIMER_DELAY_MS);
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.runDue(Date.now());
      } finally {
        this.arm();
      }
    }, delay);
    this.timer.unref?.();
  }

  /**
   * 触发全部到期任务，返回触发数（调度 tick 与测试共用）。
   * 逐个隔离：一个任务出错（表达式坏了、落库失败…）只记一笔，不影响其他任务，也不打断定时器链。
   */
  runDue(now: number = Date.now()): number {
    let fired = 0;
    for (const job of this.list()) {
      if (!job.enabled) continue;
      try {
        const slot = this.latestDueSlot(job, now);
        if (slot === null) continue;
        this.fire(job, slot, now);
        fired += 1;
      } catch (error) {
        this.ctx.logger?.warn?.('cron job %s fire failed: %s', job.id, String(error));
        this.ctx.traceLog?.append('cron.fire.failed', `定时任务 ${job.id} 到点处理出错：${String(error).slice(0, 200)}`, {
          jobId: job.id,
        });
      }
    }
    return fired;
  }

  /**
   * 触发一个任务：
   * ① 落槽位时刻（一次性任务停用）——放最前：后面任何一步失败都不会让同一槽位再触发；
   * ② 执行：任务模型以 prompt 发起后台任务（brain 缺席 = no_brain；上一轮没收尾 = skipped；出错 = failed）；
   * ③ 上总线（照旧：summary / source / body_ref 不变，schedule 规则据此叠加）；④ 打指标；⑤ 记流水账。
   */
  private fire(job: CronJob, scheduledAt: number, now: number): CronFireOutcome {
    if (job.onceAt !== null) {
      this.ctx.sqlite.db.prepare('UPDATE cron_jobs SET last_run_at = ?, enabled = 0 WHERE id = ?').run(scheduledAt, job.id);
    } else {
      this.ctx.sqlite.db.prepare('UPDATE cron_jobs SET last_run_at = ? WHERE id = ?').run(scheduledAt, job.id);
    }
    const { outcome, taskId, error } = this.execute(job);
    this.ctx.bus.publish({
      topic: BUS_TOPIC_CRON,
      priority: BUS_PRIORITY.NORMAL,
      summary: `定时任务触发：${job.prompt.slice(0, 40)}`,
      source: 'cron',
      body_ref: job.id,
    });
    // metrics 可选注入：value = 触发延迟（实际触发 − 计划槽位）；payload.taskId = 本轮发起的（skipped 时 = 挡住本轮的那个）任务
    this.ctx.metrics?.record({
      kind: METRIC_KIND_CRON_FIRED,
      refId: job.id,
      value: now - scheduledAt,
      payload: { outcome, ...(taskId !== undefined ? { taskId } : {}) },
    });
    this.ctx.traceLog?.append('cron.fired', fireSummary(job.id, outcome, taskId, error), {
      jobId: job.id,
      scheduledAt,
      outcome,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(error !== undefined ? { error } : {}),
    });
    return outcome;
  }

  /** 到点执行：经任务模型发起后台任务（brain 是可选依赖，按次现取）；发起成功记 last_task_id。 */
  private execute(job: CronJob): { outcome: CronFireOutcome; taskId?: string; error?: string } {
    const brain = this.ctx.brain;
    if (brain === undefined) return { outcome: 'no_brain' };
    let started: { task: { id: string }; skipped: boolean };
    try {
      started = brain.delegateCron({ id: job.id, prompt: job.prompt });
    } catch (error) {
      return { outcome: 'failed', error: String(error instanceof Error ? error.message : error).slice(0, 200) };
    }
    if (started.skipped) return { outcome: 'skipped', taskId: started.task.id };
    try {
      this.ctx.sqlite.db.prepare('UPDATE cron_jobs SET last_task_id = ? WHERE id = ?').run(started.task.id, job.id);
    } catch (error) {
      // 旁路：任务已发起，只是「最近一次」指针没记上
      this.ctx.logger?.warn?.('cron job %s last_task_id write failed: %s', job.id, String(error));
    }
    return { outcome: 'started', taskId: started.task.id };
  }
}

/** 流水账 cron.fired 的一句话（按执行结果）。 */
function fireSummary(jobId: string, outcome: CronFireOutcome, taskId: string | undefined, error: string | undefined): string {
  switch (outcome) {
    case 'started':
      return `定时任务 ${jobId} 到点：已发起后台任务 ${taskId ?? ''}`.trimEnd();
    case 'skipped':
      return `定时任务 ${jobId} 到点：上一轮发起的任务 ${taskId ?? ''} 还没做完，本轮跳过`;
    case 'no_brain':
      return `定时任务 ${jobId} 到点：任务模型未装配，没有执行`;
    case 'failed':
      return `定时任务 ${jobId} 到点：发起后台任务失败（${error ?? '未知错误'}）`;
  }
}

// ─── 管理面写网关（admin-server 注入；zod/表达式校验折叠为 AdminValidationError） ───

/** cron 写网关：POST/PUT/DELETE /api/v1/cron + /:id/pause|resume 的实现面。 */
export function createCronGateway(center: CronCenter): CronGateway {
  return {
    list: () => center.list(),
    get: (id) => center.get(id),
    create: (input) => {
      try {
        return center.create(input as CronJobInput);
      } catch (error) {
        throw toAdminValidationError(error, 'cron 任务校验失败');
      }
    },
    update: (id, input) => {
      try {
        return center.update(id, input as CronJobInput);
      } catch (error) {
        throw toAdminValidationError(error, 'cron 任务校验失败');
      }
    },
    remove: (id) => center.remove(id),
    pause: (id) => center.pause(id),
    resume: (id) => center.resume(id),
  };
}

export interface CronPluginConfig {
  /** 装配后是否立即启动常驻调度（测试可关，手动 start）。默认 true。 */
  autoStart?: boolean;
}

export const name = 'cron';
/**
 * brain / traceLog 为可选依赖：调用时按 this.ctx.brain / this.ctx.traceLog 现取（cordis 3.18 只有 required
 * 依赖变化才重载插件，可选依赖晚到 / 重载不会重建定时中心）；brain 缺席时到点只记账（outcome=no_brain）。
 */
export const inject = {
  sqlite: { required: true },
  bus: { required: true },
  metrics: { required: false },
  brain: { required: false },
  traceLog: { required: false },
};

export function apply(ctx: Context, config: CronPluginConfig = {}): void {
  const center = new CronCenter(ctx);
  ctx.provide('cron', center);
  // 'ready'：所有插件（brain、rule-gate）装配完再启动——开机补触发不会因为装配顺序漏执行、漏规则。
  // 上下文已经 ready（运行中热装配）时 cordis 会立即调用。
  if (config.autoStart !== false) ctx.on('ready', () => center.start());
  ctx.on('dispose', () => center.stop());
}
