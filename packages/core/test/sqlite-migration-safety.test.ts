/**
 * 迁移的安全与可观测（全部用临时库，不碰 data/harness.db）：
 * - v24 剔除 MCP 条目：info 日志列出被剔除的 server 名字、数量、其中启用的路数与版本号变化；旧网关密钥只说删了、不打印值；
 * - 迁移段一律 BEGIN IMMEDIATE + busy_timeout：另一个进程（这里用 worker 线程模拟）正持写锁时排队等它提交，
 *   而不是读到一半升级写锁、撞上别人的提交就立刻 SQLITE_BUSY；
 * - 库打不开时如实分类（锁冲突 / 磁盘满 / 只读文件系统 / 权限 / 打不开 / 损坏 / I/O），并记下最近一次失败供上层报人话；
 * - v25 回填逐行迭代读 session.state 帧，不 .all() 一次读进内存。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { SCHEMA_VERSION } from '../src/constants';
import {
  setLegacyMcpGatewayHostsForTests,
  classifySqliteOpenError,
  describeSqliteOpenError,
  migrationLog,
  MIGRATIONS,
  SQLITE_BUSY_TIMEOUT_MS,
  SqliteService,
  sqliteOpenFailure,
} from '../src/services/sqlite';
import { migrateV25Persist } from '../src/services/sqlite-v25-persist';

const contexts: Context[] = [];
const tmpDirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const ctx of contexts.splice(0)) await ctx.stop();
  await new Promise((resolve) => setImmediate(resolve));
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-mig-safety-'));
  tmpDirs.push(dir);
  return dir;
}

/** 本套件自备的示例旧网关主机名：注入注册表后再跑迁移，不依赖任何发行自带的值。 */
const LEGACY_GATEWAY_HOST = 'legacy-gateway.example.com';

beforeEach(() => setLegacyMcpGatewayHostsForTests([LEGACY_GATEWAY_HOST]));
afterEach(() => setLegacyMcpGatewayHostsForTests(null));

const legacyUrl = (name: string): string => `https://${LEGACY_GATEWAY_HOST}/mcp/${name}`;

/** 按真实迁移脚本造一个 v23 库（WAL 模式，与线上一致）。 */
function makeV23Database(seed?: (db: Database.Database) => void): string {
  const file = path.join(tempDir(), 'harness.db');
  const db = new Database(file);
  sqliteVec.load(db);
  db.pragma('journal_mode = WAL');
  for (let version = 0; version < 23; version++) db.exec(MIGRATIONS[version]!);
  db.pragma('user_version = 23');
  seed?.(db);
  db.close();
  return file;
}

async function open(file: string): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: file });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

describe('v24 剔除 MCP 条目：日志、版本号、配置历史', () => {
  it('日志列出被剔除的 server 名字 / 数量 / 启用路数与版本号；密钥只说删了不打印值', async () => {
    const userList = [
      { name: 'browser', label: '浏览器', command: 'npx', args: ['@playwright/mcp'], enabled: true },
      { name: 'ragit-serp', url: legacyUrl('ragit-serp'), enabled: true },
      { name: 'slack', url: legacyUrl('slack'), enabled: false },
      { name: 'weatherapi', url: legacyUrl('weatherapi'), enabled: true },
    ];
    const file = makeV23Database((db) => {
      const insert = db.prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, 1)');
      insert.run('mcp', 'servers', JSON.stringify(userList), 15);
      insert.run('mcp', 'apiKey', JSON.stringify('sk-legacy-gateway-secret'), 3);
    });
    const lines: string[] = [];
    vi.spyOn(migrationLog, 'info').mockImplementation((line: string) => {
      lines.push(line);
    });
    const ctx = await open(file);
    const row = ctx.sqlite.db.prepare(`SELECT value_json, version FROM configs WHERE namespace = 'mcp' AND key = 'servers'`).get() as {
      value_json: string;
      version: number;
    };
    expect(row.version).toBe(16);
    expect(JSON.parse(row.value_json).map((item: { name: string }) => item.name)).toEqual(['browser']);
    const history = ctx.sqlite.db
      .prepare(`SELECT version, value_json FROM config_history WHERE namespace = 'mcp' AND key = 'servers'`)
      .all() as Array<{ version: number; value_json: string }>;
    expect(history.map((item) => item.version)).toEqual([16]);
    const removedLine = lines.find((line) => line.includes('剔除'));
    expect(removedLine).toContain('剔除 3 路');
    expect(removedLine).toContain('其中 2 路处于启用状态');
    expect(removedLine).toContain('ragit-serp、slack、weatherapi');
    expect(removedLine).toContain('15 → 16');
    expect(lines.some((line) => line.includes('mcp.apiKey'))).toBe(true);
    expect(lines.join('\n')).not.toContain('sk-legacy-gateway-secret');
  });

  it('从未改过的旧种子行按新默认重种：同样打日志说明下线了哪些预置', async () => {
    const file = makeV23Database((db) => {
      db.prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, 1, 1)').run(
        'mcp',
        'servers',
        JSON.stringify([{ name: 'exa', url: legacyUrl('exa'), enabled: true }]),
      );
    });
    const lines: string[] = [];
    vi.spyOn(migrationLog, 'info').mockImplementation((line: string) => {
      lines.push(line);
    });
    await open(file);
    expect(lines.find((line) => line.includes('旧版种子'))).toContain('exa');
  });
});

