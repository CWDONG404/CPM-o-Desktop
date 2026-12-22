/**
 * turn-trace（端到端回合 trace）+ otel（OTel 导出）单测：
 * - 回合关联：模拟一次交互回合（VAD 收段锚点 → tool_call 检出 → 委派逐段（metrics
 *   订阅关联）→ 回填 → 首个 speak → turn_eos），断言 span 树完整与落库回读；
 * - 闭合五态：completed / interrupted / superseded / flushed（detach）与成功率公式
 *   （completed / (completed+interrupted+flushed+rejected)，superseded 不计入）；
 * - 未注册会话（未 attachSession 的连接）VAD 收段不开回合；
 * - bridge 集成：tool_call → brain 委派 → 回填 → spoken → 回合闭合全链路；
 * - OTel 开关：enabled=false 不导出；enabled=true 导出且 traceId 钉成 harness 侧同一
 *   id、span 树父子成立；导出失败静默降级且只告警一次；
 * - trace 归属：会话带 WS 握手 traceparent 时回合沿用连接 traceId、根 span 以握手 spanId 为父
 *   （与网关 model.gateway.session 同树）；多回合以根 spanId 区分且各自可查；无 traceparent 逐回合随机；
 * - o5-adapter：WS 握手注入 W3C traceparent（重建连接层即刷新）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { InMemorySpanExporter, type SpanExporter } from '@opentelemetry/sdk-trace-base';
import { ExportResultCode } from '@opentelemetry/core';
import { METRIC_KIND, UNIT_PCM16_BYTES, type InteractionServerMessage, type O5ClientEvent } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as metricsPlugin from '../src/plugins/metrics';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as recordingPlugin from '../src/plugins/recording';
import * as otelPlugin from '../src/plugins/otel';
import * as turnTracePlugin from '../src/plugins/turn-trace';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import { createTurnTraceGateway } from '../src/plugins/turn-trace';
import type { LlmClient } from '../src/plugins/brain';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const contexts: Context[] = [];
const tmpDirs: string[] = [];

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const stubLlm: LlmClient = {
  chat: async () => ({ content: '明天北京晴，适合出门。', toolCalls: [] }),
};

/** 轻量 ctx：sqlite + bus + 配置中心 + metrics + otel(可注入 exporter) + turn-trace。 */
async function createTraceContext(options: { exporter?: SpanExporter; otelEnabled?: boolean } = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.plugin(metricsPlugin);
  ctx.plugin(
    otelPlugin,
    options.exporter !== undefined ? { exporterFactory: () => options.exporter as SpanExporter } : {},
  );
  ctx.plugin(turnTracePlugin);
  await tick();
  if (!ctx.turnTrace || !ctx.metrics || !ctx.otel) throw new Error('trace plugins failed to load');
  // 导出开关在 otel 插件装好之后写（插件装载时才种下缺省，之前写进库的值会被种子覆盖口径影响）
  if (options.otelEnabled !== undefined) {
    ctx.configCenter.set('otel', 'enabled', options.otelEnabled);
    await tick();
  }
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('turn-trace 回合关联', () => {
  it('模拟一次交互回合：VAD 锚点 → detect → 委派逐段（metrics 订阅关联）→ tool 回填 → 首响 → completed，span 树完整', async () => {
    const ctx = await createTraceContext();
    const sessionId = 's1';
    const t0 = Date.now() - 3_000;
    ctx.turnTrace.attachSession(sessionId, '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01');
    ctx.turnTrace.noteUserSpeechEnd(sessionId, t0, { speechMs: 1_200 });
    // 模型 tool_call 检出（说完→检出 500ms）
    ctx.turnTrace.markToolCall(sessionId, 'delegate_task', t0 + 500);
    // 既有埋点：brain 委派逐段（metrics 落库即被订阅关联进回合）
    ctx.metrics.record({ kind: METRIC_KIND.DELEGATION_QUEUE, sessionId, refId: 'd1', value: 40, ts: t0 + 600 });
    ctx.metrics.record({ kind: METRIC_KIND.DELEGATION_LLM, sessionId, refId: 'd1', value: 900, ts: t0 + 1_500 });
    ctx.metrics.record({ kind: METRIC_KIND.DELEGATION_BACKFILL, sessionId, refId: 'd1', value: 5, ts: t0 + 1_510 });
    // 补桩：tool_call 检出→回填全程
    ctx.turnTrace.addSpan(sessionId, 'tool:delegate_task', t0 + 500, 1_010, { status: 'done', refId: 'd1' });
    // 首个 spoken.delta（说完→开口）
    ctx.turnTrace.markFirstSpeak(sessionId, t0 + 1_800);
    ctx.turnTrace.endTurn(sessionId, 'completed', t0 + 2_600);

    const gateway = createTurnTraceGateway(ctx.turnTrace, () => ctx.otel.info());
    const turns = gateway.list();
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn.status).toBe('closed');
    expect(turn.closure).toBe('completed');
    expect(turn.trigger).toBe('vad');
    expect(turn.startedAt).toBe(t0);
    expect(turn.totalMs).toBe(2_600);
    expect(turn.traceparent).toBe('00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01');
    // 回合沿用连接 traceId、以握手 spanId 为父；回合自身以根 spanId 标识
    expect(turn.traceId).toBe('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(turn.parentSpanId).toBe('bbbbbbbbbbbbbbbb');
    expect(turn.spanId).toMatch(/^[0-9a-f]{16}$/);
    const names = turn.spans.map((span) => span.name);
    expect(names).toContain('user_speech_end');
    expect(names).toContain('detect');
    expect(names).toContain(METRIC_KIND.DELEGATION_QUEUE);
    expect(names).toContain(METRIC_KIND.DELEGATION_LLM);
    expect(names).toContain(METRIC_KIND.DELEGATION_BACKFILL);
    expect(names).toContain('tool:delegate_task');
    expect(names).toContain('to_first_speak');
    // detect = 说完→tool_call 检出
    const detect = turn.spans.find((span) => span.name === 'detect')!;
    expect(detect.startMs).toBe(t0);
    expect(detect.durMs).toBe(500);
    // to_first_speak 以服务端为界（浏览器 ack 省略）
    const firstSpeak = turn.spans.find((span) => span.name === 'to_first_speak')!;
    expect(firstSpeak.durMs).toBe(1_800);
    expect(firstSpeak.attrs?.boundary).toBe('server-emit');
    // 单条回读（span 树 = 落库回读一致）：按回合 spanId 查；按 traceId 查兼容（取最新回合）
    const fetched = gateway.get(turn.spanId);
    expect(fetched?.spans.map((span) => span.name)).toEqual(names);
    expect(fetched?.spanId).toBe(turn.spanId);
    expect(fetched?.parentSpanId).toBe('bbbbbbbbbbbbbbbb');
    expect(gateway.get(turn.traceId)?.spanId).toBe(turn.spanId);
    // 同一连接第二个回合：同 traceId、不同 spanId，两者各自可查、子 span 不串
    ctx.turnTrace.noteUserSpeechEnd(sessionId, t0 + 5_000, { speechMs: 800 });
    ctx.turnTrace.markToolCall(sessionId, 'show_card', t0 + 5_200);
    ctx.turnTrace.endTurn(sessionId, 'completed', t0 + 6_000);
    const [second, first] = gateway.list();
    expect(second!.traceId).toBe(first!.traceId);
    expect(second!.spanId).not.toBe(first!.spanId);
    expect(gateway.get(second!.spanId)?.spans.map((span) => span.name)).toEqual(['user_speech_end', 'detect']);
    expect(gateway.get(first!.spanId)?.spans.map((span) => span.name)).toEqual(names);
    // 时间序：span 按 startMs 升序
    const starts = turn.spans.map((span) => span.startMs);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
  });

  it('未注册的会话（未 attachSession）VAD 收段不开回合；detach 后不再开', async () => {
    const ctx = await createTraceContext();
    ctx.turnTrace.noteUserSpeechEnd('ghost');
    expect(ctx.turnTrace.list()).toHaveLength(0);
    ctx.turnTrace.attachSession('s1');
    ctx.turnTrace.detachSession('s1');
    ctx.turnTrace.noteUserSpeechEnd('s1');
    expect(ctx.turnTrace.list()).toHaveLength(0);
  });

  it('闭合五态与成功率：superseded 不计入分母，completed/(completed+interrupted+flushed+rejected)', async () => {
    const ctx = await createTraceContext();
    const sessionId = 's1';
    ctx.turnTrace.attachSession(sessionId);
    // 回合1：开着没收束 → 回合2 开始时被顶替为 superseded
    ctx.turnTrace.noteUserSpeechEnd(sessionId);
    ctx.turnTrace.noteUserSpeechEnd(sessionId);
    ctx.turnTrace.endTurn(sessionId, 'completed');
    // 回合3：interrupted
    ctx.turnTrace.noteUserSpeechEnd(sessionId);
    ctx.turnTrace.endTurn(sessionId, 'interrupted');
    // 回合4：rejected
    ctx.turnTrace.noteUserSpeechEnd(sessionId);
    ctx.turnTrace.endTurn(sessionId, 'rejected');
    // 回合5：进行中 → detach 冲掉（flushed）
    ctx.turnTrace.noteUserSpeechEnd(sessionId);
    ctx.turnTrace.detachSession(sessionId);

    const stats = ctx.turnTrace.stats();
    expect(stats.counts).toEqual({ completed: 1, interrupted: 1, flushed: 1, rejected: 1, superseded: 1 });
    expect(stats.successRate).toBeCloseTo(1 / 4);
    // 无数据窗口（把统计时刻推到未来，窗口内无回合）：分母 0 → null（不显示 0% 误导）
    expect(ctx.turnTrace.stats(1, Date.now() + 60_000).successRate).toBeNull();
  });

  it('进行中回合在 list 顶部（status=running），endTurn 后无进行中回合时 no-op 不重复落库', async () => {
    const ctx = await createTraceContext();
    ctx.turnTrace.attachSession('s1');
    ctx.turnTrace.noteUserSpeechEnd('s1');
    const running = ctx.turnTrace.list();
    expect(running[0]?.status).toBe('running');
    ctx.turnTrace.endTurn('s1', 'completed');
    ctx.turnTrace.endTurn('s1', 'completed'); // 二次闭合 no-op
    const turns = ctx.turnTrace.list();
    expect(turns).toHaveLength(1);
    expect(turns[0]?.status).toBe('closed');
  });
});

describe('turn-trace bridge 集成（tool_call → 委派 → 回填 → spoken → 闭合）', () => {
  async function createBridgeHarness(): Promise<{
    ctx: Context;
    messages: InteractionServerMessage[];
    sessionId: string;
    duplex: ReturnType<Context['interactionBridge']['createDuplex']>;
  }> {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    await ctx.start();
    ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime'); // 连接由测试注入，端点只需「已配置」
    ctx.plugin(metricsPlugin);
    ctx.plugin(forkPlugin);
    ctx.plugin(taskSessionPlugin);
    ctx.plugin(o5AdapterPlugin);
    ctx.plugin(brainPlugin, { llm: stubLlm });
    ctx.plugin(otelPlugin);
    ctx.plugin(turnTracePlugin);
    ctx.plugin(bridgePlugin, { connect: async () => {} });
    await tick();
    if (!ctx.interactionBridge || !ctx.turnTrace) throw new Error('plugins failed to load');
    contexts.push(ctx);
    const messages: InteractionServerMessage[] = [];
    const duplex = ctx.interactionBridge.createDuplex();
    duplex.onMessage((message) => messages.push(message));
    duplex.start();
    duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
    await tick();
    await tick();
    const state = [...messages].reverse().find((m) => m.type === 'session.state') as
      | Extract<InteractionServerMessage, { type: 'session.state' }>
      | undefined;
    if (state?.sessionId === undefined) throw new Error('session not established');
    return { ctx, messages, sessionId: state.sessionId, duplex };
  }

  it('无 VAD 锚时以 tool_call 检出兜底开回合；委派逐段自动关联；turn_eos 闭合 completed 且带 WS traceparent', async () => {
    const { ctx, messages, sessionId } = await createBridgeHarness();
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc-1',
      name: 'delegate_task',
      args_raw: JSON.stringify({ request: '查明天北京天气' }),
    });
    // 等委派闭环（delegation.update done）
    await waitFor(() => messages.some((m) => m.type === 'delegation.update' && m.status === 'done'));
    // 回合仍进行中（模型还没收束）
    expect(ctx.turnTrace.list()[0]?.status).toBe('running');
    ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '明天北京晴。' });
    ctx.o5.handleServerEvent({ type: 'response.spoken.end', reason: 'turn_eos' });
    const turns = ctx.turnTrace.list();
    expect(turns).toHaveLength(1);
    const turn = turns[0]!;
    expect(turn.status).toBe('closed');
    expect(turn.closure).toBe('completed');
    expect(turn.trigger).toBe('tool_call');
    expect(turn.sessionId).toBe(sessionId);
    // WS 握手 traceparent 关联进回合：回合沿用连接 traceId，以握手 spanId 为父
    expect(turn.traceparent).toBe(ctx.o5.wsTraceparent);
    expect(turn.traceId).toBe(ctx.o5.wsTraceparent.split('-')[1]);
    expect(turn.parentSpanId).toBe(ctx.o5.wsTraceparent.split('-')[2]);
    const names = turn.spans.map((span) => span.name);
    expect(names).toContain('detect');
    expect(names).toContain('tool:delegate_task');
    expect(names).toContain(METRIC_KIND.DELEGATION_QUEUE);
    expect(names).toContain(METRIC_KIND.DELEGATION_LLM);
    expect(names).toContain(METRIC_KIND.DELEGATION_BACKFILL);
    expect(names).toContain('to_first_speak');
  });

  it('interrupt 闭合 interrupted；会话 stop 冲掉进行中回合（flushed）', async () => {
    const { ctx, duplex } = await createBridgeHarness();
    // show_card 立即回填：回合以 tool_call 兜底开启并保持进行中
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc-1',
      name: 'show_card',
      args_raw: JSON.stringify({ card: { type: 'text', title: '状态', lines: ['处理中'], emoji: null, tone: null } }),
    });
    expect(ctx.turnTrace.list()[0]?.status).toBe('running');
    duplex.handleClientMessage({ type: 'control', action: 'interrupt' });
    expect(ctx.turnTrace.list()[0]?.closure).toBe('interrupted');
    // 再开一个回合，随会话 stop 冲掉（flushed）
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc-2',
      name: 'show_card',
      args_raw: JSON.stringify({ card: { type: 'text', title: '状态', lines: ['继续处理'], emoji: null, tone: null } }),
    });
    expect(ctx.turnTrace.list()[0]?.status).toBe('running');
    duplex.stop();
    const closures = ctx.turnTrace.list().map((turn) => turn.closure);
    expect(closures).toContain('flushed');
    expect(closures).toContain('interrupted');
    const stats = ctx.turnTrace.stats();
    expect(stats.counts.flushed).toBe(1);
    expect(stats.counts.interrupted).toBe(1);
  });
});

