/**
 * 配置文件层（CPM_CONFIG_FILE）单测：
 * - 叠层优先级：配置文件 > 设置页(DB) > 代码默认值（仅文件里写了的键；DB 已有行时文件照样生效）；
 *   文件键不落库种子（seedDefaults 跳过）；
 * - 设置页拒写文件提供的键（ConfigValidationError，中文指路文件路径）；tool-registry 三层开关 / 提示词覆盖同样拒写；
 * - $include：相对路径、嵌套引用、覆盖顺序、循环/缺失/损坏诊断；根上非对象值（$comment 等）静默忽略；
 * - describe 的 source 标记（file / db / default）、逐键 sourceFile（含 $include）与 namespace 级 fileOverrides；
 * - 注册期校验：未知键 / 锁定项 / zod 拒绝的值被剔除并记入 droppedFileKeys，插件 config 不炸；
 *   留空的密钥 / 敏感项静默剔除（回落 DB / 环境变量）；直挂 register 的配置面绑定后同样校验；
 * - 文件缺失 / 非法 JSON 一律空层（fileLoaded=false），绝不拦启动；
 * - resolveSecret 链：文件 > DB > 环境变量（每级空串视为未提供）；
 * - gateway.source() 输出 priority / 路径 / fileLoaded / namespaces / dropped；
 * - vitest 环境隔离：CPM_CONFIG_FILE 指向不存在的文件，测试绝不读开发机 ~/.cpm-harness/config.json。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { z } from 'zod';
import { ConfigValidationError } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ConfigService, ENV_CONFIG_FILE } from '../src/services/config';
import {
  ConfigRegistry,
  ConfigurablePlugin,
  createConfigGateway,
  defineConfigSpec,
  resolveSecret,
} from '../src/services/configurable';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as toolRegistryPlugin from '../src/plugins/tool-registry';
import { createToolAdminGateway } from '../src/plugins/tool-registry';

const contexts: Context[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.CFG_TEST_SECRET;
  vi.restoreAllMocks();
});

function writeConfigFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-cfgfile-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, content);
  return file;
}

function writeConfigTree(files: Record<string, string>): { dir: string; root: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-cfgtree-'));
  tmpDirs.push(dir);
  for (const [relativePath, content] of Object.entries(files)) {
    const file = path.join(dir, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return { dir, root: path.join(dir, 'config.json') };
}

const demoSpec = defineConfigSpec({
  namespace: 'demo',
  label: '演示面',
  schema: z.object({
    endpoint: z.string().min(1),
    retries: z.number().int().min(0).max(5),
    mode: z.enum(['a', 'b']),
    protocolVersion: z.string(),
    apiKey: z.string(),
    /** 未标 secret 但键名形似凭据（对照 interaction.amapJsApiKey）。 */
    browserApiKey: z.string(),
  }),
  defaults: {
    endpoint: 'http://default',
    retries: 1,
    mode: 'a' as const,
    protocolVersion: 'v3',
    apiKey: '',
    browserApiKey: '',
  },
  uiHints: {
    endpoint: { label: '端点', tier: 'common' },
    retries: { label: '重试', tier: 'advanced' },
    mode: { label: '模式', tier: 'common' },
    protocolVersion: { label: '协议版本', tier: 'locked', lockReason: '协议契约' },
    apiKey: { label: '密钥', tier: 'common', secret: true },
    browserApiKey: { label: '浏览器 Key', tier: 'advanced' },
  },
});

class DemoPlugin extends ConfigurablePlugin<typeof demoSpec.schema> {
  constructor(ctx: Context) {
    super(ctx, demoSpec);
  }
}

/**
 * dbRows：在 ConfigService 载入前预置的 configs 行（模拟「设置页早已保存过、现在才放配置文件」）。
 */
async function createCtx(
  configFile: string | undefined,
  dbRows: Record<string, unknown> = {},
): Promise<{ ctx: Context; plugin: DemoPlugin; service: ConfigService; registry: ConfigRegistry }> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  await ctx.start();
  contexts.push(ctx);
  const insert = ctx.sqlite.db.prepare(
    'INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, ?)',
  );
  for (const [key, value] of Object.entries(dbRows)) insert.run('demo', key, JSON.stringify(value), 3, Date.now());
  const service = new ConfigService(ctx.sqlite.db, configFile);
  const registry = new ConfigRegistry();
  ctx.set('configCenter', service);
  ctx.set('configRegistry', registry);
  const plugin = new DemoPlugin(ctx);
  return { ctx, plugin, service, registry };
}

