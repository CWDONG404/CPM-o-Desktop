/**
 * metrics 插件 —— 监控中心（architecture.md §12.5：性能是本项目第一目标，
 * 监控不是附属功能而是核心插件）。
 *
 * 职责：
 * - 指标事件落 SQLite metrics_events（环形保留 N 天，后台巡检清理）；
 * - 实时订阅（admin-server WS 推送入口）；
 * - event-loop lag 哨兵（音频时钟红线 §14.1 的哨兵：采样驻内存环，聚合落库）；
 * - 摘要统计（P50/P95/P99）、委派全链路 trace 聚合、阈值告警（阈值走配置中心）。
 *
 * 性能纪律：record() 是单条 prepared INSERT（µs 级），绝不 await、绝不阻塞
 * 小脑 push 循环；lag 原始样本只驻内存环，避免高频写库。
 */
import { Context } from 'cordis';
import { z } from 'zod';
import {
  DELEGATION_SEGMENT_KINDS,
  EMPTY_METRIC_STATS,
  METRIC_KIND,
  type DelegationTrace,
  type MetricAlert,
  type MetricEvent,
  type MetricRecordInput,
  type MetricStats,
  type MetricsGateway,
  type MetricsRecentQuery,
  type MetricsSummary,
} from '@cpmo/protocol';
import {
  METRICS_ALERT_DELEGATION_P50_MS,
  METRICS_ALERT_EVENT_LOOP_P99_MS,
  METRICS_ALERT_UNIT_RTT_P95_MS,
  METRICS_DEFAULT_RETENTION_DAYS,
  METRICS_DEFAULT_WINDOW_MS,
  METRICS_DELEGATIONS_DEFAULT_LIMIT,
  METRICS_DELEGATION_SCAN_LIMIT,
  METRICS_LAG_FLUSH_INTERVAL_MS,
  METRICS_LAG_RING_CAPACITY,
  METRICS_LAG_SAMPLE_INTERVAL_MS,
  METRICS_PURGE_INTERVAL_MS,
  METRICS_RECENT_DEFAULT_LIMIT,
} from '../../constants';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';

declare module 'cordis' {
  interface Context {
    metrics: MetricsCenter;
  }
}

const MS_PER_DAY = 86_400_000;
const MS_PER_MINUTE = 60_000;

interface MetricRow {
  id: number;
  ts: number;
  kind: string;
  session_id: string | null;
  ref_id: string | null;
  value: number | null;
  payload: string | null;
}

/** 监控配置面：告警阈值与保留期可调（实验期基线见 handoff 验收 §性能 3）。 */
export const metricsConfigSpec = defineConfigSpec({
  namespace: 'metrics',
  label: '监控',
  description: '指标保留期、event-loop lag 哨兵与告警阈值（阈值即实验期基线，可随实验调整）。',
  schema: z.object({
    retentionDays: z.number().int().min(1),
    windowMs: z.number().int().min(1_000),
    alertUnitRttP95Ms: z.number().min(1),
    alertDelegationP50Ms: z.number().min(1),
    alertEventLoopP99Ms: z.number().min(1),
    lagSampleIntervalMs: z.number().int().min(10),
    lagFlushIntervalMs: z.number().int().min(1_000),
  }),
  defaults: {
    retentionDays: METRICS_DEFAULT_RETENTION_DAYS,
    windowMs: METRICS_DEFAULT_WINDOW_MS,
    alertUnitRttP95Ms: METRICS_ALERT_UNIT_RTT_P95_MS,
    alertDelegationP50Ms: METRICS_ALERT_DELEGATION_P50_MS,
    alertEventLoopP99Ms: METRICS_ALERT_EVENT_LOOP_P99_MS,
    lagSampleIntervalMs: METRICS_LAG_SAMPLE_INTERVAL_MS,
    lagFlushIntervalMs: METRICS_LAG_FLUSH_INTERVAL_MS,
  },
  uiHints: {
    retentionDays: { label: '保留天数', help: '指标事件环形保留期，超期后台清理。', tier: 'common' },
    windowMs: { label: '统计窗口（ms）', help: '摘要与告警的默认统计窗口。', tier: 'common' },
    alertUnitRttP95Ms: { label: 'unit RTT P95 告警线（ms）', help: '超过即告警：时钟有掉拍风险。', tier: 'common' },
    alertDelegationP50Ms: { label: '后台任务端到端 P50 告警线（ms）', help: '超过即告警：后台任务链路过慢。', tier: 'common' },
    alertEventLoopP99Ms: { label: 'event-loop lag P99 告警线（ms）', help: '音频时钟哨兵，超过即红色告警。', tier: 'common' },
    lagSampleIntervalMs: { label: 'lag 采样间隔（ms）', help: 'event-loop 延迟采样频率（样本驻内存）。', tier: 'advanced' },
    lagFlushIntervalMs: { label: 'lag 聚合落库间隔（ms）', help: '每隔该时间写一条聚合样本入库。', tier: 'advanced' },
  },
});

