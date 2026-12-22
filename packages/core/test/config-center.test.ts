/**
 * 配置中心单测：ConfigService（set/get/版本/历史/种子）、ConfigRegistry 枚举、
 * 网关 zod 校验拒绝 / 锁定字段拒写、ConfigurablePlugin 热生效、
 * secret 字段（resolveSecret 优先级 / describe 脱敏 / PUT 空串清除回退 env）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { z } from 'zod';
import { ConfigValidationError, ConfigNamespaceNotFoundError } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import {
  ConfigRegistry,
  createConfigGateway,
  defineConfigSpec,
  maskSecret,
  resolveSecret,
} from '../src/services/configurable';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as searchPlugin from '../src/plugins/search';

const contexts: Context[] = [];

async function createTestContext(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

const demoSpec = defineConfigSpec({
  namespace: 'demo',
  label: '演示',
  schema: z.object({
    endpoint: z.string().min(1),
    rounds: z.number().int().min(1),
    enabled: z.boolean(),
    mode: z.enum(['fast', 'slow']),
    segments: z.array(z.string()),
    extras: z.record(z.unknown()),
    lockedField: z.string(),
  }),
  defaults: {
    endpoint: 'http://localhost',
    rounds: 3,
    enabled: true,
    mode: 'fast' as const,
    segments: [],
    extras: {} as Record<string, unknown>,
    lockedField: 'fixed',
  },
  uiHints: {
    endpoint: { label: '端点', tier: 'common' },
    rounds: { label: '轮数', tier: 'advanced' },
    enabled: { label: '开关', tier: 'common' },
    mode: { label: '模式', tier: 'common' },
    segments: { label: '段落', tier: 'common' },
    extras: { label: '附加', tier: 'advanced' },
    lockedField: { label: '锁定', tier: 'locked', lockReason: '协议契约' },
  },
});

describe('ConfigService', () => {
  it('set/get 落库、版本自增、历史留痕', async () => {
    const ctx = await createTestContext();
    const service = ctx.configCenter;
    expect(service.get('ns', 'k', 'fallback')).toBe('fallback');
    expect(service.set('ns', 'k', { a: 1 })).toBe(1);
    expect(service.set('ns', 'k', { a: 2 })).toBe(2);
    expect(service.get('ns', 'k', null)).toEqual({ a: 2 });
    expect(service.namespaceVersion('ns')).toBe(2);
    const history = service.history('ns');
    expect(history).toHaveLength(2);
    expect(history[0]?.version).toBe(2); // 新→旧
    expect(history[0]?.value).toEqual({ a: 2 });
    expect(history[1]?.version).toBe(1);
    // 落库验证：绕过缓存直查表
    const row = ctx.sqlite.db
      .prepare('SELECT value_json, version FROM configs WHERE namespace = ? AND key = ?')
      .get('ns', 'k') as { value_json: string; version: number };
    expect(JSON.parse(row.value_json)).toEqual({ a: 2 });
    expect(row.version).toBe(2);
  });

  it('seedDefaults 只补缺失键，不覆盖已有值', async () => {
    const ctx = await createTestContext();
    const service = ctx.configCenter;
    service.set('ns', 'a', 'changed');
    service.seedDefaults('ns', { a: 'default-a', b: 'default-b' });
    expect(service.get('ns', 'a', '')).toBe('changed');
    expect(service.get('ns', 'b', '')).toBe('default-b');
    expect(service.history('ns')).toHaveLength(1); // 种子不写历史
  });

  it('subscribe 变更通知', async () => {
    const ctx = await createTestContext();
    const service = ctx.configCenter;
    const seen: Array<[string, string, unknown]> = [];
    const unsubscribe = service.subscribe((namespace, key, value) => seen.push([namespace, key, value]));
    service.set('ns', 'k', 1);
    unsubscribe();
    service.set('ns', 'k', 2);
    expect(seen).toEqual([['ns', 'k', 1]]);
  });
});

describe('ConfigRegistry', () => {
  it('枚举 namespace：schema→字段类型 + uiHints + 当前值 + 版本', async () => {
    const ctx = await createTestContext();
    const registry = new ConfigRegistry();
    registry.register(demoSpec);
    ctx.configCenter.set('demo', 'rounds', 5);
    const descriptor = registry.describe('demo', ctx.configCenter);
    expect(descriptor).toBeDefined();
    expect(descriptor?.label).toBe('演示');
    const byKey = new Map(descriptor?.fields.map((field) => [field.key, field]));
    expect(byKey.get('endpoint')?.kind).toBe('string');
    expect(byKey.get('rounds')?.kind).toBe('number');
    expect(byKey.get('rounds')?.value).toBe(5);
    expect(byKey.get('rounds')?.defaultValue).toBe(3);
    expect(byKey.get('enabled')?.kind).toBe('boolean');
    expect(byKey.get('mode')?.kind).toBe('enum');
    expect(byKey.get('mode')?.enumOptions).toEqual(['fast', 'slow']);
    expect(byKey.get('segments')?.kind).toBe('string[]');
    expect(byKey.get('extras')?.kind).toBe('json');
    expect(byKey.get('lockedField')?.uiHint.tier).toBe('locked');
    expect(byKey.get('lockedField')?.uiHint.lockReason).toBe('协议契约');
    expect(registry.describeAll(ctx.configCenter).map((item) => item.namespace)).toContain('demo');
    // 重复注册拒绝
    expect(() => registry.register(demoSpec)).toThrow(/already registered/);
  });
});

describe('createConfigGateway', () => {
  async function createGateway() {
    const ctx = await createTestContext();
    const registry = new ConfigRegistry();
    registry.register(demoSpec);
    ctx.configCenter.seedDefaults('demo', demoSpec.defaults);
    return { ctx, gateway: createConfigGateway(registry, ctx.configCenter) };
  }

  it('update 校验通过则写库并返回新版本', async () => {
    const { ctx, gateway } = await createGateway();
    const result = gateway.update('demo', { rounds: 9, segments: ['你好'] });
    expect(result.namespace).toBe('demo');
    expect(result.version).toBe(2); // 种子 v1 → 本次写入 v2
    expect(ctx.configCenter.get('demo', 'rounds', 0)).toBe(9);
    expect(ctx.configCenter.get('demo', 'segments', [])).toEqual(['你好']);
  });

  it('zod 校验失败拒绝写入', async () => {
    const { ctx, gateway } = await createGateway();
    expect(() => gateway.update('demo', { rounds: 0 })).toThrow(ConfigValidationError);
    expect(() => gateway.update('demo', { mode: 'invalid' })).toThrow(ConfigValidationError);
    expect(() => gateway.update('demo', { unknownKey: 1 })).toThrow(/unknown config key/);
    expect(ctx.configCenter.get('demo', 'rounds', 0)).toBe(3); // 未被污染
  });

  it('locked 字段拒写；未知 namespace 404', async () => {
    const { gateway } = await createGateway();
    expect(() => gateway.update('demo', { lockedField: 'hack' })).toThrow(/locked/);
    expect(() => gateway.update('nope', { a: 1 })).toThrow(ConfigNamespaceNotFoundError);
    expect(() => gateway.history('nope')).toThrow(ConfigNamespaceNotFoundError);
  });
});

describe('ConfigurablePlugin 插件接入', () => {
  it('brain/search 注册配置面、种子默认值、配置变更热生效', async () => {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    ctx.plugin(brainPlugin);
    ctx.plugin(searchPlugin);
    await ctx.start();
    contexts.push(ctx);

    // 注册面枚举
    const namespaces = ctx.configRegistry.describeAll(ctx.configCenter).map((item) => item.namespace);
    expect(namespaces).toContain('brain');
    expect(namespaces).toContain('search');
    // 种子默认值已落库
    expect(ctx.configCenter.get('brain', 'maxRounds', 0)).toBeGreaterThan(0);
    // 热生效：改配置后 .config 取到新值
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    gateway.update('brain', { maxRounds: 200, systemPrompt: '新提示词' });
    expect(ctx.brain.config.maxRounds).toBe(200);
    expect(ctx.brain.config.systemPrompt).toBe('新提示词');
  });
});

describe('secret 字段（密钥进配置中心，环境变量兜底）', () => {
  const RAW_SECRET = 'sk-1234567890abc';
  const TEST_ENV_VAR = 'CPM_TEST_SECRET_KEY';

  const secretSpec = defineConfigSpec({
    namespace: 'secret-demo',
    label: '密钥演示',
    schema: z.object({ apiKey: z.string(), plain: z.string() }),
    defaults: { apiKey: '', plain: 'x' },
    uiHints: {
      apiKey: { label: 'API Key', help: '明文存本地库；留空回退环境变量。', tier: 'common', secret: true },
      plain: { label: '普通字段', tier: 'common' },
    },
  });

  async function createSecretGateway() {
    const ctx = await createTestContext();
    const registry = new ConfigRegistry();
    registry.register(secretSpec);
    ctx.configCenter.seedDefaults('secret-demo', secretSpec.defaults);
    return { ctx, registry, gateway: createConfigGateway(registry, ctx.configCenter) };
  }

  afterEach(() => {
    delete process.env[TEST_ENV_VAR];
  });

  it('resolveSecret 优先级：配置中心 > 环境变量 > 无', async () => {
    const { ctx } = await createSecretGateway();
    // 两处都没有 → undefined
    expect(resolveSecret(ctx.configCenter, 'secret-demo', 'apiKey', TEST_ENV_VAR)).toBeUndefined();
    // 只有环境变量 → 环境变量兜底
    process.env[TEST_ENV_VAR] = 'env-key';
    expect(resolveSecret(ctx.configCenter, 'secret-demo', 'apiKey', TEST_ENV_VAR)).toBe('env-key');
    // 配置中心有值 → 配置优先
    ctx.configCenter.set('secret-demo', 'apiKey', RAW_SECRET);
    expect(resolveSecret(ctx.configCenter, 'secret-demo', 'apiKey', TEST_ENV_VAR)).toBe(RAW_SECRET);
    // 配置为空串（= 清除）→ 回退环境变量
    ctx.configCenter.set('secret-demo', 'apiKey', '');
    expect(resolveSecret(ctx.configCenter, 'secret-demo', 'apiKey', TEST_ENV_VAR)).toBe('env-key');
  });

  it('describe/registry 脱敏：secret kind + {set, masked}，原文绝不出现', async () => {
    const { ctx, registry, gateway } = await createSecretGateway();
    // 未设置：{set:false}
    let field = gateway.describe('secret-demo')?.fields.find((item) => item.key === 'apiKey');
    expect(field?.kind).toBe('secret');
    expect(field?.value).toEqual({ set: false, masked: '' });
    // 设置后：{set:true, masked:'sk-***abc'}，describe/describeAll 序列化输出不含原文
    gateway.update('secret-demo', { apiKey: RAW_SECRET });
    field = gateway.describe('secret-demo')?.fields.find((item) => item.key === 'apiKey');
    expect(field?.value).toEqual({ set: true, masked: 'sk-***abc' });
    expect(JSON.stringify(gateway.describe('secret-demo'))).not.toContain(RAW_SECRET);
    expect(JSON.stringify(registry.describeAll(ctx.configCenter))).not.toContain(RAW_SECRET);
    // 历史读取路径同样脱敏；普通字段不受影响
    gateway.update('secret-demo', { plain: 'y' });
    const historyJson = JSON.stringify(gateway.history('secret-demo'));
    expect(historyJson).not.toContain(RAW_SECRET);
    expect(historyJson).toContain('sk-***abc');
    expect(gateway.describe('secret-demo')?.fields.find((item) => item.key === 'plain')?.value).toBe('y');
    // 短密钥不泄露首尾字符
    expect(maskSecret('short')).toEqual({ set: true, masked: '***' });
    // 落库仍是原文（本地单机库纪律，供 resolveSecret 使用）
    expect(ctx.configCenter.get('secret-demo', 'apiKey', '')).toBe(RAW_SECRET);
  });

  it('PUT 空串 = 清除：resolveSecret 回退环境变量', async () => {
    const { ctx, gateway } = await createSecretGateway();
    process.env[TEST_ENV_VAR] = 'env-fallback';
    gateway.update('secret-demo', { apiKey: RAW_SECRET });
    expect(resolveSecret(ctx.configCenter, 'secret-demo', 'apiKey', TEST_ENV_VAR)).toBe(RAW_SECRET);
    // 空串写入被网关放行（zod z.string() 允许），语义 = 清除
    gateway.update('secret-demo', { apiKey: '' });
    expect(ctx.configCenter.get('secret-demo', 'apiKey', 'missing')).toBe('');
    expect(resolveSecret(ctx.configCenter, 'secret-demo', 'apiKey', TEST_ENV_VAR)).toBe('env-fallback');
    expect(gateway.describe('secret-demo')?.fields.find((item) => item.key === 'apiKey')?.value).toEqual({
      set: false,
      masked: '',
    });
  });
});

describe('连通性真检测（gateway.check）', () => {
  const checkedSpec = defineConfigSpec({
    namespace: 'check-demo',
    label: '检测演示',
    schema: z.object({ endpoint: z.string().min(1), apiKey: z.string() }),
    defaults: { endpoint: 'http://saved', apiKey: '' },
    uiHints: {
      endpoint: { label: '端点', tier: 'common' },
      apiKey: { label: 'Key', tier: 'common', secret: true },
    },
    checkConnection: async (config, secretOf) => ({
      ok: true,
      latencyMs: 1,
      detail: `endpoint=${String(config.endpoint)} key=${secretOf('apiKey', 'CHECK_DEMO_KEY') ?? '(none)'}`,
      checkedAt: Date.now(),
    }),
  });

  async function createCheckGateway() {
    const ctx = await createTestContext();
    const registry = new ConfigRegistry();
    registry.register(checkedSpec);
    registry.register(demoSpec); // 无检测器的对照面
    ctx.configCenter.seedDefaults('check-demo', checkedSpec.defaults);
    return { ctx, gateway: createConfigGateway(registry, ctx.configCenter) };
  }

  it('用当前配置检测；草稿覆盖生效；密钥草稿明文优先于配置与环境变量', async () => {
    const { ctx, gateway } = await createCheckGateway();
    // 1) 当前配置
    let result = await gateway.check('check-demo');
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('endpoint=http://saved');
    expect(result.detail).toContain('key=(none)');
    // 2) 草稿覆盖端点（未保存）——检测用草稿，库不被污染
    result = await gateway.check('check-demo', { endpoint: 'http://draft' });
    expect(result.detail).toContain('endpoint=http://draft');
    expect(ctx.configCenter.get('check-demo', 'endpoint', '')).toBe('http://saved'); // 草稿未写库（仍是种子值）
    // 3) 密钥优先级：草稿 > 配置 > env
    process.env.CHECK_DEMO_KEY = 'from-env';
    try {
      result = await gateway.check('check-demo');
      expect(result.detail).toContain('key=from-env');
      ctx.configCenter.set('check-demo', 'apiKey', 'from-config');
      result = await gateway.check('check-demo');
      expect(result.detail).toContain('key=from-config');
      result = await gateway.check('check-demo', { apiKey: 'from-draft' });
      expect(result.detail).toContain('key=from-draft');
    } finally {
      delete process.env.CHECK_DEMO_KEY;
    }
  });

  it('未提供检测器/未知字段/zod 非法草稿 → 抛校验错；检测器抛错 → ok:false 兜底', async () => {
    const { gateway } = await createCheckGateway();
    await expect(gateway.check('demo')).rejects.toThrow(/未提供连通性检测/);
    await expect(gateway.check('check-demo', { nope: 1 })).rejects.toThrow(/unknown config key/);
    await expect(gateway.check('check-demo', { endpoint: '' })).rejects.toThrow(ConfigValidationError);
    const registry = new ConfigRegistry();
    registry.register(
      defineConfigSpec({
        namespace: 'check-throws',
        label: '抛错演示',
        schema: z.object({ x: z.string() }),
        defaults: { x: 'v' },
        uiHints: { x: { label: 'x', tier: 'common' } },
        checkConnection: async () => {
          throw new Error('boom');
        },
      }),
    );
    const ctx2 = await createTestContext();
    const gateway2 = createConfigGateway(registry, ctx2.configCenter);
    const result = await gateway2.check('check-throws');
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('boom');
  });

  it('describe 输出 checkable 标记', async () => {
    const { ctx } = await createCheckGateway();
    const registry = new ConfigRegistry();
    registry.register(checkedSpec);
    registry.register(demoSpec);
    expect(registry.describe('check-demo', ctx.configCenter)?.checkable).toBe(true);
    expect(registry.describe('demo', ctx.configCenter)?.checkable).toBe(false);
  });
});