describe('单文件配置层：叠层与来源', () => {
  it('文件 > DB > 默认值；文件键不落库种子；describe 来源 file/db', async () => {
    const file = writeConfigFile(JSON.stringify({ demo: { endpoint: 'http://file', retries: 3 } }));
    const { plugin, service, registry } = await createCtx(file);
    expect(service.fileLoaded).toBe(true);
    expect(plugin.config.endpoint).toBe('http://file');
    expect(plugin.config.retries).toBe(3);
    expect(plugin.config.mode).toBe('a'); // 默认值
    // 文件键未落库；默认键已种子
    expect(service.hasDb('demo', 'endpoint')).toBe(false);
    expect(service.hasDb('demo', 'mode')).toBe(true);

    const before = registry.describe('demo', service)!;
    expect(before.fileOverrides).toBe(true);
    const fieldOf = (key: string) => before.fields.find((f) => f.key === key)!;
    expect(fieldOf('endpoint').source).toBe('file');
    expect(fieldOf('endpoint').sourceFile).toBe(file);
    expect(fieldOf('mode').source).toBe('db'); // 种子落库即 db
    expect(fieldOf('mode').sourceFile).toBeUndefined();
    // 文件没写的键照旧由设置页管理
    createConfigGateway(registry, service).update('demo', { mode: 'b' });
    expect(plugin.config.mode).toBe('b');
    expect(plugin.config.endpoint).toBe('http://file');
  });

  it('DB 已有行（设置页早保存过）时文件仍生效；文件没写的键仍取 DB', async () => {
    const file = writeConfigFile(JSON.stringify({ demo: { endpoint: 'http://file' } }));
    const { plugin, service, registry } = await createCtx(file, { endpoint: 'http://db', retries: 4 });
    expect(service.hasDb('demo', 'endpoint')).toBe(true);
    expect(service.getDb('demo', 'endpoint')).toBe('http://db');
    expect(service.get('demo', 'endpoint', 'fallback')).toBe('http://file');
    expect(service.getNamespace('demo')).toMatchObject({ endpoint: 'http://file', retries: 4 });
    expect(plugin.config.endpoint).toBe('http://file');
    expect(plugin.config.retries).toBe(4);
    const fields = registry.describe('demo', service)!.fields;
    expect(fields.find((f) => f.key === 'endpoint')).toMatchObject({ value: 'http://file', source: 'file', sourceFile: file });
    expect(fields.find((f) => f.key === 'retries')).toMatchObject({ value: 4, source: 'db' });
    // 不在 fileValues/getFile 里出现原型链上的键
    expect(service.get('demo', 'toString', 'fallback')).toBe('fallback');
    expect(service.hasFile('demo', 'toString')).toBe(false);
  });

  it('设置页拒写文件提供的键：400 类报错指明字段中文名 + 文件路径，整批不落库', async () => {
    const file = writeConfigFile(JSON.stringify({ demo: { endpoint: 'http://file', retries: 3 } }));
    const { plugin, service, registry } = await createCtx(file);
    const gateway = createConfigGateway(registry, service);
    const versionBefore = service.namespaceVersion('demo');

    let caught: unknown;
    try {
      gateway.update('demo', { endpoint: 'http://gui' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConfigValidationError);
    const message = (caught as Error).message;
    expect(message).toContain('「端点」');
    expect(message).toContain(file);
    expect(message).toContain('demo.endpoint');
    expect(message).toContain('配置文件优先于设置页');
    expect(message).toContain('重启');

    // 混合请求（文件键 + 普通键）整体拒写，普通键也不落库
    expect(() => gateway.update('demo', { mode: 'b', retries: 2 })).toThrow(/「重试」/);
    expect(service.get('demo', 'mode', '')).toBe('a');
    expect(service.namespaceVersion('demo')).toBe(versionBefore);
    // 多个文件键一并列出
    expect(() => gateway.update('demo', { endpoint: 'x', retries: 2 })).toThrow(/「端点」「重试」由配置文件/);
    expect(plugin.config.endpoint).toBe('http://file');
  });

  it('无文件 / 非法 JSON：空层、fileLoaded=false、插件照常用默认值', async () => {
    const missing = await createCtx(path.join(os.tmpdir(), 'cpm-no-such-config.json'));
    expect(missing.service.fileLoaded).toBe(false);
    expect(missing.plugin.config.endpoint).toBe('http://default');
    expect(missing.registry.describe('demo', missing.service)!.fileOverrides).toBeUndefined();

    const broken = await createCtx(writeConfigFile('{ not json'));
    expect(broken.service.fileLoaded).toBe(false);
    expect(broken.plugin.config.endpoint).toBe('http://default');
  });
});

describe('配置文件层：$include 拆分配置', () => {
  it('相对路径和嵌套 include 按顺序合并，当前文件优先级最高；describe.sourceFile 指向实际提供值的文件', async () => {
    const tree = writeConfigTree({
      'config.json': JSON.stringify({
        $include: ['./base.json', './parts/foreground.json'],
        demo: { retries: 4 },
      }),
      'base.json': JSON.stringify({ demo: { endpoint: 'http://base', retries: 2, mode: 'a', browserApiKey: 'map-key' } }),
      'parts/foreground.json': JSON.stringify({
        $include: ['../base.json'],
        demo: { endpoint: 'http://foreground', mode: 'b' },
      }),
    });
    const { plugin, service, registry } = await createCtx(tree.root);

    expect(plugin.config).toMatchObject({
      endpoint: 'http://foreground',
      retries: 4,
      mode: 'b',
    });
    expect(service.fileNamespaces()).toEqual(['demo']);
    const sourceFileOf = (key: string) => registry.describe('demo', service)!.fields.find((f) => f.key === key)!.sourceFile;
    expect(sourceFileOf('retries')).toBe(path.join(tree.dir, 'config.json')); // 根文件覆盖全部 include
    expect(sourceFileOf('endpoint')).toBe(path.join(tree.dir, 'parts/foreground.json')); // 后项覆盖前项
    expect(sourceFileOf('mode')).toBe(path.join(tree.dir, 'parts/foreground.json'));
    expect(sourceFileOf('browserApiKey')).toBe(path.join(tree.dir, 'base.json')); // 只有公共文件提供
    expect(sourceFileOf('apiKey')).toBeUndefined();
    expect(service.fileSourceOf('demo', 'retries')).toBe(path.join(tree.dir, 'config.json'));
    // 拒写报错指向具体 include 文件
    expect(() => createConfigGateway(registry, service).update('demo', { endpoint: 'x' })).toThrow(
      path.join(tree.dir, 'parts/foreground.json'),
    );

    const source = createConfigGateway(registry, service).source();
    expect(source.fileLoaded).toBe(true);
    expect(source.loadedFiles).toEqual([
      path.join(tree.dir, 'config.json'),
      path.join(tree.dir, 'base.json'),
      path.join(tree.dir, 'parts/foreground.json'),
    ]);
    expect(source.includeErrors).toEqual([]);
  });

  it('循环、缺失、损坏和非法 include 项只跳过并进入诊断，不阻断其余配置', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tree = writeConfigTree({
      'config.json': JSON.stringify({
        $include: ['./parts/background.json', './missing.json', './broken.json', 42],
        demo: { endpoint: 'http://root' },
      }),
      'parts/background.json': JSON.stringify({
        $include: ['../config.json'],
        demo: { retries: 3 },
      }),
      'broken.json': '{ not json',
    });
    const { plugin, service, registry } = await createCtx(tree.root);

    expect(plugin.config.endpoint).toBe('http://root');
    expect(plugin.config.retries).toBe(3);
    expect(service.fileLoaded).toBe(true);

    const source = createConfigGateway(registry, service).source();
    expect(source.loadedFiles).toEqual([
      path.join(tree.dir, 'config.json'),
      path.join(tree.dir, 'parts/background.json'),
    ]);
    expect(source.includeErrors.map((entry) => entry.reason)).toEqual([
      '检测到循环引用',
      '文件不存在',
      expect.stringContaining('读取或解析失败'),
      '$include[3] 必须是非空字符串',
    ]);
    expect(warn).toHaveBeenCalledTimes(4);
  });
});

describe('单文件配置层：注册期校验', () => {
  it('未知键 / 锁定项 / 非法值被剔除并记录，其余文件键仍生效，config 不炸', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = writeConfigFile(
      JSON.stringify({
        demo: { endpoint: 'http://file', retries: 99, mode: 'zzz', protocolVersion: 'v9', ghost: 1 },
        'no-such-namespace': { x: 1 },
      }),
    );
    const { plugin, service, registry } = await createCtx(file);
    expect(() => plugin.config).not.toThrow();
    expect(plugin.config.endpoint).toBe('http://file'); // 合法文件键保留
    expect(plugin.config.retries).toBe(1); // 非法值 → 默认值（且已落库种子）
    expect(plugin.config.mode).toBe('a');
    expect(plugin.config.protocolVersion).toBe('v3'); // 锁定项不可由文件覆盖
    expect(service.hasDb('demo', 'retries')).toBe(true);

    const droppedKeys = service.droppedFileKeys.filter((d) => d.namespace === 'demo').map((d) => d.key).sort();
    expect(droppedKeys).toEqual(['ghost', 'mode', 'protocolVersion', 'retries']);
    expect(warn).toHaveBeenCalledTimes(4);
    // 未注册的 namespace 原样保留在文件层（可能是别的插件的），不算丢弃
    expect(service.fileNamespaces()).toContain('no-such-namespace');

    const info = createConfigGateway(registry, service).source();
    expect(info.priority).toBe('file-first');
    expect(info.configFile).toBe(file);
    expect(info.fileLoaded).toBe(true);
    expect(info.loadedFiles).toEqual([file]);
    expect(info.includeErrors).toEqual([]);
    expect(info.dropped.map((d) => `${d.namespace}.${d.key}`).sort()).toEqual([
      'demo.ghost',
      'demo.mode',
      'demo.protocolVersion',
      'demo.retries',
    ]);
  });
});

