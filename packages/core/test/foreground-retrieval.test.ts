import { Context } from 'cordis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ForegroundMemoryEvent } from '@cpmo/protocol';
import { SqliteService } from '../src/services/sqlite';
import type { EmbeddingClient } from '../src/services/embedding';
import * as configCenter from '../src/plugins/config-center';
import * as foreground from '../src/plugins/foreground-memory';
import * as memoryPlugin from '../src/plugins/memory';
import * as searchPlugin from '../src/plugins/search';
import { writeConversationEvents } from '../src/plugins/memory/events';
import { __setSegmenterLoaderForTest } from '../src/services/segmenter';

/**
 * retrieve_memory 检索（v36 起对话事件与后台事件同在 memory_events）：
 * 标题 + 摘要 BM25，搜索中心有向量模型时由记忆中心补向量、RRF 融合；命中的对话事件回查原文区间。
 */
const contexts: Context[] = [];
beforeEach(() => vi.stubEnv('EMBEDDING_API_KEY', ''));
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  vi.unstubAllEnvs();
  __setSegmenterLoaderForTest();
});
const vector = (x = 1, y = 0) => Float32Array.from({ length: 1024 }, (_, i) => i === 0 ? x : i === 1 ? y : 0);
const NAMESPACE: Record<string, string> = { s1: 'domain', s2: 'other', s3: 'domain' };

async function setup(options: { embedder?: EmbeddingClient; compressor?: foreground.TextCompressor } = {}) {
  const ctx = new Context();
  const clock = { now: 10000 };
  ctx.plugin(SqliteService, { path: ':memory:' });
  ctx.plugin(configCenter);
  ctx.plugin(foreground, { compressor: options.compressor, autoStart: false, now: () => clock.now });
  ctx.plugin(memoryPlugin);
  if (options.embedder !== undefined) ctx.plugin(searchPlugin, { embedder: options.embedder });
  await ctx.start();
  contexts.push(ctx);
  for (const [id, namespace] of Object.entries(NAMESPACE)) {
    ctx.sqlite.db.prepare('INSERT INTO sessions (id, created_at, updated_at) VALUES (?, 0, 0)').run(id);
    ctx.foregroundMemory.startSession(id, namespace);
  }
  return { ctx, clock };
}

function record(ctx: Context, sessionId: string, text: string, role = 'user'): number {
  return Number(ctx.sqlite.db.prepare(`INSERT INTO session_transcript (session_id, seq, ts, role, source, text)
    VALUES (?, 1, 1000, ?, 'typed', ?)`).run(sessionId, role, text).lastInsertRowid);
}

function event(ctx: Context, id: string, title: string, sessionId = 's1', fields: Partial<ForegroundMemoryEvent> = {}): ForegroundMemoryEvent {
  const text = `original ${id}`;
  const recordId = record(ctx, sessionId, text);
  const value: ForegroundMemoryEvent = { id, kind: 'episode', title, summary: '摘要与原文应不同', status: 'unknown', time: null,
    participants: [], sources: [{ recordId, start: 0, end: text.length }], legacySource: false, ...fields };
  writeConversationEvents(ctx.sqlite.db, NAMESPACE[sessionId]!, sessionId, [{ event: value, position: 0 }], 0);
  return value;
}

