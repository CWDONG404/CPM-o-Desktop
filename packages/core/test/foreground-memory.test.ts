import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Context } from 'cordis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteService } from '../src/services/sqlite';
import { migrateV29ForegroundMemory, v29ForegroundMemoryMissed } from '../src/services/sqlite-v29-foreground-memory';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenter from '../src/plugins/config-center';
import * as transcript from '../src/plugins/session-transcript';
import * as memory from '../src/plugins/memory';
import * as searchPlugin from '../src/plugins/search';
import type { EmbeddingClient } from '../src/services/embedding';
import * as foreground from '../src/plugins/foreground-memory';
import { buildSessionMemory } from '../src/plugins/interaction-bridge/session-memory';
import type { ForegroundMemoryChanges } from '@cpmo/protocol';
import { migrateV30ForegroundEvents, v30ForegroundEventsMissed } from '../src/services/sqlite-v30-foreground-events';
import { HttpTextCompressor } from '../src/plugins/foreground-memory/client';
import { foregroundMemoryConfigSpec, migrateForegroundMemoryDefaults } from '../src/plugins/foreground-memory/config';
import { migrateV31MemoryWindows, v31MemoryWindowsMissed } from '../src/services/sqlite-v31-memory-windows';
import { migrateV36UnifiedEvents, v36UnifiedEventsMissed } from '../src/services/sqlite-v36-unified-events';
import type { CompactInput, TextCompressor } from '../src/plugins/foreground-memory';

const contexts: Context[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup(compressor?: TextCompressor, file = ':memory:', autoStart = false, fetchImpl?: typeof fetch,
  embedder?: EmbeddingClient) {
  const ctx = new Context();
  const clock = { now: 1000 };
  ctx.plugin(SqliteService, { path: file });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenter);
  ctx.plugin(transcript);
  ctx.plugin(foreground, { compressor, fetchImpl, autoStart, now: () => clock.now });
  ctx.plugin(memory);
  if (embedder !== undefined) ctx.plugin(searchPlugin, { embedder });
  await ctx.start();
  contexts.push(ctx);
  ctx.configCenter.set('foreground-memory', 'windowMs', 1000);
  // Existing mechanics tests make each newly written input eligible immediately.
  ctx.sqlite.db.exec(`CREATE TRIGGER IF NOT EXISTS test_due AFTER INSERT ON session_transcript BEGIN
    UPDATE foreground_memory SET updated_at = -1000, next_compact_at = 1 WHERE session_id = NEW.session_id;
  END`);
  return { ctx, clock };
}

function start(ctx: Context, id = 's1', namespace?: string) {
  ctx.sqlite.db.prepare("INSERT OR IGNORE INTO sessions (id, created_at, updated_at) VALUES (?, 0, 0)").run(id);
  ctx.foregroundMemory.startSession(id, namespace);
}

