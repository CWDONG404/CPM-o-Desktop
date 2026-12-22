/**
 * 启动收口僵尸会话（task-session recovery）：上次进程退出时仍 active/paused 的会话在启动时改为 closed，
 * endedAt（updated_at）= 最后活动时间（units / wire 台账含浏览器侧 / 转写 / 任务…取最晚），end_reason=interrupted；
 * 正常结束的会话不动；会话列表透出 endReason。
 * 被重启收口的任务（brain 先装载、先把 updated_at 改成启动时刻；旧版 main 靠 error 文案识别）不算活动：
 * 结束时间不被撑到启动时刻，重启补的进度按收口前的时刻算「已运行多久」；按旧口径算错的历史会话启动时修回来。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import * as brainPlugin from '../src/plugins/brain';
import { createInteractionBridgeGateway } from '../src/plugins/interaction-bridge';
import {
  closeInterruptedSessions,
  closeInterruptedToolCalls,
  LEGACY_RESTART_NOTICE,
  repairRestartInflatedSessionEnds,
} from '../src/plugins/task-session';

const contexts: Context[] = [];
const tmpDirs: string[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function boot(dbFile: string): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: dbFile });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

describe('启动收口僵尸会话', () => {
  it('active/paused → closed，endedAt=最后活动时间、end_reason=interrupted；正常结束的不动；列表透出 endReason', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-recovery-'));
    tmpDirs.push(dir);
    const dbFile = path.join(dir, 'h.db');
    const first = await boot(dbFile);
    const db = first.sqlite.db;
    const insertSession = db.prepare(
      `INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at) VALUES (?, '0', NULL, ?, ?, ?)`,
    );
    insertSession.run('sess_units', 'active', 1_000, 1_000);
    insertSession.run('sess_wire', 'active', 2_000, 2_000);
    insertSession.run('sess_idle', 'paused', 3_000, 3_000);
    insertSession.run('sess_done', 'closed', 4_000, 4_500);
    db.prepare(
      `INSERT INTO units (session_id, input_id, unit_index, direction, payload, lane, interrupted, created_at)
       VALUES ('sess_units', 'unit_001', 1, 'up', '{}', 'listen', 0, 1500), ('sess_units', 'unit_002', 2, 'up', '{}', 'speak', 0, 1900)`,
    ).run();
    // 浏览器侧台账（归并到 sess_wire）比模型侧更晚：以它为准
    db.prepare(
      `INSERT INTO wire_events (session_id, generation, ordinal, direction, event_type, event_json, size_bytes, created_at)
       VALUES ('sess_wire', 1, 1, 'up', 'session.media_mode', '{}', 0, 2100), ('interaction-9-1', 1, 1, 'down', 'unit.tick', '{}', 0, 2600)`,
    ).run();
    db.prepare(
      `INSERT INTO wire_conversations (wire_session_id, conversation_id, first_event_id, created_at)
       VALUES ('sess_wire', 'sess_wire', 1, 2100), ('interaction-9-1', 'sess_wire', 2, 2600)`,
    ).run();
    await first.stop();
    contexts.splice(contexts.indexOf(first), 1);

    const second = await boot(dbFile);
    const rows = second.sqlite.db
      .prepare('SELECT id, status, updated_at, end_reason FROM sessions ORDER BY created_at')
      .all();
    expect(rows).toEqual([
      { id: 'sess_units', status: 'closed', updated_at: 1_900, end_reason: 'interrupted' },
      { id: 'sess_wire', status: 'closed', updated_at: 2_600, end_reason: 'interrupted' },
      { id: 'sess_idle', status: 'closed', updated_at: 3_000, end_reason: 'interrupted' },
      { id: 'sess_done', status: 'closed', updated_at: 4_500, end_reason: null },
    ]);
    const list = createInteractionBridgeGateway(second.interactionBridge).listSessions();
    expect(list.find((item) => item.sessionId === 'sess_units')).toMatchObject({ endedAt: 1_900, endReason: 'interrupted', durationMs: 900 });
    expect(list.find((item) => item.sessionId === 'sess_done')?.endReason).toBeUndefined();
    // 幂等：再跑一次没有可收口的
    expect(closeInterruptedSessions(second.sqlite.db)).toBe(0);
  });

  it('上次没闭合的前台工具调用（running）重启后收成 cancelled「服务重启，任务中断」、送达方式 undelivered；已收口的不动', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-recovery-'));
    tmpDirs.push(dir);
    const dbFile = path.join(dir, 'h.db');
    const first = await boot(dbFile);
    const db = first.sqlite.db;
    db.prepare(`INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at) VALUES ('sess_tc', '0', NULL, 'active', 1000, 1000)`).run();
    const insert = db.prepare(
      `INSERT INTO tool_call_log (session_id, tool_call_id, name, args_raw, result, status, duration_ms, created_at, close_kind)
       VALUES ('sess_tc', ?, 'delegate_task', '{}', ?, ?, ?, ?, ?)`,
    );
    insert.run('tc_stale', null, 'running', null, 1_100, null);
    insert.run('tc_done', '晴', 'done', 500, 1_200, 'result');
    await first.stop();
    contexts.splice(contexts.indexOf(first), 1);

    const second = await boot(dbFile);
    const rows = second.sqlite.db.prepare('SELECT tool_call_id, status, result, close_kind FROM tool_call_log ORDER BY id').all();
    expect(rows).toEqual([
      { tool_call_id: 'tc_stale', status: 'cancelled', result: '服务重启，任务中断', close_kind: 'undelivered' },
      { tool_call_id: 'tc_done', status: 'done', result: '晴', close_kind: 'result' },
    ]);
    // 会话详情：不再一直「执行中」，显示「被打断」
    const detail = createInteractionBridgeGateway(second.interactionBridge).sessionDetail('sess_tc');
    expect(detail?.toolCalls.map((call) => call.status)).toEqual(['aborted', 'success']);
    expect(closeInterruptedToolCalls(second.sqlite.db)).toBe(0);
  });
});

const MIN = 60_000;
const HOUR = 60 * MIN;

/**
 * 真实装载顺序：brain（目录序在前）先完成启动回灌——把未落终态的任务收口、updated_at 改成启动时刻——
 * 之后 task-session 才收口僵尸会话。brainFirst=false 时反过来（两种顺序结果必须一样）。
 */
