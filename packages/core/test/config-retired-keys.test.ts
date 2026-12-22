/**
 * 旧配置兼容（mock 链路 / strict-mock 方言 / 开发占位端点下线后的升级路径）：
 * - 旧库里存着 interaction.mode（mock / core）：注册期删行 + 一行日志，配置面照常解析，不崩、不锁界面；
 * - 旧库里存着 o5-adapter.dialect='strict-mock'：删行回到缺省协议 semantic-v5（否则 zod 枚举校验会把插件配置炸掉）；
 * - 旧库里从未改过的开发占位端点 ws://localhost:9000/ws（version=1 种子）：清成「未配置」；用户写过的保留；
 * - 配置文件里写了已移除的键 / 取值：按「已移除」忽略并告警（记入 droppedFileKeys），不报错退出；
 *   backendWsUrl 在文件里留空 = 文件没提供（不锁设置页）；
 * - 设置页 / API 写入已移除的键：静默忽略 + 日志，其余键照常写入（旧脚本不会因此 400）；
 * - 已移除的密钥（serp_search 下线后的 brain-tools.serpApiKey）：当前行与 config_history 历史原文一并清除，
 *   日志 / dropped 原因都不回显密钥原文。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { createConfigGateway } from '../src/services/configurable';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as bridgePlugin from '../src/plugins/interaction-bridge';

const contexts: Context[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

interface LegacyRow {
  namespace: string;
  key: string;
  value: unknown;
  /** 1 = 旧版种子（从未改过）；>1 = 设置页 / API 写过。 */
  version: number;
}

/** 先起库、预置旧版本留下的 configs 行，再装配置中心与插件（模拟升级后的首次启动）。 */
async function bootWithLegacyRows(rows: LegacyRow[], configFile?: string): Promise<Context> {
  const ctx = new Context();
  ctx.configFile = configFile ?? path.join(os.tmpdir(), 'cpm-retired-keys-none', 'no-such-config.json');
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  await ctx.start();
  contexts.push(ctx);
  const insert = ctx.sqlite.db.prepare(
    'INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, ?)',
  );
  for (const row of rows) insert.run(row.namespace, row.key, JSON.stringify(row.value), row.version, Date.now());
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  if (!ctx.o5 || !ctx.interactionBridge) throw new Error('plugins failed to load');
  return ctx;
}

function dbRow(ctx: Context, namespace: string, key: string): { value_json: string; version: number } | undefined {
  return ctx.sqlite.db
    .prepare('SELECT value_json, version FROM configs WHERE namespace = ? AND key = ?')
    .get(namespace, key) as { value_json: string; version: number } | undefined;
}

function writeConfigFile(content: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-retired-cfg-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(content));
  return file;
}

describe('旧库兼容：已移除的配置项 / 取值', () => {
  it('interaction.mode（旧种子 mock / 用户改过的 core）：删行 + 一行日志，会话接入配置照常可读', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = await bootWithLegacyRows([{ namespace: 'interaction', key: 'mode', value: 'core', version: 4 }]);
    expect(dbRow(ctx, 'interaction', 'mode')).toBeUndefined();
    const lines = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('interaction.mode'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('已忽略并清理旧配置');
    // 配置面不再有该字段，describe / config 都不炸
    expect('mode' in ctx.interactionBridge.config).toBe(false);
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    expect(gateway.describe('interaction')?.fields.some((field) => field.key === 'mode')).toBe(false);
  });

  it("o5-adapter.dialect='strict-mock'：删行回到缺省 semantic-v5，插件配置可解析", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = await bootWithLegacyRows([{ namespace: 'o5-adapter', key: 'dialect', value: 'strict-mock', version: 3 }]);
    expect(ctx.o5.config.dialect).toBe('semantic-v5');
    expect(JSON.parse(dbRow(ctx, 'o5-adapter', 'dialect')?.value_json ?? 'null')).toBe('semantic-v5');
  });

  it('开发占位端点：从未改过的种子清成「未配置」，用户显式写过的保留', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seeded = await bootWithLegacyRows([
      { namespace: 'o5-adapter', key: 'backendWsUrl', value: 'ws://localhost:9000/ws', version: 1 },
    ]);
    expect(seeded.o5.config.backendWsUrl).toBe('');
    expect(seeded.o5.endpointConfigured).toBe(false);

    const kept = await bootWithLegacyRows([
      { namespace: 'o5-adapter', key: 'backendWsUrl', value: 'ws://localhost:9000/ws', version: 2 },
    ]);
    expect(kept.o5.config.backendWsUrl).toBe('ws://localhost:9000/ws');
    expect(kept.o5.endpointConfigured).toBe(true);
  });

  it('全新库：模型端点默认留空 = 未配置', async () => {
    const ctx = await bootWithLegacyRows([]);
    expect(ctx.o5.config.backendWsUrl).toBe('');
    expect(ctx.o5.endpointConfigured).toBe(false);
  });
});

