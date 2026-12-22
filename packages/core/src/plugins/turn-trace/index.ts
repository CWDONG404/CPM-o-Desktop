/**
 * turn-trace 插件 —— 端到端回合 trace 关联服务（一次交互回合一条 trace）。
 *
 * 回合链路：用户说完（recording VAD 收段）→ unit 上行 → 模型 tool_call 检出 →
 * 委派各轮（delegation_* 逐段计时已在 metrics 落库，本插件订阅并按 sessionId
 * 关联进当前回合）→ 回填 → 首个 speak。音频到浏览器以服务端 audio.out 为界
 * （浏览器 ack 不采集，to_first_speak span 的 boundary 属性注明）。
 *
 * 实现：
 * - 进行中回合驻内存（Map<sessionId, OpenTurn>，单 O5 通道纪律下同刻至多一条）；
 * - 回合闭合（五态 completed/interrupted/flushed/rejected/superseded）时整批落
 *   trace_spans 表（根 span name='turn' 带 closure 列，子 span 平铺同 trace_id）；
 * - 已有埋点打通：metrics.subscribe 把 delegation_queue/llm/tool/backfill/speak、
 *   first_response、sentence 事件（带 sessionId）转成回合内 span——不改 brain /
 *   o5-adapter 的既有插桩；
 * - 缺的段补桩由 interaction-bridge 调用：markToolCall（说完→tool_call 检出的
 *   detect span）、addSpan（tool 回填全程）、markFirstSpeak（说完→开口总首响）；
 * - OTel 导出旁路：闭合时喂 ctx.otel（可选，enabled=false 时 otel 插件自行短路）。
 * - trace 归属（2026-09-04 起）：会话带 O5 WS 握手 traceparent 时，本会话所有回合共用
 *   该连接的 traceId，回合根 span 以握手 spanId 为父——与网关 model.gateway.session 同父同树，
 *   Tempo 里一条连接一棵树（v3 协议禁止逐回合在 init 里带 trace_context，只能按连接对齐）。
 *   回合唯一标识改为根 span 的 spanId（turn_id 列）；无 traceparent 时退回逐回合随机 traceId。
 *
 * 旁路纪律：全部入口 try/catch 自吞、永不抛错——trace 是观测面，
 * 任何失败绝不反噬音频时钟与委派链路（同 MetricsCenter.record 的教训）。
 */
import { Context } from 'cordis';
import {
  METRIC_KIND,
  TURN_CLOSURES,
  type MetricEvent,
  type TurnClosure,
  type TurnSpan,
  type TurnTrace,
  type TurnTraceGateway,
  type TurnTraceOtelInfo,
  type TurnTraceStats,
} from '@cpmo/protocol';
import {
  METRICS_PURGE_INTERVAL_MS,
  TURN_TRACE_DEFAULT_LIMIT,
  TURN_TRACE_DEFAULT_STATS_WINDOW_MS,
  TURN_TRACE_MAX_SPANS,
  TURN_TRACE_RETENTION_DAYS,
} from '../../constants';
import { newSpanId, newTraceId, parseTraceparent } from './w3c';
// 类型侧引入以激活 Context 模块增强（ctx.otel 可选导出旁路 / ctx.metrics 订阅）
import type {} from '../metrics';
import type {} from '../otel';

export * from './w3c';

declare module 'cordis' {
  interface Context {
    turnTrace: TurnTraceCenter;
  }
}

const MS_PER_DAY = 86_400_000;

/** 根 span 名（trace_spans 表内以此区分根/子行；closure 列只在根行有值）。 */
const ROOT_SPAN_NAME = 'turn';

/** metrics 事件 → 回合 span 的白名单（value=时长 ms、ts=段终点的既有埋点）。 */
const METRIC_SPAN_KINDS: ReadonlySet<string> = new Set([
  METRIC_KIND.DELEGATION_QUEUE,
  METRIC_KIND.DELEGATION_LLM,
  METRIC_KIND.DELEGATION_TOOL,
  METRIC_KIND.DELEGATION_BACKFILL,
  METRIC_KIND.DELEGATION_SPEAK,
  METRIC_KIND.FIRST_RESPONSE,
  METRIC_KIND.SENTENCE,
]);

