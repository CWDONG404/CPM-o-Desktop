/**
 * v28 迁移：三段提示词（brain.systemPrompt / interaction.taskPrompt / interaction.delegationContract）库里的值
 * 不论 version 是几，只要命中过期规则（与就绪体检 prompt-freshness 同源：@cpmo/protocol stalePromptReasons）就换成当前默认值：
 * - 夹具用用户真实的三段过期文本（fixtures/stale-prompts-user-2026-09.json，取自用户库副本，不含密钥）——三段都换；
 * - 有自定义内容但不过期的不换；等于当前默认值的不动；
 * - version +1、config_history 记新值，旧值没在历史里就先补记（设置页「历史」可恢复）；info 日志列出换了哪些键；
 * - 配置文件提供的值不动（迁移只碰库，文件原样、生效值仍是文件的）；已在 v28 的库不重跑。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { stalePromptReasons } from '@cpmo/protocol';
import { SCHEMA_VERSION } from '../src/constants';
import { migrationLog, SqliteService } from '../src/services/sqlite';
import { DEFAULT_BRAIN_SYSTEM_PROMPT } from '../src/plugins/brain/prompts';
import { DEFAULT_DELEGATION_CONTRACT, DEFAULT_TASK_PROMPT } from '../src/plugins/interaction-bridge/prompts';
import * as configCenterPlugin from '../src/plugins/config-center';

/** 用户真实的三段过期文本（版本号也照实：2 / 2 / 3）。 */
const USER_STALE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/stale-prompts-user-2026-09.json'), 'utf8')) as Record<
  'brain.systemPrompt' | 'interaction.taskPrompt' | 'interaction.delegationContract',
  { version: number; value: string }
>;

const DEFAULTS: Record<string, string> = {
  'brain.systemPrompt': DEFAULT_BRAIN_SYSTEM_PROMPT,
  'interaction.taskPrompt': DEFAULT_TASK_PROMPT,
  'interaction.delegationContract': DEFAULT_DELEGATION_CONTRACT,
};

/** 自定义过、但不命中任何过期规则的提示词（不写死会话信息、不提已下线工具、不是旧默认原文）。 */
const CUSTOM_FRESH =
  '你是后台管家：多步推理、调用工具，结论第一句直接回答、不超过三句。联网用 web_search，要网页全文用 read_web；' +
  '算数用 calculate；当前时间看任务正文末尾的[会话运行时上下文]。我是素食者，推荐餐厅时只推素食友好的。';

