/**
 * 守卫式迁移的跨线补跑（集成分支；全部用临时库，不碰 data/harness.db）：
 * 并行开发线各占版本号（v24 内部工具清理 / v25 持久化 / v26 后台主动性），只跑过某条线分支的开发库会带着
 * 更高的 user_version 漏掉别的线的低号段。missed 判定按库内实际状态补跑：
 * - 只跑过主动性线（26）：v24（种子行里还有旧网关条目）与 v25（brain_task_events 不在）都补上；
 * - 只跑过持久化线（25）：v24 补跑，v26 按版本号照常跑；
 * - 合入持久化线前的集成分支库（26，已跑过 v24）：只补 v25，用户后来自加的旧网关条目与新的 mcp.apiKey 不被误删；
 * - 新库一次走完到 SCHEMA_VERSION，cancel_reason 列按列存在性补上。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { SCHEMA_VERSION } from '../src/constants';
import { MIGRATIONS, SqliteService, setLegacyMcpGatewayHostsForTests } from '../src/services/sqlite';
import { migrateV25Persist } from '../src/services/sqlite-v25-persist';
import { migrateV29ForegroundMemory } from '../src/services/sqlite-v29-foreground-memory';
import { DEFAULT_BRAIN_SYSTEM_PROMPT } from '../src/plugins/brain/prompts';

const tmpDirs: string[] = [];
const contexts: Context[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 本套件自备的示例旧网关主机名：注入注册表后再跑迁移，不依赖任何发行自带的值。 */
const LEGACY_GATEWAY_HOST = 'legacy-gateway.example.com';

beforeEach(() => setLegacyMcpGatewayHostsForTests([LEGACY_GATEWAY_HOST]));
afterEach(() => setLegacyMcpGatewayHostsForTests(null));

const legacyEntry = (name: string) => ({ name, label: name, url: `https://${LEGACY_GATEWAY_HOST}/llm/mcp?mcp=${name}`, enabled: false });
const BROWSER = { name: 'browser', label: '浏览器', url: '', enabled: false, command: 'npx', args: ['-y', '@playwright/mcp@latest'] };
const OLD_PROMPT = '你是后台管家模型（后台的唯一执行者）：……serp_search……';

interface Seed {
  userVersion: number;
  /** 建库后在库上额外做的事（跑某条线的迁移段 / 塞配置行）。 */
  prepare: (db: Database.Database) => void;
}

/** 按真实 v1–v23 脚本造库，再按 seed 补状态、标版本号。 */
function makeDatabase(seed: Seed): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-guarded-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'harness.db');
  const db = new Database(file);
  sqliteVec.load(db);
  for (let version = 0; version < 23; version++) db.exec(MIGRATIONS[version]!);
  seed.prepare(db);
  db.pragma(`user_version = ${seed.userVersion}`);
  db.close();
  return file;
}

function insertConfig(db: Database.Database, namespace: string, key: string, value: unknown, version: number): void {
  db.prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, 1)').run(
    namespace,
    key,
    JSON.stringify(value),
    version,
  );
}

async function open(file: string): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: file });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

function configValue(ctx: Context, namespace: string, key: string): unknown {
  const raw = ctx.sqlite.db
    .prepare('SELECT value_json FROM configs WHERE namespace = ? AND key = ?')
    .pluck()
    .get(namespace, key) as string | undefined;
  return raw === undefined ? undefined : JSON.parse(raw);
}

function hasTable(ctx: Context, table: string): boolean {
  return ctx.sqlite.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) !== undefined;
}

