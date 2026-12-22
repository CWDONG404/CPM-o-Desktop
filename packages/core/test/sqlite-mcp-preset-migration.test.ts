/**
 * v24 MCP 预置迁移（旧库升级路径；全部用临时库，不碰 data/harness.db）：
 * - mcp.servers 从未改过的种子行（version=1）删除，启动后按新默认重种（只剩 stdio 型 browser）；
 * - 用户改过的 servers（version>1）只剔除 url 指向旧聚合网关的条目，其余条目 / 顺序不动；版本号 +1、记一条
 *   config_history（设置页历史抽屉看得到），并打一条 info 日志列出被剔除的 server 名字与数量；
 * - 旧 mcp.apiKey（旧网关密钥）当前值与 config_history 历史原文一并删除，其它键的历史不受牵连；
 * - 值不是合法 JSON 数组的脏行原样跳过，迁移照常完成（不拦启动）。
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
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as mcpPlugin from '../src/plugins/mcp';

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

const legacyUrl = (param: string): string => `https://${LEGACY_GATEWAY_HOST}/llm/mcp?mcp=${param}`;

const BROWSER = {
  name: 'browser',
  label: '浏览器操作（Playwright MCP）',
  url: '',
  enabled: false,
  command: 'npx',
  args: ['-y', '@playwright/mcp@latest', '--browser', 'chrome'],
};

/** 旧版首启种子的形状：browser + 指向旧网关的 HTTP 预置（节选）。 */
const LEGACY_SEED = [
  BROWSER,
  { name: 'ragit-serp', label: 'Ragit Google Search', url: legacyUrl('ragit-serp'), enabled: false },
  { name: 'weatherapi', label: 'WeatherAPI', url: legacyUrl('weatherapi'), enabled: false },
  { name: 'exa', label: 'Exa Search', url: legacyUrl('dashboard.exa.ai'), enabled: false },
];

interface Row {
  namespace: string;
  key: string;
  valueJson: string;
  version: number;
}

/** 按真实迁移脚本造一个 v23 库（升级前状态），再塞入旧行与历史行。 */
function makeV23Database(rows: Row[], history: Row[] = []): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-v23-mcp-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'harness.db');
  const db = new Database(file);
  sqliteVec.load(db);
  for (let version = 0; version < 23; version++) db.exec(MIGRATIONS[version]!);
  db.pragma('user_version = 23');
  const insertConfig = db.prepare(
    'INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, 1)',
  );
  for (const row of rows) insertConfig.run(row.namespace, row.key, row.valueJson, row.version);
  const insertHistory = db.prepare(
    'INSERT INTO config_history (namespace, key, value_json, version, changed_at) VALUES (?, ?, ?, ?, 1)',
  );
  for (const row of history) insertHistory.run(row.namespace, row.key, row.valueJson, row.version);
  db.close();
  return file;
}

async function migrate(file: string): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: file });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

function configRow(ctx: Context, namespace: string, key: string): { value_json: string; version: number } | undefined {
  return ctx.sqlite.db
    .prepare('SELECT value_json, version FROM configs WHERE namespace = ? AND key = ?')
    .get(namespace, key) as { value_json: string; version: number } | undefined;
}

function historyKeys(ctx: Context): string[] {
  return (ctx.sqlite.db.prepare('SELECT namespace, key FROM config_history ORDER BY id').all() as Array<{
    namespace: string;
    key: string;
  }>).map((row) => `${row.namespace}.${row.key}`);
}

const servers = (value: unknown, version: number): Row => ({
  namespace: 'mcp',
  key: 'servers',
  valueJson: JSON.stringify(value),
  version,
});

