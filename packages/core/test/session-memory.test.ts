import type Database from 'better-sqlite3';
import { Context } from 'cordis';
import { afterEach, describe, expect, it } from 'vitest';
import type { ForegroundMemoryEvent } from '@cpmo/protocol';
import { SqliteService } from '../src/services/sqlite';
import * as configCenter from '../src/plugins/config-center';
import { interactionConfigSpec, InteractionBridgeCenter } from '../src/plugins/interaction-bridge';
import { buildSessionMemory } from '../src/plugins/interaction-bridge/session-memory';
import { writeConversationEvents } from '../src/plugins/memory/events';

const contexts: Context[] = [];
const defaults = { contextTokenLimit: 20000, memoryRatio: 0.1, maxChars: 32000 };
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function setup(): Promise<Database.Database> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: ':memory:' });
  await ctx.start();
  contexts.push(ctx);
  const db = ctx.sqlite.db;
  db.prepare('INSERT INTO sessions (id, created_at, updated_at) VALUES (?, 0, 0)').run('s1');
  db.prepare('INSERT INTO foreground_memory (session_id, namespace, updated_at) VALUES (?, ?, 0)').run('s1', 'domain');
  return db;
}

function storeEvent(db: Database.Database, id: string, position: number, updatedAt: number, fields: Partial<ForegroundMemoryEvent> = {}): void {
  const event: ForegroundMemoryEvent = { id, kind: 'episode', title: id, summary: '事件摘要', status: 'unknown',
    time: null, participants: ['仅供存储的参与者'], sources: [{ recordId: 42, start: 0, end: 2 }], legacySource: false, ...fields };
  writeConversationEvents(db, 'domain', 's1', [{ event, position }], updatedAt);
}

function storeTail(db: Database.Database, text: string): void {
  db.prepare(`INSERT INTO session_transcript (session_id, seq, ts, role, source, text)
    VALUES ('s1', 1, 0, 'user', 'typed', ?)`).run(text);
}

