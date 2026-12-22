/**
 * 长期记忆事件（memory_events，v35；取代旧 L1 键值）：
 * - v35 迁移：旧 memory_l1 行原样迁成事件（user_* → fact，last_session_brief → episode），重复跑不重复迁；
 * - applyEvents：同标题归并、未知 / 他域 id 拒写、来源合并去重；
 * - 注入段：只取偏好 / 事实 / 约定与未完成待办，条数与字符预算内放完整条目；
 * - 注入点：语音会话 init（首次即有，eval / taskPrompt 覆盖时不加）、后台任务首条消息；
 * - search_memory：「记忆事件」段与 L2 命中并列；
 * - v36 合表：对话压缩出的事件与后台事件同表，互相可见、可更新同一事件，注入与检索一视同仁。
 */
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { migrateV35MemoryEvents, v35MemoryEventsMissed } from '../src/services/sqlite-v35-memory-events';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as searchPlugin from '../src/plugins/search';
import type { EmbeddingClient } from '../src/services/embedding';
import * as memoryPlugin from '../src/plugins/memory';
import * as brainPlugin from '../src/plugins/brain';
import type { MemoryEventChange } from '../src/plugins/memory';
import { readConversationEvents, reindexEventFts, renderLongTermMemory, writeConversationEvents } from '../src/plugins/memory/events';
import type { ForegroundMemoryEvent } from '@cpmo/protocol';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';
import { createLocaleHarness, fixedRuntime, startLocaleSession, waitFor } from './prompt-locale-harness';

