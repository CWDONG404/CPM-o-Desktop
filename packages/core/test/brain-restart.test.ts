/**
 * 任务台账重启回灌：同一库文件起第二个进程 → 旧任务仍可 list/observe；
 * 重启前非终态（waiting_tool 等）统一收口为 failed + 重启说明；已终态的原样保留。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import { TASK_RESTART_INTERRUPTED_NOTICE } from '../src/plugins/brain';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

const contexts: Context[] = [];
const tmpDirs: string[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const doneLlm: LlmClient = { async chat(_m: LlmMessage[]): Promise<LlmChatResponse> { return { content: '结论', toolCalls: [] }; } };

async function boot(dbFile: string): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: dbFile });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, { llm: doneLlm });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('brain 任务台账重启回灌', () => {
  it('重启后旧任务可查；非终态收口为 failed；终态原样', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-brain-restart-'));
    tmpDirs.push(dir);
    const dbFile = path.join(dir, 'h.db');

    const first = await boot(dbFile);
    const done = first.brain.delegate('查天气', 'default', 'sess_a');
    for (let i = 0; i < 100 && first.brain.observe(done.id)?.status !== 'done'; i++) await wait(10);
    expect(first.brain.observe(done.id)?.status).toBe('done');
    // 模拟"进程在工具轮中途被杀"：落库行停在 waiting_tool
    first.sqlite.db.prepare("UPDATE brain_tasks SET status = 'waiting_tool' WHERE id = ?").run(done.id);
    first.sqlite.db
      .prepare(
        `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, result, error, created_at, updated_at)
         VALUES ('task_old_done', 'sess_a', '旧的已完成', 'default', 'done', 1, '旧结论', NULL, 1, 2)`,
      )
      .run();
    await first.stop();
    contexts.splice(contexts.indexOf(first), 1);

    const second = await boot(dbFile);
    const restored = second.brain.observe(done.id);
    expect(restored?.status).toBe('failed');
    expect(restored?.error).toBe(TASK_RESTART_INTERRUPTED_NOTICE);
    expect(TASK_RESTART_INTERRUPTED_NOTICE).toBe('服务重启，任务中断');
    expect(restored?.cancelReason).toBe('restart');
    expect(restored?.sessionId).toBe('sess_a');
    const old = second.brain.observe('task_old_done');
    expect(old).toMatchObject({ status: 'done', result: '旧结论', createdAt: 1, updatedAt: 2 });
    expect(second.brain.list().map((task) => task.id).sort()).toEqual([done.id, 'task_old_done'].sort());
    // 落库行也已收口（其它读库方一致）
    const row = second.sqlite.db.prepare('SELECT status, error, cancel_reason FROM brain_tasks WHERE id = ?').get(done.id) as {
      status: string;
      error: string;
      cancel_reason: string;
    };
    expect(row).toEqual({ status: 'failed', error: TASK_RESTART_INTERRUPTED_NOTICE, cancel_reason: 'restart' });
    // 原本已完成的任务不被打上停止原因
    expect(second.brain.observe('task_old_done')?.cancelReason).toBeUndefined();
    // 回灌的终态任务：cancel 返回 false（已结束语义），不影响新任务
    expect(second.brain.cancel(done.id)).toBe(false);
    const fresh = second.brain.delegate('新任务', 'default', 'sess_b');
    for (let i = 0; i < 100 && second.brain.observe(fresh.id)?.status !== 'done'; i++) await wait(10);
    expect(second.brain.observe(fresh.id)?.status).toBe('done');
  });
});
