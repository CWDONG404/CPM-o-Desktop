/**
 * 链路拓扑聚合器单测（消融说明 §五1）：
 * - 快照含全部节点/边（moduleId 词表稳定 —— 前端契约）；
 * - 状态映射：注入假 precheck 断言 error/degraded；配置开关断言 disabled；
 *   search 无 embedder 断言 degraded FTS-only；
 * - 状态变化才推送（订阅者只在 status|mode 翻转时收到快照）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { TopologyPrecheckItem, TopologySnapshot } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as forkPlugin from '../src/plugins/fork';
import * as memoryPlugin from '../src/plugins/memory';
import * as metricsPlugin from '../src/plugins/metrics';
import * as searchPlugin from '../src/plugins/search';
import * as topologyPlugin from '../src/plugins/topology';

const contexts: Context[] = [];

async function createTestContext(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(metricsPlugin);
  ctx.plugin(searchPlugin);
  ctx.plugin(memoryPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(topologyPlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

function nodeOf(snapshot: TopologySnapshot, moduleId: string) {
  const node = snapshot.nodes.find((item) => item.moduleId === moduleId);
  expect(node, `节点缺失：${moduleId}`).toBeDefined();
  return node!;
}

describe('拓扑快照形状（前端契约）', () => {
  it('节点词表齐全、边引用的 moduleId 都在节点表内', async () => {
    const ctx = await createTestContext();
    const snapshot = ctx.topology.snapshot();
    const ids = new Set(snapshot.nodes.map((node) => node.moduleId));
    for (const moduleId of [
      'interaction', 'fork', 'o5-adapter', 'perception', 'rule-gate', 'brain',
      'executor', 'agent-runner', 'task-session', 'todo', 'cron', 'toolflow',
      'notes', 'tools', 'memory', 'search', 'metrics', 'wire-ledger',
      'developer', 'sqlite', 'config-center',
    ]) {
      expect(ids.has(moduleId), `缺节点 ${moduleId}`).toBe(true);
    }
    expect(snapshot.edges.length).toBeGreaterThan(0);
    for (const edge of snapshot.edges) {
      expect(ids.has(edge.from), `边 ${edge.id} from 不在词表`).toBe(true);
      expect(ids.has(edge.to), `边 ${edge.id} to 不在词表`).toBe(true);
      expect(['main', 'delegate', 'bypass']).toContain(edge.kind);
    }
    // 每个节点都有五色之一的 status + detail + since
    for (const node of snapshot.nodes) {
      expect(['active', 'degraded', 'disabled', 'error', 'idle']).toContain(node.status);
      expect(node.detail.length).toBeGreaterThan(0);
      expect(node.since).toBeGreaterThan(0);
    }
  });
});

describe('状态映射', () => {
  it('配置开关：关 search → disabled；重新打开 → 离开 disabled', async () => {
    const ctx = await createTestContext();
    // 无 embedder：向量路缺席 → degraded FTS-only
    expect(nodeOf(ctx.topology.snapshot(), 'search').status).toBe('degraded');
    expect(nodeOf(ctx.topology.snapshot(), 'search').detail).toContain('FTS-only');

    ctx.configCenter.set('search', 'enabled', false);
    const disabled = nodeOf(ctx.topology.snapshot(), 'search');
    expect(disabled.status).toBe('disabled');
    expect(disabled.detail).toContain('停用');

    ctx.configCenter.set('search', 'enabled', true);
    expect(nodeOf(ctx.topology.snapshot(), 'search').status).toBe('degraded');
  });

  it('注入 precheck：fail → error、warn → degraded', async () => {
    const ctx = await createTestContext();
    const items: TopologyPrecheckItem[] = [
      { key: 'o5-adapter', label: '前台模型', status: 'fail', detail: '未配置模型端点' },
      { key: 'brain', label: '后台模型', status: 'warn', detail: '端点响应偏慢' },
      { key: 'sqlite', label: 'SQLite', status: 'ok', detail: '可写' },
    ];
    ctx.topology.setPrecheckProvider(() => items);
    const snapshot = ctx.topology.snapshot();
    const o5 = nodeOf(snapshot, 'o5-adapter');
    expect(o5.status).toBe('error');
    expect(o5.detail).toContain('未配置模型端点');
    const brain = nodeOf(snapshot, 'brain');
    expect(brain.status).toBe('degraded');
    expect(brain.mode).toBe('llm');
    expect(nodeOf(snapshot, 'sqlite').status).toBe('active');
  });

  it('memory：distillEnabled=false → degraded；enabled=false → disabled（disabled 优先）', async () => {
    const ctx = await createTestContext();
    expect(nodeOf(ctx.topology.snapshot(), 'memory').status).toBe('active');
    ctx.configCenter.set('memory', 'distillEnabled', false);
    expect(nodeOf(ctx.topology.snapshot(), 'memory').status).toBe('degraded');
    ctx.configCenter.set('memory', 'enabled', false);
    expect(nodeOf(ctx.topology.snapshot(), 'memory').status).toBe('disabled');
  });

  it('fork：订阅者被关 → degraded 且 detail 点名；模块关 → disabled', async () => {
    const ctx = await createTestContext();
    ctx.forkHub.subscribe('interaction-o5:sess_x', () => {});
    ctx.configCenter.set('fork', 'subscribers', { 'interaction-o5': false });
    const degraded = nodeOf(ctx.topology.snapshot(), 'fork');
    expect(degraded.status).toBe('degraded');
    expect(degraded.detail).toContain('interaction-o5');
    ctx.configCenter.set('fork', 'enabled', false);
    expect(nodeOf(ctx.topology.snapshot(), 'fork').status).toBe('disabled');
  });

  it('未装载的可选模块报 idle（perception/brain 等缺席不连坐）', async () => {
    const ctx = await createTestContext();
    const snapshot = ctx.topology.snapshot();
    expect(nodeOf(snapshot, 'perception').status).toBe('idle');
    expect(nodeOf(snapshot, 'todo').status).toBe('idle');
    // interaction-bridge 未装载：idle，且不再有任何「档位」标注（只有真实链路）
    const bridge = nodeOf(snapshot, 'interaction');
    expect(bridge.status).toBe('idle');
    expect(bridge.mode).toBeUndefined();
  });
});

describe('状态变化推送（topology.update 数据源）', () => {
  it('status 翻转才通知订阅者；无变化不推', async () => {
    const ctx = await createTestContext();
    ctx.topology.snapshot(); // 建立基线（首轮全部节点视为变化）
    const pushes: TopologySnapshot[] = [];
    ctx.topology.subscribe((snapshot) => pushes.push(snapshot));

    ctx.topology.refresh(); // 无变化：不推
    expect(pushes).toHaveLength(0);

    ctx.configCenter.set('search', 'enabled', false); // 配置变更钩子自动 refresh → 推一次
    expect(pushes).toHaveLength(1);
    expect(nodeOf(pushes[0]!, 'search').status).toBe('disabled');

    ctx.topology.refresh(); // 状态已稳定：再巡检不重复推
    expect(pushes).toHaveLength(1);
  });
});

describe('precheck TTL 缓存（空闲探测降频）', () => {
  it('TTL 内多次快照/巡检只探测一次；换 provider 缓存立即作废', async () => {
    const ctx = await createTestContext();
    let calls = 0;
    const ok: TopologyPrecheckItem[] = [{ key: 'sqlite', label: 'SQLite', status: 'ok', detail: '可写' }];
    ctx.topology.setPrecheckProvider(() => {
      calls += 1;
      return ok;
    });
    await new Promise((resolve) => setImmediate(resolve)); // setPrecheckProvider 的 deferred refresh 跑完
    expect(nodeOf(ctx.topology.snapshot(), 'sqlite').status).toBe('active');
    ctx.topology.refresh();
    ctx.topology.refresh();
    expect(nodeOf(ctx.topology.snapshot(), 'sqlite').status).toBe('active');
    expect(calls).toBe(1); // 60s TTL 内：4 次快照/巡检只真正探测一次

    ctx.topology.setPrecheckProvider(() => {
      calls += 1;
      return [{ key: 'sqlite', label: 'SQLite', status: 'fail', detail: '库文件不可写' }];
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(nodeOf(ctx.topology.snapshot(), 'sqlite').status).toBe('error');
    expect(calls).toBe(2);
  });

  it('TTL 过期后重新探测（注入虚拟时钟）；探测抛错不缓存、下一轮重试', async () => {
    const ctx = await createTestContext();
    let now = 1_000;
    let calls = 0;
    let fail = true;
    const center = new topologyPlugin.TopologyCenter(ctx, { precheckTtlMs: 60_000, now: () => now });
    center.setPrecheckProvider(() => {
      calls += 1;
      if (fail) throw new Error('探测失败');
      return [{ key: 'sqlite', label: 'SQLite', status: 'ok', detail: '可写' }];
    });
    // 抛错：不缓存（每轮都重试），按无数据处理
    expect(nodeOf(center.snapshot(), 'sqlite').status).toBe('active');
    expect(nodeOf(center.snapshot(), 'sqlite').status).toBe('active');
    expect(calls).toBe(2);
    // 成功：缓存命中，TTL 内不再探测
    fail = false;
    expect(nodeOf(center.snapshot(), 'sqlite').status).toBe('active');
    center.refresh();
    expect(calls).toBe(3);
    // 时钟推过 TTL：重新探测
    now += 60_001;
    center.refresh();
    expect(calls).toBe(4);
  });
});
