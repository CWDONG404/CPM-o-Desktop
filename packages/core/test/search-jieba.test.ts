/**
 * jieba 中文预分词单测：写入/查询双侧预分词、分词前后召回对比、
 * 存量未分词数据的 FTS 行重建（reindexFts / reindexMissing 顺带）、
 * jieba 加载失败降级透传（检索路径不抛错）。
 *
 * 不注入 embedder：只走 FTS 路，聚焦分词层行为。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import {
  __setSegmenterLoaderForTest,
  buildFtsMatchQuery,
  segmenterActive,
  segmentText,
} from '../src/services/segmenter';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as searchPlugin from '../src/plugins/search';
import * as memoryPlugin from '../src/plugins/memory';

const contexts: Context[] = [];

async function createTestContext(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(searchPlugin); // provider 默认 local，模型没装就是 FTS-only，不会自己去下载
  ctx.plugin(memoryPlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  __setSegmenterLoaderForTest(); // 恢复默认 loader（个别用例注入了失败 loader）
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

describe('jieba 预分词 FTS 路', () => {
  it('分词函数：写入侧空格连接，查询侧复合词展开为子词 AND-组 OR 整词', () => {
    expect(segmenterActive()).toBe(true); // 本仓开发环境原生绑定应可用
    expect(segmentText('今天的会议整理了纪要')).toBe('今天 的 会议 整理 了 纪要');
    expect(buildFtsMatchQuery('会议纪要')).toBe('("会议" "纪要" OR "会议纪要")');
    expect(buildFtsMatchQuery('北京 天气')).toBe('"北京" AND "天气"');
    // 括号组与相邻词之间必须显式 AND，否则 FTS5 语法错误、整路 BM25 静默为空
    expect(buildFtsMatchQuery('火车票照片')).toBe('("火车" "车票" OR "火车票") AND "照片"');
    expect(buildFtsMatchQuery('，。！')).toBe(''); // 纯标点无有效检索词
  });

  it('中文短语查询命中分词后的文档："会议纪要" → "今天的会议整理了纪要"', async () => {
    const ctx = await createTestContext();
    ctx.memory.l2Append({ kind: 'task', title: '会议记录', body: '今天的会议整理了纪要' });
    ctx.memory.l2Append({ kind: 'task', title: '午饭', body: '今天吃了炸酱面' });
    const hits = await ctx.search.searchMemory('会议纪要');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.body).toContain('纪要');
  });

  it('召回对比：降级透传（未分词）命不中，分词后可命中', async () => {
    // 对照组：注入失败 loader 模拟原生绑定不可用 → 写入/查询双侧透传
    __setSegmenterLoaderForTest(() => null);
    const degraded = await createTestContext();
    expect(degraded.search.segmenterEnabled).toBe(false);
    degraded.memory.l2Append({ kind: 'task', title: '会议记录', body: '今天的会议整理了纪要' });
    // 连续汉字被 unicode61 并成单 token：子短语命不中，但整句原样查询仍可命中，且不抛错
    expect(await degraded.search.searchMemory('会议纪要')).toHaveLength(0);
    expect(await degraded.search.searchMemory('今天的会议整理了纪要')).toHaveLength(1);

    // 实验组：jieba 生效 → 同语料同查询可召回
    __setSegmenterLoaderForTest();
    const segmented = await createTestContext();
    expect(segmented.search.segmenterEnabled).toBe(true);
    segmented.memory.l2Append({ kind: 'task', title: '会议记录', body: '今天的会议整理了纪要' });
    expect(await segmented.search.searchMemory('会议纪要')).toHaveLength(1);
  });

  it('存量未分词数据：reindexFts 补齐缺失 FTS 行后可被中文短语命中', async () => {
    const ctx = await createTestContext();
    // 模拟 v7 迁移后的历史存量：只有主表行，FTS 行缺失（迁移重建了 FTS 表）
    ctx.sqlite.db
      .prepare('INSERT INTO memory_l2 (id, task_id, kind, title, body, created_at) VALUES (?, NULL, ?, ?, ?, ?)')
      .run('legacy_1', 'task', '会议记录', '今天的会议整理了纪要', Date.now());
    expect(await ctx.search.searchMemory('会议纪要')).toHaveLength(0); // 重建前召回为 0
    expect(ctx.search.reindexFts()).toBe(1);
    expect(ctx.search.reindexFts()).toBe(0); // 幂等：无缺失
    const hits = await ctx.search.searchMemory('会议纪要');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.id).toBe('legacy_1');
  });

  it('reindexMissing 顺带重建缺失 FTS 行（无 embedder 也生效）', async () => {
    const ctx = await createTestContext();
    ctx.sqlite.db
      .prepare('INSERT INTO memory_l2 (id, task_id, kind, title, body, created_at) VALUES (?, NULL, ?, ?, ?, ?)')
      .run('legacy_2', 'task', '会议记录', '今天的会议整理了纪要', Date.now());
    expect(await ctx.search.reindexMissing()).toBe(0); // 无 embedder：向量回灌 0 条
    expect(await ctx.search.searchMemory('会议纪要')).toHaveLength(1); // 但 FTS 行已顺带补齐
  });
});
