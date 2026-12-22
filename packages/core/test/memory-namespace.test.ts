/**
 * 记忆命名空间隔离单测（memory.namespace 配置）：
 * - 长期记忆事件/L2 读写按命名空间隔离（列表/检索/长期记忆注入均不跨域）；
 * - 混合检索按命名空间隔离（FTS 路 + 向量路都不召回他域条目）；
 * - 切回原命名空间数据仍在（隔离不是删除）；
 * - overview 暴露 indexHealth（覆盖率/向量路/分词层状态 + 当前命名空间）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import type { EmbeddingClient } from '../src/services/embedding';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as searchPlugin from '../src/plugins/search';
import * as memoryPlugin from '../src/plugins/memory';
import { createMemoryGateway } from '../src/plugins/memory';

const DIM = 1024;

/** 全部文本同向的 fake embedder：向量路对任何 query 都能召回全部条目——正好考验命名空间过滤。 */
class UniformEmbedder implements EmbeddingClient {
  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map(() => {
      const vector = new Float32Array(DIM);
      vector[0] = 1;
      return vector;
    });
  }
}

const contexts: Context[] = [];

async function createTestContext(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(searchPlugin, { embedder: new UniformEmbedder() });
  ctx.plugin(memoryPlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

describe('记忆命名空间隔离', () => {
  it('长期记忆事件：不同命名空间读写互不可见，切回后数据仍在', async () => {
    const ctx = await createTestContext();
    const fact = (summary: string) => [{ id: null, kind: 'fact' as const, title: '常住城市', summary, status: 'unknown' as const, time: null }];
    ctx.memory.applyEvents(fact('北京'), { type: 'tool' });
    expect(ctx.memory.events().map((event) => event.summary)).toEqual(['北京']);

    ctx.configCenter.set('memory', 'namespace', 'test-iso');
    expect(ctx.memory.events()).toHaveLength(0); // 测试域看不到生产值
    ctx.memory.applyEvents(fact('上海'), { type: 'tool' });
    expect(ctx.memory.events()).toHaveLength(1);
    expect(ctx.memory.buildLongTermMemory()).toContain('上海');
    expect(ctx.memory.buildLongTermMemory()).not.toContain('北京');
    expect(ctx.memory.searchEvents('常住城市').map((event) => event.summary)).toEqual(['上海']);

    ctx.configCenter.set('memory', 'namespace', 'default');
    expect(ctx.memory.events().map((event) => event.summary)).toEqual(['北京']); // 切回不丢
  });

  it('L2 + 混合检索：FTS 路与向量路都只在当前命名空间内召回', async () => {
    const ctx = await createTestContext();
    ctx.memory.l2Append({ kind: 'distilled', title: '生产记忆', body: '用户喜欢在早晨喝咖啡' });
    ctx.configCenter.set('memory', 'namespace', 'test-iso');
    ctx.memory.l2Append({ kind: 'distilled', title: '测试记忆', body: '探针会话的测试暗号内容' });
    await new Promise((resolve) => setTimeout(resolve, 20)); // 等 fire-and-forget 向量入索引

    // 测试域：只能召回测试条目（uniform 向量本会命中一切——过滤生效的铁证）
    const testHits = await ctx.search.searchMemory('咖啡 暗号', 10);
    expect(Array.isArray(testHits)).toBe(true);
    const testTitles = (testHits as Array<{ title: string }>).map((hit) => hit.title);
    expect(testTitles).toContain('测试记忆');
    expect(testTitles).not.toContain('生产记忆');
    expect(ctx.memory.l2List().map((item) => item.title)).toEqual(['测试记忆']);

    // 生产域：反向同理
    ctx.configCenter.set('memory', 'namespace', 'default');
    const prodHits = await ctx.search.searchMemory('咖啡 暗号', 10);
    const prodTitles = (prodHits as Array<{ title: string }>).map((hit) => hit.title);
    expect(prodTitles).toContain('生产记忆');
    expect(prodTitles).not.toContain('测试记忆');
  });

  it('overview 暴露 indexHealth：覆盖率与向量/分词层状态一眼可见', async () => {
    const ctx = await createTestContext();
    ctx.memory.l2Append({ kind: 'distilled', title: '条目', body: '内容' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const overview = createMemoryGateway(ctx).overview();
    expect(overview.indexHealth).toMatchObject({
      namespace: 'default',
      l2Total: 1,
      ftsRows: 1,
      vecRows: 1,
      vectorEnabled: true,
    });
  });
});

describe('请求级记忆命名空间（对外 API memoryNamespace）', () => {
  it('l2Append/applyEvents 显式覆盖域生效；空串回落配置域', async () => {
    const ctx = await createTestContext();
    const pref = (title: string) => [{ id: null, kind: 'preference' as const, title, summary: title, status: 'unknown' as const, time: null }];
    ctx.memory.l2Append({ kind: 'distilled', title: '独立域条目', body: '内容', namespace: 'proj-alpha' });
    ctx.memory.applyEvents(pref('中文回答'), { type: 'tool' }, 'proj-alpha');
    ctx.memory.applyEvents(pref('回落条目'), { type: 'tool' }, '  '); // 空白覆盖 → 回落配置域
    // 配置域（default）看不到独立域条目
    expect(ctx.memory.l2List().map((item) => item.title)).not.toContain('独立域条目');
    expect(ctx.memory.events().map((event) => event.title)).toEqual(['回落条目']);
    expect(ctx.memory.buildLongTermMemory('proj-alpha')).toContain('中文回答');
    // 切到该域即可见
    ctx.configCenter.set('memory', 'namespace', 'proj-alpha');
    expect(ctx.memory.l2List().map((item) => item.title)).toContain('独立域条目');
    expect(ctx.memory.events().map((event) => event.title)).toEqual(['中文回答']);
  });

  it('searchMemory filter.namespace 显式覆盖配置域', async () => {
    const ctx = await createTestContext();
    ctx.memory.l2Append({ kind: 'distilled', title: '默认域', body: '甲', namespace: 'default' });
    ctx.memory.l2Append({ kind: 'distilled', title: '项目域', body: '乙', namespace: 'proj-beta' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const hits = await ctx.search.searchMemory('甲 乙', 10, { namespace: 'proj-beta' });
    const titles = (hits as Array<{ title: string }>).map((hit) => hit.title);
    expect(titles).toContain('项目域');
    expect(titles).not.toContain('默认域');
  });
});