function say(ctx: Context, text: string, id = 's1') {
  ctx.sessionTranscript.observe(id, { type: 'transcript.delta', role: 'user', source: 'typed', text });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function eventReply(input: CompactInput, summary: string): ForegroundMemoryChanges {
  return { schemaVersion: 1, summary: summary.slice(0, 1000), events: [{
    id: input.history.at(-1)?.eventIds[0] ?? null, kind: 'episode', title: '测试事件', summary,
    status: 'unknown', time: null, participants: [], legacySource: false,
    sources: input.records.map((r) => ({ recordId: r.id, start: r.offset, end: r.offset + r.text.length })),
  }] };
}

describe('前台独立文本压缩', () => {
  it('切换前强制补齐不足 300 秒的全部批次，覆盖长行与超过 32 条记录', async () => {
    const inputs: CompactInput[] = [];
    const { ctx } = await setup({ compress: async (input) => { inputs.push(input); return eventReply(input, '补齐摘要'); } });
    ctx.sqlite.db.exec('DROP TRIGGER test_due');
    ctx.configCenter.set('foreground-memory', 'windowMs', 300_000);
    ctx.configCenter.set('foreground-memory', 'maxInputChars', 256);
    start(ctx);
    const texts = ['x'.repeat(255) + '😀'.repeat(200), ...Array.from({ length: 70 }, (_, i) => `第${i}句`)];
    texts.forEach((text) => say(ctx, text));
    await ctx.foregroundMemory.tick();
    expect(inputs).toHaveLength(0);
    const cutoff = await ctx.foregroundMemory.flushForHandoff('s1');
    expect(inputs.length).toBeGreaterThan(3);
    expect(inputs.flatMap((input) => input.records.map((record) => record.text)).join('')).toBe(texts.join(''));
    expect(inputs.every((input) => input.records.length <= 32 && input.records.reduce((n, r) => n + r.text.length, 0) <= 256)).toBe(true);
    expect(ctx.foregroundMemory.get('s1')?.cursor).toEqual(cutoff);
    expect(ctx.foregroundMemory.readTail('s1')?.chars).toBe(0);
    const count = inputs.length;
    await ctx.foregroundMemory.flushForHandoff('s1');
    await ctx.foregroundMemory.tick();
    expect(inputs).toHaveLength(count);
  });

  it('等待在途批次且固定补压缩截止点，沿用半行游标，不追赶迟到的新记录', async () => {
    const first = deferred<ForegroundMemoryChanges>();
    const inputs: CompactInput[] = [];
    const { ctx } = await setup({ compress: async (input) => {
      inputs.push(input);
      return inputs.length === 1 ? first.promise : eventReply(input, '追加摘要');
    } });
    ctx.configCenter.set('foreground-memory', 'maxInputChars', 256);
    start(ctx);
    say(ctx, '旧'.repeat(600));
    const scheduled = ctx.foregroundMemory.tick();
    expect(inputs).toHaveLength(1);
    say(ctx, '切换前尾部');
    const handoff = ctx.foregroundMemory.flushForHandoff('s1');
    say(ctx, '截止之后');
    expect(ctx.foregroundMemory.tick()).toBe(scheduled);
    expect(inputs).toHaveLength(1);
    first.resolve(eventReply(inputs[0]!, '首批摘要'));
    const cutoff = await handoff;
    await scheduled;
    expect(inputs.flatMap((input) => input.records.map((r) => r.text)).join('')).toBe('旧'.repeat(600) + '切换前尾部');
    expect(ctx.foregroundMemory.get('s1')?.cursor).toEqual(cutoff);
    expect(ctx.foregroundMemory.readTail('s1')?.records.map((r) => r.text)).toEqual(['截止之后']);
    expect(ctx.sqlite.db.prepare('SELECT pending_until_id FROM foreground_memory').get()).toEqual({ pending_until_id: 0 });
  });

  it('补压缩失败遵循退避且不提前通过，重试成功才推进游标', async () => {
    let calls = 0;
    const { ctx, clock } = await setup({ compress: async (input) => {
      if (++calls === 1) throw new Error('compression_http_503');
      return eventReply(input, '重试摘要');
    } });
    ctx.configCenter.set('foreground-memory', 'retryMs', 1000);
    start(ctx);
    say(ctx, '尚未保存');
    vi.useFakeTimers();
    try {
      let done = false;
      const handoff = ctx.foregroundMemory.flushForHandoff('s1').then(() => { done = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.foregroundMemory.get('s1')).toMatchObject({ version: 0, failures: 1, lastError: 'compression_http_503' });
      expect(done).toBe(false);
      clock.now += 1000;
      await vi.advanceTimersByTimeAsync(1000);
      await handoff;
      expect(calls).toBe(2);
      expect(ctx.foregroundMemory.get('s1')).toMatchObject({ version: 1, failures: 0 });
    } finally { vi.useRealTimers(); }
  });

  it('补压缩执行时的定时巡检也串行排队，不重复提交同一批原文', async () => {
    const first = deferred<ForegroundMemoryChanges>();
    let input!: CompactInput;
    const compress = vi.fn(async (value: CompactInput) => { input = value; return first.promise; });
    const { ctx } = await setup({ compress });
    start(ctx);
    say(ctx, '同一批原文');
    const handoff = ctx.foregroundMemory.flushForHandoff('s1');
    const scheduled = ctx.foregroundMemory.tick();
    expect(compress).toHaveBeenCalledTimes(1);
    first.resolve(eventReply(input, '只压缩一次'));
    await Promise.all([handoff, scheduled]);
    expect(compress).toHaveBeenCalledTimes(1);
    expect(ctx.foregroundMemory.get('s1')?.version).toBe(1);
  });

  it('取消排队的补压缩立即返回，不取消共享的在途批次，也不执行尾部请求', async () => {
    const first = deferred<ForegroundMemoryChanges>();
    let input!: CompactInput;
    let compressionSignal!: AbortSignal;
    const compress = vi.fn(async (value: CompactInput, signal: AbortSignal) => {
      input = value; compressionSignal = signal; return first.promise;
    });
    const { ctx } = await setup({ compress });
    start(ctx);
    say(ctx, '旧批次');
    const scheduled = ctx.foregroundMemory.tick();
    say(ctx, '尾部');
    const abort = new AbortController();
    const handoff = ctx.foregroundMemory.flushForHandoff('s1', 'default', abort.signal);
    abort.abort(new Error('handoff_cancelled'));
    await expect(handoff).rejects.toThrow('handoff_cancelled');
    expect(compressionSignal.aborted).toBe(false);
    first.resolve(eventReply(input, '旧摘要'));
    await scheduled;
    expect(compress).toHaveBeenCalledTimes(1);
    expect(ctx.foregroundMemory.readTail('s1')?.records[0]?.text).toBe('尾部');
  });

  it('取消正在执行的补压缩不提交迟到响应，下一次切换仍能补齐', async () => {
    const first = deferred<ForegroundMemoryChanges>();
    let input!: CompactInput;
    let compressionSignal!: AbortSignal;
    let calls = 0;
    const { ctx } = await setup({ compress: async (value, signal) => {
      input = value; compressionSignal = signal;
      return ++calls === 1 ? first.promise : eventReply(value, '重新补齐');
    } });
    start(ctx);
    say(ctx, '尾部原文');
    const abort = new AbortController();
    const handoff = ctx.foregroundMemory.flushForHandoff('s1', 'default', abort.signal);
    abort.abort(new Error('handoff_cancelled'));
    await expect(handoff).rejects.toThrow('handoff_cancelled');
    expect(compressionSignal.aborted).toBe(true);
    first.resolve(eventReply(input, '不可提交的迟到摘要'));
    await Promise.resolve();
    expect(ctx.foregroundMemory.get('s1')).toMatchObject({ version: 0, failures: 0 });
    await ctx.foregroundMemory.flushForHandoff('s1');
    expect(ctx.foregroundMemory.get('s1')?.events[0]?.summary).toBe('重新补齐');
    expect(ctx.foregroundMemory.get('s1')?.version).toBe(1);
  });

  it('卸载时取消补压缩和排队任务，即使模型忽略取消也不会阻塞关闭', async () => {
    const { ctx } = await setup({ compress: async () => new Promise(() => {}) });
    start(ctx);
    say(ctx, '关闭前尾部');
    const first = ctx.foregroundMemory.flushForHandoff('s1').catch((error) => error);
    const second = ctx.foregroundMemory.flushForHandoff('s1').catch((error) => error);
    await ctx.stop();
    expect(await first).toBeInstanceOf(Error);
    expect(await second).toBeInstanceOf(Error);
  });

  it('没有尾部时无需模型；有尾部但未配置、停用或域错误时明确失败', async () => {
    const { ctx } = await setup();
    start(ctx);
    expect(await ctx.foregroundMemory.flushForHandoff('s1')).toEqual({ id: 0, offset: 0 });
    say(ctx, '待压缩');
    await expect(ctx.foregroundMemory.flushForHandoff('s1')).rejects.toThrow('foreground_memory_unconfigured');
    ctx.configCenter.set('foreground-memory', 'enabled', false);
    await expect(ctx.foregroundMemory.flushForHandoff('s1')).rejects.toThrow('foreground_memory_disabled');
    await expect(ctx.foregroundMemory.flushForHandoff('s1', 'foreign-domain')).rejects.toThrow('foreground_memory_session_missing');
    expect(ctx.foregroundMemory.get('s1')?.version).toBe(0);
  });

  it('补压缩不等待事件向量，新增事件的词法索引随压缩同事务提交', async () => {
    const vectors = deferred<Float32Array[]>();
    const embed = vi.fn(async () => vectors.promise);
    const { ctx } = await setup({ compress: async (input) => eventReply(input, '事件摘要') }, ':memory:', false, undefined, { embed });
    start(ctx);
    say(ctx, '第一批');
    await ctx.foregroundMemory.tick();
    // 向量由记忆中心异步补，卡住不影响后续补压缩
    await vi.waitFor(() => expect(embed).toHaveBeenCalledTimes(1));
    say(ctx, '切换尾部');
    await ctx.foregroundMemory.flushForHandoff('s1');
    expect(ctx.foregroundMemory.get('s1')?.version).toBe(2);
    expect(ctx.sqlite.db.prepare(`SELECT COUNT(*) AS n FROM memory_event_fts
      WHERE rowid IN (SELECT id FROM memory_events WHERE session_id = 's1')`).get()).toEqual({ n: 1 });
    vectors.resolve([]);
  });

  it('300 秒新默认迁移只更新旧种子值，v31 重复迁移保留压缩边界', async () => {
    const { ctx } = await setup();
    expect(foregroundMemoryConfigSpec.defaults.windowMs).toBe(300_000);
    ctx.configCenter.deleteDbKey('foreground-memory', 'windowMs');
    ctx.configCenter.seedDefaults('foreground-memory', { windowMs: 180_000 });
    migrateForegroundMemoryDefaults(ctx.configCenter);
    expect(ctx.configCenter.getDb('foreground-memory', 'windowMs')).toBe(300_000);
    ctx.configCenter.set('foreground-memory', 'windowMs', 180_000);
    migrateForegroundMemoryDefaults(ctx.configCenter);
    expect(ctx.configCenter.getDb('foreground-memory', 'windowMs')).toBe(180_000);
    start(ctx);
    ctx.sqlite.db.exec('UPDATE foreground_memory SET pending_until_id=50, next_compact_at=301000');
    migrateV31MemoryWindows(ctx.sqlite.db);
    expect(v31MemoryWindowsMissed(ctx.sqlite.db)).toBe(false);
    expect(ctx.sqlite.db.prepare('SELECT pending_until_id, next_compact_at FROM foreground_memory').get()).toEqual({ pending_until_id: 50, next_compact_at: 301000 });
  });

  it('默认每 300 秒启动，分批期间固定窗口边界，不由字符量提前触发', async () => {
    const inputs: CompactInput[] = [];
    const { ctx, clock } = await setup({ compress: async (input) => { inputs.push(input); return eventReply(input, '本批摘要'); } });
    ctx.sqlite.db.exec('DROP TRIGGER test_due');
    ctx.configCenter.set('foreground-memory', 'windowMs', 300_000);
    ctx.configCenter.set('foreground-memory', 'maxInputChars', 256);
    start(ctx);
    say(ctx, '甲'.repeat(600));
    clock.now += 299_999;
    await ctx.foregroundMemory.tick();
    expect(inputs).toHaveLength(0);
    clock.now++;
    await ctx.foregroundMemory.tick();
    expect(inputs).toHaveLength(1);
    say(ctx, '下一窗口');
    await ctx.foregroundMemory.tick();
    await ctx.foregroundMemory.tick();
    expect(inputs.map((input) => input.records.map((r) => r.text).join('')).join('')).toBe('甲'.repeat(600));
    await ctx.foregroundMemory.tick();
    expect(inputs).toHaveLength(3);
    clock.now += 300_000;
    await ctx.foregroundMemory.tick();
    expect(inputs.at(-1)?.records[0]?.text).toBe('下一窗口');
  });

  it('历史输入只包含有限窗口摘要，保留数据库事件和来源', async () => {
    const inputs: CompactInput[] = [];
    const { ctx } = await setup({ compress: async (input) => {
      inputs.push(input);
      const reply = eventReply(input, '模型事件明细不应回传');
      reply.summary = `窗口总览 ${inputs.length}`;
      reply.events[0]!.id = null;
      return reply;
    } });
    ctx.configCenter.set('foreground-memory', 'historySummaryLimit', 2);
    start(ctx);
    for (let i = 0; i < 5; i++) { say(ctx, `原文 ${i}`); await ctx.foregroundMemory.tick(); }
    expect(inputs.at(-1)!.history.map((h) => h.summary)).toEqual(['窗口总览 3', '窗口总览 4']);
    expect(JSON.stringify(inputs.at(-1))).not.toContain('模型事件明细');
    expect(inputs.at(-1)).not.toHaveProperty('previous');
    expect(ctx.foregroundMemory.get('s1')?.events).toHaveLength(5);
    ctx.configCenter.set('foreground-memory', 'maxHistoryChars', 1);
    say(ctx, '无历史预算');
    await ctx.foregroundMemory.tick();
    expect(inputs.at(-1)!.history).toEqual([]);
  });

  it('读取后台模型配置，配置热更新取消旧请求；无需 brain 执行队列', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown>; signal: AbortSignal }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init!.body)), signal: init!.signal as AbortSignal });
      return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ schemaVersion: 1, summary: '', events: [] }) } }] }));
    });
    const { ctx } = await setup(undefined, ':memory:', false, fetchImpl as typeof fetch);
    ctx.configCenter.setMany('brain', { endpoint: 'https://brain.test/v1', model: 'backend-model', apiKey: 'backend-key' });
    start(ctx);
    say(ctx, '原文');
    await ctx.foregroundMemory.tick();
    expect(requests[0]).toMatchObject({ url: 'https://brain.test/v1/chat/completions', body: { model: 'backend-model' } });
    expect(fetchImpl.mock.calls[0]![1]!.headers).toMatchObject({ Authorization: 'Bearer backend-key' });
    expect(ctx.configRegistry.get('foreground-memory')?.schema.shape).not.toHaveProperty('model');
    const pending = deferred<Response>();
    fetchImpl.mockImplementationOnce(async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(String(init!.body)), signal: init!.signal as AbortSignal });
      return pending.promise;
    });
    say(ctx, '在途原文');
    const work = ctx.foregroundMemory.tick();
    ctx.configCenter.set('brain', 'model', 'updated-backend');
    await work;
    expect(requests.at(-1)!.signal.aborted).toBe(true);
    pending.resolve(new Response('{}'));
    expect(ctx.foregroundMemory.get('s1')?.version).toBe(1);
    await ctx.foregroundMemory.tick();
    expect(requests.at(-1)!.body.model).toBe('updated-backend');
  });

  it('事件 ID 稳定，增量更新保留未修改事件，无新增记忆也可推进游标', async () => {
    let calls = 0;
    const { ctx } = await setup({ compress: async (input) => {
      calls++;
      if (calls === 3) return { schemaVersion: 1, summary: '', events: [] };
      const reply = eventReply(input, calls === 1 ? '用户计划订票' : '用户已订票');
      reply.events[0]!.kind = 'task';
      reply.events[0]!.status = calls === 1 ? 'open' : 'completed';
      if (calls === 1) reply.events.push({ ...reply.events[0]!, kind: 'preference', title: '座位偏好', summary: '用户喜欢靠窗', status: 'unknown' });
      return reply;
    } });
    start(ctx);
    say(ctx, '计划订票，喜欢靠窗');
    await ctx.foregroundMemory.tick();
    const first = ctx.foregroundMemory.get('s1')!;
    expect(first.schemaVersion).toBe(1);
    expect(first.events).toHaveLength(2);
    expect(first.events[0]!.id).not.toBe(first.events[1]!.id);
    say(ctx, '已经订好了');
    await ctx.foregroundMemory.tick();
    const second = ctx.foregroundMemory.get('s1')!;
    expect(second.events[0]).toMatchObject({ id: first.events[0]!.id, kind: 'task', status: 'completed', summary: '用户已订票', time: null });
    expect(second.events[1]).toEqual(first.events[1]);
    expect(second.events[0]!.sources).toContainEqual(first.events[0]!.sources[0]);
    expect(second.events[0]!.sources).toHaveLength(2);
    expect(second.text).toContain('用户已订票');
    say(ctx, '尚未压缩的补充');
    const initText = buildSessionMemory(ctx.sqlite.db, 's1', 'default', {
      contextTokenLimit: 20000, memoryRatio: 0.1, maxChars: 32000,
    }).text;
    expect(initText).toContain('标题：');
    expect(initText).toContain('用户已订票');
    expect(initText).toContain('用户喜欢靠窗');
    expect(initText).not.toContain('尚未压缩的补充');
    expect(initText).not.toContain('用户计划订票');
    expect(ctx.sqlite.db.prepare('SELECT text FROM foreground_memory').get()).toEqual({ text: '' });
    say(ctx, '嗯');
    await ctx.foregroundMemory.tick();
    expect(ctx.foregroundMemory.get('s1')).toMatchObject({ version: 3, events: second.events });
    expect(ctx.foregroundMemory.readTail('s1')!.chars).toBe(0);
  });

  it.each(['unknown-id', 'duplicate-id', 'foreign-source', 'outside-slice', 'missing-source', 'extra-field', 'fake-legacy'])(
    '%s 被拒绝，保留原事件与游标', async (invalid) => {
      let calls = 0;
      const { ctx } = await setup({ compress: async (input) => {
        const reply = eventReply(input, '有效事件');
        if (++calls === 1) return reply;
        const event = reply.events[0]!;
        if (invalid === 'unknown-id') event.id = 'invented';
        if (invalid === 'duplicate-id') reply.events.push({ ...event });
        if (invalid === 'foreign-source') event.sources[0]!.recordId += 100;
        if (invalid === 'outside-slice') event.sources[0]!.end += 1;
        if (invalid === 'missing-source') event.sources = [];
        if (invalid === 'extra-field') Object.assign(event, { invented: true });
        if (invalid === 'fake-legacy') event.legacySource = true;
        return reply;
      } });
      start(ctx);
      say(ctx, '原始事实');
      await ctx.foregroundMemory.tick();
      const before = ctx.foregroundMemory.get('s1')!;
      say(ctx, '新增事实');
      await ctx.foregroundMemory.tick();
      expect(ctx.foregroundMemory.get('s1')).toMatchObject({ version: before.version, cursor: before.cursor, events: before.events, failures: 1 });
      expect(ctx.foregroundMemory.readTail('s1')!.records[0]!.text).toBe('新增事实');
    },
  );

  it('事件写入失败回滚游标，CAS 过期不写入事件', async () => {
    const gate = deferred<string>();
    const { ctx } = await setup({ compress: async (input) => eventReply(input, await gate.promise) });
    start(ctx);
    say(ctx, '不能丢失的原文');
    const work = ctx.foregroundMemory.tick();
    ctx.sqlite.db.exec('UPDATE foreground_memory SET version = 1');
    gate.resolve('过期结果');
    await work;
    expect(ctx.foregroundMemory.get('s1')).toMatchObject({ version: 1, events: [], cursor: { id: 0, offset: 0 } });
    ctx.sqlite.db.exec(`CREATE TRIGGER fail_event BEFORE INSERT ON memory_events BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
    await ctx.foregroundMemory.tick();
    expect(ctx.foregroundMemory.get('s1')).toMatchObject({ version: 1, events: [], cursor: { id: 0, offset: 0 }, failures: 1 });
  });

  it('单批预算不限制累计事件，历史明细不回传', async () => {
    const { ctx } = await setup({ compress: async (input) => {
      const reply = eventReply(input, '字'.repeat(2000));
      reply.events[0]!.id = null;
      return reply;
    } });
    start(ctx);
    say(ctx, '第一件事');
    await ctx.foregroundMemory.tick();
    const before = ctx.foregroundMemory.get('s1')!;
    say(ctx, '另一件事');
    await ctx.foregroundMemory.tick();
    expect(ctx.foregroundMemory.get('s1')?.version).toBe(2);
    expect(ctx.foregroundMemory.get('s1')?.events).toHaveLength(2);
    expect(ctx.foregroundMemory.get('s1')?.events[0]).toEqual(before.events[0]);
  });

  it('v30 保留旧摘要、版本和游标，v36 并入统一事件表，重复迁移幂等，事件随会话删除', async () => {
    const { ctx } = await setup();
    start(ctx);
    ctx.sqlite.db.prepare('UPDATE foreground_memory SET text = ?, version = 7, cursor_id = 10, cursor_offset = 3').run('旧事实\n旧任务');
    migrateV30ForegroundEvents(ctx.sqlite.db);
    expect(v30ForegroundEventsMissed(ctx.sqlite.db)).toBe(false);
    ctx.sqlite.db.prepare(`INSERT INTO foreground_memory_summaries
      (session_id, version, summary, event_ids_json, from_id, from_offset, through_id, through_offset, created_at)
      VALUES ('s1', 7, '旧批次', '["legacy-summary"]', 0, 0, 10, 3, 0)`).run();
    migrateV36UnifiedEvents(ctx.sqlite.db);
    expect(v36UnifiedEventsMissed(ctx.sqlite.db)).toBe(false);
    const before = ctx.foregroundMemory.get('s1')!;
    // 旧版摘要在统一表里记为 episode + legacySource；每会话一条的 id 改名后命名空间内唯一，压缩历史里的引用同步改名
    expect(before).toMatchObject({ version: 7, cursor: { id: 10, offset: 3 }, events: [{ id: 'fme_legacy_s1', kind: 'episode', summary: '旧事实\n旧任务', legacySource: true, sources: [] }] });
    expect(ctx.sqlite.db.prepare("SELECT event_ids_json FROM foreground_memory_summaries WHERE session_id = 's1'").pluck().get()).toBe('["fme_legacy_s1"]');
    expect(ctx.sqlite.db.prepare("SELECT session_id FROM memory_events WHERE event_id = 'fme_legacy_s1'").pluck().get()).toBe('s1');
    migrateV30ForegroundEvents(ctx.sqlite.db);
    migrateV36UnifiedEvents(ctx.sqlite.db);
    expect(ctx.foregroundMemory.get('s1')).toEqual(before);
    ctx.sqlite.db.exec("DELETE FROM sessions WHERE id = 's1'");
    expect(ctx.sqlite.db.prepare('SELECT * FROM foreground_memory_events').all()).toEqual([]);
    expect(ctx.sqlite.db.prepare("SELECT * FROM memory_events WHERE session_id = 's1'").all()).toEqual([]);
  });

  it('自动巡检持续压缩，不要求调用 tick 或后台任务完成', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { ctx } = await setup({ compress: async (input) => eventReply(input, '自动压缩摘要') }, ':memory:', true);
      start(ctx);
      say(ctx, '第一轮');
      await vi.advanceTimersByTimeAsync(5000);
      expect(ctx.foregroundMemory.get('s1')?.version).toBe(1);
      say(ctx, '第二轮');
      await vi.advanceTimersByTimeAsync(5000);
      expect(ctx.foregroundMemory.get('s1')?.version).toBe(2);
      await ctx.stop();
      contexts.splice(contexts.indexOf(ctx), 1);
    } finally { vi.useRealTimers(); }
  });

  it('无 brain 也能压缩；慢请求不阻塞转写，新输入不混入本次游标，并发巡检不重复请求', async () => {
    const gate = deferred<string>();
    const inputs: CompactInput[] = [];
    const { ctx } = await setup({ compress: async (input) => { inputs.push(input); return eventReply(input, await gate.promise); } });
    start(ctx);
    say(ctx, '我住在上海');
    const firstId = ctx.sessionTranscript.list('s1')[0]!.id;
    const running = ctx.foregroundMemory.tick();
    expect(ctx.foregroundMemory.tick()).toBe(running);
    expect(inputs).toHaveLength(1);
    say(ctx, '更正：现在搬到杭州了');
    expect(ctx.sessionTranscript.list('s1')).toHaveLength(2);
    expect(ctx.foregroundMemory.get('s1')?.status).toBe('compressing');
    expect(ctx.foregroundMemory.get('s1')?.version).toBe(0);
    gate.resolve('用户此前住上海。');
    await running;
    expect(ctx.foregroundMemory.get('s1')).toMatchObject({ version: 1, cursor: { id: firstId, offset: 0 } });
    expect(ctx.foregroundMemory.readTail('s1')?.records.map((r) => r.text)).toEqual(['更正：现在搬到杭州了']);
    await ctx.foregroundMemory.tick();
    expect(inputs[1]?.history.at(-1)?.summary).toBe('用户此前住上海。');
    expect(inputs[1]?.records.map((r) => r.text)).toEqual(['更正：现在搬到杭州了']);
    expect(ctx.foregroundMemory.get('s1')?.version).toBe(2);
    await ctx.foregroundMemory.tick();
    expect(inputs).toHaveLength(2); // 没有新文本不空转调用
  });

  it('时间窗口触发；结束会话异步收尾；不把 think 轨纳入记忆', async () => {
    const inputs: CompactInput[] = [];
    const { ctx, clock } = await setup({ compress: async (input) => { inputs.push(input); return eventReply(input, '累计摘要'); } });
    ctx.sqlite.db.exec('DROP TRIGGER test_due');
    ctx.configCenter.set('foreground-memory', 'windowMs', 300_000);
    start(ctx);
    say(ctx, '第一句话');
    await ctx.foregroundMemory.tick();
    expect(inputs).toHaveLength(0);
    clock.now += 300_000;
    await ctx.foregroundMemory.tick();
    expect(inputs).toHaveLength(1);
    ctx.sessionTranscript.observe('s1', { type: 'transcript.think', phase: 'end', text: '内部推理不进入记忆' });
    ctx.sessionTranscript.observe('s1', { type: 'transcript.delta', role: 'assistant', text: '最后的回复' });
    ctx.sessionTranscript.endSession('s1');
    ctx.foregroundMemory.endSession('s1');
    expect(inputs).toHaveLength(1); // 收尾不 await LLM
    await ctx.foregroundMemory.tick();
    expect(inputs[1]?.records.map((r) => r.text)).toEqual(['最后的回复']);
    expect(ctx.foregroundMemory.get('s1')?.closed).toBe(true);
  });

  it('超长行分批并保留完整尾部，UTF-16 游标不切半个 emoji', async () => {
    const pieces: string[] = [];
    const { ctx } = await setup({ compress: async (input) => { pieces.push(...input.records.map((r) => r.text)); return eventReply(input, '摘要'); } });
    ctx.configCenter.set('foreground-memory', 'maxInputChars', 256);
    start(ctx);
    const original = '甲'.repeat(255) + '😀' + '乙'.repeat(500);
    say(ctx, original);
    await ctx.foregroundMemory.tick();
    expect(ctx.foregroundMemory.get('s1')?.cursor.offset).toBe(255);
    while (ctx.foregroundMemory.readTail('s1')!.chars > 0) await ctx.foregroundMemory.tick();
    expect(pieces.join('')).toBe(original);
    expect(pieces.every((s) => s.length <= 256)).toBe(true);
    expect(ctx.foregroundMemory.get('s1')?.cursor.offset).toBe(0);
  });

  it('失败/非法输出不推进游标，退避后恢复；域固定且读取隔离', async () => {
    let calls = 0;
    const { ctx, clock } = await setup({ compress: async (input) => {
      calls += 1;
      if (calls === 1) throw new Error('sensitive server response');
      if (calls === 2) return '';
      return eventReply(input, '独立域摘要');
    } });
    start(ctx, 's1', 'project-a');
    say(ctx, '独立域内容');
    await ctx.foregroundMemory.tick();
    expect(ctx.foregroundMemory.get('s1')).toBeUndefined();
    expect(ctx.foregroundMemory.get('s1', 'project-a')).toMatchObject({ version: 0, failures: 1, lastError: 'compression_failed' });
    await ctx.foregroundMemory.tick();
    expect(calls).toBe(1);
    clock.now += 15_000;
    await ctx.foregroundMemory.tick();
    expect(ctx.foregroundMemory.get('s1', 'project-a')).toMatchObject({ version: 0, lastError: 'compression_invalid_events' });
    clock.now += 30_000;
    await ctx.foregroundMemory.tick();
    expect(ctx.foregroundMemory.get('s1', 'project-a')).toMatchObject({ version: 1, failures: 0, events: [{ summary: '独立域摘要' }] });
    expect(ctx.foregroundMemory.list()).toEqual([]);
    expect(ctx.foregroundMemory.readTail('s1')).toBeUndefined();
    expect(memory.createMemoryGateway(ctx).overview().foreground).toEqual([]);
  });

  it('停用取消在途压缩，迟到结果不提交；重新启用仍可处理原文', async () => {
    const gate = deferred<string>();
    let signal: AbortSignal | undefined;
    const { ctx } = await setup({ compress: async (input, s) => { signal = s; return eventReply(input, await gate.promise); } });
    start(ctx);
    say(ctx, '不应丢弃');
    const work = ctx.foregroundMemory.tick();
    ctx.configCenter.set('foreground-memory', 'enabled', false);
    await work;
    expect(signal?.aborted).toBe(true);
    gate.resolve('迟到摘要');
    await Promise.resolve();
    expect(ctx.foregroundMemory.get('s1')).toMatchObject({ version: 0, status: 'disabled' });
    ctx.configCenter.set('foreground-memory', 'enabled', true);
    await ctx.foregroundMemory.tick();
    expect(ctx.foregroundMemory.get('s1')?.version).toBe(1);
  });

  it('卸载不等待不响应取消的模型，未提交内容可重启后续跑', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'foreground-memory-'));
    dirs.push(dir);
    const file = path.join(dir, 'memory.db');
    const first = await setup({ compress: async (input) => eventReply(input, '第一份摘要') }, file);
    start(first.ctx);
    say(first.ctx, '第一次输入');
    await first.ctx.foregroundMemory.tick();
    const persistedId = first.ctx.foregroundMemory.get('s1')!.events[0]!.id;
    say(first.ctx, '留到重启之后');
    await first.ctx.stop();
    contexts.splice(contexts.indexOf(first.ctx), 1);
    const inputs: CompactInput[] = [];
    const second = await setup({ compress: async (input) => { inputs.push(input); return eventReply(input, '合并后的摘要'); } }, file);
    await second.ctx.foregroundMemory.tick();
    expect(inputs[0]?.history.at(-1)?.summary).toBe('第一份摘要');
    expect(inputs[0]?.records.map((r) => r.text)).toEqual(['留到重启之后']);
    expect(second.ctx.foregroundMemory.get('s1')?.version).toBe(2);
    expect(second.ctx.foregroundMemory.get('s1')?.events[0]?.id).toBe(persistedId);
    const gate = deferred<string>();
    const third = await setup({ compress: async () => gate.promise });
    start(third.ctx);
    say(third.ctx, '在途内容');
    const work = third.ctx.foregroundMemory.tick();
    await third.ctx.stop();
    contexts.splice(contexts.indexOf(third.ctx), 1);
    await work;
    gate.resolve('不得再写已经关闭的数据库');
  });

  it('独立端点未配置时不继承 brain 配置、不调用模型', async () => {
    const { ctx } = await setup();
    start(ctx);
    say(ctx, '输入');
    await ctx.foregroundMemory.tick();
    expect(ctx.foregroundMemory.get('s1')).toMatchObject({ version: 0, status: 'unconfigured' });
  });

  it('超时释放执行链，超预算输出不提交，并允许另一会话推进', async () => {
    let calls = 0;
    const { ctx, clock } = await setup({ compress: async (input) => {
      calls += 1;
      if (calls === 1) return new Promise<string>(() => {});
      if (calls === 2) return eventReply(input, '字'.repeat(4001));
      return eventReply(input, '成功摘要');
    } });
    ctx.configCenter.set('foreground-memory', 'timeoutMs', 1000);
    start(ctx);
    start(ctx, 's2');
    say(ctx, '第一会话');
    say(ctx, '第二会话', 's2');
    vi.useFakeTimers();
    try {
      const work = ctx.foregroundMemory.tick();
      await vi.advanceTimersByTimeAsync(1001);
      await work;
    } finally { vi.useRealTimers(); }
    expect(ctx.foregroundMemory.get('s1')).toMatchObject({ version: 0, lastError: 'compression_timeout' });
    await ctx.foregroundMemory.tick();
    expect(ctx.foregroundMemory.get('s2')).toMatchObject({ version: 0, lastError: 'compression_invalid_summary' });
    clock.now += 15_000;
    await ctx.foregroundMemory.tick();
    expect(ctx.foregroundMemory.get('s1')?.version).toBe(1);
    await ctx.foregroundMemory.tick();
    expect(ctx.foregroundMemory.get('s2')?.version).toBe(1);
  });

  it('v29 迁移幂等，摘要与游标不会因重复迁移丢失', async () => {
    const { ctx } = await setup({ compress: async (input) => eventReply(input, '已存摘要') });
    start(ctx);
    say(ctx, '原文');
    await ctx.foregroundMemory.tick();
    const before = ctx.foregroundMemory.get('s1');
    migrateV29ForegroundMemory(ctx.sqlite.db);
    expect(v29ForegroundMemoryMissed(ctx.sqlite.db)).toBe(false);
    expect(ctx.foregroundMemory.get('s1')).toEqual(before);
  });

  it('迟到 ASR 按落库游标补进下一轮；全局域切换不改变已注册会话的归属', async () => {
    const inputs: CompactInput[] = [];
    const { ctx } = await setup({ compress: async (input) => { inputs.push(input); return eventReply(input, '摘要'); } });
    start(ctx);
    say(ctx, '先落库的输入');
    await ctx.foregroundMemory.tick();
    ctx.configCenter.set('memory', 'namespace', 'another');
    ctx.sessionTranscript.observe('s1', { type: 'transcript.delta', role: 'user', source: 'asr', text: '更早说过但迟到的识别', startedAt: 1 });
    ctx.sessionTranscript.observe('s1', { type: 'unit.tick', lane: 'speak' });
    await ctx.foregroundMemory.tick();
    expect(inputs[1]?.records[0]).toMatchObject({ text: '更早说过但迟到的识别', ts: 1 });
    expect(ctx.foregroundMemory.get('s1')).toBeUndefined();
    expect(ctx.foregroundMemory.get('s1', 'default')?.version).toBe(2);
    expect(memory.createMemoryGateway(ctx).overview().foreground).toEqual([]);
    ctx.configCenter.set('memory', 'namespace', 'default');
    expect(memory.createMemoryGateway(ctx).overview().foreground?.[0]?.version).toBe(2);
  });
});

describe('独立 HTTP 压缩客户端', () => {
  it('后台 Claude 配置复用 Anthropic URL 和鉴权，拒绝截断或工具响应', async () => {
    const result = { schemaVersion: 1, summary: '总览', events: [] };
    const send = vi.fn().mockResolvedValue(new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(result) }] })));
    const client = new HttpTextCompressor(() => ({ endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'claude-test', apiKey: 'key', maxOutputTokens: 2048 }), send);
    const input: CompactInput = { history: [{ version: 1, summary: '历史总览', eventIds: ['fme_old'] }], records: [], maxSummaryChars: 4000 };
    expect(await client.compress(input, new AbortController().signal)).toEqual(result);
    expect(send.mock.calls[0]![0]).toBe('https://dashscope.aliyuncs.com/apps/anthropic/v1/messages');
    expect(send.mock.calls[0]![1].headers).toMatchObject({ 'x-api-key': 'key', Authorization: 'Bearer key' });
    const payload = JSON.parse(send.mock.calls[0]![1].body);
    expect(payload.system).toContain('压缩器');
    expect(payload.tools).toBeUndefined();
    expect(JSON.parse(payload.messages[0].content).history).toEqual(input.history);
    send.mockResolvedValueOnce(new Response(JSON.stringify({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{}' }] })));
    await expect(client.compress(input, new AbortController().signal)).rejects.toThrow('compression_incomplete_response');
  });

  it('请求不携带工具，历史摘要和增量作为资料输入；只接受完整 JSON 输出', async () => {
    const send = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ schemaVersion: 1, summary: '', events: [] }) } }] })));
    const client = new HttpTextCompressor(() => ({ endpoint: 'https://example.test/v1/', model: 'compact', apiKey: 'test-key', maxOutputTokens: 2048 }), send);
    const input: CompactInput = { history: [], records: [], maxSummaryChars: 4000 };
    expect(await client.compress(input, new AbortController().signal)).toEqual({ schemaVersion: 1, summary: '', events: [] });
    const [url, init] = send.mock.calls[0]!;
    expect(url).toBe('https://example.test/v1/chat/completions');
    const payload = JSON.parse(init.body);
    expect(payload.tools).toBeUndefined();
    expect(JSON.parse(payload.messages[1].content)).toEqual({ history: [], records: [] });
    send.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'plain text' } }] })));
    await expect(client.compress(input, new AbortController().signal)).rejects.toThrow('compression_invalid_events');
    send.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '截断内容' } }] })));
    await expect(client.compress(input, new AbortController().signal)).rejects.toThrow('compression_incomplete_response');
    send.mockResolvedValueOnce(new Response('sensitive content', { status: 401 }));
    await expect(client.compress(input, new AbortController().signal)).rejects.toThrow('compression_http_401');
  });
});
