/**
 * 会话导出的持久化扩展段：transcript（会话转写）/ tasks（本会话后台任务）/ task_events（任务事件流），
 * 以及 sessions[]._harness.end_reason、_compat 里对这三段的说明；没有数据的会话三段为空数组。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { buildSessionExport } from '../src/services/session-export';

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

const T0 = 1_700_000_000_000;

async function boot(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

describe('会话导出：持久化扩展段', () => {
  it('transcript / tasks / task_events 三段按落库先后导出，时间戳 ISO + ts_ms，结构体解析成对象', async () => {
    const ctx = await boot();
    const db = ctx.sqlite.db;
    db.prepare(
      `INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at, end_reason) VALUES ('sess_x', '0', NULL, 'closed', ?, ?, 'interrupted')`,
    ).run(T0, T0 + 9_000);
    db.prepare(
      `INSERT INTO session_transcript (session_id, seq, ts, role, source, text, unit_index, turn_id, meta_json) VALUES
       ('sess_x', 1, ?, 'user', 'typed', '查天气', 2, NULL, NULL),
       ('sess_x', 2, ?, 'assistant', 'model', '北京晴', 4, 'abcd', '{"endTs":${T0 + 3_500}}'),
       ('sess_other', 1, ?, 'user', 'asr', '别的会话', NULL, NULL, NULL)`,
    ).run(T0 + 1_000, T0 + 3_000, T0 + 1_000);
    db.prepare(
      `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, result, error, created_at, updated_at)
       VALUES ('task_1', 'sess_x', '查天气', 'default', 'done', 2, '北京晴', NULL, ?, ?)`,
    ).run(T0 + 1_100, T0 + 2_900);
    db.prepare(
      `INSERT INTO brain_task_events (task_id, seq, session_id, ts, iteration, role, kind, content, payload_json) VALUES
       ('task_1', 1, 'sess_x', ?, 1, 'assistant', 'tool_call', 'web_search {"q":"天气"}', '{"tool":{"name":"web_search","callId":"c1"}}'),
       ('task_1', 2, 'sess_x', ?, 2, 'assistant', 'progress', '已完成', '{"progress":{"round":2,"maxRounds":8,"phase":"done","elapsedMs":1800,"ts":${T0 + 2_900}}}')`,
    ).run(T0 + 1_500, T0 + 2_900);

    const manifest = buildSessionExport(db, 'sess_x')!.manifest;
    expect(manifest.sessions[0]!._harness.end_reason).toBe('interrupted');
    expect(manifest.transcript).toEqual([
      {
        id: 1,
        session_id: 'sess_x',
        seq: 1,
        role: 'user',
        source: 'typed',
        text: '查天气',
        unit_index: 2,
        turn_id: null,
        meta: null,
        created_at: new Date(T0 + 1_000).toISOString(),
        _harness: { ts_ms: T0 + 1_000 },
      },
      {
        id: 2,
        session_id: 'sess_x',
        seq: 2,
        role: 'assistant',
        source: 'model',
        text: '北京晴',
        unit_index: 4,
        turn_id: 'abcd',
        meta: { endTs: T0 + 3_500 },
        created_at: new Date(T0 + 3_000).toISOString(),
        _harness: { ts_ms: T0 + 3_000 },
      },
    ]);
    expect(manifest.tasks).toEqual([
      {
        task_id: 'task_1',
        session_id: 'sess_x',
        request: '查天气',
        mode: 'default',
        status: 'done',
        rounds: 2,
        result: '北京晴',
        error: null,
        created_at: new Date(T0 + 1_100).toISOString(),
        updated_at: new Date(T0 + 2_900).toISOString(),
      },
    ]);
    expect(manifest.task_events.map((event) => [event.seq, event.kind, event.payload])).toEqual([
      [1, 'tool_call', { tool: { name: 'web_search', callId: 'c1' } }],
      [2, 'progress', { progress: { round: 2, maxRounds: 8, phase: 'done', elapsedMs: 1_800, ts: T0 + 2_900 } }],
    ]);
    expect(manifest.task_events[0]).toMatchObject({ task_id: 'task_1', session_id: 'sess_x', content: 'web_search {"q":"天气"}', _harness: { ts_ms: T0 + 1_500 } });
    expect(manifest._compat.extensions.some((line) => line.startsWith('transcript[]'))).toBe(true);
    expect(manifest._compat.extensions.some((line) => line.startsWith('task_events[]'))).toBe(true);
  });

  it('没有转写 / 任务的会话三段为空数组；end_reason 正常结束为 null', async () => {
    const ctx = await boot();
    ctx.sqlite.db
      .prepare(`INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at) VALUES ('sess_empty', '0', NULL, 'closed', 1, 2)`)
      .run();
    const manifest = buildSessionExport(ctx.sqlite.db, 'sess_empty')!.manifest;
    expect([manifest.transcript, manifest.tasks, manifest.task_events]).toEqual([[], [], []]);
    expect(manifest.sessions[0]!._harness.end_reason).toBeNull();
  });
});