describe('单文件配置层：密钥链', () => {
  it('resolveSecret：文件 > DB > 环境变量；文件密钥在 describe 里脱敏且标 file 来源', async () => {
    const file = writeConfigFile(JSON.stringify({ demo: { apiKey: 'file-secret-1234' } }));
    const { service, registry } = await createCtx(file, { apiKey: 'db-secret' });
    process.env.CFG_TEST_SECRET = 'env-secret';
    expect(resolveSecret(service, 'demo', 'apiKey', 'CFG_TEST_SECRET')).toBe('file-secret-1234');

    const field = registry.describe('demo', service)!.fields.find((f) => f.key === 'apiKey')!;
    expect(field.kind).toBe('secret');
    expect(field.value).toEqual({ set: true, masked: 'fil***234' });
    expect(field.source).toBe('file');
    expect(field.sourceFile).toBe(file);
    expect(JSON.stringify(registry.describe('demo', service))).not.toContain('file-secret-1234');
    // 文件提供的密钥同样拒写
    expect(() => createConfigGateway(registry, service).update('demo', { apiKey: 'gui-secret' })).toThrow(ConfigValidationError);
  });

  it('resolveSecret：文件没写 → DB；DB 为空串 → 环境变量；全空 → undefined（每级 trim）', async () => {
    const { service } = await createCtx(writeConfigFile(JSON.stringify({ demo: { endpoint: 'http://file' } })));
    expect(resolveSecret(service, 'demo', 'apiKey', 'CFG_TEST_SECRET')).toBeUndefined(); // 种子 '' 视为未提供
    process.env.CFG_TEST_SECRET = '  env-secret  ';
    expect(resolveSecret(service, 'demo', 'apiKey', 'CFG_TEST_SECRET')).toBe('env-secret');
    service.set('demo', 'apiKey', '  db-secret ');
    expect(resolveSecret(service, 'demo', 'apiKey', 'CFG_TEST_SECRET')).toBe('db-secret');
    service.set('demo', 'apiKey', '   ');
    expect(resolveSecret(service, 'demo', 'apiKey', 'CFG_TEST_SECRET')).toBe('env-secret');
    process.env.CFG_TEST_SECRET = '';
    expect(resolveSecret(service, 'demo', 'apiKey', 'CFG_TEST_SECRET')).toBeUndefined();
    expect(resolveSecret(undefined, 'demo', 'apiKey', 'CFG_TEST_SECRET')).toBeUndefined();
  });

  it('文件里留空的密钥 / 敏感项被静默忽略：回落 DB / 环境变量，不告警、不进 dropped、设置页仍可写', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = writeConfigFile(
      JSON.stringify({ demo: { apiKey: '', browserApiKey: ' ', endpoint: 'http://file' } }),
    );
    const { plugin, service, registry } = await createCtx(file, { apiKey: 'db-secret', browserApiKey: 'db-map-key' });
    expect(warn).not.toHaveBeenCalled();
    expect(service.droppedFileKeys).toEqual([]);
    expect(service.hasFile('demo', 'apiKey')).toBe(false);
    expect(service.hasFile('demo', 'browserApiKey')).toBe(false);
    expect(service.hasFile('demo', 'endpoint')).toBe(true);
    expect(resolveSecret(service, 'demo', 'apiKey', 'CFG_TEST_SECRET')).toBe('db-secret');
    expect(plugin.config.browserApiKey).toBe('db-map-key');
    const fields = registry.describe('demo', service)!.fields;
    expect(fields.find((f) => f.key === 'apiKey')!.source).toBe('db');
    expect(fields.find((f) => f.key === 'browserApiKey')!.source).toBe('db');
    // 被忽略的键不算「文件提供」：设置页照常可写
    createConfigGateway(registry, service).update('demo', { apiKey: 'gui-secret' });
    expect(resolveSecret(service, 'demo', 'apiKey', 'CFG_TEST_SECRET')).toBe('gui-secret');

    // DB 也没有时回落环境变量
    const second = await createCtx(writeConfigFile(JSON.stringify({ demo: { apiKey: '' } })));
    process.env.CFG_TEST_SECRET = 'env-secret';
    expect(resolveSecret(second.service, 'demo', 'apiKey', 'CFG_TEST_SECRET')).toBe('env-secret');
    expect(second.registry.describe('demo', second.service)!.fileOverrides).toBeUndefined(); // 只剩空密钥 → 该 ns 不算文件提供
  });
});

