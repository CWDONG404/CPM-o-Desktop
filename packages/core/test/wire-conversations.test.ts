/**
 * wire 台账按「对话」保留（v25 wire_conversations）：
 * - 一段对话 = 浏览器侧 interaction-* + 模型侧 sess_*（session.state 帧带 sessionId 时归并），合计一个名额；
 * - 建立中（模型侧首帧早于浏览器侧收到 sessionId）不重复计数、不多挤掉旧对话；
 * - 「保留」豁免两种 id 都认，且不占名额；只有浏览器侧的被拒会话自成一段；
 * - findSessionByCoreId 走归属表；
 * - v25 迁移：存量台账回填归属、未改过的保留默认种子 50 → 200（改过的不动）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB, WIRE_LEDGER_DEFAULT_MAX_SESSIONS } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as wireLedgerPlugin from '../src/plugins/wire-ledger';

const contexts: Context[] = [];
const tmpDirs: string[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function boot(dbPath: string = MEMORY_DB): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: dbPath });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(wireLedgerPlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

/** 一段对话的落账顺序（与真机一致）：浏览器 session.start → 模型侧首帧 → 浏览器收到带 sessionId 的 session.state。 */
function startConversation(ctx: Context, name: string, options: { link?: boolean } = {}): void {
  const ledger = ctx.wireLedger;
  ledger.record({ sessionId: `interaction-${name}`, direction: 'up', payload: { type: 'session.start', options: { muteOnConnect: false } } });
  if (options.link === false) {
    ledger.record({ sessionId: `interaction-${name}`, direction: 'down', payload: { type: 'session.state', active: false, muted: false, error: '通道被占用', errorKind: 'busy' } });
    return;
  }
  ledger.record({ sessionId: `sess_${name}`, direction: 'up', payload: { type: 'session.media_mode', mode: 'audio' } });
  ledger.record({ sessionId: `interaction-${name}`, direction: 'down', payload: { type: 'session.state', active: true, muted: false, sessionId: `sess_${name}` } });
  ledger.record({ sessionId: `sess_${name}`, direction: 'down', payload: { type: 'session.created' } });
}

const wireSessions = (ctx: Context): string[] => ctx.wireLedger.listSessions().map((item) => item.sessionId).sort();

describe('wire 台账按对话保留', () => {
  it('浏览器侧 + 模型侧合计一个名额；建立中不多挤旧对话；超限整段删最旧对话', async () => {
    const ctx = await boot();
    ctx.configCenter.setMany('wire-ledger', { maxSessions: 2 });
    startConversation(ctx, 'a');
    // 建立中：b 的模型侧首帧已到、浏览器侧还没归并——a 不能被挤掉
    ctx.wireLedger.record({ sessionId: 'interaction-b', direction: 'up', payload: { type: 'session.start' } });
    ctx.wireLedger.record({ sessionId: 'sess_b', direction: 'up', payload: { type: 'session.media_mode', mode: 'audio' } });
    expect(wireSessions(ctx)).toEqual(['interaction-a', 'interaction-b', 'sess_a', 'sess_b']);
    ctx.wireLedger.record({ sessionId: 'interaction-b', direction: 'down', payload: { type: 'session.state', active: true, muted: false, sessionId: 'sess_b' } });
    // 第三段对话进来：最旧的 a（两侧台账）整段删除
    startConversation(ctx, 'c');
    expect(wireSessions(ctx)).toEqual(['interaction-b', 'interaction-c', 'sess_b', 'sess_c']);
    expect(ctx.wireLedger.listEvents({ sessionId: 'interaction-a' })).toHaveLength(0);
    expect(ctx.sqlite.db.prepare("SELECT COUNT(*) AS n FROM wire_conversations WHERE conversation_id = 'sess_a'").get()).toEqual({ n: 0 });
    // 归属：浏览器侧台账归并到 core 会话 id 名下
    expect(ctx.wireLedger.findSessionByCoreId('sess_c')?.sessionId).toBe('interaction-c');
  });

  it('保留豁免认两种 id：保留 core 会话后它的浏览器侧台账也不删，且不占名额', async () => {
    const ctx = await boot();
    ctx.configCenter.setMany('wire-ledger', { maxSessions: 1 });
    const now = Date.now();
    ctx.sqlite.db
      .prepare(`INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at, pinned) VALUES ('sess_keep', '0', NULL, 'closed', ?, ?, 1)`)
      .run(now, now);
    startConversation(ctx, 'keep');
    startConversation(ctx, 'x');
    startConversation(ctx, 'y');
    expect(wireSessions(ctx)).toEqual(['interaction-keep', 'interaction-y', 'sess_keep', 'sess_y']);
  });

  it('只有浏览器侧的被拒会话自成一段（有更新的浏览器会话后照常计名额）', async () => {
    const ctx = await boot();
    ctx.configCenter.setMany('wire-ledger', { maxSessions: 1 });
    startConversation(ctx, 'rejected', { link: false });
    startConversation(ctx, 'ok');
    expect(wireSessions(ctx)).toEqual(['interaction-ok', 'sess_ok']);
  });
});

