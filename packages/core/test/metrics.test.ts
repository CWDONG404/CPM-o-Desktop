/**
 * 监控插件单测（§12.5）：
 * - computeStats 分位数；record/落库/订阅；summary 聚合；
 * - 阈值告警（阈值走配置中心，热生效）；委派 trace 聚合；保留期清理；
 * - 插桩联动：brain 委派逐段、fork 丢帧、o5-adapter unit RTT / 一句话 / 首响。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { METRIC_KIND } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { createConfigGateway } from '../src/services/configurable';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as metricsPlugin from '../src/plugins/metrics';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmClient } from '../src/plugins/brain';
import * as forkPlugin from '../src/plugins/fork';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import { computeStats } from '../src/plugins/metrics';
import { UNIT_PCM16_BYTES } from '@cpmo/protocol';

const contexts: Context[] = [];

/** 测试替身：一轮即给结论的确定性 LLM（任务模型未配置时不再有替身回复，委派测试须显式注入）。 */
const oneRoundLlm: LlmClient = { chat: async () => ({ content: '明天晴。', toolCalls: [] }) };

async function createTestContext(extraPlugins: unknown[] = []): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(metricsPlugin);
  for (const plugin of extraPlugins) {
    if (Array.isArray(plugin)) ctx.plugin(plugin[0] as Parameters<Context['plugin']>[0], plugin[1]);
    else ctx.plugin(plugin as Parameters<Context['plugin']>[0]);
  }
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('computeStats', () => {
  it('空集返回零值；分位数按秩取值', () => {
    expect(computeStats([]).count).toBe(0);
    const stats = computeStats(Array.from({ length: 100 }, (_, index) => index + 1)); // 1..100
    expect(stats.count).toBe(100);
    expect(stats.p50).toBe(50);
    expect(stats.p95).toBe(95);
    expect(stats.p99).toBe(99);
    expect(stats.max).toBe(100);
    expect(stats.avg).toBeCloseTo(50.5);
  });

  it('单样本各分位即该值', () => {
    const stats = computeStats([42]);
    expect(stats.p50).toBe(42);
    expect(stats.p99).toBe(42);
    expect(stats.max).toBe(42);
  });
});