describe('单文件配置层：根上说明项与直挂配置面', () => {
  it('根上非对象值（$comment 字符串 / $redacted 数组 / 数字）静默忽略，不告警、不进诊断', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = writeConfigFile(
      JSON.stringify({
        $comment: '说明文字：放到 ~/.cpm-harness/config.json 后重启',
        $redacted: ['demo.apiKey'],
        $warnings: ['demo.endpoint：含邮箱地址'],
        stray: 42,
        demo: { endpoint: 'http://file' },
      }),
    );
    const { plugin, service, registry } = await createCtx(file);
    expect(plugin.config.endpoint).toBe('http://file');
    expect(service.fileNamespaces()).toEqual(['demo']);
    const info = createConfigGateway(registry, service).source();
    expect(info.includeErrors).toEqual([]);
    expect(info.dropped).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('直挂 register 的配置面（executor / tool-registry 行为开关同款）绑定配置中心后也校验文件层', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const file = writeConfigFile(
      JSON.stringify({ direct: { autoApprove: 'false', ghost: 1 }, 'direct-late': { limit: -1, label: 'ok' } }),
    );
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    await ctx.start();
    contexts.push(ctx);
    const service = new ConfigService(ctx.sqlite.db, file);
    const registry = new ConfigRegistry();
    ctx.set('configCenter', service);
    ctx.set('configRegistry', registry);
    // 绑定前直挂：暂不校验
    registry.register(
      defineConfigSpec({
        namespace: 'direct',
        label: '直挂面',
        schema: z.object({ autoApprove: z.boolean() }),
        defaults: { autoApprove: false },
        uiHints: { autoApprove: { label: '自动批准', tier: 'common' } },
      }),
    );
    expect(service.get('direct', 'autoApprove', false)).toBe('false');
    // 任一 ConfigurablePlugin 构造即绑定 → 补校验已注册的直挂面
    new DemoPlugin(ctx);
    expect(service.get('direct', 'autoApprove', false)).toBe(false);
    // 绑定后才直挂的面：注册即校验
    registry.register(
      defineConfigSpec({
        namespace: 'direct-late',
        label: '后挂面',
        schema: z.object({ limit: z.number().min(0), label: z.string() }),
        defaults: { limit: 1, label: 'x' },
        uiHints: { limit: { label: '上限', tier: 'common' }, label: { label: '标签', tier: 'common' } },
      }),
    );
    expect(service.get('direct-late', 'limit', 1)).toBe(1);
    expect(service.get('direct-late', 'label', 'x')).toBe('ok');
    expect(service.droppedFileKeys.map((d) => `${d.namespace}.${d.key}`).sort()).toEqual([
      'direct-late.limit',
      'direct.autoApprove',
      'direct.ghost',
    ]);
    expect(warn).toHaveBeenCalledTimes(3);
  });
});