function hasColumn(ctx: Context, table: string, column: string): boolean {
  return (ctx.sqlite.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((item) => item.name === column);
}

const historyCount = (ctx: Context, key: string): number =>
  ctx.sqlite.db.prepare("SELECT COUNT(*) FROM config_history WHERE namespace = 'mcp' AND key = ?").pluck().get(key) as number;

describe('守卫式迁移：跨线漏跑补跑', () => {
  it.each([29, 30])('版本 %i 缺少事件表时补迁移，旧摘要只转换一次', async (userVersion) => {
    const file = makeDatabase({ userVersion, prepare: (db) => {
      migrateV25Persist(db);
      migrateV29ForegroundMemory(db);
      db.exec("INSERT INTO sessions (id, created_at, updated_at) VALUES ('legacy-session', 1, 1)");
      db.exec("INSERT INTO foreground_memory (session_id, namespace, text, version, cursor_id, cursor_offset, updated_at) VALUES ('legacy-session', 'default', '原有记忆', 3, 9, 2, 1)");
    } });
    const ctx = await open(file);
    expect(hasTable(ctx, 'foreground_memory_events')).toBe(true);
    const record = ctx.sqlite.db.prepare('SELECT event_json FROM foreground_memory_events').get() as { event_json: string };
    expect(JSON.parse(record.event_json)).toMatchObject({ kind: 'legacy', summary: '原有记忆', sources: [], legacySource: true });
    expect(ctx.sqlite.db.prepare('SELECT text, version, cursor_id, cursor_offset FROM foreground_memory').get()).toEqual({ text: '', version: 3, cursor_id: 9, cursor_offset: 2 });
    await ctx.stop();
    contexts.splice(contexts.indexOf(ctx), 1);
    const reopened = await open(file);
    expect(reopened.sqlite.db.prepare('SELECT count(*) FROM foreground_memory_events').pluck().get()).toBe(1);
  });

  it('只跑过主动性线的库（26，从没跑过 v24 / v25）：v24 按旧网关种子行补跑、v25 补建表，版本号不回退', async () => {
    const file = makeDatabase({
      userVersion: 26,
      prepare: (db) => {
        insertConfig(db, 'mcp', 'servers', [BROWSER, legacyEntry('weatherapi'), legacyEntry('exa')], 1);
        insertConfig(db, 'mcp', 'apiKey', 'sk-old-gateway', 2);
        db.prepare("INSERT INTO config_history (namespace, key, value_json, version, changed_at) VALUES ('mcp', 'apiKey', '\"sk-old-gateway\"', 2, 1)").run();
        insertConfig(db, 'brain', 'systemPrompt', DEFAULT_BRAIN_SYSTEM_PROMPT, 1); // 主动性线的 v26 已跑过
      },
    });
    const ctx = await open(file);
    expect(ctx.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(configValue(ctx, 'mcp', 'servers')).toBeUndefined(); // 旧种子行删掉，启动后按新默认重种
    expect(configValue(ctx, 'mcp', 'apiKey')).toBeUndefined();
    expect(historyCount(ctx, 'apiKey')).toBe(0);
    for (const table of ['brain_task_events', 'session_transcript', 'wire_conversations']) expect(hasTable(ctx, table), table).toBe(true);
    expect(hasColumn(ctx, 'sessions', 'end_reason')).toBe(true);
    expect(hasColumn(ctx, 'brain_tasks', 'cancel_reason')).toBe(true);
    expect(configValue(ctx, 'brain', 'systemPrompt')).toBe(DEFAULT_BRAIN_SYSTEM_PROMPT);
  });

  it('只跑过持久化线的库（25，有 v25 表、没跑过 v24）：v24 补跑；v26 按版本号照常换默认提示词种子行', async () => {
    const file = makeDatabase({
      userVersion: 25,
      prepare: (db) => {
        migrateV25Persist(db);
        insertConfig(db, 'mcp', 'servers', [BROWSER, legacyEntry('ragit-serp')], 1);
        insertConfig(db, 'brain', 'systemPrompt', OLD_PROMPT, 1);
      },
    });
    const ctx = await open(file);
    expect(ctx.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(configValue(ctx, 'mcp', 'servers')).toBeUndefined();
    expect(configValue(ctx, 'brain', 'systemPrompt')).toBe(DEFAULT_BRAIN_SYSTEM_PROMPT);
  });

  it('合入持久化线前的集成分支库（26，已跑过 v24）：只补 v25；用户后来自加的旧网关条目（version>1）与新的 mcp.apiKey 不动', async () => {
    const custom = [BROWSER, { ...legacyEntry('my-gateway'), enabled: true, authHeader: 'Bearer mine' }];
    const file = makeDatabase({
      userVersion: 26,
      prepare: (db) => {
        insertConfig(db, 'mcp', 'servers', custom, 3);
        insertConfig(db, 'mcp', 'apiKey', 'sk-new-generic-token', 2);
      },
    });
    const ctx = await open(file);
    expect(ctx.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(configValue(ctx, 'mcp', 'servers')).toEqual(custom);
    expect(configValue(ctx, 'mcp', 'apiKey')).toBe('sk-new-generic-token');
    expect(hasTable(ctx, 'brain_task_events')).toBe(true);
  });

  it('跑过 v24 的库（种子行已是新默认）再启动不补跑：判定只认 version=1 的旧网关种子行', async () => {
    const file = makeDatabase({
      userVersion: 26,
      prepare: (db) => {
        migrateV25Persist(db);
        insertConfig(db, 'mcp', 'servers', [BROWSER], 1);
        insertConfig(db, 'mcp', 'apiKey', 'sk-new-generic-token', 2);
      },
    });
    const ctx = await open(file);
    expect(configValue(ctx, 'mcp', 'servers')).toEqual([BROWSER]);
    expect(configValue(ctx, 'mcp', 'apiKey')).toBe('sk-new-generic-token');
  });

  it('新库：一次走完到 SCHEMA_VERSION，v25 表与 cancel_reason 列都在', async () => {
    const ctx = await open(':memory:');
    expect(ctx.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBe(37);
    expect(hasTable(ctx, 'foreground_memory')).toBe(true);
    expect(hasTable(ctx, 'foreground_memory_events')).toBe(true);
    expect(hasTable(ctx, 'brain_task_events')).toBe(true);
    expect(hasColumn(ctx, 'brain_tasks', 'cancel_reason')).toBe(true);
    expect(hasTable(ctx, 'voices')).toBe(true);
    expect(hasTable(ctx, 'memory_events')).toBe(true);
    expect(hasTable(ctx, 'memory_event_fts')).toBe(true);
    expect(hasTable(ctx, 'photos')).toBe(true);
  });
});