describe('配置文件兼容：已移除的键 / 取值忽略并告警', () => {
  it('interaction.mode 与 strict-mock 方言写在文件里：不报错退出，记入 dropped 并告警；backendWsUrl 留空不锁设置页', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = writeConfigFile({
      interaction: { mode: 'core', frontendTextMaxChars: 150 },
      'o5-adapter': { dialect: 'strict-mock', backendWsUrl: '' },
    });
    const ctx = await bootWithLegacyRows([], file);
    // 其余键照常生效
    expect(ctx.interactionBridge.config.frontendTextMaxChars).toBe(150);
    expect(ctx.o5.config.dialect).toBe('semantic-v5');
    const dropped = ctx.configCenter.droppedFileKeys.map((item) => `${item.namespace}.${item.key}：${item.reason}`);
    expect(dropped.find((line) => line.startsWith('interaction.mode'))).toContain('已移除的配置项');
    expect(dropped.find((line) => line.startsWith('o5-adapter.dialect'))).toContain('已移除的取值');
    // 留空的端点 = 文件没提供：不进 dropped、不锁设置页
    expect(dropped.some((line) => line.startsWith('o5-adapter.backendWsUrl'))).toBe(false);
    expect(ctx.configCenter.hasFile('o5-adapter', 'backendWsUrl')).toBe(false);
    const warned = warn.mock.calls.map((call) => String(call[0]));
    expect(warned.some((line) => line.includes('[config-file] 忽略 interaction.mode'))).toBe(true);
    expect(warned.some((line) => line.includes('[config-file] 忽略 o5-adapter.dialect'))).toBe(true);
  });
});

describe('ConfigService.purgeHistory（已移除密钥的历史原文清理）', () => {
  it('只删指定键的历史行，当前行与其它键的历史不动；返回删除行数', async () => {
    const ctx = await bootWithLegacyRows([]);
    // 未注册的 namespace：只测 ConfigService 本身，不触发任何插件的热生效
    ctx.configCenter.set('demo-retired', 'token', 'tok-1');
    ctx.configCenter.set('demo-retired', 'token', 'tok-2');
    ctx.configCenter.set('demo-retired', 'label', 'x');
    const historyKeys = () => ctx.configCenter.history('demo-retired').map((entry) => entry.key);
    expect(historyKeys().filter((key) => key === 'token')).toHaveLength(2);

    expect(ctx.configCenter.purgeHistory('demo-retired', 'token')).toBe(2);
    expect(historyKeys()).not.toContain('token');
    expect(historyKeys()).toContain('label');
    expect(ctx.configCenter.getDb('demo-retired', 'token')).toBe('tok-2');
    // 幂等：再清一次是 0 行
    expect(ctx.configCenter.purgeHistory('demo-retired', 'token')).toBe(0);
  });
});

describe('写入兼容：设置页 / API 写已移除的键', () => {
  it('PUT interaction {mode, frontendTextMaxChars}：mode 静默忽略 + 日志，其余键照常写入', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = await bootWithLegacyRows([]);
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    expect(() => gateway.update('interaction', { mode: 'mock', frontendTextMaxChars: 120 })).not.toThrow();
    expect(ctx.interactionBridge.config.frontendTextMaxChars).toBe(120);
    expect(dbRow(ctx, 'interaction', 'mode')).toBeUndefined();
    expect(warn.mock.calls.some((call) => String(call[0]).includes('忽略写入已移除的配置项 interaction.mode'))).toBe(true);
    // 显式写已移除的取值：如实 400（校验失败），不静默改写
    expect(() => gateway.update('o5-adapter', { dialect: 'strict-mock' })).toThrow(/dialect/);
  });
});