const contexts: Context[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

/** 按概念分维的假向量模型：同一概念的不同说法（咖啡 / 拿铁）落在同一维，字面不重合也能语义召回。 */
const CONCEPTS = [['咖啡', '拿铁', '美式'], ['城市', '杭州', '住']];
class ConceptEmbedder implements EmbeddingClient {
  calls = 0;
  async embed(texts: string[]): Promise<Float32Array[]> {
    this.calls += 1;
    return texts.map((text) => {
      const vector = new Float32Array(8);
      CONCEPTS.forEach((words, dim) => { if (words.some((word) => text.includes(word))) vector[dim] = 1; });
      vector[7] = 0.01;
      return vector;
    });
  }
}

async function buildCtx(options: { llm?: LlmClient; search?: boolean; embedder?: EmbeddingClient } = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  if (options.search || options.embedder) ctx.plugin(searchPlugin, options.embedder !== undefined ? { embedder: options.embedder } : {});
  ctx.plugin(memoryPlugin);
  if (options.llm) ctx.plugin(brainPlugin, { llm: options.llm });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

const change = (over: Partial<MemoryEventChange> & Pick<MemoryEventChange, 'title'>): MemoryEventChange => ({
  id: null, kind: 'fact', summary: `${over.title}的内容`, status: 'unknown', time: null, ...over,
});

describe('v35 迁移：旧 L1 → 长期记忆事件', () => {
  it('按命名空间迁移、kind 映射、空值跳过；重复跑不重复迁', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE memory_l1 (namespace TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
      updated_at INTEGER NOT NULL, PRIMARY KEY (namespace, kind, key))`);
    const insert = db.prepare('INSERT INTO memory_l1 VALUES (?, ?, ?, ?, ?)');
    insert.run('default', 'user_profile', '称呼', '水苏', 1000);
    insert.run('default', 'last_session_brief', 'brief', '上次聊了周末出行。', 2000);
    insert.run('default', 'user_short_term', '空值', '   ', 3000);
    insert.run('proj', 'user_short_term', '城市', '杭州', 4000);
    expect(v35MemoryEventsMissed(db)).toBe(true);

    migrateV35MemoryEvents(db);
    migrateV35MemoryEvents(db); // 幂等
    expect(v35MemoryEventsMissed(db)).toBe(false);
    const rows = db.prepare('SELECT namespace, kind, title, event_json, updated_at FROM memory_events ORDER BY updated_at')
      .all() as Array<{ namespace: string; kind: string; title: string; event_json: string; updated_at: number }>;
    expect(rows.map((row) => [row.namespace, row.kind, row.title, row.updated_at])).toEqual([
      ['default', 'fact', '称呼', 1000],
      ['default', 'episode', '上次会话摘要', 2000],
      ['proj', 'fact', '城市', 4000],
    ]);
    const first = JSON.parse(rows[0]!.event_json);
    expect(first).toMatchObject({ summary: '水苏', status: 'unknown', time: null });
    expect(first.sources).toEqual([{ type: 'legacy-l1', kind: 'user_profile', key: '称呼' }]);
    // 旧表保留
    expect(db.prepare('SELECT COUNT(*) AS n FROM memory_l1').get()).toEqual({ n: 4 });
    db.close();
  });

  it('迁来的事件在 FTS 补齐后可检索（memory 插件启动时补）', async () => {
    const ctx = await buildCtx();
    ctx.sqlite.db.prepare('INSERT INTO memory_l1 (namespace, kind, key, value, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('default', 'user_profile', '咖啡口味', '只喝美式不加糖', 1000);
    migrateV35MemoryEvents(ctx.sqlite.db);
    expect(ctx.memory.searchEvents('美式')).toEqual([]); // 迁移不分词
    expect(reindexEventFts(ctx.sqlite.db)).toBe(1);
    expect(reindexEventFts(ctx.sqlite.db)).toBe(0);
    expect(ctx.memory.searchEvents('美式').map((event) => event.title)).toEqual(['咖啡口味']);
  });
});

describe('applyEvents', () => {
  it('同标题（未被取代）归并为同一事件；来源新→旧去重', async () => {
    const ctx = await buildCtx();
    const first = ctx.memory.applyEvents([change({ title: '咖啡口味', kind: 'preference', summary: '喜欢拿铁' })], { type: 'task', taskId: 't1' });
    const second = ctx.memory.applyEvents([change({ title: '咖啡口味', kind: 'preference', summary: '改喝美式' })], { type: 'task', taskId: 't2' });
    ctx.memory.applyEvents([change({ title: '咖啡口味', kind: 'preference', summary: '还是美式' })], { type: 'task', taskId: 't1' });
    expect(second.written[0]!.id).toBe(first.written[0]!.id);
    const events = ctx.memory.events();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ summary: '还是美式', sources: [{ type: 'task', taskId: 't1' }, { type: 'task', taskId: 't2' }] });
  });

  it('被取代的事件不再吸收同标题新记录', async () => {
    const ctx = await buildCtx();
    const old = ctx.memory.applyEvents([change({ title: '午餐', kind: 'preference', status: 'superseded' })], { type: 'tool' }).written[0]!;
    const fresh = ctx.memory.applyEvents([change({ title: '午餐', kind: 'preference' })], { type: 'tool' }).written[0]!;
    expect(fresh.id).not.toBe(old.id);
    expect(ctx.memory.events()).toHaveLength(2);
  });

  it('未知 id 与他域 id 拒写，不新建', async () => {
    const ctx = await buildCtx();
    const other = ctx.memory.applyEvents([change({ title: '他域事实' })], { type: 'tool' }, 'proj').written[0]!;
    const result = ctx.memory.applyEvents(
      [change({ title: '编造', id: 'mev_nope' }), change({ title: '越域', id: other.id }), change({ title: '正常' })],
      { type: 'tool' },
    );
    expect(result.rejected).toBe(2);
    expect(result.written.map((event) => event.title)).toEqual(['正常']);
    expect(ctx.memory.events().map((event) => event.title)).toEqual(['正常']);
    expect(ctx.memory.event(other.id, 'proj')?.title).toBe('他域事实');
    expect(ctx.memory.event(other.id)).toBeUndefined();
  });
});

describe('长期记忆注入段', () => {
  it('只取偏好 / 事实 / 约定与未完成待办；新→旧', async () => {
    const ctx = await buildCtx();
    ctx.memory.applyEvents([
      change({ title: '偏好甲', kind: 'preference' }),
      change({ title: '事实乙', kind: 'fact' }),
      change({ title: '约定丙', kind: 'decision' }),
      change({ title: '待办丁', kind: 'task', status: 'open', time: '周五' }),
      change({ title: '已办戊', kind: 'task', status: 'completed' }),
      change({ title: '经历己', kind: 'episode' }),
      change({ title: '旧偏好庚', kind: 'preference', status: 'superseded' }),
    ], { type: 'tool' });
    const text = ctx.memory.buildLongTermMemory();
    expect(text.startsWith('【长期记忆】')).toBe(true);
    for (const title of ['偏好甲', '事实乙', '约定丙', '待办丁']) expect(text).toContain(title);
    for (const title of ['已办戊', '经历己', '旧偏好庚']) expect(text).not.toContain(title);
    expect(text).toContain('（时间：周五）');
    expect(ctx.memory.buildLongTermMemory(undefined, 'en')).toMatch(/^\[Long-term memory\]/);
    expect(ctx.memory.buildLongTermMemory('empty-ns')).toBe('');
  });

  it('条数上限与 token 预算：只放完整条目，放不下即停', async () => {
    const ctx = await buildCtx();
    for (let i = 0; i < 6; i++) {
      ctx.memory.applyEvents([change({ title: `事实${i}`, summary: '很长的内容'.repeat(10) })], { type: 'tool' });
    }
    ctx.configCenter.set('memory', 'l1MaxEntries', 3);
    const lines = (text: string) => text.split('\n').slice(1);
    expect(lines(ctx.memory.buildLongTermMemory())).toHaveLength(3);
    ctx.configCenter.set('memory', 'l1MaxEntries', 20);
    ctx.configCenter.set('memory', 'l1TokenBudget', 50);
    const tight = ctx.memory.buildLongTermMemory();
    expect(tight === '' || lines(tight).every((line) => line.endsWith('很长的内容'))).toBe(true);
    expect(lines(tight).length).toBeLessThan(6);
  });
});

describe('注入点', () => {
  it('语音会话首次 init 就带长期记忆；taskPrompt 覆盖（评测）时不加；英文会话用英文段', async () => {
    const ctx = await createLocaleHarness(contexts, { memory: true });
    ctx.memory.applyEvents([change({ title: '称呼', summary: '用户希望被称为水苏' })], { type: 'tool' });

    const { taskText } = await startLocaleSession(ctx, 'zh-CN');
    expect(taskText).toContain('【长期记忆】');
    expect(taskText).toContain('用户希望被称为水苏');

    const compose = (locale: string, extras = {}) => ctx.interactionBridge.composeForegroundPrompt(fixedRuntime(locale), extras).finalTaskPrompt;
    expect(compose('zh-CN', { taskPrompt: '评测用提示词' })).not.toContain('用户希望被称为水苏');
    expect(compose('en-US')).toContain('[Long-term memory]');
    expect(compose('zh-CN', { memoryNamespace: 'other-ns' })).not.toContain('【长期记忆】');
  });

  it('后台任务首条消息带长期记忆', async () => {
    const seen: LlmMessage[][] = [];
    const llm: LlmClient = {
      async chat(messages: LlmMessage[]): Promise<LlmChatResponse> {
        seen.push(messages);
        return { content: '好的', toolCalls: [] };
      },
    };
    const ctx = await buildCtx({ llm });
    ctx.configCenter.set('memory', 'distillEnabled', false);
    ctx.memory.applyEvents([change({ title: '常住城市', summary: '用户住在杭州' })], { type: 'tool' });
    const task = ctx.brain.delegate('明天天气怎么样');
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    const firstUser = seen[0]!.find((message) => message.role === 'user')!;
    expect(String(firstUser.content)).toContain('【长期记忆】');
    expect(String(firstUser.content)).toContain('用户住在杭州');
  });
});

describe('长期记忆向量检索', () => {
  it('配了向量模型：写入后自动向量化，字面不重合也能召回（hybrid）；没配时只走 BM25', async () => {
    const embedder = new ConceptEmbedder();
    const ctx = await buildCtx({ embedder });
    ctx.memory.applyEvents([
      change({ title: '早餐习惯', kind: 'preference', summary: '每天早上喝一杯拿铁' }),
      change({ title: '常住地', summary: '用户住在杭州' }),
    ], { type: 'tool' });
    await ctx.memory.flushEventVectors();
    expect((ctx.sqlite.db.prepare('SELECT COUNT(*) AS n FROM memory_event_vectors').get() as { n: number }).n).toBe(2);
    expect(ctx.memory.searchEvents('咖啡')).toEqual([]); // BM25 没有字面重合
    const hybrid = await ctx.memory.searchEventsHybrid('咖啡', 1);
    expect(hybrid.mode).toBe('hybrid');
    expect(hybrid.events.map((event) => event.title)).toEqual(['早餐习惯']);

    const plain = await buildCtx();
    plain.memory.applyEvents([change({ title: '早餐习惯', summary: '每天早上喝一杯拿铁' })], { type: 'tool' });
    expect(await plain.memory.searchEventsHybrid('咖啡')).toEqual({ mode: 'bm25', events: [] });
  });

  it('内容改了重新向量化；内容没变不重复请求；向量只在本命名空间召回', async () => {
    const embedder = new ConceptEmbedder();
    const ctx = await buildCtx({ embedder });
    ctx.memory.applyEvents([change({ title: '饮品', summary: '喜欢喝茶' })], { type: 'tool' });
    ctx.memory.applyEvents([change({ title: '别域', summary: '拿铁加燕麦奶' })], { type: 'tool' }, 'other');
    await ctx.memory.flushEventVectors();
    const calls = embedder.calls;
    ctx.memory.scheduleEventVectors();
    await ctx.memory.flushEventVectors();
    expect(embedder.calls).toBe(calls); // 没有待补的向量
    expect((await ctx.memory.searchEventsHybrid('咖啡', 1)).events.map((e) => e.title)).not.toContain('别域');
    ctx.memory.applyEvents([change({ title: '饮品', summary: '改喝美式咖啡' })], { type: 'tool' });
    await ctx.memory.flushEventVectors();
    expect(embedder.calls).toBeGreaterThan(calls);
    expect((await ctx.memory.searchEventsHybrid('拿铁', 1)).events.map((e) => e.title)).toEqual(['饮品']);
  });
});

describe('search_memory 长期记忆段', () => {
  it('长期记忆事件与 L2 命中并列返回', async () => {
    const llm: LlmClient = { chat: async () => ({ content: '好', toolCalls: [] }) };
    const ctx = await buildCtx({ llm, search: true });
    ctx.memory.applyEvents([change({ title: '周报', kind: 'task', status: 'open', summary: '周五前把周报发给主管' })], { type: 'tool' });
    const result = await ctx.brain.toolExecutor.execute('search_memory', JSON.stringify({ query: '周报' }), { taskId: 't' });
    expect(result.spoken).toContain('记忆事件 1 条');
    expect(result.spoken).toContain('周五前把周报发给主管');
    expect(result.spoken).toContain('（未完成）');
  });
});

describe('v36 合表：对话事件与后台事件同一张表', () => {
  const conversation = (fields: Partial<ForegroundMemoryEvent> = {}): ForegroundMemoryEvent => ({
    id: 'fme_1', kind: 'preference', title: '咖啡口味', summary: '用户喜欢燕麦拿铁', status: 'unknown', time: null,
    participants: ['用户'], sources: [{ recordId: 7, start: 0, end: 4 }], legacySource: false,
    media: [{ type: 'utterance', id: 'utt_1' }], ...fields,
  });

  it('后台按同标题归并到对话事件：保留会话、原文区间与素材引用；对话再次压缩时保留后台来源', async () => {
    const ctx = await buildCtx();
    const db = ctx.sqlite.db;
    writeConversationEvents(db, 'default', 's1', [{ event: conversation(), position: 0 }], 1);
    const result = ctx.memory.applyEvents([change({ title: '咖啡口味', kind: 'preference', summary: '燕麦拿铁，不加糖' })], { type: 'task', taskId: 't1' });
    expect(result.written).toHaveLength(1);
    expect(result.written[0]).toMatchObject({
      id: 'fme_1', sessionId: 's1', summary: '燕麦拿铁，不加糖', participants: ['用户'], media: [{ type: 'utterance', id: 'utt_1' }],
      sources: [{ type: 'transcript', sessionId: 's1', recordId: 7, start: 0, end: 4 }, { type: 'task', taskId: 't1' }],
    });
    expect(ctx.memory.events()).toHaveLength(1);
    // 对话压缩器看到的仍是本会话的原文区间；更新后后台来源不丢
    const [seen] = readConversationEvents(db, 's1');
    expect(seen).toMatchObject({ id: 'fme_1', summary: '燕麦拿铁，不加糖', sources: [{ recordId: 7, start: 0, end: 4 }] });
    writeConversationEvents(db, 'default', 's1', [{ event: { ...seen!, summary: '燕麦拿铁，少冰' }, position: 0 }], 2);
    expect(ctx.memory.event('fme_1')).toMatchObject({ summary: '燕麦拿铁，少冰', sources: [{ type: 'transcript' }, { type: 'task', taskId: 't1' }] });
  });

  it('对话里说的偏好进长期记忆注入段；会话切换时本会话的事件不重复放进长期记忆段', async () => {
    const ctx = await buildCtx();
    const db = ctx.sqlite.db;
    writeConversationEvents(db, 'default', 's1', [{ event: conversation(), position: 0 }], 1);
    ctx.memory.applyEvents([change({ title: '住址', summary: '住在杭州' })], { type: 'tool' });
    const options = { maxEntries: 10, maxChars: 4000, language: 'zh' as const };
    expect(renderLongTermMemory(db, 'default', options).text).toContain('偏好｜咖啡口味：用户喜欢燕麦拿铁');
    const rotated = renderLongTermMemory(db, 'default', { ...options, excludeSessionId: 's1' }).text;
    expect(rotated).not.toContain('咖啡口味');
    expect(rotated).toContain('住在杭州');
    expect(ctx.memory.buildLongTermMemory(undefined, 'zh', 's2')).toContain('咖啡口味');
  });

  it('后台检索同时命中两类事件，对话事件带会话 id', async () => {
    const ctx = await buildCtx();
    writeConversationEvents(ctx.sqlite.db, 'default', 's1', [{ event: conversation(), position: 0 }], 1);
    ctx.memory.applyEvents([change({ title: '采购', summary: '每周买一次咖啡' })], { type: 'tool' });
    const { events } = await ctx.memory.searchEventsHybrid('咖啡', 5);
    expect(events.map((event) => [event.title, event.sessionId])).toEqual(expect.arrayContaining([['咖啡口味', 's1'], ['采购', undefined]]));
  });
});