describe('SQLite v24 MCP 预置迁移', () => {
  it('从未改过的 servers 种子行删除，启动后按新默认重种（只剩 browser）', async () => {
    const file = makeV23Database([servers(LEGACY_SEED, 1)]);
    const migrated = await migrate(file);
    expect(migrated.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(configRow(migrated, 'mcp', 'servers')).toBeUndefined();
    await migrated.stop();
    contexts.splice(contexts.indexOf(migrated), 1);

    // 同一个库按正常启动装配置中心 + mcp：缺失键按新默认补种
    const ctx = new Context();
    ctx.configFile = path.join(path.dirname(file), 'no-such-config.json');
    ctx.plugin(SqliteService, { path: file });
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    ctx.plugin(mcpPlugin, { createTransport: () => { throw new Error('本测不连接'); } });
    await ctx.start();
    contexts.push(ctx);
    expect(ctx.mcp.listServers().map((view) => view.name)).toEqual(['browser']);
    expect(JSON.parse(configRow(ctx, 'mcp', 'servers')?.value_json ?? 'null')).toEqual([BROWSER]);
  });

  it('用户改过的 servers：只剔除指向旧网关的条目，其余条目与顺序保留；版本号 +1 并记入配置历史', async () => {
    const custom = { name: 'mine', label: '自建', url: 'https://mcp.example.com/mcp', enabled: true, authHeader: 'Bearer x' };
    const local = { name: 'local', label: '本机', url: '', enabled: true, command: 'node', args: ['srv.mjs'] };
    const userList = [
      { ...BROWSER, enabled: true },
      { name: 'weatherapi', label: 'WeatherAPI', url: legacyUrl('weatherapi'), enabled: true },
      custom,
      { name: 'my-gw', label: '自加的旧网关', url: legacyUrl('my-tool').toUpperCase(), enabled: true },
      local,
    ];
    const migrated = await migrate(makeV23Database([servers(userList, 5)]));
    const row = configRow(migrated, 'mcp', 'servers');
    expect(row?.version).toBe(6);
    expect(JSON.parse(row?.value_json ?? 'null')).toEqual([{ ...BROWSER, enabled: true }, custom, local]);
    const history = migrated.sqlite.db
      .prepare(`SELECT value_json, version FROM config_history WHERE namespace = 'mcp' AND key = 'servers' ORDER BY id DESC LIMIT 1`)
      .get() as { value_json: string; version: number };
    expect(history.version).toBe(6);
    expect(JSON.parse(history.value_json)).toEqual([{ ...BROWSER, enabled: true }, custom, local]);
  });

  it('用户改过但全是旧网关条目：写回空数组（尊重用户删掉 browser 的选择，不再补种）', async () => {
    const onlyLegacy = LEGACY_SEED.slice(1).map((entry) => ({ ...entry, enabled: true }));
    const migrated = await migrate(makeV23Database([servers(onlyLegacy, 2)]));
    expect(JSON.parse(configRow(migrated, 'mcp', 'servers')?.value_json ?? 'null')).toEqual([]);
  });

  it('空清单（本发行没预置过聚合网关）：v24 显式短路，什么都不动——不退化成 LIKE \'%%\' 匹配全部', async () => {
    // 这一条钉住「把旧网关主机名挪进内部数据层」之后公开版的形态：清单为空时，哪怕库里真有
    // 看起来像旧预置的条目，也一律不碰（空清单绝不能被当成「匹配任意 url」）
    setLegacyMcpGatewayHostsForTests([]);
    const looksLegacy = [
      BROWSER,
      { name: 'ragit-serp', label: 'Ragit Google Search', url: legacyUrl('ragit-serp'), enabled: true },
      { name: 'mine', label: '自建', url: 'https://mcp.example.com/mcp', enabled: true },
    ];
    const migrated = await migrate(makeV23Database([servers(looksLegacy, 5), { namespace: 'mcp', key: 'apiKey', valueJson: JSON.stringify('sk-legacy'), version: 2 }]));
    expect(migrated.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    // 用户列表一条不少、顺序不动、版本号不动
    const row = configRow(migrated, 'mcp', 'servers');
    expect(JSON.parse(row?.value_json ?? 'null')).toEqual(looksLegacy);
    expect(row?.version).toBe(5);
    // version=1 的种子行与 apiKey 也不碰（这两步同样只在真预置过的发行上才有意义）
    expect(configRow(migrated, 'mcp', 'apiKey')?.value_json).toBe(JSON.stringify('sk-legacy'));
  });

  it('种子行（version=1）在空清单下同样保留：短路发生在删除之前', async () => {
    setLegacyMcpGatewayHostsForTests([]);
    const migrated = await migrate(makeV23Database([servers(LEGACY_SEED, 1)]));
    expect(JSON.parse(configRow(migrated, 'mcp', 'servers')?.value_json ?? 'null')).toEqual(LEGACY_SEED);
    expect(configRow(migrated, 'mcp', 'servers')?.version).toBe(1);
  });

  it('主机名形状校验：带引号 / 通配符的值一律拒绝（它们会被拼进 SQL 的 LIKE 字面量）', () => {
    for (const bad of ["a'b", 'a%b', 'a_b', 'a b', "'; DROP TABLE configs; --"]) {
      expect(() => setLegacyMcpGatewayHostsForTests([bad]), bad).toThrow(/只能用字母、数字/);
    }
    expect(() => setLegacyMcpGatewayHostsForTests(['ok-host.example.com'])).not.toThrow();
  });

  it('没有旧网关条目的用户列表原样不动（不改 updated_at）', async () => {
    const untouched = [BROWSER, { name: 'mine', label: '自建', url: 'https://mcp.example.com/mcp', enabled: true }];
    const migrated = await migrate(makeV23Database([servers(untouched, 3)]));
    const row = migrated.sqlite.db
      .prepare("SELECT value_json, updated_at FROM configs WHERE namespace = 'mcp' AND key = 'servers'")
      .get() as { value_json: string; updated_at: number };
    expect(row.value_json).toBe(JSON.stringify(untouched));
    expect(row.updated_at).toBe(1);
  });

  it('脏值（非 JSON / 非数组）原样跳过，迁移照常完成', async () => {
    const migrated = await migrate(
      makeV23Database([
        { namespace: 'mcp', key: 'servers', valueJson: `not-json ${LEGACY_GATEWAY_HOST}`, version: 4 },
        { namespace: 'mcp-other', key: 'servers', valueJson: JSON.stringify({ url: legacyUrl('x') }), version: 2 },
      ]),
    );
    expect(migrated.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(configRow(migrated, 'mcp', 'servers')?.value_json).toBe(`not-json ${LEGACY_GATEWAY_HOST}`);
    expect(configRow(migrated, 'mcp-other', 'servers')?.value_json).toBe(JSON.stringify({ url: legacyUrl('x') }));
  });

  it('旧 mcp.apiKey（旧网关密钥）：当前值与历史原文删除，其它键的当前值与历史不动', async () => {
    const migrated = await migrate(
      makeV23Database(
        [
          { namespace: 'mcp', key: 'apiKey', valueJson: JSON.stringify('sk-old-gateway-key'), version: 3 },
          { namespace: 'mcp', key: 'prewarm', valueJson: 'false', version: 2 },
          { namespace: 'brain', key: 'apiKey', valueJson: JSON.stringify('sk-brain'), version: 2 },
        ],
        [
          { namespace: 'mcp', key: 'apiKey', valueJson: JSON.stringify('sk-older'), version: 2 },
          { namespace: 'mcp', key: 'apiKey', valueJson: JSON.stringify('sk-old-gateway-key'), version: 3 },
          { namespace: 'mcp', key: 'prewarm', valueJson: 'false', version: 2 },
          { namespace: 'brain', key: 'apiKey', valueJson: JSON.stringify('sk-brain'), version: 2 },
        ],
      ),
    );
    expect(configRow(migrated, 'mcp', 'apiKey')).toBeUndefined();
    expect(configRow(migrated, 'mcp', 'prewarm')?.value_json).toBe('false');
    expect(configRow(migrated, 'brain', 'apiKey')?.value_json).toBe(JSON.stringify('sk-brain'));
    expect(historyKeys(migrated)).toEqual(['mcp.prewarm', 'brain.apiKey']);
  });
});
