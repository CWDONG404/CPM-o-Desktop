/**
 * 任务过程 / 会话转写的保留期清理（brain.eventRetentionDays，默认 30 天）：
 * - 按会话整体判断（会话最后活动早于截止才整段删，跨过截止日期的长会话整段保留）；无会话归属的任务按任务判；
 *   「保留」会话与还开着的会话两张表都豁免；sessions 里混进 NULL id 不影响清理；
 * - 单任务超过 2200 条（上限 × 1.1，滞回）才裁、裁回 2000；保留会话的任务不裁；
 * - 分批删除 + 时间预算；「删完」看还有没有候选，不看这一拍超没超时；游标跨拍保留；
 * - 调度：启动后一轮、忙（实时的语音会话 / 后台任务；库里的 active 僵尸不算）则推迟、每日一轮；配置热生效；
 *   忙满一天转低预算分拍；强制模式一拍抛错不算删完。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB, PERSIST_RETENTION_INTERVAL_MS, PERSIST_RETENTION_RETRY_MS } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as taskSessionPlugin from '../src/plugins/task-session';
import { PersistRetention, perTaskTrimTrigger, prunePersistedEvents, RetentionPass } from '../src/plugins/brain/event-retention';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const contexts: Context[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function boot(withTaskSession = false): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, { llm: { chat: async () => ({ content: '好', toolCalls: [] }) } });
  if (withTaskSession) ctx.plugin(taskSessionPlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

function insertSession(ctx: Context, id: string | null, updatedAt: number, pinned = 0, status = 'closed'): void {
  ctx.sqlite.db
    .prepare(`INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at, pinned) VALUES (?, '0', NULL, ?, ?, ?, ?)`)
    .run(id, status, Math.min(updatedAt, NOW - 50 * DAY), updatedAt, pinned);
}

function insertEvent(ctx: Context, taskId: string, seq: number, sessionId: string | null, ts: number): void {
  ctx.sqlite.db
    .prepare(
      `INSERT INTO brain_task_events (task_id, seq, session_id, ts, iteration, role, kind, content, payload_json)
       VALUES (?, ?, ?, ?, 1, 'assistant', 'progress', 'x', NULL)`,
    )
    .run(taskId, seq, sessionId, ts);
}

function insertTranscript(ctx: Context, sessionId: string, seq: number, ts: number): void {
  ctx.sqlite.db
    .prepare(`INSERT INTO session_transcript (session_id, seq, ts, role, source, text) VALUES (?, ?, ?, 'assistant', 'model', 't')`)
    .run(sessionId, seq, ts);
}

/**
 * 会话：sess_old 整段 40 天前（删）；sess_long 从 45 天前聊到 1 天前（跨过截止日期：整段留）；sess_pin 保留（留）；
 * sess_bg 会话 40 天前就结束了，但「让后台做完」的任务 1 天前还在写事件（最后活动 1 天前：整段留）。
 * 无会话归属：task_api 40 天前（删）；task_api_long 40 天前起、1 天前还有一条（按任务整段留）。
 */
function seed(ctx: Context): void {
  insertSession(ctx, 'sess_old', NOW - 40 * DAY);
  insertSession(ctx, 'sess_long', NOW - 1 * DAY);
  insertSession(ctx, 'sess_pin', NOW - 40 * DAY, 1);
  insertSession(ctx, 'sess_bg', NOW - 40 * DAY);
  insertEvent(ctx, 'task_old', 1, 'sess_old', NOW - 40 * DAY);
  insertEvent(ctx, 'task_old', 2, 'sess_old', NOW - 40 * DAY);
  insertEvent(ctx, 'task_long', 1, 'sess_long', NOW - 45 * DAY);
  insertEvent(ctx, 'task_long', 2, 'sess_long', NOW - 1 * DAY);
  insertEvent(ctx, 'task_pin', 1, 'sess_pin', NOW - 40 * DAY);
  insertEvent(ctx, 'task_bg', 1, 'sess_bg', NOW - 40 * DAY);
  insertEvent(ctx, 'task_bg', 2, 'sess_bg', NOW - 1 * DAY);
  insertEvent(ctx, 'task_api', 1, null, NOW - 40 * DAY);
  insertEvent(ctx, 'task_api_long', 1, null, NOW - 40 * DAY);
  insertEvent(ctx, 'task_api_long', 2, null, NOW - 1 * DAY);
  insertTranscript(ctx, 'sess_old', 1, NOW - 40 * DAY);
  insertTranscript(ctx, 'sess_long', 1, NOW - 45 * DAY);
  insertTranscript(ctx, 'sess_long', 2, NOW - 1 * DAY);
  insertTranscript(ctx, 'sess_pin', 1, NOW - 40 * DAY);
  insertTranscript(ctx, 'sess_bg', 1, NOW - 40 * DAY);
}

