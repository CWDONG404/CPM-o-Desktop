/**
 * v26 迁移（后台主动性线）：后台默认提示词换新——只换从未被用户改过（version=1）的种子行，
 * version>1（设置页/API 写过，哪怕内容恰好等于旧默认）一律不动；新库直接落到 SCHEMA_VERSION。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { SCHEMA_VERSION } from '../src/constants';
import { migrationLog, SqliteService } from '../src/services/sqlite';
import { DEFAULT_BRAIN_SYSTEM_PROMPT } from '../src/plugins/brain/prompts';

const tmpDirs: string[] = [];
const contexts: Context[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const OLD_PROMPT = '你是后台管家模型（后台的唯一执行者）：……时间/定时：取当前时间或按时干活用 cron_schedule；……';

/**
 * 造一个停在 v23 的库：只放 configs / config_history 两张表与两行提示词（version 由参数给）。
 * 集成分支上 v24（MCP 预置收敛）是 MIGRATIONS 末项、会先于 v26 编号步执行，它要读写 config_history，
 * 所以夹具得带上这张表——顺带覆盖「老库一次启动依次走完 v24 → v26」。
 */
function makeV23Database(systemPromptVersion: number, value: string = OLD_PROMPT): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-v23-prompt-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'harness.db');
  const db = new Database(file);
  db.exec(`
    CREATE TABLE configs (
      namespace TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, key)
    );
    CREATE TABLE config_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      namespace TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      version INTEGER NOT NULL,
      changed_at INTEGER NOT NULL
    );
    PRAGMA user_version = 23;
  `);
  db.prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, 1)').run(
    'brain',
    'systemPrompt',
    JSON.stringify(value),
    systemPromptVersion,
  );
  // 别的键不受影响
  db.prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, 1, 1)').run(
    'interaction',
    'taskPrompt',
    JSON.stringify('自定义前台提示词'),
  );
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

function valueOf(ctx: Context, namespace: string, key: string): unknown {
  const raw = ctx.sqlite.db
    .prepare('SELECT value_json FROM configs WHERE namespace = ? AND key = ?')
    .pluck()
    .get(namespace, key) as string | undefined;
  return raw === undefined ? undefined : JSON.parse(raw);
}

describe('SQLite v26 后台默认提示词迁移', () => {
  it('v1 种子行换成新默认（含单引号/换行等转义安全），版本号保持 1、其它键不动', async () => {
    const ctx = await open(makeV23Database(1, `${OLD_PROMPT}'quoted'\n第二行`));
    expect(ctx.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(valueOf(ctx, 'brain', 'systemPrompt')).toBe(DEFAULT_BRAIN_SYSTEM_PROMPT);
    expect(ctx.sqlite.db.prepare("SELECT version FROM configs WHERE key = 'systemPrompt'").pluck().get()).toBe(1);
    expect(valueOf(ctx, 'interaction', 'taskPrompt')).toBe('自定义前台提示词');
  });

  it('用户改过（version>1）的 v26 不动；只有命中过期规则的会在 v28 换成当前默认（版本 +1）', async () => {
    // 不命中过期规则的自定义内容：v26（只换种子行）与 v28（只换过期的）都不动
    const customOld = '你是后台管家模型（后台的唯一执行者）：……按时提醒用 cron_schedule 建定时任务；……';
    const ctx = await open(makeV23Database(3, customOld));
    expect(ctx.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(valueOf(ctx, 'brain', 'systemPrompt')).toBe(customOld);
    // OLD_PROMPT 沿用了旧规则「取当前时间用 cron_schedule」：v26 跳过（version>1），v28 按过期规则换新（见 sqlite-stale-prompts-migration.test.ts）
    const stale = await open(makeV23Database(3));
    expect(valueOf(stale, 'brain', 'systemPrompt')).toBe(DEFAULT_BRAIN_SYSTEM_PROMPT);
    expect(stale.sqlite.db.prepare("SELECT version FROM configs WHERE key = 'systemPrompt'").pluck().get()).toBe(4);
  });

  it('已在 v26 的库不重复执行；新库直接落到 SCHEMA_VERSION', async () => {
    const file = makeV23Database(1);
    const first = await open(file);
    first.sqlite.db.prepare("UPDATE configs SET value_json = ? WHERE key = 'systemPrompt'").run(JSON.stringify('迁移后又被改回的值'));
    await first.stop();
    contexts.splice(contexts.indexOf(first), 1);
    const again = await open(file);
    expect(valueOf(again, 'brain', 'systemPrompt')).toBe('迁移后又被改回的值');

    const fresh = await open(':memory:');
    expect(fresh.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  });
});

describe('SQLite v27 后台默认提示词再换新（口播化 / 澄清收窄）', () => {
  /** 已在 v26 的库：种子行（version=1）还是 v26 那版默认提示词。 */
  function makeV26Database(version: number): string {
    const file = makeV23Database(version, '你是后台管家模型（后台唯一的执行者）……【澄清策略】……猜错又会让结果出错……');
    const db = new Database(file);
    db.pragma('user_version = 26');
    db.close();
    return file;
  }

  it('完整跑到 v26 的真实库（全部表都在）能补跑 v27：只换种子行，v24 / v25 不重跑，已有数据原样保留', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-v26-real-'));
    tmpDirs.push(dir);
    const file = path.join(dir, 'harness.db');
    // 先用真实迁移建库，再退回「只跑到 v26」的样子：种子行还是 v26 那版文案，user_version=26
    const built = await open(file);
    const db = built.sqlite.db;
    const v26Prompt = '你是后台管家模型（后台唯一的执行者）……【澄清策略】……猜错又会让结果出错……';
    db.prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, 1, 1)').run('brain', 'systemPrompt', JSON.stringify(v26Prompt));
    db.prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, 3, 1)').run('interaction', 'taskPrompt', JSON.stringify('用户改过的前台提示词'));
    db.prepare(
      `INSERT INTO brain_task_events (task_id, seq, session_id, role, kind, content, ts) VALUES ('task_old', 1, 'sess_old', 'assistant', 'progress', '第 1 轮', 1)`,
    ).run();
    db.pragma('user_version = 26');
    await built.stop();
    contexts.splice(contexts.indexOf(built), 1);

    const logged: string[] = [];
    const info = migrationLog.info;
    migrationLog.info = (line: string) => logged.push(line);
    try {
      const reopened = await open(file);
      expect(reopened.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
      expect(valueOf(reopened, 'brain', 'systemPrompt')).toBe(DEFAULT_BRAIN_SYSTEM_PROMPT);
      expect(valueOf(reopened, 'interaction', 'taskPrompt')).toBe('用户改过的前台提示词');
      expect(reopened.sqlite.db.prepare("SELECT content FROM brain_task_events WHERE task_id = 'task_old'").pluck().get()).toBe('第 1 轮');
      expect(logged.filter((line) => line.includes('v24'))).toEqual([]); // v24 没漏跑，不重跑
    } finally {
      migrationLog.info = info;
    }
  });

  it('v26 的种子行（version=1）换成新默认；用户改过（version>1）的不动；版本号到 SCHEMA_VERSION', async () => {
    const seeded = await open(makeV26Database(1));
    expect(seeded.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(valueOf(seeded, 'brain', 'systemPrompt')).toBe(DEFAULT_BRAIN_SYSTEM_PROMPT);
    expect(DEFAULT_BRAIN_SYSTEM_PROMPT).toContain('第一句直接回答问题');
    const custom = await open(makeV26Database(4));
    expect(valueOf(custom, 'brain', 'systemPrompt')).toContain('猜错又会让结果出错');
  });
});