describe('v25 迁移：存量台账回填与保留默认值', () => {
  function legacyDb(maxSessionsVersion: number): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-v25-wire-'));
    tmpDirs.push(dir);
    const file = path.join(dir, 'h.db');
    // 手工建出 v23 库里与本迁移相关的几张表（wire_events / sessions / brain_tasks / configs）并标 user_version=23
    const db = new Database(file);
    db.exec(`
      CREATE TABLE wire_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, generation INTEGER NOT NULL, ordinal INTEGER NOT NULL,
        direction TEXT NOT NULL, event_type TEXT NOT NULL, event_json TEXT NOT NULL, unit_index INTEGER, committed INTEGER,
        size_bytes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, copy_id TEXT NOT NULL DEFAULT '', parent_id TEXT, status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT '',
        title_source TEXT NOT NULL DEFAULT '');
      CREATE TABLE brain_tasks (id TEXT PRIMARY KEY, session_id TEXT, request TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'default',
        status TEXT NOT NULL, rounds INTEGER NOT NULL DEFAULT 0, result TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE configs (namespace TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL, PRIMARY KEY (namespace, key));
      INSERT INTO configs VALUES ('wire-ledger', 'maxSessions', '50', ${maxSessionsVersion}, 1);
      INSERT INTO wire_events (session_id, generation, ordinal, direction, event_type, event_json, size_bytes, created_at) VALUES
        ('interaction-1-1', 1, 1, 'up', 'session.start', '{"type":"session.start"}', 0, 10),
        ('sess_old', 1, 1, 'up', 'session.media_mode', '{"type":"session.media_mode"}', 0, 11),
        ('interaction-1-1', 1, 2, 'down', 'session.state', '{"type":"session.state","active":true,"sessionId":"sess_old"}', 0, 12),
        ('interaction-2-2', 1, 1, 'up', 'session.start', '{"type":"session.start"}', 0, 20);
      PRAGMA user_version = 23;
    `);
    db.close();
    return file;
  }

  it('回填归属（浏览器侧归并到 core 会话 id）、sessions.end_reason 列补上、未改过的 50 → 200', async () => {
    const ctx = await boot(legacyDb(1));
    expect(ctx.sqlite.db.pragma('user_version', { simple: true })).toBeGreaterThanOrEqual(25);
    const rows = ctx.sqlite.db
      .prepare('SELECT wire_session_id, conversation_id, first_event_id FROM wire_conversations ORDER BY first_event_id')
      .all();
    expect(rows).toEqual([
      { wire_session_id: 'interaction-1-1', conversation_id: 'sess_old', first_event_id: 1 },
      { wire_session_id: 'sess_old', conversation_id: 'sess_old', first_event_id: 2 },
      { wire_session_id: 'interaction-2-2', conversation_id: 'interaction-2-2', first_event_id: 4 },
    ]);
    const columns = ctx.sqlite.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    expect(columns.some((column) => column.name === 'end_reason')).toBe(true);
    expect(ctx.configCenter.get('wire-ledger', 'maxSessions', 0)).toBe(WIRE_LEDGER_DEFAULT_MAX_SESSIONS);
  });

  it('设置页改过的保留值（version>1）原样保留', async () => {
    const ctx = await boot(legacyDb(2));
    expect(ctx.configCenter.get('wire-ledger', 'maxSessions', 0)).toBe(50);
  });
});
