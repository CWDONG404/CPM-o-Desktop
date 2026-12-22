/**
 * task-session 单测：fork 树落库 + Cordis fork scope 真实绑定 ——
 * create/fork 建立子 scope、closed 时 dispose（scope 内服务不可达）、
 * 重复 dispose 幂等不炸、父会话 close 级联销毁子孙 scope。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import * as taskSessionPlugin from '../src/plugins/task-session';

const contexts: Context[] = [];

async function createTestContext(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(taskSessionPlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

describe('task-session Cordis fork scope 绑定', () => {
  it('create/fork 落库并建立子 scope（ID 派生 A → A-1 → A-1-1）', async () => {
    const ctx = await createTestContext();
    const root = ctx.taskSession.create();
    expect(ctx.taskSession.contextOf(root.id)).toBeDefined();

    const child = ctx.taskSession.fork(root.id);
    expect(child?.id).toBe(`${root.id}-1`);
    expect(child?.copyId).toBe('1');
    const grand = ctx.taskSession.fork(child!.id);
    expect(grand?.id).toBe(`${root.id}-1-1`);

    // fork 树落库可查；每个会话都有独立 scope 上下文
    expect(ctx.taskSession.tree(root.id)).toHaveLength(3);
    expect(ctx.taskSession.contextOf(child!.id)).toBeDefined();
    expect(ctx.taskSession.contextOf(grand!.id)).toBeDefined();
    expect(ctx.taskSession.contextOf(child!.id)).not.toBe(ctx.taskSession.contextOf(grand!.id));
  });

  it('closed 会话 dispose 对应 scope：scope 内注册的服务不可达', async () => {
    const ctx = await createTestContext();
    const root = ctx.taskSession.create();
    const child = ctx.taskSession.fork(root.id)!;
    const childCtx = ctx.taskSession.contextOf(child.id)!;

    childCtx.set('sessionProbe', { alive: true });
    expect((ctx.get('sessionProbe') as { alive: boolean } | undefined)?.alive).toBe(true);

    expect(ctx.taskSession.setStatus(child.id, 'closed')).toBe(true);
    expect(ctx.get('sessionProbe')).toBeUndefined(); // scope dispose → 服务不可达
    expect(ctx.taskSession.contextOf(child.id)).toBeUndefined(); // 绑定映射同步清理
    expect(ctx.taskSession.get(child.id)?.status).toBe('closed'); // 落库状态不受影响
  });

  it('重复 dispose 幂等：反复 closed 不炸', async () => {
    const ctx = await createTestContext();
    const root = ctx.taskSession.create();
    const child = ctx.taskSession.fork(root.id)!;
    expect(ctx.taskSession.setStatus(child.id, 'closed')).toBe(true);
    expect(() => ctx.taskSession.setStatus(child.id, 'closed')).not.toThrow();
    expect(() => ctx.taskSession.setStatus(child.id, 'closed')).not.toThrow();
    // 不存在的会话：no-op、不炸
    expect(ctx.taskSession.setStatus('sess_missing', 'closed')).toBe(false);
  });

  it('父会话 close 级联 dispose 子孙 scope（泄漏防护）', async () => {
    const ctx = await createTestContext();
    const root = ctx.taskSession.create();
    const child = ctx.taskSession.fork(root.id)!;
    const grand = ctx.taskSession.fork(child.id)!;
    ctx.taskSession.contextOf(grand.id)!.set('grandProbe', { alive: true });

    ctx.taskSession.setStatus(root.id, 'closed');
    expect(ctx.get('grandProbe')).toBeUndefined(); // 孙 scope 随级联销毁
    expect(ctx.taskSession.contextOf(root.id)).toBeUndefined();
    expect(ctx.taskSession.contextOf(child.id)).toBeUndefined();
    expect(ctx.taskSession.contextOf(grand.id)).toBeUndefined();
    // 级联后再显式 close 子会话：scope 已不在，仍不炸
    expect(() => ctx.taskSession.setStatus(child.id, 'closed')).not.toThrow();
  });
});
