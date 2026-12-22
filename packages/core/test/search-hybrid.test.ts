/**
 * 混合检索单测：sqlite-vec KNN 向量路 + FTS5 + RRF 融合、L2 写入自动入索引、
 * 缺失回灌、无 embedder 时 FTS-only 降级（不炸）。
 *
 * fake embedder：把文本映射到 384 维空间的确定性向量（按主题词分配正交基），
 * 语义近似 = 同主题词 → 同方向；与本机默认模型 multilingual-e5-small 维度一致（v29 起 vec 表 float[384]）。
 * provider 默认 local：模型没装就是 FTS-only，插件不会自己去下载。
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

const DIM = 384;

/** 主题 → 正交基向量；文本按包含的主题词叠加（归一化）。 */
const TOPIC_AXES: Record<string, number> = { 天气: 0, 美食: 1, 代码: 2 };

class FakeEmbedder implements EmbeddingClient {
  calls: string[][] = [];

  async embed(texts: string[]): Promise<Float32Array[]> {
    this.calls.push(texts);
    return texts.map((text) => {
      const vector = new Float32Array(DIM);
      let hits = 0;
      for (const [topic, axis] of Object.entries(TOPIC_AXES)) {
        if (text.includes(topic)) {
          vector[axis] = 1;
          hits += 1;
        }
      }
      if (hits === 0) vector[DIM - 1] = 1; // 未知主题落到独立方向
      const norm = Math.sqrt(vector.reduce((acc, value) => acc + value * value, 0));
      return vector.map((value) => value / norm) as Float32Array;
    });
  }
}

const contexts: Context[] = [];

async function createTestContext(embedder?: EmbeddingClient): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(searchPlugin, embedder !== undefined ? { embedder } : {});
  ctx.plugin(memoryPlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

describe('sqlite-vec 向量路', () => {
  it('基础建表建出 memory_l2_vec 虚表（384 维 = 本机默认档）', async () => {
    const ctx = await createTestContext();
    const row = ctx.sqlite.db
      .prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name = 'memory_l2_vec'")
      .get() as { n: number };
    expect(row.n).toBe(1);
  });

  it('l2Append 自动入向量索引；向量路命中改写措辞的语义近邻（FTS 命不中）', async () => {
    const embedder = new FakeEmbedder();
    const ctx = await createTestContext(embedder);
    ctx.memory.l2Append({ kind: 'task', title: '天气查询结论', body: '明天多云 18-24 度' });
    ctx.memory.l2Append({ kind: 'task', title: '美食推荐', body: '怀柔虹鳟鱼好吃' });
    ctx.memory.l2Append({ kind: 'task', title: '代码修复记录', body: '修好了 OOM' });
    await flush(); // 等 fire-and-forget 入索引
    expect(
      (ctx.sqlite.db.prepare('SELECT COUNT(*) n FROM memory_l2_vec').get() as { n: number }).n,
    ).toBe(3);
    // 查询词与文档无字面重叠（FTS 空手），语义主题词"天气"命中向量路
    const hits = await ctx.search.searchMemory('后天天气如何');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.title).toBe('天气查询结论');
  });

  it('FTS 与向量双路 RRF 融合：双路都命中的排最前', async () => {
    const embedder = new FakeEmbedder();
    const ctx = await createTestContext(embedder);
    // both：字面含查询词 + 主题匹配；fts-only：字面命中但主题不同；vec-only：主题同但字面不同
    ctx.memory.l2Append({ kind: 'task', title: '北京 天气', body: '北京 天气 晴' });
    ctx.memory.l2Append({ kind: 'task', title: '北京 美食', body: '北京 烤鸭' });
    ctx.memory.l2Append({ kind: 'task', title: '天气 提醒', body: '出门带伞' });
    await flush();
    const hits = await ctx.search.searchMemory('北京 天气');
    expect(hits[0]?.title).toBe('北京 天气'); // 双路第一 → RRF 最高
    expect(hits.map((hit) => hit.title)).toContain('天气 提醒'); // 纯向量路也进结果
  });

  it('kind 过滤同时作用于两路', async () => {
    const embedder = new FakeEmbedder();
    const ctx = await createTestContext(embedder);
    ctx.memory.l2Append({ kind: 'task', title: '天气 任务', body: '天气 记录' });
    ctx.memory.l2Append({ kind: 'note', title: '天气 笔记', body: '天气 摘抄' });
    await flush();
    const hits = await ctx.search.searchMemory('天气', 10, { kind: 'note' });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.title).toBe('天气 笔记');
  });

  it('reindexMissing 回灌缺失向量（批量一次 embed）', async () => {
    const embedder = new FakeEmbedder();
    const ctx = await createTestContext(embedder);
    // 直接写表绕过 l2Append（模拟历史存量/入索引失败）
    const now = Date.now();
    for (let index = 0; index < 3; index++) {
      ctx.sqlite.db
        .prepare('INSERT INTO memory_l2 (id, task_id, kind, title, body, created_at) VALUES (?, NULL, ?, ?, ?, ?)')
        .run(`legacy_${index}`, 'task', `天气存量${index}`, '历史天气记录', now);
    }
    expect((ctx.sqlite.db.prepare('SELECT COUNT(*) n FROM memory_l2_vec').get() as { n: number }).n).toBe(0);
    const indexed = await ctx.search.reindexMissing();
    expect(indexed).toBe(3);
    expect((ctx.sqlite.db.prepare('SELECT COUNT(*) n FROM memory_l2_vec').get() as { n: number }).n).toBe(3);
    // 幂等：再跑无缺失
    expect(await ctx.search.reindexMissing()).toBe(0);
  });

  it('无 embedder（未配 EMBEDDING_API_KEY）：FTS-only 降级，不炸', async () => {
    const previous = process.env.EMBEDDING_API_KEY;
    delete process.env.EMBEDDING_API_KEY;
    try {
      const ctx = await createTestContext();
      expect(ctx.search.vectorEnabled).toBe(false);
      ctx.memory.l2Append({ kind: 'task', title: '天气 结论', body: '天气 多云' });
      await flush();
      const hits = await ctx.search.searchMemory('天气');
      expect(hits).toHaveLength(1); // FTS 路仍工作
      expect(await ctx.search.reindexMissing()).toBe(0);
    } finally {
      if (previous !== undefined) process.env.EMBEDDING_API_KEY = previous;
    }
  });

  it('embedder 抛错：向量路静默降级，FTS 结果照常返回', async () => {
    const broken: EmbeddingClient = {
      embed: async () => {
        throw new Error('endpoint down');
      },
    };
    const ctx = await createTestContext(broken);
    ctx.memory.l2Append({ kind: 'task', title: '天气 结论', body: '天气 多云' });
    await flush();
    const hits = await ctx.search.searchMemory('天气');
    expect(hits).toHaveLength(1);
  });
});