interface OpenTurn {
  traceId: string;
  /** 回合根 span 的 spanId（回合唯一标识）。 */
  spanId: string;
  /** 父 spanId（握手 traceparent 的 spanId；无握手 traceparent 时缺省）。 */
  parentSpanId?: string;
  sessionId: string;
  startedAt: number;
  trigger: string;
  traceparent?: string;
  spans: TurnSpan[];
  detectSeen: boolean;
  firstSpeakSeen: boolean;
  truncated: boolean;
}

interface TraceSpanRow {
  trace_id: string;
  turn_id: string | null;
  session_id: string | null;
  name: string;
  start_ms: number;
  dur_ms: number;
  closure: string | null;
  attrs: string | null;
}

function isClosure(value: unknown): value is TurnClosure {
  return typeof value === 'string' && (TURN_CLOSURES as readonly string[]).includes(value);
}

export class TurnTraceCenter {
  /** 会话 → 进行中回合（单 O5 通道纪律：同刻至多一个 core 会话）。 */
  private readonly openTurns = new Map<string, OpenTurn>();
  /** 已注册的会话（interaction-bridge core 会话建立时 attach）：未注册的 VAD 收段不开回合。 */
  private readonly attachedSessions = new Map<string, string | undefined>();
  /** 会话 attach 时刻（连接级根 span 的起点；detach 时导出 o5.connection）。 */
  private readonly attachedAt = new Map<string, number>();
  private readonly insertStmt;
  private purgeTimer: NodeJS.Timeout | null = null;

  constructor(private readonly ctx: Context) {
    this.insertStmt = ctx.sqlite.db.prepare(
      `INSERT INTO trace_spans (trace_id, turn_id, session_id, name, start_ms, dur_ms, closure, attrs, created_at)
       VALUES (@traceId, @turnId, @sessionId, @name, @startMs, @durMs, @closure, @attrs, @createdAt)`,
    );
    // 打通既有埋点：委派逐段/首响/一句话事件按 sessionId 关联进当前回合
    ctx.metrics?.subscribe((event) => this.onMetricEvent(event));
    this.purge();
    this.purgeTimer = setInterval(() => this.purge(), METRICS_PURGE_INTERVAL_MS);
    this.purgeTimer.unref?.();
    ctx.on('dispose', () => this.stop());
  }

  // ─── 会话注册（core 桥会话生命周期） ───────────────────────

  /** core 会话建立：注册会话并记录 O5 WS 握手 traceparent（回合 attrs 关联模型侧）。 */
  attachSession(sessionId: string, traceparent?: string, ts: number = Date.now()): void {
    this.attachedSessions.set(sessionId, traceparent);
    this.attachedAt.set(sessionId, ts);
  }

  /**
   * core 会话收尾：未闭合回合冲掉（flushed）并注销。
   * 会话带握手 traceparent 时补发连接级根 span（o5.connection，spanId=握手 spanId）——
   * 否则 Tempo 里回合与网关 model.gateway.session 都挂在一个没人发过的父节点下（"root span not yet received"）。
   */
  detachSession(sessionId: string, ts: number = Date.now()): void {
    this.endTurn(sessionId, 'flushed', ts);
    const traceparent = this.attachedSessions.get(sessionId);
    const startedAt = this.attachedAt.get(sessionId);
    this.attachedSessions.delete(sessionId);
    this.attachedAt.delete(sessionId);
    try {
      const parent = traceparent !== undefined ? parseTraceparent(traceparent) : undefined;
      if (parent !== undefined && startedAt !== undefined) {
        this.ctx.otel?.exportConnection({
          traceId: parent.traceId,
          spanId: parent.spanId,
          sessionId,
          startedAt,
          endedAt: Math.max(ts, startedAt),
        });
      }
    } catch {
      // 旁路纪律
    }
  }