describe('迁移段 BEGIN IMMEDIATE + busy_timeout', () => {
  it('另一个连接正持写锁时排队等它提交，迁移照常完成', async () => {
    expect(SQLITE_BUSY_TIMEOUT_MS).toBeGreaterThanOrEqual(1_000);
    const file = makeV23Database((db) => {
      db.prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, 1)').run(
        'mcp',
        'servers',
        JSON.stringify([{ name: 'weatherapi', url: legacyUrl('weatherapi'), enabled: true }]),
        4,
      );
    });
    const worker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
       const Database = require(workerData.driver);
       const db = new Database(workerData.file);
       db.exec('BEGIN IMMEDIATE');
       db.prepare("INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES ('other', 'k', '1', 1, 1)").run();
       parentPort.postMessage('locked');
       setTimeout(() => { db.exec('COMMIT'); db.close(); parentPort.postMessage('released'); }, 400);`,
      { eval: true, workerData: { file, driver: require.resolve('better-sqlite3') } },
    );
    const messages: string[] = [];
    const released = new Promise<void>((resolve) => {
      worker.on('message', (message: string) => {
        messages.push(message);
        if (message === 'released') resolve();
      });
    });
    await new Promise<void>((resolve) => {
      worker.once('message', () => resolve());
    });
    vi.spyOn(migrationLog, 'info').mockImplementation(() => undefined);
    const started = Date.now();
    const ctx = await open(file);
    await released;
    await worker.terminate();
    expect(ctx.get('sqlite')).toBeDefined();
    expect(sqliteOpenFailure()).toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(200); // 确实排队等过写锁
    expect(ctx.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(ctx.sqlite.db.prepare(`SELECT value_json FROM configs WHERE namespace = 'mcp' AND key = 'servers'`).get()).toEqual({ value_json: '[]' });
    expect(ctx.sqlite.db.prepare(`SELECT COUNT(*) AS n FROM configs WHERE namespace = 'other'`).get()).toEqual({ n: 1 });
    expect(ctx.sqlite.db.pragma('busy_timeout', { simple: true })).toBe(SQLITE_BUSY_TIMEOUT_MS);
  });
});

describe('库打不开：如实分类并记下原因', () => {
  it('按错误码 / 文案分开：锁冲突、磁盘满、只读文件系统、权限、打不开、损坏、I/O', () => {
    const err = (code: string, message = 'x'): Error => Object.assign(new Error(message), { code });
    expect(classifySqliteOpenError(err('SQLITE_BUSY', 'database is locked'))).toBe('locked');
    expect(classifySqliteOpenError(err('SQLITE_BUSY_SNAPSHOT'))).toBe('locked');
    expect(classifySqliteOpenError(err('SQLITE_FULL', 'database or disk is full'))).toBe('disk-full');
    expect(classifySqliteOpenError(err('ENOSPC', 'no space left on device'))).toBe('disk-full');
    expect(classifySqliteOpenError(err('EROFS', 'read-only file system'))).toBe('readonly-fs');
    expect(classifySqliteOpenError(err('EACCES', 'permission denied'))).toBe('permission');
    expect(classifySqliteOpenError(err('SQLITE_READONLY', 'attempt to write a readonly database'))).toBe('permission');
    expect(classifySqliteOpenError(err('SQLITE_CANTOPEN', 'unable to open database file'))).toBe('cantopen');
    expect(classifySqliteOpenError(err('SQLITE_NOTADB', 'file is not a database'))).toBe('corrupt');
    expect(classifySqliteOpenError(err('SQLITE_IOERR_WRITE'))).toBe('io');
    expect(classifySqliteOpenError(new Error('???'))).toBe('unknown');
    const locked = describeSqliteOpenError(err('SQLITE_BUSY', 'database is locked'), '/x/h.db');
    expect(locked).toContain('写锁');
    expect(locked).not.toContain('检查目录权限与磁盘空间');
    expect(describeSqliteOpenError(err('SQLITE_FULL'), '/x/h.db')).toContain('磁盘空间不足');
    expect(describeSqliteOpenError(err('EACCES', 'permission denied'), '/x/h.db')).toContain('没有权限');
  });

  it('损坏的库文件 / 指向目录的路径：装载失败并记下原因；之后正常打开就清空', async () => {
    const dir = tempDir();
    const corrupt = path.join(dir, 'corrupt.db');
    fs.writeFileSync(corrupt, 'this is definitely not a sqlite database file, just some text padding'.repeat(100));
    const broken = new Context();
    broken.plugin(SqliteService, { path: corrupt });
    await broken.start();
    contexts.push(broken);
    expect(broken.get('sqlite')).toBeUndefined();
    const failure = sqliteOpenFailure();
    expect(failure?.file).toBe(corrupt);
    expect(classifySqliteOpenError(failure?.error)).toBe('corrupt');
    expect(describeSqliteOpenError(failure?.error, corrupt)).toContain('已损坏');

    const directory = path.join(dir, 'a-directory.db');
    fs.mkdirSync(directory);
    const dirCtx = new Context();
    dirCtx.plugin(SqliteService, { path: directory });
    await dirCtx.start();
    contexts.push(dirCtx);
    expect(classifySqliteOpenError(sqliteOpenFailure()?.error)).toBe('cantopen');

    const ok = await open(path.join(dir, 'fine.db'));
    expect(ok.get('sqlite')).toBeDefined();
    expect(sqliteOpenFailure()).toBeUndefined();
  });
});

describe('v25 回填：逐行迭代读 session.state 帧', () => {
  it('不 .all() 一次读进内存；浏览器侧台账照样归并到 core 会话', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE wire_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, generation INTEGER NOT NULL, ordinal INTEGER NOT NULL,
        direction TEXT NOT NULL, event_type TEXT NOT NULL, event_json TEXT NOT NULL, unit_index INTEGER, committed INTEGER,
        size_bytes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    `);
    const insert = db.prepare(
      `INSERT INTO wire_events (session_id, generation, ordinal, direction, event_type, event_json, created_at) VALUES (?, 1, ?, 'down', ?, ?, ?)`,
    );
    insert.run('interaction-1-1', 1, 'unit.tick', '{}', 10);
    insert.run('interaction-1-1', 2, 'session.state', JSON.stringify({ type: 'session.state', sessionId: 'sess_a' }), 11);
    insert.run('interaction-1-1', 3, 'session.state', JSON.stringify({ type: 'session.state', sessionId: 'sess_a' }), 12);
    insert.run('interaction-2-1', 1, 'session.state', '{"sessionId":"broken', 20); // 坏行跳过
    insert.run('interaction-2-1', 2, 'session.state', JSON.stringify({ type: 'session.state', sessionId: 'sess_b' }), 21);
    insert.run('sess_a', 1, 'session.media_mode', '{}', 13);
    const prepare = db.prepare.bind(db);
    const used: string[] = [];
    vi.spyOn(db, 'prepare').mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (!sql.includes("event_type = 'session.state'")) return statement;
      return Object.assign(Object.create(statement) as typeof statement, {
        all: (...args: unknown[]) => {
          used.push('all');
          return statement.all(...args);
        },
        iterate: (...args: unknown[]) => {
          used.push('iterate');
          return statement.iterate(...args);
        },
      });
    });
    migrateV25Persist(db);
    expect(used).toEqual(['iterate']);
    const rows = prepare('SELECT wire_session_id, conversation_id FROM wire_conversations ORDER BY wire_session_id').all();
    expect(rows).toEqual([
      { wire_session_id: 'interaction-1-1', conversation_id: 'sess_a' },
      { wire_session_id: 'interaction-2-1', conversation_id: 'sess_b' },
      { wire_session_id: 'sess_a', conversation_id: 'sess_a' },
    ]);
    db.close();
  });
});