const tmpDirs: string[] = [];
const contexts: Context[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

interface Row {
  field: string;
  value: string;
  version: number;
  /** 这个版本的值是否已在 config_history 里（设置页写入会记；种子行 / 绕过配置中心写的没有）。 */
  inHistory?: boolean;
}

/** 造一个停在 v27 的库：configs + config_history 两张表与给定的行。 */
function makeV27Database(rows: Row[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-v27-stale-'));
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
    PRAGMA user_version = 27;
  `);
  for (const row of rows) {
    const [namespace, key] = row.field.split('.') as [string, string];
    db.prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, ?)').run(
      namespace,
      key,
      JSON.stringify(row.value),
      row.version,
      1_790_000_000_000,
    );
    if (row.inHistory === true) {
      db.prepare('INSERT INTO config_history (namespace, key, value_json, version, changed_at) VALUES (?, ?, ?, ?, ?)').run(
        namespace,
        key,
        JSON.stringify(row.value),
        row.version,
        1_790_000_000_000,
      );
    }
  }
  db.close();
  return file;
}

async function open(file: string, configFile?: string): Promise<Context> {
  const ctx = new Context();
  if (configFile !== undefined) ctx.configFile = configFile;
  ctx.plugin(SqliteService, { path: file });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

function row(ctx: Context, field: string): { value: unknown; version: number } | undefined {
  const [namespace, key] = field.split('.') as [string, string];
  const found = ctx.sqlite.db.prepare('SELECT value_json, version FROM configs WHERE namespace = ? AND key = ?').get(namespace, key) as
    | { value_json: string; version: number }
    | undefined;
  return found === undefined ? undefined : { value: JSON.parse(found.value_json) as unknown, version: found.version };
}

function history(ctx: Context, field: string): Array<{ value: unknown; version: number }> {
  const [namespace, key] = field.split('.') as [string, string];
  return (
    ctx.sqlite.db.prepare('SELECT value_json, version FROM config_history WHERE namespace = ? AND key = ? ORDER BY id').all(namespace, key) as Array<{
      value_json: string;
      version: number;
    }>
  ).map((item) => ({ value: JSON.parse(item.value_json) as unknown, version: item.version }));
}

describe('SQLite v28：过期提示词换成当前默认值', () => {
  it('夹具自检：用户的三段文本都被体检同一份规则判为过期（原因各不相同）', () => {
    expect(stalePromptReasons(USER_STALE['brain.systemPrompt'].value, new Set(), 'brain.systemPrompt')).toEqual([
      { kind: 'runtime-context' },
      { kind: 'retired-tool', tools: ['serp_search'] },
      { kind: 'legacy-rule', rules: ['cron-for-time'] },
    ]);
    expect(stalePromptReasons(USER_STALE['interaction.taskPrompt'].value, new Set(), 'interaction.taskPrompt')).toEqual([
      { kind: 'runtime-context' },
      { kind: 'retired-tool', tools: ['delegation_control'] },
    ]);
    // 委派纪律就是 2026-09-03 那版默认原文：旧规则 + 逐字相同
    expect(stalePromptReasons(USER_STALE['interaction.delegationContract'].value, new Set(), 'interaction.delegationContract')).toEqual([
      { kind: 'legacy-rule', rules: ['delegate-all-facts', 'legacy-default'] },
    ]);
    expect(stalePromptReasons(CUSTOM_FRESH, new Set(), 'brain.systemPrompt')).toEqual([]);
  });

  it('用户真实的三段过期文本：全部换成当前默认值，version +1，旧值补进历史、新值记一条，日志列出三个键', async () => {
    const info = vi.spyOn(migrationLog, 'info').mockImplementation(() => {});
    const fields = Object.keys(USER_STALE) as Array<keyof typeof USER_STALE>;
    // 只有 taskPrompt 的旧值已在历史里（设置页写的）；另两段的旧值不在（要补记，且不能重复记）
    const file = makeV27Database(fields.map((field) => ({ field, ...USER_STALE[field], inHistory: field === 'interaction.taskPrompt' })));
    const ctx = await open(file);
    expect(ctx.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    for (const field of fields) {
      const before = USER_STALE[field];
      expect(row(ctx, field), field).toEqual({ value: DEFAULTS[field], version: before.version + 1 });
      // 历史：旧值（原版本号）恰好一条 + 新值（版本 +1）一条，顺序为旧 → 新
      expect(history(ctx, field), field).toEqual([
        { value: before.value, version: before.version },
        { value: DEFAULTS[field], version: before.version + 1 },
      ]);
    }
    const lines = info.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('v28'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('3 段过期提示词换成当前默认值');
    for (const field of fields) expect(lines[0]).toContain(field);
    expect(lines[0]).toContain('brain.systemPrompt（版本 2 → 3；写死了会话运行时上下文、引用已下线工具 serp_search、沿用旧规则「取当前时间用 cron_schedule」）');
    // 日志只说原因、不打印提示词原文
    expect(lines[0]).not.toContain('session_id=sess_');
  });

  it('有自定义内容但不过期的不换；等于当前默认值的不动；不是字符串的脏值跳过——都不写历史、不打日志', async () => {
    const info = vi.spyOn(migrationLog, 'info').mockImplementation(() => {});
    const file = makeV27Database([
      { field: 'brain.systemPrompt', value: CUSTOM_FRESH, version: 4 },
      { field: 'interaction.taskPrompt', value: DEFAULT_TASK_PROMPT, version: 2 },
    ]);
    const raw = new Database(file);
    raw.prepare("INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES ('interaction', 'delegationContract', '{not json', 2, 1)").run();
    raw.close();
    const ctx = await open(file);
    expect(row(ctx, 'brain.systemPrompt')).toEqual({ value: CUSTOM_FRESH, version: 4 });
    expect(row(ctx, 'interaction.taskPrompt')).toEqual({ value: DEFAULT_TASK_PROMPT, version: 2 });
    expect(ctx.sqlite.db.prepare("SELECT value_json FROM configs WHERE key = 'delegationContract'").pluck().get()).toBe('{not json');
    expect(ctx.sqlite.db.prepare('SELECT COUNT(*) FROM config_history').pluck().get()).toBe(0);
    expect(info.mock.calls.some((call) => String(call[0]).includes('v28'))).toBe(false);
  });

  it('换行被压成空格的旧版默认原文（version=1 的种子行也算）照样认得出、换新', async () => {
    vi.spyOn(migrationLog, 'info').mockImplementation(() => {});
    // 2026-09-09 那版前台任务提示词（「需要查/算/联网…一律 delegate_task 委派给后台」），换行被压成空格存着
    const oldTaskPrompt =
      '你是前台语音助手（秘书），只负责"听用户说、回用户话"。真正干活的是后台管家——你按下面的边界决定是自己回答，还是把任务交给后台。  ' +
      '【什么时候用工具】 - 随时随地可直接回答：寒暄、闲聊、解释概念、转述你自己的知识——直接说，不用任何工具。 ' +
      '- 需要查/算/联网/记/改数据：一律 delegate_task 委派给后台（哪怕你似乎知道答案），后台回来再转述结论；   这类请求你若自己答，查不到也不能编，宁可委派。 ' +
      '【什么时候不用工具】只聊天、只寒暄、用户没要任何事实/计算/变更时，绝不乱调工具。  【一句话转述】后台的结论永远用一句话转述给用户，不念卡片上的全部文字、不复述工具原文。';
    expect(stalePromptReasons(oldTaskPrompt, new Set(), 'interaction.taskPrompt')).toEqual([{ kind: 'legacy-rule', rules: ['legacy-default'] }]);
    const ctx = await open(makeV27Database([{ field: 'interaction.taskPrompt', value: oldTaskPrompt, version: 1 }]));
    expect(row(ctx, 'interaction.taskPrompt')).toEqual({ value: DEFAULT_TASK_PROMPT, version: 2 });
    expect(history(ctx, 'interaction.taskPrompt').map((item) => item.version)).toEqual([1, 2]);
  });

  it('配置文件提供的值不动：迁移只碰库——文件原样，生效值仍是文件里的（体检会提醒去文件里改）', async () => {
    vi.spyOn(migrationLog, 'info').mockImplementation(() => {});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-v28-file-'));
    tmpDirs.push(dir);
    const configFile = path.join(dir, 'config.json');
    const fileText = JSON.stringify({ interaction: { taskPrompt: USER_STALE['interaction.taskPrompt'].value } }, null, 2);
    fs.writeFileSync(configFile, fileText);
    const ctx = new Context();
    ctx.configFile = configFile;
    ctx.plugin(SqliteService, { path: makeV27Database([]) });
    ctx.plugin(configCenterPlugin);
    await ctx.start();
    contexts.push(ctx);
    expect(fs.readFileSync(configFile, 'utf8')).toBe(fileText);
    expect(ctx.configCenter.get('interaction', 'taskPrompt', '')).toBe(USER_STALE['interaction.taskPrompt'].value);
    expect(ctx.configCenter.getFile('interaction', 'taskPrompt')).toBe(USER_STALE['interaction.taskPrompt'].value);
    expect(row(ctx, 'interaction.taskPrompt')).toBeUndefined();
  });

  it('只跑一次：已在 v28 的库重开不再换（之后再存进来的过期值交给体检提醒）；新库直接落到 SCHEMA_VERSION', async () => {
    vi.spyOn(migrationLog, 'info').mockImplementation(() => {});
    const file = makeV27Database([{ field: 'interaction.delegationContract', ...USER_STALE['interaction.delegationContract'] }]);
    const first = await open(file);
    expect(row(first, 'interaction.delegationContract')?.value).toBe(DEFAULT_DELEGATION_CONTRACT);
    first.sqlite.db
      .prepare("UPDATE configs SET value_json = ?, version = version + 1 WHERE key = 'delegationContract'")
      .run(JSON.stringify(USER_STALE['interaction.delegationContract'].value));
    await first.stop();
    contexts.splice(contexts.indexOf(first), 1);
    const again = await open(file);
    expect(row(again, 'interaction.delegationContract')).toEqual({ value: USER_STALE['interaction.delegationContract'].value, version: 5 });
    const fresh = await open(':memory:');
    expect(fresh.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBe(36);
  });
});