  // ─── 回合生命周期（interaction-bridge / recording 调用，永不抛错） ──

  /**
   * 用户说完（VAD 收段/静音边界）：开新回合。旧回合未收束即被顶替（superseded，
   * 边界补偿——不计入成功率分母）。未注册的会话（未经 attachSession 的连接）不开回合。
   */
  noteUserSpeechEnd(sessionId: string, ts: number = Date.now(), attrs?: Record<string, unknown>): void {
    try {
      if (!this.attachedSessions.has(sessionId)) return;
      this.beginTurn(sessionId, 'vad', ts, attrs);
    } catch {
      // 旁路纪律
    }
  }

  /**
   * 模型 tool_call 检出：补「说完→tool_call 检出」的 detect span（每回合一次）。
   * 无进行中回合（无 VAD 信号，如联调直发音频）时以本时刻为锚兜底开回合。
   */
  markToolCall(sessionId: string | undefined, name: string, ts: number = Date.now()): void {
    try {
      if (sessionId === undefined || !this.attachedSessions.has(sessionId)) return;
      let turn = this.openTurns.get(sessionId);
      if (!turn) turn = this.beginTurn(sessionId, 'tool_call', ts);
      if (!turn || turn.detectSeen) return;
      turn.detectSeen = true;
      this.pushSpan(turn, {
        name: 'detect',
        startMs: turn.startedAt,
        durMs: Math.max(0, ts - turn.startedAt),
        attrs: { tool: name },
      });
    } catch {
      // 旁路纪律
    }
  }

  /**
   * 小脑首个 spoken.delta：补「说完→开口」总首响 span（每回合一次）。
   * 音频到达浏览器以服务端 audio.out 发射为界（浏览器 ack 不采集），boundary 注明。
   */
  markFirstSpeak(sessionId: string | undefined, ts: number = Date.now()): void {
    try {
      if (sessionId === undefined) return;
      const turn = this.openTurns.get(sessionId);
      if (!turn || turn.firstSpeakSeen) return;
      turn.firstSpeakSeen = true;
      this.pushSpan(turn, {
        name: 'to_first_speak',
        startMs: turn.startedAt,
        durMs: Math.max(0, ts - turn.startedAt),
        attrs: { boundary: 'server-emit' },
      });
    } catch {
      // 旁路纪律
    }
  }

  /** 自定义 span（interaction-bridge 的 tool 回填全程等补桩点）。 */
  addSpan(sessionId: string | undefined, name: string, startMs: number, durMs: number, attrs?: Record<string, unknown>): void {
    try {
      if (sessionId === undefined) return;
      const turn = this.openTurns.get(sessionId);
      if (!turn) return;
      this.pushSpan(turn, { name, startMs, durMs: Math.max(0, durMs), ...(attrs !== undefined ? { attrs } : {}) });
    } catch {
      // 旁路纪律
    }
  }

  /** 回合闭合：落库 + OTel 旁路导出。无进行中回合时 no-op。 */
  endTurn(sessionId: string | undefined, closure: TurnClosure, ts: number = Date.now()): void {
    try {
      if (sessionId === undefined) return;
      const turn = this.openTurns.get(sessionId);
      if (!turn) return;
      this.openTurns.delete(sessionId);
      const closed = this.toTrace(turn, closure, ts);
      this.persist(closed);
      // OTel 导出旁路（otel 插件 enabled=false 时自行短路；失败在 otel 侧降级告警）
      this.ctx.otel?.exportTurn(closed);
    } catch {
      // 旁路纪律：闭合失败只丢本条
    }
  }

  /** 会话当前进行中回合的 id（根 span 的 spanId，即 /traces/:id 的 id）；无进行中回合回 undefined。 */
  activeTurnId(sessionId: string): string | undefined {
    return this.openTurns.get(sessionId)?.spanId;
  }