describe('turn-trace recording（VAD 收段）锚点', () => {
  it('用户上行有声→静音收段后，已注册会话开新回合（trigger=vad）', async () => {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    await ctx.start();
    ctx.plugin(metricsPlugin);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-trace-rec-'));
    tmpDirs.push(root);
    ctx.plugin(recordingPlugin, { recordingsRoot: root });
    ctx.plugin(otelPlugin);
    ctx.plugin(turnTracePlugin);
    await tick();
    if (!ctx.recording || !ctx.turnTrace) throw new Error('plugins failed to load');
    contexts.push(ctx);

    ctx.turnTrace.attachSession('s1');
    // 0.6s 有声（幅度 8000 > -45dBFS 阈值）+ 1s 静音 → VAD 开段并收段
    const loud = Buffer.alloc(16_000 * 0.6 * 2);
    for (let i = 0; i < loud.length; i += 2) loud.writeInt16LE(8_000, i);
    const silence = Buffer.alloc(16_000 * 1 * 2);
    ctx.recording.feedUserAudio('s1', loud);
    ctx.recording.feedUserAudio('s1', silence);
    const turns = ctx.turnTrace.list();
    expect(turns).toHaveLength(1);
    expect(turns[0]?.status).toBe('running');
    expect(turns[0]?.trigger).toBe('vad');
    const anchor = turns[0]!.spans.find((span) => span.name === 'user_speech_end');
    expect(anchor?.attrs?.speechMs).toBeGreaterThan(0);
  });
});