/** 数值数组 → 分布统计（升序排序后按秩取分位）。 */
export function computeStats(values: readonly number[]): MetricStats {
  if (values.length === 0) return { ...EMPTY_METRIC_STATS };
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (p: number): number => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
  const sum = sorted.reduce((acc, item) => acc + item, 0);
  return {
    count: sorted.length,
    p50: pick(50),
    p95: pick(95),
    p99: pick(99),
    max: sorted[sorted.length - 1] ?? 0,
    avg: sum / sorted.length,
  };
}

export class MetricsCenter extends ConfigurablePlugin<typeof metricsConfigSpec.schema> {
  private readonly listeners: Array<(event: MetricEvent) => void> = [];
  private readonly gauges = new Map<string, number>();
  private readonly insertStmt;
  /** event-loop lag 内存环（近 10 分钟原始样本）。 */
  private lagRing: number[] = [];
  private lagFlushBuffer: number[] = [];
  private lagTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private purgeTimer: NodeJS.Timeout | null = null;

  constructor(ctx: Context) {
    super(ctx, metricsConfigSpec);
    this.insertStmt = ctx.sqlite.db.prepare(
      `INSERT INTO metrics_events (ts, kind, session_id, ref_id, value, payload)
       VALUES (@ts, @kind, @sessionId, @refId, @value, @payload)`,
    );
    this.purge();
    this.startSentinel();
    this.purgeTimer = setInterval(() => this.purge(), METRICS_PURGE_INTERVAL_MS);
    this.purgeTimer.unref?.();
    ctx.on('dispose', () => this.stop());
  }

  /** 配置热生效：重建 lag 哨兵定时器（采样/落库间隔变更即时生效）。 */
  protected override onConfigChanged(): void {
    this.startSentinel();
  }

  // ─── 记录与订阅 ────────────────────────────────────────────

