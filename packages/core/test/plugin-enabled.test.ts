/**
 * 插件级 enabled 开关单测（消融说明 §四①②③）：
 * - ConfigurablePlugin 基类自动补标准 enabled 字段（默认 true, tier common）；
 * - 关 search 后 searchMemory 返回「已停用」降级结果（不抛错，不注销服务）；
 * - fork 订阅者级开关（fork.subscribers 完整名/冒号前缀匹配 + 模块级 enabled）；
 * - memory distillEnabled（L2 提炼开关）与 enabled（L1 不注入）语义。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { isDisabledResult } from '../src/services/configurable';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as forkPlugin from '../src/plugins/fork';
import * as memoryPlugin from '../src/plugins/memory';
import * as searchPlugin from '../src/plugins/search';
import type { ForkFrame } from '../src/plugins/fork';

const contexts: Context[] = [];

async function createTestContext(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(searchPlugin);
  ctx.plugin(memoryPlugin);
  ctx.plugin(forkPlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

const frame: ForkFrame = { track: 'audio', payload: { pcm16: '' }, ts: Date.now() };

describe('ConfigurablePlugin 标准 enabled 字段', () => {
  it('所有 namespace 自动获得 enabled（默认 true, tier common），已显式声明的不重复补', async () => {
    const ctx = await createTestContext();
    for (const namespace of ['search', 'memory', 'fork']) {
      const descriptor = ctx.configRegistry.describe(namespace, ctx.configCenter);
      const field = descriptor?.fields.find((item) => item.key === 'enabled');
      expect(field, `namespace ${namespace} 缺 enabled 字段`).toBeDefined();
      expect(field?.kind).toBe('boolean');
      expect(field?.defaultValue).toBe(true);
      expect(field?.uiHint.tier).toBe('common');
    }
    // fork 是显式声明（危险项警示文案），确认没有出现重复字段
    const forkFields = ctx.configRegistry.describe('fork', ctx.configCenter)?.fields.filter((f) => f.key === 'enabled');
    expect(forkFields).toHaveLength(1);
  });

  it('enabled getter 热生效：写配置中心立即翻转', async () => {
    const ctx = await createTestContext();
    expect(ctx.search.enabled).toBe(true);
    ctx.configCenter.set('search', 'enabled', false);
    expect(ctx.search.enabled).toBe(false);
    ctx.configCenter.set('search', 'enabled', true);
    expect(ctx.search.enabled).toBe(true);
  });
});

describe('search 停用降级语义', () => {
  it('关 search 后 searchMemory 返回停用说明（不抛错）；重新打开即恢复', async () => {
    const ctx = await createTestContext();
    ctx.memory.l2Append({ kind: 'note', title: '天气备忘', body: '明天多云' });

    ctx.configCenter.set('search', 'enabled', false);
    const result = await ctx.search.searchMemory('天气');
    expect(isDisabledResult(result)).toBe(true);
    if (isDisabledResult(result)) {
      expect(result.moduleId).toBe('search');
      expect(result.notice).toContain('已停用');
      expect(result.notice).toContain('search.enabled=false');
    }

    // 不注销服务：打开开关即恢复正常检索
    ctx.configCenter.set('search', 'enabled', true);
    const hits = await ctx.search.searchMemory('天气');
    expect(isDisabledResult(hits)).toBe(false);
    if (!isDisabledResult(hits)) {
      expect(hits.length).toBeGreaterThan(0);
    }
  });
});

describe('fork 订阅者级开关（fork.subscribers）', () => {
  it('完整名与冒号前缀匹配均可关闭；其余订阅者不受影响', async () => {
    const ctx = await createTestContext();
    const received: string[] = [];
    ctx.forkHub.subscribe('interaction-o5:sess_1', () => void received.push('o5'));
    ctx.forkHub.subscribe('interaction-brain:sess_1', () => void received.push('brain'));
    ctx.forkHub.subscribe('observer', () => void received.push('observer'));

    // 冒号前缀关小脑复制份 + 完整名关 observer
    ctx.configCenter.set('fork', 'subscribers', { 'interaction-o5': false, observer: false });
    const stats = ctx.forkHub.publish(frame);
    expect(stats.deliveredTo).toEqual(['interaction-brain:sess_1']);
    expect(stats.skipped.sort()).toEqual(['interaction-o5:sess_1', 'observer']);

    // 改回配置即恢复（不注销订阅者）
    ctx.configCenter.set('fork', 'subscribers', {});
    const statsAfter = ctx.forkHub.publish(frame);
    expect(statsAfter.deliveredTo.sort()).toEqual(['interaction-brain:sess_1', 'interaction-o5:sess_1', 'observer']);
    expect(statsAfter.skipped).toEqual([]);
  });

  it('模块级 fork.enabled=false 时所有订阅者断供', async () => {
    const ctx = await createTestContext();
    ctx.forkHub.subscribe('a', () => {});
    ctx.forkHub.subscribe('b', () => {});
    ctx.configCenter.set('fork', 'enabled', false);
    const stats = ctx.forkHub.publish(frame);
    expect(stats.deliveredTo).toEqual([]);
    expect(stats.skipped.sort()).toEqual(['a', 'b']);
  });
});

describe('memory 开关语义', () => {
  it('distillEnabled：提炼开关关闭即 false；模块级 enabled 关闭也算关', async () => {
    const ctx = await createTestContext();
    expect(ctx.memory.distillEnabled).toBe(true);
    ctx.configCenter.set('memory', 'distillEnabled', false);
    expect(ctx.memory.distillEnabled).toBe(false);
    ctx.configCenter.set('memory', 'distillEnabled', true);
    ctx.configCenter.set('memory', 'enabled', false);
    expect(ctx.memory.distillEnabled).toBe(false);
  });

  it('enabled=false 时长期记忆不注入（buildLongTermMemory 返回空串），数据仍在', async () => {
    const ctx = await createTestContext();
    ctx.memory.applyEvents([{ id: null, kind: 'fact', title: '称呼', summary: '树苏', status: 'unknown', time: null }], { type: 'tool' });
    expect(ctx.memory.buildLongTermMemory()).toContain('树苏');
    ctx.configCenter.set('memory', 'enabled', false);
    expect(ctx.memory.buildLongTermMemory()).toBe('');
    ctx.configCenter.set('memory', 'enabled', true);
    expect(ctx.memory.buildLongTermMemory()).toContain('树苏');
  });
});