const remainingEvents = (ctx: Context): string[] =>
  (ctx.sqlite.db.prepare('SELECT task_id, seq FROM brain_task_events ORDER BY task_id, seq').all() as Array<{ task_id: string; seq: number }>).map(
    (row) => `${row.task_id}#${row.seq}`,
  );
const remainingTranscripts = (ctx: Context): string[] =>
  (ctx.sqlite.db.prepare('SELECT session_id, seq FROM session_transcript ORDER BY session_id, seq').all() as Array<{ session_id: string; seq: number }>).map(
    (row) => `${row.session_id}#${row.seq}`,
  );
const KEPT_EVENTS = ['task_api_long#1', 'task_api_long#2', 'task_bg#1', 'task_bg#2', 'task_long#1', 'task_long#2', 'task_pin#1'];
const KEPT_TRANSCRIPTS = ['sess_bg#1', 'sess_long#1', 'sess_long#2', 'sess_pin#1'];

describe('保留期清理：删什么', () => {
  it('按会话整体判断：整段到期的会话两张表都删；跨过截止日期的长会话、保留会话、后台还在写的会话整段留；无会话归属按任务判', async () => {
    const ctx = await boot();
    seed(ctx);
    const result = prunePersistedEvents(ctx.sqlite.db, { retentionDays: 30, now: NOW });
    expect(result).toEqual({ taskEvents: 3, transcripts: 1, complete: true });
    expect(remainingEvents(ctx)).toEqual(KEPT_EVENTS);
    expect(remainingTranscripts(ctx)).toEqual(KEPT_TRANSCRIPTS);
  });

  it('sessions 里混进 NULL id（哪怕是「保留」的）也不让清理静默失效', async () => {
    const ctx = await boot();
    seed(ctx);
    insertSession(ctx, null, NOW - 40 * DAY, 1);
    expect(ctx.sqlite.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id IS NULL').get()).toEqual({ n: 1 });
    expect(prunePersistedEvents(ctx.sqlite.db, { retentionDays: 30, now: NOW })).toEqual({ taskEvents: 3, transcripts: 1, complete: true });
    expect(remainingEvents(ctx)).toEqual(KEPT_EVENTS);
  });

  it('还开着的会话（实时状态）不删，哪怕它的行都早于截止时刻', async () => {
    const ctx = await boot();
    seed(ctx);
    const result = prunePersistedEvents(ctx.sqlite.db, { retentionDays: 30, now: NOW, isLive: (id) => id === 'sess_old' });
    expect(result).toEqual({ taskEvents: 1, transcripts: 0, complete: true });
    expect(remainingEvents(ctx)).toEqual(['task_old#1', 'task_old#2', ...KEPT_EVENTS].sort());
  });

  it('单任务超过上限 × 1.1 才裁（滞回），裁回上限条数；保留会话的任务不裁', async () => {
    expect(perTaskTrimTrigger(2_000)).toBe(2_200);
    const ctx = await boot();
    insertSession(ctx, 'sess_now', NOW - 1_000);
    insertSession(ctx, 'sess_pin', NOW - 1_000, 1);
    for (let seq = 1; seq <= 11; seq++) insertEvent(ctx, 'task_eleven', seq, 'sess_now', NOW - 1_000 + seq);
    for (let seq = 1; seq <= 25; seq++) insertEvent(ctx, 'task_big', seq, 'sess_now', NOW - 1_000 + seq);
    for (let seq = 1; seq <= 25; seq++) insertEvent(ctx, 'task_big_api', seq, null, NOW - 1_000 + seq);
    for (let seq = 1; seq <= 25; seq++) insertEvent(ctx, 'task_pin', seq, 'sess_pin', NOW - 1_000 + seq);
    const result = prunePersistedEvents(ctx.sqlite.db, { retentionDays: 30, now: NOW, perTaskMax: 10 });
    expect(result).toEqual({ taskEvents: 30, transcripts: 0, complete: true });
    const seqs = (taskId: string): number[] =>
      remainingEvents(ctx)
        .filter((item) => item.startsWith(`${taskId}#`))
        .map((item) => Number(item.split('#')[1]));
    expect(seqs('task_eleven')).toHaveLength(11); // 11 ≤ 触发线 11：不裁
    expect(seqs('task_big')).toEqual([16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
    expect(seqs('task_big_api')).toEqual([16, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
    expect(seqs('task_pin')).toHaveLength(25);
    // 刚裁完再长到 11 条也不裁（只多 1 条）；长过触发线才再裁
    insertEvent(ctx, 'task_big', 26, 'sess_now', NOW);
    expect(prunePersistedEvents(ctx.sqlite.db, { retentionDays: 30, now: NOW, perTaskMax: 10 })).toMatchObject({ taskEvents: 0 });
    insertEvent(ctx, 'task_big', 27, 'sess_now', NOW);
    expect(prunePersistedEvents(ctx.sqlite.db, { retentionDays: 30, now: NOW, perTaskMax: 10 })).toMatchObject({ taskEvents: 2 });
    expect(seqs('task_big')[0]).toBe(18);
  });

  it('TaskEventStore.prune 只清任务事件（会话转写不动）', async () => {
    const ctx = await boot();
    seed(ctx);
    expect(ctx.brain.events.prune({ retentionDays: 30, now: NOW })).toEqual({ deleted: 3, complete: true });
    expect(remainingEvents(ctx)).toEqual(KEPT_EVENTS);
    expect(remainingTranscripts(ctx)).toEqual(['sess_bg#1', 'sess_long#1', 'sess_long#2', 'sess_old#1', 'sess_pin#1']);
  });

  it('brain 的清理读 brain.eventRetentionDays（热生效）', async () => {
    const ctx = await boot();
    seed(ctx);
    ctx.configCenter.set('brain', 'eventRetentionDays', 60);
    expect(ctx.brain.retention.runOnce(NOW)).toMatchObject({ taskEvents: 0, transcripts: 0 });
    ctx.configCenter.set('brain', 'eventRetentionDays', 30);
    expect(ctx.brain.retention.runOnce(NOW)).toMatchObject({ taskEvents: 3, transcripts: 1 });
  });
});

describe('保留期清理：怎么删', () => {
  it('分批删除：超时间预算返回 complete=false，续跑删完', async () => {
    const ctx = await boot();
    for (let seq = 1; seq <= 10; seq++) insertEvent(ctx, 'task_x', seq, null, NOW - 40 * DAY);
    const partial = prunePersistedEvents(ctx.sqlite.db, { retentionDays: 30, now: NOW, batchRows: 3, budgetMs: 0 });
    expect(partial).toMatchObject({ taskEvents: 3, complete: false });
    const rest = prunePersistedEvents(ctx.sqlite.db, { retentionDays: 30, now: NOW, batchRows: 3, budgetMs: 10_000 });
    expect(rest).toMatchObject({ taskEvents: 7, complete: true });
  });

  it('「删完」看还有没有候选、不看超没超时：最后一个任务刚裁完就到时限，也报删完', async () => {
    const ctx = await boot();
    insertSession(ctx, 'sess_now', NOW - 1_000);
    // 预算为零：一批按最小批量 16 行，正好把要裁的 16 行删完（删满一批，靠「还有没有剩」判定而不是靠超时）
    for (let seq = 1; seq <= 26; seq++) insertEvent(ctx, 'task_big', seq, 'sess_now', NOW - 1_000 + seq);
    const result = prunePersistedEvents(ctx.sqlite.db, { retentionDays: 30, now: NOW, perTaskMax: 10, budgetMs: 0 });
    expect(result).toEqual({ taskEvents: 16, transcripts: 0, complete: true });
    expect(remainingEvents(ctx)).toHaveLength(10);
  });

  it('有状态的一轮：游标跨拍保留，没到期 / 保留的会话每轮只判一次，不会每拍从头重扫', async () => {
    const ctx = await boot();
    for (let index = 0; index < 50; index++) {
      const id = `sess_keep_${String(index).padStart(2, '0')}`;
      insertSession(ctx, id, NOW - 1 * DAY, index % 2);
      insertEvent(ctx, `task_keep_${index}`, 1, id, NOW - 40 * DAY);
    }
    insertSession(ctx, 'sess_zz_old', NOW - 40 * DAY);
    insertEvent(ctx, 'task_zz_old', 1, 'sess_zz_old', NOW - 40 * DAY);
    const db = ctx.sqlite.db;
    const prepare = db.prepare.bind(db);
    let sessionLookups = 0;
    const spy = vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (!sql.startsWith('SELECT pinned, updated_at FROM sessions')) return statement;
      const get = statement.get.bind(statement);
      return Object.assign(Object.create(statement) as typeof statement, {
        get: (...args: unknown[]) => {
          sessionLookups += 1;
          return get(...args);
        },
      });
    });
    const pass = new RetentionPass(db, { cutoff: NOW - 30 * DAY });
    spy.mockRestore();
    let steps = 0;
    let deleted = 0;
    for (;;) {
      const result = pass.step(Date.now() - 1, 500); // 每拍预算为零：每次只推进一件事
      deleted += result.taskEvents;
      steps += 1;
      if (result.complete) break;
      expect(steps).toBeLessThan(500);
    }
    expect(deleted).toBe(1);
    expect(sessionLookups).toBe(51); // 每个会话只判一次
    expect(remainingEvents(ctx)).toHaveLength(50);
  });
});

describe('保留期清理：WAL 落盘计入拍子', () => {
  it('拍内关掉自动 checkpoint、每批删完立即落盘，拍子结束（含中途抛错）恢复原设置', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-retention-wal-'));
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: path.join(dir, 'h.db') });
    await ctx.start();
    try {
      const db = ctx.sqlite.db;
      expect(String(db.pragma('journal_mode', { simple: true }))).toBe('wal');
      db.pragma('wal_autocheckpoint = 1234');
      const insert = db.prepare(
        `INSERT INTO brain_task_events (task_id, seq, session_id, ts, iteration, role, kind, content) VALUES ('task_wal', ?, NULL, ?, 1, 'tool', 'tool_result', ?)`,
      );
      for (let seq = 1; seq <= 200; seq++) insert.run(seq, NOW - 40 * DAY, 'x'.repeat(2_000));
      const calls: string[] = [];
      const pragma = db.pragma.bind(db);
      vi.spyOn(db, 'pragma').mockImplementation(((source: string, options?: { simple?: boolean }) => {
        calls.push(source);
        return pragma(source, options);
      }) as typeof db.pragma);
      const prepare = db.prepare.bind(db);
      let deletes = 0;
      let autoDuringDelete: unknown[] = [];
      vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
        const statement = prepare(sql);
        if (!sql.startsWith('DELETE')) return statement;
        const run = statement.run.bind(statement);
        return Object.assign(Object.create(statement) as typeof statement, {
          run: (...args: unknown[]) => {
            deletes += 1;
            autoDuringDelete = [...autoDuringDelete, pragma('wal_autocheckpoint', { simple: true })];
            return run(...args);
          },
        });
      });
      const pass = new RetentionPass(db, { cutoff: NOW - 30 * DAY });
      expect(pass.step(Date.now() + 10_000, 50)).toMatchObject({ taskEvents: 200, complete: true });
      expect(deletes).toBeGreaterThanOrEqual(4);
      expect(new Set(autoDuringDelete)).toEqual(new Set([0])); // 拍内自动 checkpoint 关着
      expect(calls.filter((call) => call === 'wal_checkpoint(PASSIVE)').length).toBeGreaterThanOrEqual(deletes); // 每批（删到东西的）都落盘
      expect(pragma('wal_autocheckpoint', { simple: true })).toBe(1234); // 恢复原设置

      // 中途抛错也恢复
      for (let seq = 1; seq <= 50; seq++) insert.run(seq, NOW - 40 * DAY, 'y');
      const failing = new RetentionPass(db, { cutoff: NOW - 30 * DAY });
      vi.mocked(db.prepare).mockRestore();
      const boom = vi.spyOn(failing as unknown as { advance: () => void }, 'advance').mockImplementation(() => {
        throw new Error('disk I/O error');
      });
      expect(() => failing.step(Date.now() + 10_000, 50)).toThrow('disk I/O error');
      boom.mockRestore();
      expect(pragma('wal_autocheckpoint', { simple: true })).toBe(1234);
    } finally {
      vi.restoreAllMocks();
      await ctx.stop();
      await new Promise((resolve) => setImmediate(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('清理调度', () => {
  it('启动后一轮；有开着的语音会话（实时状态）则推迟 10 分钟；后台任务在跑也推迟；空闲后执行并排下一个每日轮次', async () => {
    const ctx = await boot(true);
    const db = ctx.sqlite.db;
    insertEvent(ctx, 'task_old', 1, null, 1);
    let busyTasks = false;
    vi.useFakeTimers();
    const live = ctx.taskSession.create();
    const retention = new PersistRetention(ctx, { retentionDays: () => 30, busyTasks: () => busyTasks });
    retention.start();
    const count = (): number => (db.prepare('SELECT COUNT(*) AS n FROM brain_task_events').get() as { n: number }).n;
    vi.advanceTimersByTime(15_000); // 启动轮：有开着的会话 → 推迟
    expect(count()).toBe(1);
    ctx.taskSession.setStatus(live.id, 'closed');
    busyTasks = true;
    vi.advanceTimersByTime(PERSIST_RETENTION_RETRY_MS); // 后台任务在跑 → 再推迟
    expect(count()).toBe(1);
    busyTasks = false;
    vi.advanceTimersByTime(PERSIST_RETENTION_RETRY_MS); // 空闲 → 执行
    expect(count()).toBe(0);
    insertEvent(ctx, 'task_old2', 1, null, 1);
    vi.advanceTimersByTime(PERSIST_RETENTION_INTERVAL_MS - 1_000);
    expect(count()).toBe(1);
    vi.advanceTimersByTime(1_000); // 每日轮次
    expect(count()).toBe(0);
    retention.stop();
  });

  it('库里标 active 的僵尸会话（本进程没开着）不算忙', async () => {
    const ctx = await boot(true);
    insertSession(ctx, 'sess_zombie', 1, 0, 'active');
    insertEvent(ctx, 'task_old', 1, null, 1);
    vi.useFakeTimers();
    const retention = new PersistRetention(ctx, { retentionDays: () => 30, busyTasks: () => false });
    expect(retention.busy()).toBe(false);
    retention.start();
    vi.advanceTimersByTime(15_000);
    expect(ctx.sqlite.db.prepare('SELECT COUNT(*) AS n FROM brain_task_events').get()).toEqual({ n: 0 });
    retention.stop();
  });

  it('常驻会话一直忙：忙满 24 小时后改低预算分拍清理，不让库无界增长', async () => {
    const ctx = await boot(true);
    const db = ctx.sqlite.db;
    for (let seq = 1; seq <= 1_200; seq++) insertEvent(ctx, 'task_old', seq, null, 1);
    vi.useFakeTimers();
    ctx.taskSession.create(); // 一直开着
    const retention = new PersistRetention(ctx, { retentionDays: () => 30, busyTasks: () => false });
    retention.start();
    const count = (): number => (db.prepare('SELECT COUNT(*) AS n FROM brain_task_events').get() as { n: number }).n;
    vi.advanceTimersByTime(15_000 + PERSIST_RETENTION_INTERVAL_MS - PERSIST_RETENTION_RETRY_MS); // 忙了快一天：还在推迟
    expect(count()).toBe(1_200);
    vi.advanceTimersByTime(PERSIST_RETENTION_RETRY_MS + 10_000); // 忙满一天 → 低预算分拍（每批 ≤500 行）直到删完
    expect(count()).toBe(0);
    retention.stop();
  });

  it('强制模式下一拍抛错不算删完：10 分钟后重试，「忙满一天」的计时不清零', async () => {
    const ctx = await boot();
    const db = ctx.sqlite.db;
    for (let seq = 1; seq <= 20; seq++) insertEvent(ctx, 'task_old', seq, null, 1);
    const prepare = db.prepare.bind(db);
    let broken = false;
    vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      if (broken && sql.includes('brain_task_events')) throw new Error('disk I/O error');
      return prepare(sql);
    });
    vi.useFakeTimers();
    const retention = new PersistRetention(ctx, { retentionDays: () => 30, busyTasks: () => true });
    retention.start();
    const count = (): number => (prepare('SELECT COUNT(*) AS n FROM brain_task_events').get() as { n: number }).n;
    vi.advanceTimersByTime(15_000 + PERSIST_RETENTION_INTERVAL_MS - PERSIST_RETENTION_RETRY_MS); // 忙了快一天
    broken = true;
    vi.advanceTimersByTime(PERSIST_RETENTION_RETRY_MS); // 忙满一天 → 强制一拍，但抛错
    expect(count()).toBe(20);
    broken = false;
    vi.advanceTimersByTime(PERSIST_RETENTION_RETRY_MS + 1_000); // 10 分钟后仍按强制模式重试，删完
    expect(count()).toBe(0);
    retention.stop();
  });
});