async function bootWithBrain(dbFile: string, brainFirst = true): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: dbFile });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  const brain = (): void => void ctx.plugin(brainPlugin, { llm: { chat: async () => ({ content: '好', toolCalls: [] }) } });
  if (brainFirst) brain();
  else ctx.plugin(taskSessionPlugin);
  await ctx.start();
  for (let i = 0; i < 100 && (brainFirst ? ctx.get('brain') : ctx.get('taskSession')) === undefined; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (brainFirst) ctx.plugin(taskSessionPlugin);
  else brain();
  for (let i = 0; i < 100 && (ctx.get('brain') === undefined || ctx.get('taskSession') === undefined); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  contexts.push(ctx);
  return ctx;
}

function tempDbFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-recovery-'));
  tmpDirs.push(dir);
  return path.join(dir, 'h.db');
}

describe('被重启收口的任务不算会话活动', () => {
  for (const brainFirst of [true, false]) {
    it(`${brainFirst ? 'brain 先装载（真实顺序）' : 'task-session 先装载'}：结束时间 = 任务停下的时刻，重启进度不把停机时间算进「已运行」`, async () => {
      const dbFile = tempDbFile();
      const first = await bootWithBrain(dbFile, brainFirst);
      const db = first.sqlite.db;
      const t0 = Date.now() - 3 * 24 * HOUR; // 三天前的会话：停机时间远大于会话本身
      db.prepare(`INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at) VALUES ('sess_z', '0', NULL, 'active', ?, ?)`).run(t0, t0);
      db.prepare(
        `INSERT INTO units (session_id, input_id, unit_index, direction, payload, lane, interrupted, created_at)
         VALUES ('sess_z', 'u1', 1, 'up', '{}', 'listen', 0, ?), ('sess_z', 'u2', 2, 'up', '{}', 'speak', 0, ?)`,
      ).run(t0 + 1_000, t0 + 30_000);
      // 进程被杀时任务停在工具轮：最后一次落库在 t0+6min，库内最后一条事件在 t0+2min
      db.prepare(
        `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, result, error, created_at, updated_at)
         VALUES ('task_z', 'sess_z', '查一下', 'default', 'waiting_tool', 2, NULL, NULL, ?, ?)`,
      ).run(t0 + 10_000, t0 + 6 * MIN);
      db.prepare(
        `INSERT INTO brain_task_events (task_id, seq, session_id, ts, iteration, role, kind, content, payload_json)
         VALUES ('task_z', 1, 'sess_z', ?, 1, 'assistant', 'tool_call', 'web_search', NULL)`,
      ).run(t0 + 2 * MIN);
      await first.stop();
      contexts.splice(contexts.indexOf(first), 1);

      const before = Date.now();
      const second = await bootWithBrain(dbFile, brainFirst);
      const sdb = second.sqlite.db;
      expect(sdb.prepare(`SELECT status, end_reason, updated_at FROM sessions WHERE id = 'sess_z'`).get()).toEqual({
        status: 'closed',
        end_reason: 'interrupted',
        updated_at: t0 + 6 * MIN,
      });
      // 任务照旧收口为重启中断（updated_at 记收口时刻，不改既有语义）
      const task = sdb.prepare(`SELECT status, cancel_reason, updated_at FROM brain_tasks WHERE id = 'task_z'`).get() as {
        status: string;
        cancel_reason: string;
        updated_at: number;
      };
      expect(task).toMatchObject({ status: 'failed', cancel_reason: 'restart' });
      expect(task.updated_at).toBeGreaterThanOrEqual(before);
      // 补的那条 failed 进度：打在任务停下的时刻，已运行 = 停下 - 发起（不含三天停机）
      const tail = second.brain.messages('task_z')!.at(-1)!;
      expect(tail).toMatchObject({ seq: 2, kind: 'progress', ts: t0 + 6 * MIN });
      expect(tail.progress).toMatchObject({ phase: 'failed', elapsedMs: 6 * MIN - 10_000, ts: t0 + 6 * MIN });
    });
  }

  it('库内最后一条事件比收口前的 updated_at 还晚时，重启进度与结束时间都取最后一条事件', async () => {
    const dbFile = tempDbFile();
    const first = await bootWithBrain(dbFile);
    const db = first.sqlite.db;
    const t0 = Date.now() - 2 * 24 * HOUR;
    db.prepare(`INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at) VALUES ('sess_h', '0', NULL, 'active', ?, ?)`).run(t0, t0);
    db.prepare(
      `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, result, error, created_at, updated_at)
       VALUES ('task_h', 'sess_h', '写个脚本', 'default', 'running', 1, NULL, NULL, ?, ?)`,
    ).run(t0 + 5_000, t0 + MIN);
    db.prepare(
      `INSERT INTO brain_task_events (task_id, seq, session_id, ts, iteration, role, kind, content, payload_json)
       VALUES ('task_h', 1, 'sess_h', ?, 1, 'assistant', 'progress', '心跳', NULL)`,
    ).run(t0 + 3 * MIN);
    await first.stop();
    contexts.splice(contexts.indexOf(first), 1);

    const second = await bootWithBrain(dbFile);
    expect(second.sqlite.db.prepare(`SELECT updated_at FROM sessions WHERE id = 'sess_h'`).get()).toEqual({ updated_at: t0 + 3 * MIN });
    expect(second.brain.messages('task_h')!.at(-1)).toMatchObject({ ts: t0 + 3 * MIN, progress: { elapsedMs: 3 * MIN - 5_000 } });
  });

  it('旧版 main 收口的任务（没有 cancel_reason，error 是旧说明、updated_at 是那次启动的时刻）按发起时刻算', async () => {
    const dbFile = tempDbFile();
    const first = await bootWithBrain(dbFile);
    const db = first.sqlite.db;
    const t0 = 1_788_178_775_979; // 实库 sess_50a239b2 的形状：20:19 开始，几天后的一次启动把任务收口
    const restartAt = t0 + 87 * HOUR;
    db.prepare(`INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at) VALUES ('sess_m', '0', NULL, 'active', ?, ?)`).run(t0, t0);
    const task = db.prepare(
      `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, result, error, created_at, updated_at)
       VALUES (?, 'sess_m', '请求', 'default', 'failed', 1, NULL, ?, ?, ?)`,
    );
    task.run('task_timeout', 'Error: brain react timeout', t0 + 92_000, t0 + 191_000); // 正常失败：updated_at 是真实活动
    task.run('task_legacy_a', LEGACY_RESTART_NOTICE, t0 + 252_000, restartAt);
    task.run('task_legacy_b', LEGACY_RESTART_NOTICE, t0 + 282_000, restartAt);
    await first.stop();
    contexts.splice(contexts.indexOf(first), 1);

    const second = await bootWithBrain(dbFile);
    const row = second.sqlite.db.prepare(`SELECT updated_at, end_reason FROM sessions WHERE id = 'sess_m'`).get() as { updated_at: number };
    expect(row).toEqual({ updated_at: t0 + 282_000, end_reason: 'interrupted' });
  });
});