describe('session init memory budget', () => {
  it.each([
    { stored: undefined, customized: false, expected: 64000 },
    { stored: 20000, customized: false, expected: 64000 },
    { stored: 20000, customized: true, expected: 20000 },
    { stored: 10000, customized: true, expected: 10000 },
    { stored: 0, customized: true, expected: 0 },
  ])('migrates only untouched defaults: $stored, customized=$customized', async ({ stored, customized, expected }) => {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: ':memory:' });
    ctx.plugin(configCenter);
    await ctx.start();
    contexts.push(ctx);
    if (stored !== undefined) {
      ctx.configCenter.seedDefaults('interaction', { sessionContextTokenLimit: stored });
      if (customized) ctx.configCenter.set('interaction', 'sessionContextTokenLimit', stored);
    }
    const center = new InteractionBridgeCenter(ctx);
    expect(center.config.sessionContextTokenLimit).toBe(expected);
  });

  it.each([
    [64000, 0.1, 6400], [20000, 0.1, 2000], [40000, 0.1, 4000], [20000, 0.2, 4000], [20009, 0.1, 2000],
  ])('derives the budget from threshold %i and ratio %f', async (contextTokenLimit, memoryRatio, tokenBudget) => {
    const db = await setup();
    expect(buildSessionMemory(db, 's1', 'domain', { ...defaults, contextTokenLimit, memoryRatio }).tokenBudget).toBe(tokenBudget);
    expect(interactionConfigSpec.defaults.sessionMemoryRatio).toBe(0.1);
  });

  it('rejects invalid ratios and an unusably small budget', async () => {
    const db = await setup();
    for (const ratio of [0, -0.1, 1.1]) {
      expect(interactionConfigSpec.schema.safeParse({ ...interactionConfigSpec.defaults, sessionMemoryRatio: ratio }).success).toBe(false);
    }
    expect(() => buildSessionMemory(db, 's1', 'domain', { ...defaults, contextTokenLimit: 1 })).toThrow('预算必须大于 0');
  });

  it('renders four fields in update-time order, with deterministic ties and no status priority', async () => {
    const db = await setup();
    storeEvent(db, 'older-open', 1, 10, { kind: 'task', status: 'open', time: '明天' });
    storeEvent(db, 'same-batch', 2, 10);
    storeEvent(db, 'revised-old', 0, 20, { title: '刚刚更正的事件', status: 'completed', time: '昨天', summary: '已经订好车票。' });
    const result = buildSessionMemory(db, 's1', 'domain', defaults);
    expect(result.text).toContain('标题：刚刚更正的事件\n状态：已完成\n时间：昨天\n摘要：已经订好车票。');
    expect(result.text).toContain('时间：未明确');
    expect(result.text.indexOf('刚刚更正的事件')).toBeLessThan(result.text.indexOf('same-batch'));
    expect(result.text.indexOf('same-batch')).toBeLessThan(result.text.indexOf('older-open'));
    expect(result.text).not.toContain('revised-old');
    expect(result.text).not.toContain('仅供存储的参与者');
    expect(result.text).not.toContain('recordId');
    expect(result).toMatchObject({ selectedEvents: 3, omittedEvents: 0, tokenCounting: 'utf8-bytes' });
  });

  it('stops at the first oversized event without skipping to older events or changing storage', async () => {
    const db = await setup();
    storeEvent(db, 'old-small', 0, 10);
    storeEvent(db, 'middle-large', 1, 20, { summary: '长摘要'.repeat(1000) });
    storeEvent(db, 'new-small', 2, 30);
    const before = db.prepare('SELECT * FROM memory_events ORDER BY position').all();
    const result = buildSessionMemory(db, 's1', 'domain', defaults);
    expect(result).toMatchObject({ selectedEvents: 1, omittedEvents: 2 });
    expect(result.text).toContain('new-small');
    expect(result.text).not.toContain('middle-large');
    expect(result.text).not.toContain('old-small');
    expect(db.prepare('SELECT * FROM memory_events ORDER BY position').all()).toEqual(before);
  });

  it('counts the entire rendered segment, accepting an exact boundary and excluding the next whole event', async () => {
    const db = await setup();
    storeEvent(db, 'event', 0, 10, { summary: '中文与 emoji：🙂' });
    storeTail(db, '尚未压缩的补充');
    const options = defaults;
    const full = buildSessionMemory(db, 's1', 'domain', options);
    expect(full.selectedEvents).toBe(1);
    expect(full.estimatedTokens).toBe(Buffer.byteLength(full.text, 'utf8'));
    expect(full.estimatedTokens).toBeGreaterThan(full.text.length);
    const exact = { ...options, contextTokenLimit: full.estimatedTokens, memoryRatio: 1, maxChars: full.text.length };
    expect(buildSessionMemory(db, 's1', 'domain', exact).text).toBe(full.text);
    expect(buildSessionMemory(db, 's1', 'domain', { ...exact, contextTokenLimit: full.estimatedTokens - 1 }).selectedEvents).toBe(0);
    expect(buildSessionMemory(db, 's1', 'domain', { ...exact, maxChars: full.text.length - 1 }).selectedEvents).toBe(0);
  });

  it('injects only rendered events, regardless of uncompressed tail size', async () => {
    const db = await setup();
    storeTail(db, '未压缩的原文'.repeat(10000));
    expect(buildSessionMemory(db, 's1', 'domain', defaults).text).toBe('');
    storeEvent(db, 'recent-event', 0, 10);
    const result = buildSessionMemory(db, 's1', 'domain', defaults);
    expect(result.text).toBe('标题：recent-event\n状态：未确认\n时间：未明确\n摘要：事件摘要');
    expect(result).toMatchObject({ selectedEvents: 1, omittedEvents: 0 });
  });

  it('does not inject events from a different namespace', async () => {
    const db = await setup();
    storeEvent(db, 'private-event', 0, 10);
    const result = buildSessionMemory(db, 's1', 'other', defaults);
    expect(result.text).not.toContain('private-event');
    expect(result).toMatchObject({ selectedEvents: 0, omittedEvents: 0 });
  });
});