describe('MetricsCenter', () => {
  it('record 落库 + 订阅推送 + recent/timeline 查询', async () => {
    const ctx = await createTestContext();
    const seen: string[] = [];
    const unsubscribe = ctx.metrics.subscribe((event) => seen.push(event.kind));
    ctx.metrics.record({ kind: METRIC_KIND.UNIT_RTT, value: 120, sessionId: 's1', refId: 'unit_001' });
    ctx.metrics.record({ kind: METRIC_KIND.SENTENCE, value: 900, sessionId: 's1', payload: { reason: 'turn_eos' } });
    ctx.metrics.record({ kind: METRIC_KIND.UNIT_RTT, value: 80, sessionId: 's2' });
    unsubscribe();
    ctx.metrics.record({ kind: METRIC_KIND.UNIT_RTT, value: 70 });
    expect(seen).toEqual([METRIC_KIND.UNIT_RTT, METRIC_KIND.SENTENCE, METRIC_KIND.UNIT_RTT]);
    // recent：新→旧 + kind 过滤
    const recent = ctx.metrics.recent({ kind: METRIC_KIND.UNIT_RTT });
    expect(recent).toHaveLength(3);
    expect(recent[0]?.value).toBe(70);
    // timeline：按会话旧→新
    const timeline = ctx.metrics.timeline('s1');
    expect(timeline.map((event) => event.kind)).toEqual([METRIC_KIND.UNIT_RTT, METRIC_KIND.SENTENCE]);
    expect(timeline[1]?.payload).toEqual({ reason: 'turn_eos' });
  });

  it('summary 聚合：分位数 + 计数 + 工具成功率 + gauges', async () => {
    const ctx = await createTestContext();
    for (const value of [100, 200, 300]) ctx.metrics.record({ kind: METRIC_KIND.UNIT_RTT, value });
    ctx.metrics.record({ kind: METRIC_KIND.TOOL_CALL, value: 50, payload: { name: 'web_search', status: 'ok' } });
    ctx.metrics.record({ kind: METRIC_KIND.TOOL_CALL, value: 60, payload: { name: 'shell', status: 'error' } });
    ctx.metrics.record({ kind: METRIC_KIND.FORK_DROP, refId: 'observer', value: 3 });
    ctx.metrics.record({ kind: METRIC_KIND.RULE_HIT, refId: 'rule-1' });
    ctx.metrics.setGauge('delegation_running', 2);
    const summary = ctx.metrics.summary();
    expect(summary.unitRtt.count).toBe(3);
    expect(summary.unitRtt.p50).toBe(200);
    expect(summary.unitRtt.max).toBe(300);
    expect(summary.toolCalls).toBe(2);
    expect(summary.toolFailures).toBe(1);
    expect(summary.forkDropped).toBe(3); // value 求和（一次可丢多帧）
    expect(summary.ruleHits).toBe(1);
    expect(summary.gauges.delegation_running).toBe(2);
  });

  it('告警：超阈值触发 warning、超 2 倍 critical；阈值走配置中心热生效', async () => {
    const ctx = await createTestContext();
    // 默认阈值 unit RTT P95 < 1000ms：注入超线样本
    for (let index = 0; index < 10; index++) ctx.metrics.record({ kind: METRIC_KIND.UNIT_RTT, value: 1500 });
    let alerts = ctx.metrics.alerts();
    const rttAlert = alerts.find((alert) => alert.id === 'unit-rtt-p95');
    expect(rttAlert).toBeDefined();
    expect(rttAlert?.severity).toBe('warning');
    // 配置中心把阈值调高 → 告警消失（热生效）
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    gateway.update('metrics', { alertUnitRttP95Ms: 5_000 });
    alerts = ctx.metrics.alerts();
    expect(alerts.find((alert) => alert.id === 'unit-rtt-p95')).toBeUndefined();
    // 调低到超 2 倍 → critical
    gateway.update('metrics', { alertUnitRttP95Ms: 700 });
    alerts = ctx.metrics.alerts();
    expect(alerts.find((alert) => alert.id === 'unit-rtt-p95')?.severity).toBe('critical');
  });

  it('委派 trace 聚合：逐段 + 总时长 + 状态 + 轮数', async () => {
    const ctx = await createTestContext();
    ctx.metrics.record({ kind: METRIC_KIND.DELEGATION_QUEUE, refId: 'task_a', value: 5, sessionId: 's1' });
    ctx.metrics.record({ kind: METRIC_KIND.DELEGATION_LLM, refId: 'task_a', value: 800, payload: { round: 1 } });
    ctx.metrics.record({ kind: METRIC_KIND.DELEGATION_LLM, refId: 'task_a', value: 600, payload: { round: 2 } });
    ctx.metrics.record({ kind: METRIC_KIND.DELEGATION_TOTAL, refId: 'task_a', value: 1500, payload: { status: 'done', rounds: 2 } });
    ctx.metrics.record({ kind: METRIC_KIND.DELEGATION_QUEUE, refId: 'task_b', value: 3 });
    // tool_call_ms（前台 tool_call 检出→回填完成）：附着到已有 trace；孤儿 refId 不建组
    ctx.metrics.record({ kind: METRIC_KIND.TOOL_CALL, refId: 'task_a', value: 1450, payload: { name: 'delegate_task', status: 'ok' } });
    ctx.metrics.record({ kind: METRIC_KIND.TOOL_CALL, refId: 'tc_orphan', value: 2, payload: { name: 'show_card', status: 'ok' } });
    const traces = ctx.metrics.delegations();
    expect(traces).toHaveLength(2);
    expect(traces.some((trace) => trace.delegationId === 'tc_orphan')).toBe(false);
    const taskA = traces.find((trace) => trace.delegationId === 'task_a');
    expect(taskA?.segments.map((segment) => segment.kind)).toEqual([
      METRIC_KIND.DELEGATION_QUEUE,
      METRIC_KIND.DELEGATION_LLM,
      METRIC_KIND.DELEGATION_LLM,
      METRIC_KIND.TOOL_CALL,
    ]);
    expect(taskA?.totalMs).toBe(1500);
    expect(taskA?.status).toBe('done');
    expect(taskA?.rounds).toBe(2);
    expect(taskA?.sessionId).toBe('s1');
    // 未完成的 task_b 无 totalMs
    expect(traces.find((trace) => trace.delegationId === 'task_b')?.totalMs).toBeUndefined();
  });

  it('保留期清理：超期事件被删除', async () => {
    const ctx = await createTestContext();
    const old = Date.now() - 30 * 86_400_000;
    ctx.metrics.record({ kind: METRIC_KIND.UNIT_RTT, value: 1, ts: old });
    ctx.metrics.record({ kind: METRIC_KIND.UNIT_RTT, value: 2 });
    const removed = ctx.metrics.purge();
    expect(removed).toBe(1);
    expect(ctx.metrics.recent({ kind: METRIC_KIND.UNIT_RTT })).toHaveLength(1);
  });

  it('event-loop lag 哨兵：内存环有样本', async () => {
    const ctx = await createTestContext();
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    gateway.update('metrics', { lagSampleIntervalMs: 10 });
    await sleep(80);
    const stats = ctx.metrics.eventLoopLagStats();
    expect(stats.count).toBeGreaterThan(0);
    expect(stats.p99).toBeGreaterThanOrEqual(0);
  });
});

