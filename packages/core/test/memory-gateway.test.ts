/**
 * 记忆网关单测（GET /memory 实况总览 + /memory/search 降级语义）：
 * overview 返回 L1 全量 + L2 预览（不下发全文）；search 插件缺席时空命中 + notice。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as memoryPlugin from '../src/plugins/memory';
import { createMemoryGateway } from '../src/plugins/memory';

const contexts: Context[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function buildCtx(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(memoryPlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

describe('记忆网关（createMemoryGateway）', () => {
  it('overview：长期记忆事件 + L2 预览截断（不下发全文），新→旧', async () => {
    const ctx = await buildCtx();
    ctx.memory.applyEvents([{ id: null, kind: 'fact', title: '称呼', summary: '水苏', status: 'unknown', time: null }], { type: 'tool' });
    ctx.memory.l2Append({ taskId: 'task_1', kind: 'distilled', title: '任务提炼', body: '正文'.repeat(200) });
    const gateway = createMemoryGateway(ctx);
    const overview = gateway.overview();
    expect(overview.l1).toHaveLength(0); // 旧 L1 只读保留，不再写入
    expect(overview.events).toHaveLength(1);
    expect(overview.events[0]).toMatchObject({ kind: 'fact', title: '称呼', summary: '水苏', sources: [{ type: 'tool' }] });
    expect(overview.l2).toHaveLength(1);
    expect(overview.l2[0]).toMatchObject({ taskId: 'task_1', kind: 'distilled', title: '任务提炼' });
    expect(overview.l2[0]!.preview.length).toBeLessThanOrEqual(160);
    expect('body' in overview.l2[0]!).toBe(false);
  });

  it('l2Detail：按 id 取全文 + 字节数；不存在 undefined；跨命名空间不可见', async () => {
    const ctx = await buildCtx();
    const item = ctx.memory.l2Append({ taskId: 'task_2', kind: 'artifact', title: '网页正文', body: '正文'.repeat(300) });
    const other = ctx.memory.l2Append({ kind: 'note', title: '别的域', body: 'x', namespace: 'test-ns' });
    const gateway = createMemoryGateway(ctx);
    const detail = gateway.l2Detail(item.id);
    expect(detail).toMatchObject({ id: item.id, taskId: 'task_2', kind: 'artifact', title: '网页正文' });
    expect(detail!.body.length).toBe(600);
    expect(detail!.bytes).toBe(Buffer.byteLength('正文'.repeat(300), 'utf8'));
    expect(detail!.preview.length).toBeLessThanOrEqual(160);
    expect(gateway.l2Detail('nope')).toBeUndefined();
    expect(gateway.l2Detail(other.id)).toBeUndefined();
  });

  it('search 插件缺席：空命中 + notice（不抛错）', async () => {
    const ctx = await buildCtx();
    const gateway = createMemoryGateway(ctx);
    const result = await gateway.search('任何词');
    expect(result.hits).toEqual([]);
    expect(result.notice).toContain('缺席');
  });
});