describe('已移除的密钥：serp_search 下线后的 brain-tools.serpApiKey', () => {
  const SECRET_NOW = 'sk-serp-secret-123456';
  const SECRET_OLD = 'sk-serp-old-000000';

  /** 预置旧库 configs 行与 config_history 行，再装 brain（brain-tools 配置面随 brain 注册）。 */
  async function bootBrainWithLegacy(configFile?: string): Promise<Context> {
    const ctx = new Context();
    ctx.configFile = configFile ?? path.join(os.tmpdir(), 'cpm-retired-keys-none', 'no-such-config.json');
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    await ctx.start();
    contexts.push(ctx);
    const db = ctx.sqlite.db;
    const insertConfig = db.prepare(
      'INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, ?)',
    );
    insertConfig.run('brain-tools', 'serpApiKey', JSON.stringify(SECRET_NOW), 3, Date.now());
    insertConfig.run('brain-tools', 'serpSearchEnabled', 'false', 2, Date.now());
    const insertHistory = db.prepare(
      'INSERT INTO config_history (namespace, key, value_json, version, changed_at) VALUES (?, ?, ?, ?, ?)',
    );
    insertHistory.run('brain-tools', 'serpApiKey', JSON.stringify(SECRET_OLD), 2, 1);
    insertHistory.run('brain-tools', 'serpApiKey', JSON.stringify(SECRET_NOW), 3, 2);
    insertHistory.run('brain-tools', 'serpSearchEnabled', 'false', 2, 3);
    insertHistory.run('brain-tools', 'tavilyApiKey', JSON.stringify('tvly-keep-me'), 2, 4);
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    ctx.plugin(brainPlugin, {});
    await tick();
    if (!ctx.brain) throw new Error('brain failed to load');
    return ctx;
  }

  it('旧库：当前行删掉、历史原文清空（非密钥的退役键只删当前行），日志不回显密钥', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = await bootBrainWithLegacy();
    expect(dbRow(ctx, 'brain-tools', 'serpApiKey')).toBeUndefined();
    expect(dbRow(ctx, 'brain-tools', 'serpSearchEnabled')).toBeUndefined();
    const history = ctx.configCenter.history('brain-tools');
    expect(history.some((entry) => entry.key === 'serpApiKey')).toBe(false);
    // 非密钥的退役键：历史留痕保留；其它键的历史不受牵连
    expect(history.some((entry) => entry.key === 'serpSearchEnabled')).toBe(true);
    expect(history.some((entry) => entry.key === 'tavilyApiKey')).toBe(true);
    const logged = warn.mock.calls.map((call) => String(call[0]));
    expect(logged.some((line) => line.includes('brain-tools.serpApiKey') && line.includes('已忽略并清理旧配置'))).toBe(true);
    expect(logged.some((line) => line.includes('brain-tools.serpApiKey') && line.includes('2 条历史值'))).toBe(true);
    expect(logged.join('\n')).not.toContain('sk-serp');
    // 配置面不再有这两个字段，网关历史接口也查不到原文
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    const fields = gateway.describe('brain-tools')?.fields.map((field) => field.key) ?? [];
    expect(fields).not.toContain('serpApiKey');
    expect(fields).not.toContain('serpSearchEnabled');
    expect(JSON.stringify(gateway.history('brain-tools'))).not.toContain('sk-serp');
    // serp_search 工具本身也已不在任务模型工具面
    expect(ctx.brain.toolExecutor.definitions().map((tool) => tool.function.name)).not.toContain('serp_search');
  });

  it('配置文件写了 serpApiKey：按已移除忽略（原因不回显取值）；API 写入静默忽略，其余键照常写入', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = writeConfigFile({ 'brain-tools': { serpApiKey: 'sk-serp-from-file-999', webSearchEnabled: false } });
    const ctx = await bootBrainWithLegacy(file);
    const dropped = ctx.configCenter.droppedFileKeys.filter((item) => item.namespace === 'brain-tools');
    expect(dropped.map((item) => item.key)).toEqual(['serpApiKey']);
    expect(dropped[0]?.reason).toContain('已移除的配置项');
    expect(JSON.stringify(dropped)).not.toContain('sk-serp');
    expect(ctx.configCenter.get('brain-tools', 'webSearchEnabled', true)).toBe(false);

    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    expect(() => gateway.update('brain-tools', { serpApiKey: 'sk-serp-api', readWebTimeoutMs: 9_000 })).not.toThrow();
    expect(dbRow(ctx, 'brain-tools', 'serpApiKey')).toBeUndefined();
    expect(ctx.configCenter.get('brain-tools', 'readWebTimeoutMs', 0)).toBe(9_000);
  });
});