describe('单文件配置层：工具管理写入口拒写', () => {
  async function createToolCtx(configFile: string): Promise<Context> {
    const dynamicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-cfgfile-tools-'));
    tmpDirs.push(dynamicDir);
    const ctx = new Context();
    ctx.configFile = configFile;
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(configCenterPlugin);
    ctx.plugin(toolRegistryPlugin, { dynamicDir, watch: false });
    await ctx.start();
    contexts.push(ctx);
    return ctx;
  }

  it('tools.switchOverrides / descriptionOverrides 由配置文件提供时 setSwitches / setDescription 拒写', async () => {
    const file = writeConfigFile(
      JSON.stringify({
        tools: {
          switchOverrides: { web_search: { frontend: false, background: true, skill: true } },
          descriptionOverrides: { web_search: '文件里的提示词' },
        },
      }),
    );
    const ctx = await createToolCtx(file);
    const gateway = createToolAdminGateway(ctx.toolRegistry);
    expect(gateway.getSwitches('web_search')).toMatchObject({ frontend: false, background: true });
    expect(gateway.getDescription('web_search').descriptionOverride).toBe('文件里的提示词');
    expect(() => gateway.setSwitches('web_search', { frontend: true, background: true, skill: true })).toThrow(
      ConfigValidationError,
    );
    expect(() => gateway.setSwitches('other_tool', { frontend: true, background: false, skill: true })).toThrow(
      /「三层开关覆盖」由配置文件 .* 的 tools\.switchOverrides 提供（配置文件优先于设置页）/,
    );
    expect(() => gateway.setDescription('web_search', { description: '新文案' })).toThrow(/「description 覆盖」/);
    // 未落库、生效值不变
    expect(ctx.configCenter.hasDb('tools', 'switchOverrides')).toBe(false);
    expect(gateway.getSwitches('web_search').frontend).toBe(false);
  });

  it('文件只提供其一时，另一个照常可写', async () => {
    const file = writeConfigFile(JSON.stringify({ tools: { descriptionOverrides: { web_search: '文件文案' } } }));
    const ctx = await createToolCtx(file);
    const gateway = createToolAdminGateway(ctx.toolRegistry);
    expect(gateway.setSwitches('web_search', { frontend: false, background: true, skill: false })).toMatchObject({
      name: 'web_search',
      frontend: false,
    });
    expect(ctx.configCenter.getDb('tools', 'switchOverrides')).toMatchObject({ web_search: { frontend: false, skill: false } });
    expect(() => gateway.setDescription('web_search', { description: '' })).toThrow(ConfigValidationError);
  });
});

describe('vitest 环境隔离', () => {
  it('CPM_CONFIG_FILE 指向不存在的文件：config-center 不读开发机 ~/.cpm-harness/config.json', async () => {
    const isolated = process.env[ENV_CONFIG_FILE];
    expect(isolated).toBeDefined();
    expect(fs.existsSync(isolated!)).toBe(false);
    expect(isolated).not.toBe(path.join(os.homedir(), '.cpm-harness', 'config.json'));
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(configCenterPlugin);
    await ctx.start();
    contexts.push(ctx);
    expect(ctx.configCenter.configFile).toBe(isolated);
    expect(ctx.configCenter.fileLoaded).toBe(false);
    expect(ctx.configCenter.fileNamespaces()).toEqual([]);
  });
});
