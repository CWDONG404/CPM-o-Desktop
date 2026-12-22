/**
 * 会话分组 / 归档 / 删除（interaction-bridge session-admin）：
 * - 列表透出 groupId / archived / archivedAt；archived 过滤在 SQL 里做、limit 对过滤后的结果生效；
 * - 归档：进行中拒绝（active）、不动 updated_at、重复归档保留首次时间；移动分组：分组不存在 → group_not_found、
 *   'default' 回默认、分组被删 / 悬空引用按默认显示；
 * - 分组 CRUD：trim、重名忽略大小写、sortOrder 递增、改名只改大小写允许、删除回落并返回 movedSessions（含已归档）；
 * - session.start 带 groupId 落表、带不存在的 groupId 回落默认；fork 副本继承分组；
 * - 删除级联：逐表断言被删会话（含 fork 副本、子任务）0 行，别的会话与跨会话资产都在，录音目录被删；
 *   内存缓存（brain 任务台账、wire 媒体桶）删后不复活；拒绝 active / running_tasks。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { AdminValidationError, DEFAULT_SESSION_GROUP_ID, type InteractionServerMessage } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as forkPlugin from '../src/plugins/fork';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as wireLedgerPlugin from '../src/plugins/wire-ledger';
import * as recordingPlugin from '../src/plugins/recording';
import * as canvasPlugin from '../src/plugins/canvas';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import * as archivePlugin from '../src/plugins/foreground-archive';
import { createInteractionBridgeGateway } from '../src/plugins/interaction-bridge';
import type { InteractionBridgeGateway } from '@cpmo/protocol';

const contexts: Context[] = [];
const tmpDirs: string[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const tick = () => new Promise((resolve) => setImmediate(resolve));
const stubLlm = { chat: async () => ({ content: '好', toolCalls: [] }) };

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** 等 provide 的服务就位（provide 不广播：装载顺序交给 Cordis，这里轮询到齐）。 */
async function waitServices(ctx: Context, names: string[]): Promise<void> {
  for (let i = 0; i < 200 && names.some((name) => ctx.get(name as never) === undefined); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const missing = names.filter((name) => ctx.get(name as never) === undefined);
  if (missing.length > 0) throw new Error(`services not ready: ${missing.join(', ')}`);
}

interface Booted {
  ctx: Context;
  gateway: InteractionBridgeGateway;
  db: import('better-sqlite3').Database;
}

/** 交互桥 + 删除要协作的插件（录音 / wire 台账 / brain / 画布），不连语音模型。 */
async function boot(options: { dbFile?: string; recordingsRoot?: string; archiveRoot?: string } = {}): Promise<Booted> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: options.dbFile ?? MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(wireLedgerPlugin);
  ctx.plugin(recordingPlugin, { recordingsRoot: options.recordingsRoot ?? tmpDir('cpm-rec-') });
  ctx.plugin(brainPlugin, { llm: stubLlm });
  ctx.plugin(canvasPlugin);
  ctx.plugin(taskSessionPlugin);
  if (options.archiveRoot !== undefined) ctx.plugin(archivePlugin, { root: options.archiveRoot });
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await ctx.start();
  contexts.push(ctx);
  await waitServices(ctx, ['sqlite', 'brain', 'taskSession', 'interactionBridge', 'wireLedger', 'recording', 'canvas',
    ...(options.archiveRoot !== undefined ? ['foregroundArchive'] : [])]);
  return { ctx, gateway: createInteractionBridgeGateway(ctx.interactionBridge), db: ctx.sqlite.db };
}

function insertSession(
  db: Booted['db'],
  id: string,
  createdAt: number,
  extra: { status?: string; parentId?: string | null; updatedAt?: number } = {},
): void {
  db.prepare(`INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`).run(
    id,
    extra.parentId ? '1' : '0',
    extra.parentId ?? null,
    extra.status ?? 'closed',
    createdAt,
    extra.updatedAt ?? createdAt + 500,
  );
}

function createGroup(gateway: InteractionBridgeGateway, name: string): string {
  const result = gateway.createSessionGroup(name);
  if (!result.ok) throw new Error(`create group failed: ${result.reason}`);
  return result.group.id;
}

