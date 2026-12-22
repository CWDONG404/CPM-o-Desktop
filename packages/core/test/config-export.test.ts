/**
 * 配置脱敏导出（gateway.exportConfig → GET /api/v1/config/export）单测：
 * - 口径 = 用户真正改过（配置文件提供 / DB version>1）且当前值 ≠ 代码默认值（配置文件 > DB > 默认）；
 *   version=1 的陈旧种子值、锁定项与未注册键不出；
 * - 永远脱敏：secret 键 / 形似凭据的键名 / URL 敏感参数被抹，原值不出现在任何输出里；
 * - 根上 $comment / $redacted / $warnings 说明项；
 * - 回灌：导出文档原样落盘当配置文件，说明项被忽略、留空的密钥不遮住 DB 里已有的值。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { z } from 'zod';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ConfigService } from '../src/services/config';
import {
  ConfigRegistry,
  ConfigurablePlugin,
  createConfigGateway,
  defineConfigSpec,
  resolveSecret,
} from '../src/services/configurable';

const contexts: Context[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

// 伪造的「密钥」（形似真密钥即可触发规则）
const FILE_SECRET = 'sk-file0123456789abcdefghij';
const DB_SECRET = 'sk-db0123456789abcdefghijkl';
const HEADER_SECRET = 'Bearer hdr0123456789abcdef';
const URL_TOKEN = 'urltoken0123456789';

const exportSpec = defineConfigSpec({
  namespace: 'exp',
  label: '导出演示',
  schema: z.object({
    endpoint: z.string(),
    mode: z.enum(['mock', 'core']),
    retries: z.number(),
    protocolVersion: z.string(),
    apiKey: z.string(),
    webhook: z.string(),
    servers: z.array(z.object({ name: z.string(), url: z.string(), enabled: z.boolean(), authHeader: z.string().optional() })),
  }),
  defaults: {
    endpoint: 'http://default',
    mode: 'mock' as const,
    retries: 1,
    protocolVersion: 'v3',
    apiKey: '',
    webhook: '',
    servers: [{ name: 'serp', url: 'https://llm.example.com/mcp?mcp=serp', enabled: false }],
  },
  uiHints: {
    endpoint: { label: '端点', tier: 'common' },
    mode: { label: '模式', tier: 'common' },
    retries: { label: '重试', tier: 'advanced' },
    protocolVersion: { label: '协议版本', tier: 'locked', lockReason: '协议契约' },
    apiKey: { label: '密钥', tier: 'common', secret: true },
    webhook: { label: '回调地址', tier: 'advanced' },
    servers: { label: '服务列表', tier: 'advanced' },
  },
});

class ExportPlugin extends ConfigurablePlugin<typeof exportSpec.schema> {
  constructor(ctx: Context) {
    super(ctx, exportSpec);
  }
}

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-cfg-export-'));
  tmpDirs.push(dir);
  return dir;
}

/** seedRows：ConfigService 载入前预置的 version=1 行（模拟早年 seedDefaults 落库、后来代码默认已变的陈旧种子）。 */
async function createCtx(configFile: string | undefined, seedRows: Record<string, unknown> = {}) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  await ctx.start();
  contexts.push(ctx);
  const insert = ctx.sqlite.db.prepare(
    'INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, 1, ?)',
  );
  for (const [key, value] of Object.entries(seedRows)) insert.run('exp', key, JSON.stringify(value), Date.now());
  const service = new ConfigService(ctx.sqlite.db, configFile);
  const registry = new ConfigRegistry();
  ctx.set('configCenter', service);
  ctx.set('configRegistry', registry);
  const plugin = new ExportPlugin(ctx);
  return { ctx, service, registry, plugin, gateway: createConfigGateway(registry, service) };
}