describe('foreground event retrieval', () => {
  it('searches title and summary with BM25 and returns at most three original records across sessions in the pinned namespace', async () => {
    const { ctx } = await setup();
    for (let i = 0; i < 5; i++) event(ctx, `travel-${i}`, `travel plan ${i}`, i % 2 ? 's3' : 's1');
    event(ctx, 'private', 'travel', 's2');
    event(ctx, 'summary-only', 'work', 's1', { summary: 'sailing' });
    const result = await ctx.foregroundMemory.retrieve('travel', 'domain');
    expect(result.mode).toBe('bm25');
    expect(result.events).toHaveLength(3);
    expect(result.events.every((hit) => hit.sessionId !== 's2')).toBe(true);
    for (const hit of result.events) expect(hit.original[0]?.text).toBe(`original ${hit.eventId}`);
    // 摘要也进索引；原文不进索引
    expect((await ctx.foregroundMemory.retrieve('sailing', 'domain')).events.map((hit) => hit.eventId)).toEqual(['summary-only']);
    expect((await ctx.foregroundMemory.retrieve('original', 'domain')).events).toEqual([]);
  });

  it('also finds events written by background tasks, returning their summary since they have no original text', async () => {
    const { ctx } = await setup();
    ctx.memory.applyEvents([{ id: null, kind: 'preference', title: 'coffee order', summary: 'oat latte, no sugar', status: 'unknown', time: null }],
      { type: 'tool' }, 'domain');
    const [hit] = (await ctx.foregroundMemory.retrieve('coffee', 'domain')).events;
    expect(hit).toMatchObject({ title: 'coffee order', sessionId: null, original: [], summary: 'oat latte, no sugar', originalUnavailable: false });
  });

  it('embeds title and summary through the search center and fuses BM25 with cosine rankings using RRF', async () => {
    const calls: string[][] = [];
    const embedder: EmbeddingClient = { embed: async (texts) => {
      calls.push(texts);
      return texts.map((text) => text.startsWith('travel travel schedule') ? vector(0, 1) :
        text.startsWith('holiday reservation') ? vector(0.9, 0.1) : text.startsWith('trip tickets') ? vector(0.8, 0.2) : vector());
    } };
    const { ctx } = await setup({ embedder });
    event(ctx, 'both', 'travel plan');
    event(ctx, 'lexical', 'travel travel schedule');
    event(ctx, 'semantic', 'holiday reservation');
    event(ctx, 'distant', 'trip tickets');
    for (let i = 0; i < 20; i++) event(ctx, `foreign-${i}`, 'travel', 's2');
    ctx.memory.scheduleEventVectors();
    await ctx.memory.flushEventVectors();
    expect(calls.flat().some((text) => text.startsWith('original '))).toBe(false);
    expect(calls.flat()).toContain('holiday reservation：摘要与原文应不同');
    const result = await ctx.foregroundMemory.retrieve('travel', 'domain');
    expect(result.mode).toBe('hybrid');
    expect(result.events.map((hit) => hit.eventId)).toEqual(['both', 'lexical', 'semantic']);
    expect(calls.at(-1)).toEqual(['travel']);
  });

  it('commits events and lexical indexes while embeddings run asynchronously, and keeps accepting input', async () => {
    let release!: (vectors: Float32Array[]) => void;
    const embedder: EmbeddingClient = { embed: vi.fn(() => new Promise((resolve) => { release = resolve; })) };
    const { ctx, clock } = await setup({ embedder, compressor: { compress: async (input) => ({ schemaVersion: 1, summary: '本批摘要', events: [{
      id: null, kind: 'task', title: 'travel', summary: 'event summary', status: 'open', time: null, participants: [], legacySource: false,
      sources: input.records.map((row) => ({ recordId: row.id, start: row.offset, end: row.offset + row.text.length })),
    }] }) } });
    const originalId = record(ctx, 's1', '原始对话');
    clock.now += 300001;
    await ctx.foregroundMemory.tick();
    await vi.waitFor(() => expect(embedder.embed).toHaveBeenCalled());
    expect(ctx.foregroundMemory.get('s1', 'domain')?.cursor.id).toBe(originalId);
    expect(ctx.sqlite.db.prepare(`SELECT COUNT(*) AS n FROM memory_event_fts
      WHERE rowid IN (SELECT id FROM memory_events WHERE session_id = 's1')`).get()).toEqual({ n: 1 });
    const laterId = record(ctx, 's1', '向量计算期间的新输入');
    expect(laterId).toBeGreaterThan(originalId);
    release([vector()]);
    await ctx.memory.flushEventVectors();
    expect(ctx.sqlite.db.prepare('SELECT COUNT(*) AS n FROM memory_event_vectors').get()).toEqual({ n: 1 });
    expect(ctx.foregroundMemory.get('s1', 'domain')?.cursor.id).toBe(originalId);
  });

  it('preserves UTF-16 source slices and speaker roles, without replacing originals with summaries', async () => {
    const { ctx } = await setup();
    const first = record(ctx, 's1', '前缀🙂原话后缀');
    const second = record(ctx, 's1', '助手确认', 'assistant');
    event(ctx, 'e1', 'travel', 's1', { sources: [{ recordId: second, start: 0, end: 4 }, { recordId: first, start: 2, end: 6 }] });
    const result = await ctx.foregroundMemory.retrieve('travel', 'domain');
    expect(result.events[0]?.original).toMatchObject([{ recordId: first, role: 'user', text: '🙂原话' }, { recordId: second, role: 'assistant', text: '助手确认' }]);
    expect(result.events[0]?.originalUnavailable).toBe(false);
    expect(result.events[0]).not.toHaveProperty('summary');
  });

  it('marks missing or foreign-session sources as unavailable without leaking text or inventing originals', async () => {
    const { ctx } = await setup();
    const foreignId = record(ctx, 's2', 'secret');
    event(ctx, 'e1', 'travel', 's1', { sources: [{ recordId: foreignId, start: 0, end: 6 }, { recordId: 9999, start: 0, end: 1 }] });
    event(ctx, 'legacy', 'travel legacy', 's1', { kind: 'legacy', legacySource: true, sources: [] });
    const result = await ctx.foregroundMemory.retrieve('travel', 'domain');
    expect(result.events).toHaveLength(2);
    expect(result.events.every((hit) => hit.originalUnavailable && hit.original.length === 0)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('falls back to BM25 while embeddings fail', async () => {
    const embedder: EmbeddingClient = { embed: async () => { throw new Error('private endpoint error'); } };
    const { ctx } = await setup({ embedder });
    event(ctx, 'e1', 'travel');
    ctx.memory.scheduleEventVectors();
    await ctx.memory.flushEventVectors();
    const result = await ctx.foregroundMemory.retrieve('travel', 'domain');
    expect(result.mode).toBe('bm25');
    expect(result.events.map((hit) => hit.eventId)).toEqual(['e1']);
    expect(ctx.sqlite.db.prepare('SELECT COUNT(*) AS n FROM memory_event_vectors').get()).toEqual({ n: 0 });
  });

  it('a changed title drops the stale vector and the old title from the index', async () => {
    const { ctx } = await setup({ embedder: { embed: async (texts) => texts.map(() => vector()) } });
    const old = event(ctx, 'e1', 'oldtitle');
    ctx.memory.scheduleEventVectors();
    await ctx.memory.flushEventVectors();
    writeConversationEvents(ctx.sqlite.db, 'domain', 's1', [{ event: { ...old, title: 'newtitle' }, position: 0 }], 1);
    // 向量还没重算：旧内容的向量不参加召回，旧标题也不再命中
    expect((await ctx.foregroundMemory.retrieve('oldtitle', 'domain')).events).toEqual([]);
    expect((await ctx.foregroundMemory.retrieve('newtitle', 'domain')).events[0]?.eventId).toBe('e1');
  });

  it('honors retrieval cancellation even if the embedder ignores the signal', async () => {
    const { ctx } = await setup({ embedder: { embed: () => new Promise(() => {}) } });
    const abort = new AbortController();
    const pending = ctx.foregroundMemory.retrieve('travel', 'domain', abort.signal);
    abort.abort(new Error('cancelled'));
    await expect(pending).rejects.toThrow('cancelled');
  });

  it('keeps vector retrieval available for punctuation when the segmenter is unavailable', async () => {
    __setSegmenterLoaderForTest(() => null);
    const { ctx } = await setup({ embedder: { embed: async (texts) => texts.map(() => vector()) } });
    event(ctx, 'cpp', 'C++');
    ctx.memory.scheduleEventVectors();
    await ctx.memory.flushEventVectors();
    const result = await ctx.foregroundMemory.retrieve('C++', 'domain');
    expect(result.mode).toBe('hybrid');
    expect(result.events[0]?.eventId).toBe('cpp');
  });

  it('deleting a session removes its events together with their search index rows', async () => {
    const { ctx } = await setup({ embedder: { embed: async (texts) => texts.map(() => vector()) } });
    event(ctx, 'e1', 'travel');
    event(ctx, 'e3', 'travel too', 's3');
    ctx.memory.scheduleEventVectors();
    await ctx.memory.flushEventVectors();
    expect((await ctx.foregroundMemory.retrieve('travel', 'domain')).events).toHaveLength(2);
    ctx.sqlite.db.prepare('DELETE FROM sessions WHERE id = ?').run('s1');
    expect(ctx.sqlite.db.prepare('SELECT event_id FROM memory_events').pluck().all()).toEqual(['e3']);
    expect(ctx.sqlite.db.prepare('SELECT COUNT(*) AS n FROM memory_event_fts').get()).toEqual({ n: 1 });
    expect(ctx.sqlite.db.prepare('SELECT COUNT(*) AS n FROM memory_event_vectors').get()).toEqual({ n: 1 });
  });
});