describe('vec 表维度跟随 embedder（ensureVecDim）', () => {
  const vecDimOf = (ctx: Context): number | undefined => {
    const row = ctx.sqlite.db
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'memory_l2_vec'")
      .get() as { sql: string } | undefined;
    const match = row?.sql.match(/float\[(\d+)\]/);
    return match ? Number(match[1]) : undefined;
  };

  class WideEmbedder implements EmbeddingClient {
    constructor(private readonly dim: number) {}
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map((text) => {
        const vector = new Float32Array(this.dim);
        vector[text.includes('天气') ? 0 : 1] = 1;
        return vector;
      });
    }
  }

  it('注入 1024 维 embedder（远端 bge-m3 / e5-large 维度）：首次写入把 384 维表重建成 1024 维，检索照常', async () => {
    const ctx = await createTestContext(new WideEmbedder(1024));
    expect(vecDimOf(ctx)).toBe(384);
    ctx.memory.l2Append({ kind: 'task', title: '天气 结论', body: '多云' });
    ctx.memory.l2Append({ kind: 'task', title: '代码 结论', body: '修好了' });
    await flush();
    expect(vecDimOf(ctx)).toBe(1024);
    expect((ctx.sqlite.db.prepare('SELECT COUNT(*) n FROM memory_l2_vec').get() as { n: number }).n).toBe(2);
    const hits = await ctx.search.searchMemory('明天天气');
    expect(hits[0]?.title).toBe('天气 结论');
    expect(ctx.search.indexStats()).toMatchObject({ l2Total: 2, vecRows: 2, vectorEnabled: true });
  });

  it('ensureVecDim 幂等：同维度不重建；换维度重建后旧向量清空、reindexMissing 用新 embedder 回灌', async () => {
    const ctx = await createTestContext(new WideEmbedder(1024));
    ctx.memory.l2Append({ kind: 'task', title: '天气 结论', body: '多云' });
    await flush();
    expect(ctx.search.ensureVecDim(1024)).toBe(false);
    expect(ctx.search.ensureVecDim(384)).toBe(true);
    expect(vecDimOf(ctx)).toBe(384);
    expect((ctx.sqlite.db.prepare('SELECT COUNT(*) n FROM memory_l2_vec').get() as { n: number }).n).toBe(0);
    // 回灌仍用 1024 维 embedder → 写入路径再次把表跟过去
    expect(await ctx.search.reindexMissing()).toBe(1);
    expect(vecDimOf(ctx)).toBe(1024);
    expect(ctx.search.ensureVecDim(0)).toBe(false);
  });
});