describe('插桩联动', () => {
  it('brain 委派：queue/llm/total/rounds 逐段落库 + running gauge', async () => {
    const ctx = await createTestContext([[brainPlugin, { llm: oneRoundLlm }]]);
    const task = ctx.brain.delegate('查一下明天天气', 'default', 's1');
    // 注入的 LLM 一轮即 done
    await sleep(20);
    expect(ctx.brain.observe(task.id)?.status).toBe('done');
    const traces = ctx.metrics.delegations();
    expect(traces).toHaveLength(1);
    const trace = traces[0];
    expect(trace?.delegationId).toBe(task.id);
    expect(trace?.sessionId).toBe('s1');
    expect(trace?.status).toBe('done');
    expect(trace?.rounds).toBe(1);
    expect(trace?.segments.some((segment) => segment.kind === METRIC_KIND.DELEGATION_QUEUE)).toBe(true);
    expect(trace?.segments.some((segment) => segment.kind === METRIC_KIND.DELEGATION_LLM)).toBe(true);
    expect(ctx.metrics.summary().gauges.delegation_running).toBe(0);
  });

  it('fork 丢帧：慢消费者队列满 → fork_drop 事件', async () => {
    const ctx = await createTestContext([forkPlugin]);
    ctx.forkHub.subscribe('slow', async () => sleep(50), { queueCapacity: 1 });
    for (let index = 0; index < 4; index++) {
      ctx.forkHub.publish({ track: 'audio', payload: index, ts: Date.now() });
    }
    const drops = ctx.metrics.recent({ kind: METRIC_KIND.FORK_DROP });
    expect(drops.length).toBeGreaterThan(0);
    expect(drops[0]?.refId).toBe('slow');
  });

  it('o5-adapter：unit RTT / 一句话 / 首响 / 丢弃全部可观测', async () => {
    const ctx = await createTestContext([o5AdapterPlugin]);
    const adapter = ctx.o5;
    adapter.setSession('s-o5');
    // 1) 发一个 unit（force_commit 静音补齐）→ ACK → unit_rtt
    const sent = adapter.pushAudio({ forceCommit: true });
    expect(sent).toHaveLength(1);
    await sleep(5);
    adapter.handleServerEvent({ type: 'response.unit.committed', input_id: sent[0]!.input_id });
    const rtt = ctx.metrics.recent({ kind: METRIC_KIND.UNIT_RTT });
    expect(rtt).toHaveLength(1);
    expect(rtt[0]?.value).toBeGreaterThanOrEqual(4);
    expect(rtt[0]?.sessionId).toBe('s-o5');
    // 2) 回填 → 首个 spoken delta → first_response；spoken.end → sentence
    adapter.pushToolResult('call_1', '明天多云 18 到 24 度');
    await sleep(5);
    adapter.handleServerEvent({ type: 'response.spoken.delta', text: '明' });
    adapter.handleServerEvent({ type: 'response.spoken.delta', text: '天' });
    await sleep(5);
    adapter.handleServerEvent({ type: 'response.spoken.end', reason: 'turn_eos' });
    const firstResponse = ctx.metrics.recent({ kind: METRIC_KIND.FIRST_RESPONSE });
    expect(firstResponse).toHaveLength(1);
    expect(firstResponse[0]?.payload).toEqual({ trigger: 'tool_result' });
    const sentence = ctx.metrics.recent({ kind: METRIC_KIND.SENTENCE });
    expect(sentence).toHaveLength(1);
    expect(sentence[0]?.payload).toEqual({ reason: 'turn_eos' });
    // 3) one-in-flight 队列挤爆 → unit_dropped（上限 2，第 4 个 unit 挤掉最旧）
    const pcm = new Uint8Array(UNIT_PCM16_BYTES);
    adapter.pushAudio({ pcm16: pcm });
    adapter.pushAudio({ pcm16: pcm });
    adapter.pushAudio({ pcm16: pcm }); // pending=1 + queued=2 → 满
    adapter.pushAudio({ pcm16: pcm }); // 挤掉最旧
    expect(ctx.metrics.recent({ kind: METRIC_KIND.UNIT_DROPPED })).toHaveLength(1);
    // 4) 模型侧 metrics 附着字段原样入库
    adapter.handleServerEvent({
      type: 'response.spoken.delta',
      text: '好',
      metrics: { prefill_ms: 12.5, kv_cache_length: 4096 },
    });
    const modelMetrics = ctx.metrics.recent({ kind: METRIC_KIND.MODEL_METRICS });
    expect(modelMetrics).toHaveLength(1);
    expect(modelMetrics[0]?.payload).toEqual({ prefill_ms: 12.5, kv_cache_length: 4096 });
  });

  it('metrics 缺席时插桩静默跳过（可选依赖不炸）', async () => {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    ctx.plugin(brainPlugin, { llm: oneRoundLlm });
    await ctx.start();
    contexts.push(ctx);
    const task = ctx.brain.delegate('无监控上下文');
    await sleep(20);
    expect(ctx.brain.observe(task.id)?.status).toBe('done');
  });
});