  /**
   * 记录一条指标事件（同步 µs 级，不 await —— 不阻塞音频时钟）。
   * 永不抛错：监控是旁路，落库失败（如壳子已 stop、DB 已关）只丢本条，
   * 绝不反噬业务路径（联调实测踩过：stop 后在途任务补记崩掉进程）。
   */
  record(input: MetricRecordInput): MetricEvent {
    const event: MetricEvent = { ts: input.ts ?? Date.now(), ...input } as MetricEvent;
    try {
      this.insertStmt.run({
        ts: event.ts,
        kind: event.kind,
        sessionId: event.sessionId ?? null,
        refId: event.refId ?? null,
        value: event.value ?? null,
        payload: event.payload !== undefined ? JSON.stringify(event.payload) : null,
      });
    } catch {
      return event; // DB 不可用：丢弃本条，不通知订阅者
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 订阅者异常不拖累记录方
      }
    }
    return event;
  }

  subscribe(listener: (event: MetricEvent) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  /** 实时 gauge（delegation_running / fork 队列深度等由各插件上报）。 */
  setGauge(name: string, value: number): void {
    this.gauges.set(name, value);
  }

  // ─── event-loop lag 哨兵 ───────────────────────────────────

  private startSentinel(): void {
    if (this.lagTimer) clearInterval(this.lagTimer);
    if (this.flushTimer) clearInterval(this.flushTimer);
    const { lagSampleIntervalMs, lagFlushIntervalMs } = this.config;
    let expected = Date.now() + lagSampleIntervalMs;
    this.lagTimer = setInterval(() => {
      const lag = Math.max(0, Date.now() - expected);
      expected = Date.now() + lagSampleIntervalMs;
      this.lagRing.push(lag);
      if (this.lagRing.length > METRICS_LAG_RING_CAPACITY) this.lagRing.shift();
      this.lagFlushBuffer.push(lag);
    }, lagSampleIntervalMs);
    this.lagTimer.unref?.();
    this.flushTimer = setInterval(() => this.flushLag(), lagFlushIntervalMs);
    this.flushTimer.unref?.();
  }

  /** 聚合落库：一条事件代表一个 flush 窗口（value=max，payload 带分布）。 */
  private flushLag(): void {
    if (this.lagFlushBuffer.length === 0) return;
    const stats = computeStats(this.lagFlushBuffer);
    this.lagFlushBuffer = [];
    this.record({
      kind: METRIC_KIND.EVENT_LOOP_LAG,
      value: stats.max,
      payload: { p50: stats.p50, p99: stats.p99, avg: Math.round(stats.avg * 100) / 100, samples: stats.count },
    });
  }

  /** 实时 lag 分布（内存环，不查库）。 */
  eventLoopLagStats(): MetricStats {
    return computeStats(this.lagRing);
  }

  // ─── 查询与统计 ────────────────────────────────────────────

  statsFor(kind: string, windowMs: number, now: number = Date.now()): MetricStats {
    const rows = this.ctx.sqlite.db
      .prepare('SELECT value FROM metrics_events WHERE kind = ? AND ts >= ? AND value IS NOT NULL')
      .all(kind, now - windowMs) as Array<{ value: number }>;
    return computeStats(rows.map((row) => row.value));
  }

  countFor(kind: string, windowMs: number, now: number = Date.now()): number {
    const row = this.ctx.sqlite.db
      .prepare('SELECT COUNT(*) AS n, COALESCE(SUM(value), 0) AS total FROM metrics_events WHERE kind = ? AND ts >= ?')
      .get(kind, now - windowMs) as { n: number; total: number };
    // 计数类事件 value 即数量（fork_drop 一次可丢多帧），无 value 的按行数计
    return row.total > 0 ? row.total : row.n;
  }

  summary(windowMs?: number, now: number = Date.now()): MetricsSummary {
    const window = windowMs ?? this.config.windowMs;
    const toolRows = this.ctx.sqlite.db
      .prepare('SELECT value, payload FROM metrics_events WHERE kind = ? AND ts >= ?')
      .all(METRIC_KIND.TOOL_CALL, now - window) as Array<{ value: number | null; payload: string | null }>;
    let toolFailures = 0;
    const toolLatencies: number[] = [];
    for (const row of toolRows) {
      if (row.value !== null) toolLatencies.push(row.value);
      const payload = row.payload !== null ? (JSON.parse(row.payload) as { status?: string }) : undefined;
      if (payload?.status === 'error') toolFailures += 1;
    }
    const delegationFailed = (
      this.ctx.sqlite.db
        .prepare(
          `SELECT COUNT(*) AS n FROM metrics_events
           WHERE kind = ? AND ts >= ? AND payload LIKE '%"status":"failed"%'`,
        )
        .get(METRIC_KIND.DELEGATION_TOTAL, now - window) as { n: number }
    ).n;
    const busCount = (
      this.ctx.sqlite.db
        .prepare('SELECT COUNT(*) AS n FROM bus_messages WHERE created_at >= ?')
        .get(now - window) as { n: number }
    ).n;
    return {
      generatedAt: now,
      windowMs: window,
      unitRtt: this.statsFor(METRIC_KIND.UNIT_RTT, window, now),
      sentence: this.statsFor(METRIC_KIND.SENTENCE, window, now),
      firstResponse: this.statsFor(METRIC_KIND.FIRST_RESPONSE, window, now),
      delegationTotal: this.statsFor(METRIC_KIND.DELEGATION_TOTAL, window, now),
      delegationQueue: this.statsFor(METRIC_KIND.DELEGATION_QUEUE, window, now),
      delegationLlm: this.statsFor(METRIC_KIND.DELEGATION_LLM, window, now),
      delegationTool: this.statsFor(METRIC_KIND.DELEGATION_TOOL, window, now),
      delegationBackfill: this.statsFor(METRIC_KIND.DELEGATION_BACKFILL, window, now),
      eventLoopLag: this.eventLoopLagStats(),
      reactRounds: this.statsFor(METRIC_KIND.REACT_ROUNDS, window, now),
      toolCalls: toolRows.length,
      toolFailures,
      toolLatency: computeStats(toolLatencies),
      unitDropped: this.countFor(METRIC_KIND.UNIT_DROPPED, window, now),
      forkDropped: this.countFor(METRIC_KIND.FORK_DROP, window, now),
      ruleHits: this.countFor(METRIC_KIND.RULE_HIT, window, now),
      g1Drops: this.countFor(METRIC_KIND.G1_DROP, window, now),
      delegationFailed,
      busPerMinute: Math.round((busCount / (window / MS_PER_MINUTE)) * 100) / 100,
      gauges: Object.fromEntries(this.gauges),
    };
  }

  /** 阈值告警（阈值走配置中心；状态色语义：warning=超线，critical=超线 2 倍）。 */
  alerts(now: number = Date.now()): MetricAlert[] {
    const { windowMs, alertUnitRttP95Ms, alertDelegationP50Ms, alertEventLoopP99Ms } = this.config;
    const out: MetricAlert[] = [];
    const check = (
      id: string,
      metric: string,
      value: number,
      threshold: number,
      describe: (value: number, threshold: number) => string,
    ): void => {
      if (value <= threshold) return;
      out.push({
        id,
        severity: value > threshold * 2 ? 'critical' : 'warning',
        metric,
        message: describe(value, threshold),
        value: Math.round(value * 100) / 100,
        threshold,
        firedAt: now,
      });
    };
    const lag = this.eventLoopLagStats();
    if (lag.count > 0) {
      check(
        'event-loop-lag-p99',
        METRIC_KIND.EVENT_LOOP_LAG,
        lag.p99,
        alertEventLoopP99Ms,
        (value, threshold) =>
          `event-loop lag P99 ${value}ms 超过 ${threshold}ms —— 音频时钟有掉拍风险，排查阻塞主线程的同步代码`,
      );
    }
    const rtt = this.statsFor(METRIC_KIND.UNIT_RTT, windowMs, now);
    if (rtt.count > 0) {
      check(
        'unit-rtt-p95',
        METRIC_KIND.UNIT_RTT,
        rtt.p95,
        alertUnitRttP95Ms,
        (value, threshold) => `unit ACK 往返 P95 ${value}ms 超过 ${threshold}ms —— 模型侧吃不下时钟，检查后端负载与网络`,
      );
    }
    const delegation = this.statsFor(METRIC_KIND.DELEGATION_TOTAL, windowMs, now);
    if (delegation.count > 0) {
      check(
        'delegation-p50',
        METRIC_KIND.DELEGATION_TOTAL,
        delegation.p50,
        alertDelegationP50Ms,
        (value, threshold) => `委派端到端 P50 ${value}ms 超过 ${threshold}ms —— 查看逐段拆分定位慢在哪一段`,
      );
    }
    return out;
  }

  /**
   * 委派全链路 trace 聚合（按 refId=delegation id 归组，新→旧）。
   * tool_call_ms（前台视角：tool_call 检出→回填完成，interaction-bridge 配对计时）
   * 也并入聚合，但只附着到已存在的委派 trace（delegate_task 以委派 id 为 refId）——
   * show_card 等非委派工具的 tool_call_ms（refId=tool_call_id）不会撑出孤儿 trace。
   */
  delegations(limit: number = METRICS_DELEGATIONS_DEFAULT_LIMIT): DelegationTrace[] {
    const kinds = [
      ...DELEGATION_SEGMENT_KINDS,
      METRIC_KIND.DELEGATION_TOTAL,
      METRIC_KIND.REACT_ROUNDS,
      METRIC_KIND.TOOL_CALL,
    ];
    const placeholders = kinds.map(() => '?').join(', ');
    const rows = this.ctx.sqlite.db
      .prepare(
        `SELECT id, ts, kind, session_id, ref_id, value, payload FROM metrics_events
         WHERE kind IN (${placeholders}) AND ref_id IS NOT NULL
         ORDER BY id DESC LIMIT ?`,
      )
      .all(...kinds, METRICS_DELEGATION_SCAN_LIMIT) as MetricRow[];
    const traces = new Map<string, DelegationTrace>();
    // rows 为新→旧；反转为旧→新以保证 segments 时间序
    for (const row of rows.reverse()) {
      const refId = row.ref_id as string;
      let trace = traces.get(refId);
      if (!trace) {
        // tool_call_ms 只附着不建组（委派段/总时长必先于它落库，孤儿即非委派工具）
        if (row.kind === METRIC_KIND.TOOL_CALL) continue;
        trace = { delegationId: refId, startedAt: row.ts, segments: [] };
        traces.set(refId, trace);
      }
      if (row.session_id !== null) trace.sessionId = row.session_id;
      const payload = row.payload !== null ? (JSON.parse(row.payload) as Record<string, unknown>) : undefined;
      if (row.kind === METRIC_KIND.DELEGATION_TOTAL) {
        trace.totalMs = row.value ?? 0;
        if (typeof payload?.status === 'string') trace.status = payload.status;
        if (typeof payload?.rounds === 'number') trace.rounds = payload.rounds;
      } else if (row.kind === METRIC_KIND.REACT_ROUNDS) {
        trace.rounds = row.value ?? trace.rounds;
      } else {
        trace.segments.push({
          kind: row.kind,
          value: row.value ?? 0,
          ts: row.ts,
          ...(payload !== undefined ? { payload } : {}),
        });
        // 段起点近似 = 段记录时刻 - 段时长
        trace.startedAt = Math.min(trace.startedAt, row.ts - (row.value ?? 0));
      }
    }
    return [...traces.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, limit);
  }

  /** 会话时间轴回放（旧→新）。 */
  timeline(sessionId: string): MetricEvent[] {
    const rows = this.ctx.sqlite.db
      .prepare(
        `SELECT id, ts, kind, session_id, ref_id, value, payload FROM metrics_events
         WHERE session_id = ? ORDER BY id ASC`,
      )
      .all(sessionId) as MetricRow[];
    return rows.map((row) => this.rowToEvent(row));
  }

  /** 原始事件查询（新→旧）。 */
  recent(query: MetricsRecentQuery = {}): MetricEvent[] {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (query.kind !== undefined) {
      conditions.push('kind = ?');
      params.push(query.kind);
    }
    if (query.sessionId !== undefined) {
      conditions.push('session_id = ?');
      params.push(query.sessionId);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = this.ctx.sqlite.db
      .prepare(
        `SELECT id, ts, kind, session_id, ref_id, value, payload FROM metrics_events
         ${where} ORDER BY id DESC LIMIT ?`,
      )
      .all(...params, query.limit ?? METRICS_RECENT_DEFAULT_LIMIT) as MetricRow[];
    return rows.map((row) => this.rowToEvent(row));
  }

  // ─── 维护 ─────────────────────────────────────────────────

  /** 环形保留：删除超期事件。 */
  purge(now: number = Date.now()): number {
    const cutoff = now - this.config.retentionDays * MS_PER_DAY;
    const result = this.ctx.sqlite.db.prepare('DELETE FROM metrics_events WHERE ts < ?').run(cutoff);
    return result.changes;
  }

  stop(): void {
    if (this.lagTimer) clearInterval(this.lagTimer);
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.purgeTimer) clearInterval(this.purgeTimer);
    this.lagTimer = null;
    this.flushTimer = null;
    this.purgeTimer = null;
  }

  private rowToEvent(row: MetricRow): MetricEvent {
    return {
      id: row.id,
      ts: row.ts,
      kind: row.kind,
      ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
      ...(row.ref_id !== null ? { refId: row.ref_id } : {}),
      ...(row.value !== null ? { value: row.value } : {}),
      ...(row.payload !== null ? { payload: JSON.parse(row.payload) as Record<string, unknown> } : {}),
    };
  }
}

/** admin-server 监控网关（与 createConfigGateway 同一模式）。 */
export function createMetricsGateway(metrics: MetricsCenter): MetricsGateway {
  return {
    summary: (windowMs) => metrics.summary(windowMs),
    alerts: () => metrics.alerts(),
    delegations: (limit) => metrics.delegations(limit),
    timeline: (sessionId) => metrics.timeline(sessionId),
    recent: (query) => metrics.recent(query),
    subscribe: (listener) => metrics.subscribe(listener),
  };
}

export const name = 'metrics';
export const inject = ['sqlite', 'configCenter', 'configRegistry'];

export function apply(ctx: Context): void {
  ctx.provide('metrics', new MetricsCenter(ctx));
}