describe('会话列表：分组 / 归档字段与过滤', () => {
  it('透出 groupId / archived / archivedAt；archived 过滤在 SQL 里做，limit 对过滤后的结果生效', async () => {
    const { gateway, db } = await boot();
    for (let i = 1; i <= 5; i++) insertSession(db, `sess_${i}`, i * 1_000);
    const work = createGroup(gateway, '工作');
    expect(gateway.setSessionGroup('sess_5', work)).toBe('ok');
    expect(gateway.setArchived('sess_4', true)).toBe('ok');
    expect(gateway.setArchived('sess_3', true)).toBe('ok');

    const all = gateway.listSessions();
    expect(all.map((item) => item.sessionId)).toEqual(['sess_5', 'sess_4', 'sess_3', 'sess_2', 'sess_1']);
    const five = all[0]!;
    expect(five.groupId).toBe(work);
    expect(five.archived).toBe(false);
    expect(five).not.toHaveProperty('archivedAt');
    const four = all[1]!;
    expect(four.groupId).toBe(DEFAULT_SESSION_GROUP_ID);
    expect(four.archived).toBe(true);
    expect(typeof four.archivedAt).toBe('number');

    // limit 对过滤后的结果生效：只要未归档的前 2 条 = sess_5、sess_2（不是先取 2 条再滤）
    expect(gateway.listSessions(2, 'exclude').map((item) => item.sessionId)).toEqual(['sess_5', 'sess_2']);
    expect(gateway.listSessions(undefined, 'only').map((item) => item.sessionId)).toEqual(['sess_4', 'sess_3']);
    expect(gateway.listSessions(1, 'only').map((item) => item.sessionId)).toEqual(['sess_4']);
    expect(gateway.listSessions(3, 'all').map((item) => item.sessionId)).toEqual(['sess_5', 'sess_4', 'sess_3']);
    // 缺省 = all（老调用方口径）
    expect(gateway.listSessions(3)).toHaveLength(3);
    // 详情里的会话卡同口径
    expect(gateway.sessionDetail('sess_5')?.session.groupId).toBe(work);
    // 没有回合根 span 时不带 traceId
    expect(five).not.toHaveProperty('traceId');
  });

  it('traceId 取该会话最近一个回合根 span；没有回合 / 只有子 span 时不带', async () => {
    const { gateway, db } = await boot();
    insertSession(db, 'sess_traced', 2_000);
    insertSession(db, 'sess_child_only', 1_000);
    const insert = db.prepare(
      `INSERT INTO trace_spans (trace_id, session_id, name, start_ms, dur_ms, created_at) VALUES (?, ?, ?, ?, 0, ?)`,
    );
    insert.run('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'sess_traced', 'turn', 100, 100);
    insert.run('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'sess_traced', 'turn', 300, 300);
    insert.run('cccccccccccccccccccccccccccccccc', 'sess_traced', 'tool', 400, 400);
    insert.run('dddddddddddddddddddddddddddddddd', 'sess_child_only', 'tool', 200, 200);

    const traced = gateway.listSessions().find((item) => item.sessionId === 'sess_traced');
    const childOnly = gateway.listSessions().find((item) => item.sessionId === 'sess_child_only');
    expect(traced?.traceId).toBe('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
    expect(childOnly).not.toHaveProperty('traceId');
    expect(gateway.sessionDetail('sess_traced')?.session.traceId).toBe('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  });

  it('归档：进行中拒绝 active、不存在 not_found；不动 updated_at，重复归档保留首次时间，取消归档清空', async () => {
    const { gateway, db } = await boot();
    insertSession(db, 'sess_done', 1_000, { updatedAt: 1_800 });
    insertSession(db, 'sess_live', 2_000, { status: 'active' });
    expect(gateway.setArchived('sess_missing', true)).toBe('not_found');
    expect(gateway.setArchived('sess_live', true)).toBe('active');
    expect(gateway.listSessions(undefined, 'only')).toHaveLength(0);

    expect(gateway.setArchived('sess_done', true)).toBe('ok');
    const first = (db.prepare('SELECT archived_at, updated_at FROM sessions WHERE id = ?').get('sess_done') as {
      archived_at: number;
      updated_at: number;
    });
    expect(first.updated_at).toBe(1_800);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(gateway.setArchived('sess_done', true)).toBe('ok');
    const again = db.prepare('SELECT archived_at FROM sessions WHERE id = ?').get('sess_done') as { archived_at: number };
    expect(again.archived_at).toBe(first.archived_at);
    expect(gateway.listSessions().find((item) => item.sessionId === 'sess_done')?.endedAt).toBe(1_800);

    expect(gateway.setArchived('sess_done', false)).toBe('ok');
    const cleared = db.prepare('SELECT archived_at, updated_at FROM sessions WHERE id = ?').get('sess_done') as {
      archived_at: number | null;
      updated_at: number;
    };
    expect(cleared).toEqual({ archived_at: null, updated_at: 1_800 });
    // 进行中的会话取消归档不受限（本来就不会是已归档）
    expect(gateway.setArchived('sess_live', false)).toBe('ok');
  });

  it('移动分组：会话 / 分组不存在、default 回默认、悬空引用按默认显示', async () => {
    const { gateway, db } = await boot();
    insertSession(db, 'sess_a', 1_000);
    const work = createGroup(gateway, '工作');
    expect(gateway.setSessionGroup('sess_missing', work)).toBe('not_found');
    expect(gateway.setSessionGroup('sess_a', 'grp_nope')).toBe('group_not_found');
    expect(gateway.setSessionGroup('sess_a', work)).toBe('ok');
    expect(gateway.listSessions()[0]?.groupId).toBe(work);
    expect(gateway.setSessionGroup('sess_a', DEFAULT_SESSION_GROUP_ID)).toBe('ok');
    expect((db.prepare('SELECT group_id FROM sessions WHERE id = ?').get('sess_a') as { group_id: string | null }).group_id).toBeNull();
    expect(gateway.listSessions()[0]?.groupId).toBe(DEFAULT_SESSION_GROUP_ID);
    // 悬空引用（分组被别的途径删掉）：按默认分组显示
    db.prepare(`UPDATE sessions SET group_id = 'grp_gone' WHERE id = 'sess_a'`).run();
    expect(gateway.listSessions()[0]?.groupId).toBe(DEFAULT_SESSION_GROUP_ID);
  });
});

describe('分组 CRUD', () => {
  it('新建 trim + sortOrder 递增、重名忽略大小写、改名、删除回落（含已归档）、列表顺序', async () => {
    const { gateway, db } = await boot();
    const a = gateway.createSessionGroup('  Work  ');
    expect(a.ok && a.group.name).toBe('Work');
    const b = gateway.createSessionGroup('生活');
    if (!a.ok || !b.ok) throw new Error('create failed');
    expect(a.group.id).toMatch(/^grp_[0-9a-f]{8}$/);
    expect(b.group.sortOrder).toBe(a.group.sortOrder + 1);
    expect(gateway.createSessionGroup('work')).toEqual({ ok: false, reason: 'duplicate' });
    expect(() => gateway.createSessionGroup('   ')).toThrow(AdminValidationError);
    expect(() => gateway.createSessionGroup('字'.repeat(41))).toThrow(AdminValidationError);
    expect(gateway.createSessionGroup('字'.repeat(40)).ok).toBe(true);
    expect(gateway.listSessionGroups().map((group) => group.name)).toEqual(['Work', '生活', '字'.repeat(40)]);

    expect(gateway.renameSessionGroup('grp_nope', 'x')).toEqual({ ok: false, reason: 'not_found' });
    expect(gateway.renameSessionGroup(b.group.id, 'WORK')).toEqual({ ok: false, reason: 'duplicate' });
    const recased = gateway.renameSessionGroup(a.group.id, 'WORK');
    expect(recased.ok && recased.group.name).toBe('WORK');
    const renamed = gateway.renameSessionGroup(b.group.id, '家里');
    expect(renamed.ok && renamed.group).toMatchObject({ id: b.group.id, name: '家里', sortOrder: b.group.sortOrder });

    insertSession(db, 'sess_1', 1_000);
    insertSession(db, 'sess_2', 2_000);
    insertSession(db, 'sess_3', 3_000);
    gateway.setSessionGroup('sess_1', a.group.id);
    gateway.setSessionGroup('sess_2', a.group.id);
    gateway.setArchived('sess_2', true);
    gateway.setSessionGroup('sess_3', b.group.id);
    expect(gateway.deleteSessionGroup('grp_nope')).toBeUndefined();
    expect(gateway.deleteSessionGroup(DEFAULT_SESSION_GROUP_ID)).toBeUndefined();
    expect(gateway.deleteSessionGroup(a.group.id)).toEqual({ movedSessions: 2 });
    const groups = Object.fromEntries(gateway.listSessions().map((item) => [item.sessionId, item.groupId]));
    expect(groups).toEqual({ sess_1: DEFAULT_SESSION_GROUP_ID, sess_2: DEFAULT_SESSION_GROUP_ID, sess_3: b.group.id });
    expect(gateway.listSessionGroups().map((group) => group.id)).not.toContain(a.group.id);
    // 删掉的名字可以再用
    expect(gateway.createSessionGroup('work').ok).toBe(true);
  });

  it('fork 副本继承父会话的分组', async () => {
    const { ctx, gateway } = await boot();
    const work = createGroup(gateway, '工作');
    const parent = ctx.taskSession.create();
    expect(gateway.setSessionGroup(parent.id, work)).toBe('ok');
    const child = ctx.taskSession.fork(parent.id);
    expect(child).toBeDefined();
    expect(gateway.listSessions().find((item) => item.sessionId === child!.id)?.groupId).toBe(work);
    ctx.taskSession.setStatus(child!.id, 'closed');
    ctx.taskSession.setStatus(parent.id, 'closed');
  });
});

describe('session.start 带 groupId', () => {
  /** 带语音模型链路的最小装配（连接函数注入，不真连）。 */
  async function bootLive(): Promise<Booted> {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    await ctx.start();
    ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
    ctx.plugin(forkPlugin);
    ctx.plugin(taskSessionPlugin);
    ctx.plugin(o5AdapterPlugin);
    ctx.plugin(brainPlugin, { llm: stubLlm });
    ctx.plugin(bridgePlugin, { connect: async () => {} });
    contexts.push(ctx);
    await waitServices(ctx, ['o5', 'brain', 'forkHub', 'taskSession', 'interactionBridge']);
    return { ctx, gateway: createInteractionBridgeGateway(ctx.interactionBridge), db: ctx.sqlite.db };
  }

  async function startSession(booted: Booted, groupId?: string) {
    const messages: InteractionServerMessage[] = [];
    const duplex = booted.ctx.interactionBridge.createDuplex();
    duplex.onMessage((message) => messages.push(message));
    duplex.start();
    duplex.handleClientMessage({
      type: 'session.start',
      options: { muteOnConnect: false, ...(groupId !== undefined ? { groupId } : {}) },
    });
    await tick();
    await tick();
    const row = booted.db.prepare('SELECT id, group_id FROM sessions ORDER BY rowid DESC LIMIT 1').get() as
      | { id: string; group_id: string | null }
      | undefined;
    if (row === undefined) throw new Error(`session not created: ${JSON.stringify(messages.slice(-2))}`);
    return { duplex, sessionId: row.id, groupIdColumn: row.group_id };
  }

  it('分组存在 → 落 group_id；进行中不能归档 / 删除；带不存在的分组 → 回落默认分组', async () => {
    const booted = await bootLive();
    const { gateway } = booted;
    const work = createGroup(gateway, '工作');

    const first = await startSession(booted, work);
    expect(first.groupIdColumn).toBe(work);
    expect(gateway.listSessions()[0]).toMatchObject({ sessionId: first.sessionId, groupId: work, archived: false });
    expect(gateway.setArchived(first.sessionId, true)).toBe('active');
    expect(gateway.deleteSession(first.sessionId)).toBe('active');
    first.duplex.stop();
    await tick();
    expect(gateway.setArchived(first.sessionId, true)).toBe('ok');

    const second = await startSession(booted, 'grp_missing');
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(second.groupIdColumn).toBeNull();
    expect(gateway.listSessions().find((item) => item.sessionId === second.sessionId)?.groupId).toBe(DEFAULT_SESSION_GROUP_ID);
    second.duplex.stop();
    await tick();

    const third = await startSession(booted, DEFAULT_SESSION_GROUP_ID);
    expect(third.groupIdColumn).toBeNull();
    third.duplex.stop();
    await tick();
  });
});

// ─────────────────────────────────────────────────────────────
// 删除
// ─────────────────────────────────────────────────────────────

/** 一个会话在每张「随会话删」的表里各落一行（ids 后缀区分会话）。 */
function seedSessionRows(db: Booted['db'], sessionId: string, taskId: string | null, audioPath: string): void {
  db.prepare(
    `INSERT INTO units (session_id, input_id, unit_index, direction, payload, lane, interrupted, created_at)
     VALUES (?, 'unit_1', 1, 'up', '{}', 'listen', 0, 1)`,
  ).run(sessionId);
  db.prepare(
    `INSERT INTO utterances (id, session_id, role, started_at, duration_ms, audio_path, text, text_source, created_at)
     VALUES (?, ?, 'user', 1, 100, ?, '你好', 'asr', 1)`,
  ).run(`utt_${sessionId}`, sessionId, audioPath);
  db.prepare(`INSERT INTO session_transcript (session_id, seq, ts, role, source, text) VALUES (?, 1, 1, 'user', 'asr', '你好')`).run(sessionId);
  db.prepare(`INSERT INTO tool_call_log (session_id, tool_call_id, name, args_raw, status, created_at) VALUES (?, 'tc_1', 'delegate_task', '{}', 'done', 1)`).run(
    sessionId,
  );
  db.prepare(
    `INSERT INTO bus_messages (id, topic, priority, summary, body_ref, source, session_id, hop, max_hop, created_at)
     VALUES (?, 'brain.task.done', 1, 'done', NULL, 'brain', ?, 0, 3, 1)`,
  ).run(`bus_${sessionId}`, sessionId);
  db.prepare(`INSERT INTO metrics_events (ts, kind, session_id, ref_id, value) VALUES (1, 'first_response_ms', ?, NULL, 120)`).run(sessionId);
  db.prepare(`INSERT INTO trace_spans (trace_id, session_id, name, start_ms, created_at) VALUES (?, ?, 'turn', 1, 1)`).run(
    `trace_${sessionId}`,
    sessionId,
  );
  db.prepare(
    `INSERT INTO session_rotations (id, session_id, from_generation, to_generation, trigger, strategy, outcome, ratio_at_trigger,
       tokens_est_at_trigger, context_tokens, cut_ts, cut_unit_index, created_at)
     VALUES (?, ?, 1, 2, 'manual', 'memory', 'ok', 0.9, 100, 1000, 1, 1, 1)`,
  ).run(`rot_${sessionId}`, sessionId);
  db.prepare(
    `INSERT INTO canvas_instances (canvas_id, session_id, task_id, title, template_json, created_at, updated_at)
     VALUES (?, ?, ?, '画布', '{}', 1, 1)`,
  ).run(`cv_${sessionId}`, sessionId, taskId);
  db.prepare(
    `INSERT INTO content_blocks (block_id, kind, title, language, body, session_id, task_id, created_at)
     VALUES (?, 'text', '块', 'plain', 'x', ?, ?, 1)`,
  ).run(`blk_${sessionId}`, sessionId, taskId);
  db.prepare(
    `INSERT INTO wire_events (session_id, generation, ordinal, direction, event_type, event_json, created_at)
     VALUES (?, 1, 1, 'up', 'session.media_mode', '{}', 1)`,
  ).run(sessionId);
  db.prepare(`INSERT INTO wire_conversations (wire_session_id, conversation_id, first_event_id, created_at) VALUES (?, ?, 1, 1)`).run(
    sessionId,
    sessionId,
  );
  if (taskId !== null) {
    db.prepare(
      `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, created_at, updated_at) VALUES (?, ?, '查天气', 'default', 'done', 1, 1, 2)`,
    ).run(taskId, sessionId);
    db.prepare(`INSERT INTO brain_task_events (task_id, seq, session_id, ts, role, kind, content) VALUES (?, 1, ?, 1, 'assistant', 'progress', 'x')`).run(
      taskId,
      sessionId,
    );
    db.prepare(`INSERT INTO executor_runs (id, task_id, driver, cmd, cwd, created_at) VALUES (?, ?, 'local', 'ls', '/', 1)`).run(`run_${taskId}`, taskId);
  }
}

function writeWav(root: string, relative: string): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from('RIFF0000WAVE'));
}

/** 随会话删的表（断言用；executor_runs / brain_tasks 按任务 id 断言）。 */
const SESSION_TABLES = [
  'units',
  'utterances',
  'session_transcript',
  'tool_call_log',
  'bus_messages',
  'metrics_events',
  'trace_spans',
  'session_rotations',
  'canvas_instances',
  'content_blocks',
  'brain_task_events',
  'wire_events',
] as const;

function countWhere(db: Booted['db'], sql: string, ...params: unknown[]): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get(...params) as { n: number }).n;
}

describe('删除会话：级联', () => {
  it('前台记忆各表随 sessions 行经外键级联删掉、前台原始存档目录也删（存档开关关着也删以前存下的）；别的会话不动', async () => {
    const archiveRoot = tmpDir('cpm-l0-');
    const { ctx, gateway, db } = await boot({ archiveRoot });
    for (const [id, at] of [['sess_del', 1_000], ['sess_keep', 2_000]] as const) {
      insertSession(db, id, at);
      db.prepare('INSERT INTO foreground_memory (session_id, namespace, updated_at) VALUES (?, ?, ?)').run(id, 'default', 1);
      db.prepare(`INSERT INTO foreground_memory_events (session_id, event_id, position, kind, status, event_json, updated_at)
        VALUES (?, 'e1', 0, 'fact', 'open', '{}', 1)`).run(id);
      db.prepare(`INSERT INTO foreground_memory_summaries (session_id, version, summary, event_ids_json, from_id, from_offset, through_id, through_offset, created_at)
        VALUES (?, 1, 's', '[]', 0, 0, 0, 0, 1)`).run(id);
      const search = db.prepare(`INSERT INTO foreground_memory_event_search (session_id, event_id, title) VALUES (?, 'e1', ?)`).run(id, `标题 ${id}`).lastInsertRowid;
      db.prepare('INSERT INTO foreground_memory_event_fts (rowid, title) VALUES (?, ?)').run(search, `标题 ${id}`);
    }
    expect(ctx.configCenter.get('foreground-archive', 'enabled', false)).toBe(true); // 默认开
    ctx.configCenter.set('foreground-archive', 'enabled', false);
    ctx.foregroundArchive.record('sess_del', 'model', 'in', { type: 'text.input', text: '关着不记' });
    await ctx.foregroundArchive.flush();
    expect(fs.existsSync(path.join(archiveRoot, 'sess_del'))).toBe(false);
    ctx.configCenter.set('foreground-archive', 'enabled', true);
    for (const id of ['sess_del', 'sess_keep']) {
      ctx.foregroundArchive.record(id, 'model', 'in', { type: 'audio.chunk', pcm16: Buffer.alloc(64).toString('base64') });
    }
    await ctx.foregroundArchive.flush();
    ctx.configCenter.set('foreground-archive', 'enabled', false);
    expect(fs.existsSync(path.join(archiveRoot, 'sess_del', 'events.jsonl'))).toBe(true);

    expect(gateway.deleteSession('sess_del')).toBe('ok');
    const count = (table: string, id: string): number =>
      (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session_id = ?`).get(id) as { n: number }).n;
    for (const table of ['foreground_memory', 'foreground_memory_events', 'foreground_memory_summaries', 'foreground_memory_event_search']) {
      expect(count(table, 'sess_del'), table).toBe(0);
      expect(count(table, 'sess_keep'), table).toBe(1);
    }
    expect((db.prepare('SELECT COUNT(*) AS n FROM foreground_memory_event_fts').get() as { n: number }).n).toBe(1);
    for (let i = 0; i < 200 && fs.existsSync(path.join(archiveRoot, 'sess_del')); i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(fs.existsSync(path.join(archiveRoot, 'sess_del'))).toBe(false);
    expect(fs.existsSync(path.join(archiveRoot, 'sess_keep', 'events.jsonl'))).toBe(true);
  });

  it('会话 + fork 副本 + 子任务的全部记录单事务删掉；别的会话与跨会话资产都在；录音目录删掉；内存缓存不复活', async () => {
    const dir = tmpDir('cpm-session-delete-');
    const dbFile = path.join(dir, 'h.db');
    const recordingsRoot = path.join(dir, 'recordings');
    const first = await boot({ dbFile, recordingsRoot });
    const db0 = first.db;
    const work = createGroup(first.gateway, '工作');
    insertSession(db0, 'sess_a', 1_000);
    insertSession(db0, 'sess_a-1', 1_500, { parentId: 'sess_a' });
    insertSession(db0, 'sess_b', 2_000);
    first.gateway.setSessionGroup('sess_a', work);
    first.gateway.setSessionGroup('sess_b', work);
    seedSessionRows(db0, 'sess_a', 'task_a', 'sess_a/utt_a.wav');
    seedSessionRows(db0, 'sess_a-1', null, 'sess_a-1/utt_a1.wav');
    seedSessionRows(db0, 'sess_b', 'task_b', 'sess_b/utt_b.wav');
    // 子任务：session_id 为空、只靠 parent_task_id 挂在 task_a 下（递归收集）
    db0.prepare(
      `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, parent_task_id, created_at, updated_at)
       VALUES ('task_a_child', NULL, '子任务', 'subtask', 'done', 1, 'task_a', 1, 2)`,
    ).run();
    db0.prepare(`INSERT INTO brain_task_events (task_id, seq, session_id, ts, role, kind, content) VALUES ('task_a_child', 1, NULL, 1, 'assistant', 'progress', 'x')`).run();
    db0.prepare(`INSERT INTO executor_runs (id, task_id, driver, cmd, cwd, created_at) VALUES ('run_child', 'task_a_child', 'local', 'ls', '/', 1)`).run();
    db0.prepare(
      `INSERT INTO content_blocks (block_id, kind, title, language, body, session_id, task_id, created_at) VALUES ('blk_child', 'text', '块', 'plain', 'x', NULL, 'task_a_child', 1)`,
    ).run();
    // 只靠任务 id 关联的总线消息 / 指标
    db0.prepare(
      `INSERT INTO bus_messages (id, topic, priority, summary, body_ref, source, session_id, hop, max_hop, created_at)
       VALUES ('bus_task_a', 'brain.task.message', 1, 'msg', 'task_a', 'brain', NULL, 0, 3, 1)`,
    ).run();
    db0.prepare(`INSERT INTO metrics_events (ts, kind, session_id, ref_id, value) VALUES (1, 'delegation_ms', NULL, 'task_a', 5)`).run();
    // 浏览器侧台账归并到 sess_a / sess_b 名下
    db0.prepare(
      `INSERT INTO wire_events (session_id, generation, ordinal, direction, event_type, event_json, created_at)
       VALUES ('interaction-1-1', 1, 1, 'down', 'unit.tick', '{}', 2), ('interaction-2-1', 1, 1, 'down', 'unit.tick', '{}', 2)`,
    ).run();
    db0.prepare(
      `INSERT INTO wire_conversations (wire_session_id, conversation_id, first_event_id, created_at)
       VALUES ('interaction-1-1', 'sess_a', 2, 2), ('interaction-2-1', 'sess_b', 3, 2)`,
    ).run();
    // 跨会话资产
    db0.prepare(`INSERT INTO memory_l2 (id, namespace, task_id, kind, title, body, created_at) VALUES ('mem_a', 'default', 'task_a', 'fact', '天气', '晴', 1)`).run();
    db0.prepare(`INSERT INTO memory_l1 (namespace, kind, key, value, updated_at) VALUES ('default', 'pref', 'city', '北京', 1)`).run();
    db0.prepare(`INSERT INTO canvas_templates (id, name, source_json, created_at, updated_at) VALUES ('tpl_mine', '收藏', '{}', 1, 1)`).run();
    db0.prepare(`INSERT INTO rules (id, source, trigger_json, action_json) VALUES ('rule_mine', 'user', '{}', '{}')`).run();
    db0.prepare(`INSERT INTO todos (id, title, created_at, updated_at) VALUES ('todo_mine', '买菜', 1, 1)`).run();
    db0.prepare(`INSERT INTO cron_jobs (id, prompt, created_at) VALUES ('cron_mine', '提醒', 1)`).run();
    for (const relative of ['sess_a/utt_a.wav', 'sess_a-1/utt_a1.wav', 'sess_b/utt_b.wav']) writeWav(recordingsRoot, relative);
    const templatesBefore = countWhere(db0, 'canvas_templates');
    await first.ctx.stop();
    contexts.splice(contexts.indexOf(first.ctx), 1);

    // 重启：brain 把任务回灌进内存台账（删后要从内存里也消失）
    const { ctx, gateway, db } = await boot({ dbFile, recordingsRoot });
    expect(ctx.brain.observe('task_a')).toBeDefined();
    expect(ctx.brain.observe('task_a_child')).toBeDefined();
    // 未冲刷的媒体桶（删后不能被冲刷回 wire_events）
    ctx.wireLedger.record({ sessionId: 'sess_a', direction: 'up', payload: { type: 'audio.chunk', audio: 'AAAA' } });
    ctx.wireLedger.record({ sessionId: 'sess_b', direction: 'up', payload: { type: 'audio.chunk', audio: 'AAAA' } });

    expect(gateway.deleteSession('sess_a')).toBe('ok');

    const deleted = ['sess_a', 'sess_a-1'];
    for (const table of SESSION_TABLES) {
      expect(countWhere(db, `${table} WHERE session_id IN ('sess_a', 'sess_a-1')`), table).toBe(0);
      expect(countWhere(db, `${table} WHERE session_id = 'sess_b'`), `${table} (sess_b)`).toBeGreaterThan(0);
    }
    expect(countWhere(db, `sessions WHERE id IN ('sess_a', 'sess_a-1')`)).toBe(0);
    expect(countWhere(db, `sessions WHERE id = 'sess_b'`)).toBe(1);
    expect(countWhere(db, `brain_tasks WHERE id IN ('task_a', 'task_a_child')`)).toBe(0);
    expect(countWhere(db, `brain_tasks WHERE id = 'task_b'`)).toBe(1);
    expect(countWhere(db, `brain_task_events WHERE task_id IN ('task_a', 'task_a_child')`)).toBe(0);
    expect(countWhere(db, `executor_runs WHERE task_id IN ('task_a', 'task_a_child')`)).toBe(0);
    expect(countWhere(db, `executor_runs WHERE task_id = 'task_b'`)).toBe(1);
    expect(countWhere(db, `content_blocks WHERE task_id = 'task_a_child'`)).toBe(0);
    expect(countWhere(db, `bus_messages WHERE body_ref = 'task_a'`)).toBe(0);
    expect(countWhere(db, `metrics_events WHERE ref_id = 'task_a'`)).toBe(0);
    expect(countWhere(db, `wire_events WHERE session_id = 'interaction-1-1'`)).toBe(0);
    expect(countWhere(db, `wire_conversations WHERE conversation_id = 'sess_a' OR wire_session_id = 'interaction-1-1'`)).toBe(0);
    expect(countWhere(db, `wire_events WHERE session_id = 'interaction-2-1'`)).toBe(1);
    expect(countWhere(db, `wire_conversations WHERE conversation_id = 'sess_b'`)).toBe(2);
    // 跨会话资产与分组保留
    expect(countWhere(db, `memory_l2 WHERE id = 'mem_a'`)).toBe(1);
    expect(countWhere(db, `memory_l1 WHERE key = 'city'`)).toBe(1);
    expect(countWhere(db, 'canvas_templates')).toBe(templatesBefore);
    expect(countWhere(db, `rules WHERE id = 'rule_mine'`)).toBe(1);
    expect(countWhere(db, `todos WHERE id = 'todo_mine'`)).toBe(1);
    expect(countWhere(db, `cron_jobs WHERE id = 'cron_mine'`)).toBe(1);
    expect(gateway.listSessionGroups().map((group) => group.id)).toEqual([work]);
    expect(gateway.listSessions().map((item) => item.sessionId)).toEqual(['sess_b']);
    // 录音目录
    for (const id of deleted) expect(fs.existsSync(path.join(recordingsRoot, id)), id).toBe(false);
    expect(fs.existsSync(path.join(recordingsRoot, 'sess_b', 'utt_b.wav'))).toBe(true);
    // 内存缓存：brain 台账里没有了；媒体桶冲刷不会写回已删会话（sess_b 的照常落账）
    expect(ctx.brain.observe('task_a')).toBeUndefined();
    expect(ctx.brain.observe('task_a_child')).toBeUndefined();
    expect(ctx.brain.observe('task_b')).toBeDefined();
    ctx.wireLedger.flushMedia();
    expect(countWhere(db, `wire_events WHERE session_id = 'sess_a'`)).toBe(0);
    expect(countWhere(db, `wire_events WHERE session_id = 'sess_b' AND event_type = 'media.summary'`)).toBe(1);
    // 再删一次 = 不存在
    expect(gateway.deleteSession('sess_a')).toBe('not_found');
    expect(gateway.sessionDetail('sess_a')).toBeUndefined();
  });

  it('拒绝：会话 / fork 副本进行中 → active；名下有未结束的后台任务 / 子任务 / 子智能体运行 → running_tasks；不存在 → not_found', async () => {
    const { gateway, db } = await boot();
    insertSession(db, 'sess_live', 1_000, { status: 'active' });
    insertSession(db, 'sess_parent', 2_000);
    insertSession(db, 'sess_parent-1', 2_100, { parentId: 'sess_parent', status: 'active' });
    const taskCases: Array<[string, string]> = [
      ['sess_running', 'running'],
      ['sess_paused', 'paused'],
      ['sess_waiting', 'waiting_tool'],
      ['sess_cancelling', 'cancelling'],
      ['sess_pending', 'pending'],
    ];
    const insertTask = db.prepare(
      `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, parent_task_id, created_at, updated_at) VALUES (?, ?, 'x', 'default', ?, 0, ?, 1, 1)`,
    );
    for (const [index, [sessionId, status]] of taskCases.entries()) {
      insertSession(db, sessionId, 3_000 + index);
      insertTask.run(`task_${sessionId}`, sessionId, status, null);
    }
    // 子任务没结束（父任务已完成；子任务 session_id 为空）
    insertSession(db, 'sess_sub', 4_000);
    insertTask.run('task_sub_parent', 'sess_sub', 'done', null);
    insertTask.run('task_sub_child', null, 'running', 'task_sub_parent');
    // 子智能体运行没结束（agent-runner 补的列；这里手工补）
    const columns = new Set((db.prepare('PRAGMA table_info(executor_runs)').all() as Array<{ name: string }>).map((item) => item.name));
    if (!columns.has('agent_status')) db.exec('ALTER TABLE executor_runs ADD COLUMN agent_status TEXT');
    if (!columns.has('session_id')) db.exec('ALTER TABLE executor_runs ADD COLUMN session_id TEXT');
    insertSession(db, 'sess_agent', 5_000);
    insertTask.run('task_agent', 'sess_agent', 'done', null);
    db.prepare(`INSERT INTO executor_runs (id, task_id, driver, cmd, cwd, created_at, agent_status, session_id) VALUES ('ar_1', 'task_agent', 'agent-runner', 'run_agent', '/', 1, 'queued', 'sess_agent')`).run();

    expect(gateway.deleteSession('sess_missing')).toBe('not_found');
    expect(gateway.deleteSession('sess_live')).toBe('active');
    expect(gateway.deleteSession('sess_parent')).toBe('active');
    for (const [sessionId] of taskCases) expect(gateway.deleteSession(sessionId), sessionId).toBe('running_tasks');
    expect(gateway.deleteSession('sess_sub')).toBe('running_tasks');
    expect(gateway.deleteSession('sess_agent')).toBe('running_tasks');
    // 拒绝时一行不删
    expect(countWhere(db, 'sessions')).toBe(3 + taskCases.length + 2);
    expect(countWhere(db, 'brain_tasks')).toBe(taskCases.length + 3);

    // 任务都结束了就能删（终态：done / failed / cancelled / destroyed）
    db.prepare(`UPDATE brain_tasks SET status = 'cancelled' WHERE id = 'task_sub_child'`).run();
    expect(gateway.deleteSession('sess_sub')).toBe('ok');
    expect(countWhere(db, `brain_tasks WHERE id IN ('task_sub_parent', 'task_sub_child')`)).toBe(0);
    db.prepare(`UPDATE executor_runs SET agent_status = 'done' WHERE id = 'ar_1'`).run();
    expect(gateway.deleteSession('sess_agent')).toBe('ok');
    expect(countWhere(db, `executor_runs WHERE id = 'ar_1'`)).toBe(0);
  });
});
