/**
 * AgentBus 注册中心（自省）单测：
 * - 具名订阅注册表正确（subscriber 名、minPriority、'*' 通配摊派打 wildcard 标）；
 * - 发布计数（publisher 按 source 约定映射 / 调用点显式传、count/lastSummary/totalCount/ratePerMin）；
 * - 注销清理（unsubscribe 后订阅者从注册表消失；无发布史的纯空 topic 不进快照）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { AgentBusService, createBusRegistryGateway } from '../src/services/agent-bus';

const contexts: Context[] = [];

async function createBusContext(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(AgentBusService);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

function topicOf(ctx: Context, topic: string) {
  return ctx.bus.registrySnapshot().topics.find((entry) => entry.topic === topic);
}

describe('AgentBus 注册中心（自省）', () => {
  it('具名订阅进注册表：subscriber 名 + minPriority；通配订阅摊到具体 topic 并打 wildcard 标', async () => {
    const ctx = await createBusContext();
    ctx.bus.subscribe('cron', () => undefined, { subscriber: 'interaction-bridge', minPriority: 2 });
    ctx.bus.subscribe('*', () => undefined, { subscriber: 'trace-log' });

    const entry = topicOf(ctx, 'cron');
    expect(entry).toBeDefined();
    const direct = entry!.subscribers.find((sub) => sub.name === 'interaction-bridge');
    expect(direct).toMatchObject({ minPriority: 2 });
    expect(direct?.wildcard).toBeUndefined();
    // '*' 订阅者出现在具体 topic 条目里，打 wildcard 标
    expect(entry!.subscribers.find((sub) => sub.name === 'trace-log')).toMatchObject({ wildcard: true });
    // '*' 条目本身列直接订阅者
    expect(topicOf(ctx, '*')!.subscribers.map((sub) => sub.name)).toEqual(['trace-log']);
  });

  it('发布计数：publisher 缺省按 source 约定映射，显式传优先；count/lastSummary/totalCount/ratePerMin 正确', async () => {
    const ctx = await createBusContext();
    ctx.bus.publish({ topic: 'cron', priority: 1, summary: '第一条', source: 'cron' });
    ctx.bus.publish({ topic: 'cron', priority: 1, summary: '第二条', source: 'cron' });
    // 显式 publisher 覆盖 source 约定
    ctx.bus.publish({ topic: 'cron', priority: 1, summary: '代发', source: 'center' }, { publisher: 'cron-relay' });

    const entry = topicOf(ctx, 'cron');
    expect(entry).toBeDefined();
    expect(entry!.totalCount).toBe(3);
    expect(entry!.ratePerMin).toBe(3); // 60s 窗口内全部命中
    const cron = entry!.publishers.find((pub) => pub.name === 'cron');
    expect(cron).toMatchObject({ count: 2, lastSummary: '第二条' });
    expect(cron!.lastAt).toBeGreaterThan(0);
    expect(entry!.publishers.find((pub) => pub.name === 'cron-relay')).toMatchObject({ count: 1, lastSummary: '代发' });
  });

  it('dropped_max_hop 消息也计入发布侧（发布行为本身发生了）', async () => {
    const ctx = await createBusContext();
    const result = ctx.bus.publish({ topic: 'loop', priority: 1, summary: '回环', source: 'brain', hop: 8, max_hop: 8 });
    expect(result.verdict).toBe('dropped_max_hop');
    expect(topicOf(ctx, 'loop')!.totalCount).toBe(1);
  });

  it('注销清理：unsubscribe 后订阅者从注册表消失；无发布史的纯空 topic 不进快照', async () => {
    const ctx = await createBusContext();
    const off = ctx.bus.subscribe('perception', () => undefined, { subscriber: 'rule-gate' });
    expect(topicOf(ctx, 'perception')!.subscribers.map((sub) => sub.name)).toEqual(['rule-gate']);

    off();
    // 该 topic 从未发布过 → 条目整体出清
    expect(topicOf(ctx, 'perception')).toBeUndefined();

    // 有发布史的 topic 注销订阅后条目保留（发布统计不丢），但订阅者清零
    const off2 = ctx.bus.subscribe('executor', () => undefined, { subscriber: 'test:tmp' });
    ctx.bus.publish({ topic: 'executor', priority: 0, summary: '事件', source: 'executor' });
    off2();
    const entry = topicOf(ctx, 'executor');
    expect(entry!.subscribers).toHaveLength(0);
    expect(entry!.totalCount).toBe(1);
  });

  it('网关快照与服务自省一致（admin-server 注入面）', async () => {
    const ctx = await createBusContext();
    ctx.bus.subscribe('rules', () => undefined, { subscriber: 'brain' });
    ctx.bus.publish({ topic: 'rules', priority: 1, summary: '候选规则', source: 'brain' });
    const gateway = createBusRegistryGateway(ctx.bus);
    const snapshot = gateway.snapshot();
    expect(snapshot.generatedAt).toBeGreaterThan(0);
    const entry = snapshot.topics.find((item) => item.topic === 'rules');
    expect(entry!.publishers[0]).toMatchObject({ name: 'brain', count: 1 });
    expect(entry!.subscribers[0]).toMatchObject({ name: 'brain' });
  });
});