describe('gateway.exportConfig', () => {
  it('只导出改过且 ≠ 默认值的生效键（文件 > DB）；陈旧种子 / 改回默认 / 锁定项 / 未注册键不出，永远脱敏', async () => {
    const dir = tmpDir();
    const configFile = path.join(dir, 'config.json');
    fs.writeFileSync(
      configFile,
      JSON.stringify({ exp: { endpoint: 'http://from-file', apiKey: FILE_SECRET, retries: 1 } }), // retries 文件值 = 默认 → 不出
    );
    // mode：早年种子 'core'（version=1），代码默认已是 'mock' → 陈旧种子，不算「现在的配置」
    const { service, gateway, plugin } = await createCtx(configFile, { mode: 'core' });
    expect(plugin.config.mode).toBe('core');
    expect(service.dbVersion('exp', 'mode')).toBe(1);
    service.set('exp', 'endpoint', 'http://from-db'); // 被文件遮住
    service.set('exp', 'protocolVersion', 'v9'); // 锁定项 → 不出（绕过网关直写，模拟历史脏值）
    service.set('exp', 'webhook', `https://hooks.example.com/notify?token=${URL_TOKEN}&channel=ops`);
    service.set('exp', 'servers', [
      { name: 'serp', url: 'https://llm.example.com/mcp?mcp=serp', enabled: true, authHeader: HEADER_SECRET },
    ]);
    service.set('ghost-ns', 'apiKey', DB_SECRET); // 未注册 → 不出

    const result = gateway.exportConfig();
    const { document } = result;
    expect(Object.keys(document)).toEqual(['$comment', '$redacted', 'exp']);
    expect(document.exp).toEqual({
      endpoint: 'http://from-file',
      apiKey: '',
      webhook: 'https://hooks.example.com/notify?channel=ops',
      servers: [{ name: 'serp', url: 'https://llm.example.com/mcp?mcp=serp', enabled: true, authHeader: '' }],
    });
    expect(String(document.$comment)).toContain('只含改过');
    expect(result.redactions).toEqual([
      'exp.apiKey',
      'exp.webhook（URL 已去掉查询参数 token）',
      'exp.servers[0].authHeader',
    ]);
    expect(document.$redacted).toEqual(result.redactions);
    expect(String(document.$comment)).toContain('~/.cpm-harness/config.json');
    expect(String(document.$comment)).toContain('配置文件 > 设置页 > 代码默认值');
    const serialized = JSON.stringify(result);
    for (const secret of [FILE_SECRET, DB_SECRET, HEADER_SECRET, URL_TOKEN]) expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('ghost-ns');
    expect(serialized).not.toContain('protocolVersion');

    // 改回默认值（version 递增但值 = 默认）同样不出；再改成非默认才出
    service.set('exp', 'mode', 'mock');
    expect(gateway.exportConfig().document.exp).not.toHaveProperty('mode');
    service.set('exp', 'mode', 'core');
    expect(gateway.exportConfig().document.exp).toMatchObject({ mode: 'core' });
  });

  it('全默认时只剩 $comment；导出不改库、不留版本', async () => {
    const { service, gateway } = await createCtx(path.join(tmpDir(), 'no-such.json'));
    const version = service.namespaceVersion('exp');
    const { document, redactions, warnings } = gateway.exportConfig();
    expect(Object.keys(document)).toEqual(['$comment']);
    expect(redactions).toEqual([]);
    expect(warnings).toEqual([]);
    expect(service.namespaceVersion('exp')).toBe(version);
    expect(service.history('exp')).toEqual([]);
  });

  it('回灌：导出文档落盘当配置文件——说明项被忽略、留空密钥不遮 DB、其余键由文件提供且设置页只读', async () => {
    const dir = tmpDir();
    const source = await createCtx(path.join(dir, 'none.json'));
    source.service.set('exp', 'endpoint', 'http://shared');
    source.service.set('exp', 'apiKey', DB_SECRET);
    source.service.set('exp', 'retries', 2);
    const exported = source.gateway.exportConfig().document;
    const templateFile = path.join(dir, 'template.json');
    fs.writeFileSync(templateFile, `${JSON.stringify(exported, null, 2)}\n`);

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const target = await createCtx(templateFile);
    target.service.set('exp', 'apiKey', 'sk-target0123456789abcdefgh'); // 使用者自己的密钥（设置页）
    expect(warn).not.toHaveBeenCalled();
    expect(target.service.fileNamespaces()).toEqual(['exp']);
    const info = target.gateway.source();
    expect(info.dropped).toEqual([]);
    expect(info.includeErrors).toEqual([]);
    expect(target.plugin.config.endpoint).toBe('http://shared');
    expect(target.plugin.config.retries).toBe(2);
    expect(resolveSecret(target.service, 'exp', 'apiKey', 'CPM_EXPORT_TEST_NO_ENV')).toBe('sk-target0123456789abcdefgh');
    const fields = target.gateway.describe('exp')!.fields;
    expect(fields.find((f) => f.key === 'endpoint')).toMatchObject({ source: 'file', sourceFile: templateFile });
    expect(fields.find((f) => f.key === 'apiKey')!.source).toBe('db');
    expect(() => target.gateway.update('exp', { endpoint: 'http://gui' })).toThrow(/由配置文件 .*template\.json/);
  });
});