describe('存量修复：旧口径把结束时间撑到启动时刻的会话', () => {
  it('结束时间恰好等于被重启收口任务的 updated_at → 按新口径往前修；其余会话不动；再跑一次零改动', async () => {
    const dbFile = tempDbFile();
    const first = await bootWithBrain(dbFile);
    const db = first.sqlite.db;
    const t0 = 1_788_178_775_979;
    const restartAt = t0 + 87 * HOUR;
    const session = db.prepare(
      `INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at, end_reason) VALUES (?, '0', NULL, 'closed', ?, ?, ?)`,
    );
    session.run('sess_inflated', t0, restartAt, 'interrupted'); // 旧口径：被撑到 87 小时后
    session.run('sess_new_reason', t0, restartAt + 1, 'interrupted'); // 新版收口（cancel_reason=restart）同样撑大
    session.run('sess_fine', t0, t0 + 5 * MIN, 'interrupted'); // 正确收口：不匹配指纹
    session.run('sess_normal', t0, restartAt, null); // 正常结束（不是 interrupted）：绝不动
    session.run('sess_later', t0, restartAt, 'interrupted'); // 指纹吻合但真有更晚的活动：只往前修，不往后挪
    const task = db.prepare(
      `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, result, error, cancel_reason, created_at, updated_at)
       VALUES (?, ?, '请求', 'default', 'failed', 1, NULL, ?, ?, ?, ?)`,
    );
    task.run('task_a', 'sess_inflated', LEGACY_RESTART_NOTICE, null, t0 + 4 * MIN, restartAt);
    task.run('task_b', 'sess_new_reason', '服务重启，任务中断', 'restart', t0 + 3 * MIN, restartAt + 1);
    task.run('task_c', 'sess_fine', LEGACY_RESTART_NOTICE, null, t0 + MIN, restartAt);
    task.run('task_d', 'sess_normal', LEGACY_RESTART_NOTICE, null, t0 + MIN, restartAt);
    task.run('task_e', 'sess_later', LEGACY_RESTART_NOTICE, null, t0 + MIN, restartAt);
    db.prepare(
      `INSERT INTO units (session_id, input_id, unit_index, direction, payload, lane, interrupted, created_at)
       VALUES ('sess_inflated', 'u1', 1, 'up', '{}', 'listen', 0, ?), ('sess_new_reason', 'u1', 1, 'up', '{}', 'listen', 0, ?),
              ('sess_later', 'u1', 1, 'up', '{}', 'listen', 0, ?)`,
    ).run(t0 + 6 * MIN, t0 + 2 * MIN, restartAt + 10 * MIN);
    await first.stop();
    contexts.splice(contexts.indexOf(first), 1);

    const second = await bootWithBrain(dbFile);
    const ends = Object.fromEntries(
      (second.sqlite.db.prepare('SELECT id, updated_at FROM sessions ORDER BY id').all() as Array<{ id: string; updated_at: number }>).map((row) => [
        row.id,
        row.updated_at,
      ]),
    );
    expect(ends).toEqual({
      sess_fine: t0 + 5 * MIN,
      sess_inflated: t0 + 6 * MIN, // units 最后一拍
      sess_later: restartAt,
      sess_new_reason: t0 + 3 * MIN, // 任务发起时刻比 units 晚
      sess_normal: restartAt,
    });
    expect(repairRestartInflatedSessionEnds(second.sqlite.db)).toBe(0);
  });
});