describe('otel 导出', () => {
  // 缺省就是 false（不内置收集器、开箱不外发）；这里显式置 false 以不依赖缺省值
  it('enabled=false：回合闭合不导出', async () => {
    const exporter = new InMemorySpanExporter();
    const ctx = await createTraceContext({ exporter, otelEnabled: false });
    ctx.turnTrace.attachSession('s1');
    ctx.turnTrace.noteUserSpeechEnd('s1');
    ctx.turnTrace.endTurn('s1', 'completed');
    await ctx.otel.flush();
    expect(exporter.getFinishedSpans()).toHaveLength(0);
  });

  it('enabled=true：span 树导出且 traceId 钉成 harness 侧同一 id、父子关系成立', async () => {
    const exporter = new InMemorySpanExporter();
    const ctx = await createTraceContext({ exporter, otelEnabled: true });
    ctx.turnTrace.attachSession('s1');
    const t0 = Date.now() - 1_000;
    ctx.turnTrace.noteUserSpeechEnd('s1', t0);
    ctx.turnTrace.markToolCall('s1', 'delegate_task', t0 + 300);
    ctx.turnTrace.markFirstSpeak('s1', t0 + 700);
    ctx.turnTrace.endTurn('s1', 'completed', t0 + 900);
    const turn = ctx.turnTrace.list()[0]!;
    await ctx.otel.flush();
    const spans = exporter.getFinishedSpans();
    // 根 turn + detect + to_first_speak（无 attrs 的 VAD 锚不落 user_speech_end 事件 span）
    expect(spans).toHaveLength(3);
    for (const span of spans) {
      expect(span.spanContext().traceId).toBe(turn.traceId);
    }
    const rootSpan = spans.find((span) => span.name === 'turn')!;
    expect(rootSpan.attributes.closure).toBe('completed');
    expect(rootSpan.attributes['session.id']).toBe('s1');
    const child = spans.find((span) => span.name === 'detect')!;
    expect(child.parentSpanContext?.spanId).toBe(rootSpan.spanContext().spanId);
    // 后续回合 traceId 各自独立（钉住器逐回合重钉）
    ctx.turnTrace.noteUserSpeechEnd('s1');
    ctx.turnTrace.endTurn('s1', 'completed');
    const second = ctx.turnTrace.list()[0]!;
    await ctx.otel.flush();
    const secondRoot = exporter
      .getFinishedSpans()
      .find((span) => span.name === 'turn' && span.spanContext().traceId !== turn.traceId);
    expect(secondRoot?.spanContext().traceId).toBe(second.traceId);
  });

  it('enabled=true + 握手 traceparent：根 span 的 traceId/spanId 钉成 harness 侧同一对，父 spanId = 握手 spanId', async () => {
    const exporter = new InMemorySpanExporter();
    const ctx = await createTraceContext({ exporter, otelEnabled: true });
    ctx.turnTrace.attachSession('s1', '00-cccccccccccccccccccccccccccccccc-dddddddddddddddd-01');
    const t0 = Date.now() - 1_000;
    ctx.turnTrace.noteUserSpeechEnd('s1', t0);
    ctx.turnTrace.markToolCall('s1', 'delegate_task', t0 + 300);
    ctx.turnTrace.endTurn('s1', 'completed', t0 + 900);
    const turn = ctx.turnTrace.list()[0]!;
    await ctx.otel.flush();
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(2);
    for (const span of spans) expect(span.spanContext().traceId).toBe('cccccccccccccccccccccccccccccccc');
    const rootSpan = spans.find((span) => span.name === 'turn')!;
    expect(rootSpan.spanContext().spanId).toBe(turn.spanId);
    expect(rootSpan.parentSpanContext?.spanId).toBe('dddddddddddddddd');
    const child = spans.find((span) => span.name === 'detect')!;
    expect(child.parentSpanContext?.spanId).toBe(turn.spanId);
    expect(child.spanContext().spanId).not.toBe(turn.spanId);
  });

  it('会话 detach 补发连接级根 span o5.connection：spanId = 握手 spanId，回合 turn 以其为父', async () => {
    const exporter = new InMemorySpanExporter();
    const ctx = await createTraceContext({ exporter, otelEnabled: true });
    const t0 = Date.now() - 5_000;
    ctx.turnTrace.attachSession('s1', '00-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee-ffffffffffffffff-01', t0);
    ctx.turnTrace.noteUserSpeechEnd('s1', t0 + 1_000);
    ctx.turnTrace.endTurn('s1', 'completed', t0 + 2_000);
    ctx.turnTrace.detachSession('s1', t0 + 4_000);
    await ctx.otel.flush();
    const spans = exporter.getFinishedSpans();
    const conn = spans.find((span) => span.name === 'o5.connection')!;
    expect(conn.spanContext().traceId).toBe('eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee');
    expect(conn.spanContext().spanId).toBe('ffffffffffffffff');
    expect(conn.parentSpanContext).toBeUndefined();
    expect(conn.attributes['session.id']).toBe('s1');
    const turn = spans.find((span) => span.name === 'turn')!;
    expect(turn.parentSpanContext?.spanId).toBe('ffffffffffffffff');
    // 无握手 traceparent 的会话不发连接 span
    ctx.turnTrace.attachSession('s2');
    ctx.turnTrace.detachSession('s2');
    await ctx.otel.flush();
    expect(exporter.getFinishedSpans().filter((span) => span.name === 'o5.connection')).toHaveLength(1);
  });

  it('导出失败静默降级：不抛错、只告警一次、回合照常落库', async () => {
    const failing: SpanExporter = {
      export: (_spans, cb) => cb({ code: ExportResultCode.FAILED, error: new Error('ECONNREFUSED otel:4318') }),
      shutdown: () => Promise.resolve(),
    };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const ctx = await createTraceContext({ exporter: failing, otelEnabled: true });
      ctx.turnTrace.attachSession('s1');
      ctx.turnTrace.noteUserSpeechEnd('s1');
      ctx.turnTrace.endTurn('s1', 'completed');
      await ctx.otel.flush();
      ctx.turnTrace.noteUserSpeechEnd('s1');
      ctx.turnTrace.endTurn('s1', 'interrupted');
      await ctx.otel.flush();
      // 回合照常落库（导出是旁路）
      expect(ctx.turnTrace.list()).toHaveLength(2);
      // 只告警一次
      const otelWarns = warnSpy.mock.calls.filter((call) => String(call[0]).includes('OTel 导出失败'));
      expect(otelWarns).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('o5-adapter traceparent 注入', () => {
  it('连接层构建即生成 W3C traceparent；resetTransport 重建后刷新', async () => {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    await ctx.start();
    ctx.plugin(o5AdapterPlugin);
    await tick();
    if (!ctx.o5) throw new Error('o5 plugin failed to load');
    contexts.push(ctx);
    const first = ctx.o5.wsTraceparent;
    expect(first).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    ctx.o5.resetTransport();
    const second = ctx.o5.wsTraceparent;
    expect(second).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(second).not.toBe(first);
  });
});