  // ─── 查询面（TurnTraceGateway） ────────────────────────────

  /** 最近 N 个回合：进行中的在前（内存），其余按起点新→旧（trace_spans 表）。 */
  list(limit: number = TURN_TRACE_DEFAULT_LIMIT): TurnTrace[] {
    const running = [...this.openTurns.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((turn) => this.toTrace(turn));
    if (running.length >= limit) return running.slice(0, limit);
    const roots = this.ctx.sqlite.db
      .prepare(
        `SELECT trace_id, turn_id, session_id, name, start_ms, dur_ms, closure, attrs FROM trace_spans
         WHERE name = ? ORDER BY start_ms DESC LIMIT ?`,
      )
      .all(ROOT_SPAN_NAME, limit - running.length) as TraceSpanRow[];
    return [...running, ...roots.map((root) => this.hydrate(root))];
  }

  /**
   * 单条回合 span 树（进行中的从内存取；不存在回 undefined）。
   * id 优先按回合 spanId 匹配；兼容按 traceId 查（旧数据逐回合唯一 traceId；共用 traceId 时取最新回合）。
   */
  get(id: string): TurnTrace | undefined {
    for (const turn of this.openTurns.values()) {
      if (turn.spanId === id) return this.toTrace(turn);
    }
    const bySpan = this.ctx.sqlite.db
      .prepare(
        'SELECT trace_id, turn_id, session_id, name, start_ms, dur_ms, closure, attrs FROM trace_spans WHERE turn_id = ? AND name = ?',
      )
      .get(id, ROOT_SPAN_NAME) as TraceSpanRow | undefined;
    if (bySpan !== undefined) return this.hydrate(bySpan);
    for (const turn of this.openTurns.values()) {
      if (turn.traceId === id) return this.toTrace(turn);
    }
    const byTrace = this.ctx.sqlite.db
      .prepare(
        `SELECT trace_id, turn_id, session_id, name, start_ms, dur_ms, closure, attrs FROM trace_spans
         WHERE trace_id = ? AND name = ? ORDER BY start_ms DESC LIMIT 1`,
      )
      .get(id, ROOT_SPAN_NAME) as TraceSpanRow | undefined;
    return byTrace !== undefined ? this.hydrate(byTrace) : undefined;
  }

  /** 窗口内 closure 计数与对话成功率（superseded 不计入分母——边界补偿）。 */
  stats(windowMs: number = TURN_TRACE_DEFAULT_STATS_WINDOW_MS, now: number = Date.now()): TurnTraceStats {
    const counts: Record<TurnClosure, number> = {
      completed: 0,
      interrupted: 0,
      flushed: 0,
      rejected: 0,
      superseded: 0,
    };
    const rows = this.ctx.sqlite.db
      .prepare('SELECT closure, COUNT(*) AS n FROM trace_spans WHERE name = ? AND start_ms >= ? GROUP BY closure')
      .all(ROOT_SPAN_NAME, now - windowMs) as Array<{ closure: string | null; n: number }>;
    for (const row of rows) {
      if (isClosure(row.closure)) counts[row.closure] += row.n;
    }
    const denominator = counts.completed + counts.interrupted + counts.flushed + counts.rejected;
    return {
      generatedAt: now,
      windowMs,
      counts,
      successRate: denominator > 0 ? counts.completed / denominator : null,
    };
  }

  // ─── 维护 ─────────────────────────────────────────────────

  /** 环形保留：删除超期回合（根+子 span 同表同期）。 */
  purge(now: number = Date.now()): number {
    try {
      const cutoff = now - TURN_TRACE_RETENTION_DAYS * MS_PER_DAY;
      return this.ctx.sqlite.db.prepare('DELETE FROM trace_spans WHERE start_ms < ?').run(cutoff).changes;
    } catch {
      return 0;
    }
  }

  stop(): void {
    if (this.purgeTimer) clearInterval(this.purgeTimer);
    this.purgeTimer = null;
  }

  // ─── 内部 ─────────────────────────────────────────────────

  private beginTurn(
    sessionId: string,
    trigger: string,
    ts: number,
    attrs?: Record<string, unknown>,
  ): OpenTurn | undefined {
    // 旧回合未收束即被顶替（superseded：新回合开始 = 旧回合边界补偿闭合）
    this.endTurn(sessionId, 'superseded', ts);
    const traceparent = this.attachedSessions.get(sessionId);
    // 有握手 traceparent：沿用连接 traceId、以握手 spanId 为父（与模型侧同树）；否则逐回合随机
    const parent = traceparent !== undefined ? parseTraceparent(traceparent) : undefined;
    const turn: OpenTurn = {
      traceId: parent?.traceId ?? newTraceId(),
      spanId: newSpanId(),
      ...(parent !== undefined ? { parentSpanId: parent.spanId } : {}),
      sessionId,
      startedAt: ts,
      trigger,
      ...(traceparent !== undefined ? { traceparent } : {}),
      spans: [],
      detectSeen: false,
      firstSpeakSeen: false,
      truncated: false,
    };
    if (attrs !== undefined) {
      this.pushSpan(turn, { name: 'user_speech_end', startMs: ts, durMs: 0, attrs });
    }
    this.openTurns.set(sessionId, turn);
    return turn;
  }

  /** metrics 既有埋点 → 回合 span（value=时长、ts=段终点；按 sessionId 关联）。 */
  private onMetricEvent(event: MetricEvent): void {
    try {
      if (event.sessionId === undefined || !METRIC_SPAN_KINDS.has(event.kind)) return;
      const turn = this.openTurns.get(event.sessionId);
      if (!turn) return;
      const durMs = event.value ?? 0;
      this.pushSpan(turn, {
        name: event.kind,
        startMs: event.ts - durMs,
        durMs,
        attrs: { ...(event.refId !== undefined ? { refId: event.refId } : {}), ...event.payload },
      });
    } catch {
      // 旁路纪律
    }
  }

  private pushSpan(turn: OpenTurn, span: TurnSpan): void {
    if (turn.spans.length >= TURN_TRACE_MAX_SPANS) {
      turn.truncated = true;
      return;
    }
    turn.spans.push(span);
  }

  private toTrace(turn: OpenTurn, closure?: TurnClosure, endTs?: number): TurnTrace {
    return {
      traceId: turn.traceId,
      spanId: turn.spanId,
      ...(turn.parentSpanId !== undefined ? { parentSpanId: turn.parentSpanId } : {}),
      sessionId: turn.sessionId,
      startedAt: turn.startedAt,
      status: closure !== undefined ? 'closed' : 'running',
      ...(closure !== undefined ? { closure, totalMs: Math.max(0, (endTs ?? Date.now()) - turn.startedAt) } : {}),
      trigger: turn.trigger,
      ...(turn.traceparent !== undefined ? { traceparent: turn.traceparent } : {}),
      spans: [...turn.spans].sort((a, b) => a.startMs - b.startMs),
    };
  }

  /** 闭合回合整批落库（一次事务；失败只丢本条）。 */
  private persist(trace: TurnTrace): void {
    try {
      const createdAt = Date.now();
      this.ctx.sqlite.db.transaction(() => {
        this.insertStmt.run({
          traceId: trace.traceId,
          turnId: trace.spanId,
          sessionId: trace.sessionId ?? null,
          name: ROOT_SPAN_NAME,
          startMs: trace.startedAt,
          durMs: trace.totalMs ?? 0,
          closure: trace.closure ?? null,
          attrs: JSON.stringify({
            trigger: trace.trigger,
            ...(trace.traceparent !== undefined ? { traceparent: trace.traceparent } : {}),
            ...(trace.parentSpanId !== undefined ? { parentSpanId: trace.parentSpanId } : {}),
          }),
          createdAt,
        });
        for (const span of trace.spans) {
          this.insertStmt.run({
            traceId: trace.traceId,
            turnId: trace.spanId,
            sessionId: trace.sessionId ?? null,
            name: span.name,
            startMs: span.startMs,
            durMs: span.durMs,
            closure: null,
            attrs: span.attrs !== undefined ? JSON.stringify(span.attrs) : null,
            createdAt,
          });
        }
      })();
    } catch {
      // 旁路纪律：落库失败只丢本条
    }
  }

  /** 根行 → TurnTrace（子 span 同 trace_id 补齐）。 */
  private hydrate(root: TraceSpanRow): TurnTrace {
    const rootAttrs =
      root.attrs !== null
        ? (JSON.parse(root.attrs) as { trigger?: string; traceparent?: string; parentSpanId?: string })
        : {};
    // v19 起子 span 按 turn_id 归属；旧行（turn_id NULL）按 trace_id（当时逐回合唯一）
    const children = (
      root.turn_id !== null
        ? this.ctx.sqlite.db
            .prepare(
              `SELECT trace_id, turn_id, session_id, name, start_ms, dur_ms, closure, attrs FROM trace_spans
               WHERE turn_id = ? AND name != ? ORDER BY start_ms ASC, id ASC`,
            )
            .all(root.turn_id, ROOT_SPAN_NAME)
        : this.ctx.sqlite.db
            .prepare(
              `SELECT trace_id, turn_id, session_id, name, start_ms, dur_ms, closure, attrs FROM trace_spans
               WHERE trace_id = ? AND turn_id IS NULL AND name != ? ORDER BY start_ms ASC, id ASC`,
            )
            .all(root.trace_id, ROOT_SPAN_NAME)
    ) as TraceSpanRow[];
    return {
      traceId: root.trace_id,
      // 旧行无 turn_id：以 traceId 充当回合标识（当时逐回合唯一，get() 兼容按 traceId 查）
      spanId: root.turn_id ?? root.trace_id,
      ...(rootAttrs.parentSpanId !== undefined ? { parentSpanId: rootAttrs.parentSpanId } : {}),
      ...(root.session_id !== null ? { sessionId: root.session_id } : {}),
      startedAt: root.start_ms,
      status: 'closed',
      ...(isClosure(root.closure) ? { closure: root.closure } : {}),
      totalMs: root.dur_ms,
      ...(rootAttrs.trigger !== undefined ? { trigger: rootAttrs.trigger } : {}),
      ...(rootAttrs.traceparent !== undefined ? { traceparent: rootAttrs.traceparent } : {}),
      spans: children.map((row) => ({
        name: row.name,
        startMs: row.start_ms,
        durMs: row.dur_ms,
        ...(row.attrs !== null ? { attrs: JSON.parse(row.attrs) as Record<string, unknown> } : {}),
      })),
    };
  }
}

/** admin-server 回合 trace 网关（与 createMetricsGateway 同一模式）。 */
export function createTurnTraceGateway(
  center: TurnTraceCenter,
  otelInfo?: () => TurnTraceOtelInfo,
): TurnTraceGateway {
  const fallbackInfo: TurnTraceOtelInfo = {
    enabled: false,
    serviceName: 'cpm-harness',
    grafanaBaseUrl: '',
    tempoDatasourceUid: 'tempo',
  };
  return {
    list: (limit) => center.list(limit),
    get: (id) => center.get(id),
    stats: (windowMs) => center.stats(windowMs),
    otelInfo: () => otelInfo?.() ?? fallbackInfo,
  };
}

export const name = 'turn-trace';
/** metrics/otel 为可选依赖：缺席时既有埋点关联/导出旁路静默跳过。 */
export const inject = {
  sqlite: { required: true },
  metrics: { required: false },
  otel: { required: false },
};

export function apply(ctx: Context): void {
  ctx.provide('turnTrace', new TurnTraceCenter(ctx));
}
