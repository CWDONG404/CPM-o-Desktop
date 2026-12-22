/**
 * 「模型与端点」已保存列表的两个 json 配置键（o5-adapter.savedEndpoints / brain.savedModels，契约见 @cpmo/protocol saved-models.ts）：
 * - 注册：键名 = 协议常量；kind=json、默认 []、高级档、非 secret——describe / registry 原样回明文（前端靠它完成「使用」）；
 * - 前台条目的 provider（服务商预设 id，可选）：schema 声明了它，写入后原样存回——不声明会被 zod object 静默剥掉；
 * - 写入：合法数组整体覆盖写入（不按 id 合并）、插件 config 热生效、运行键不联动；缺 id / label、方言不在词表、非数组 →
 *   ConfigValidationError（文案带 `savedEndpoints.<下标>.<字段>` 路径），原值不动；
 * - 导出：gateway.exportConfig() 里每条的 backendToken / apiKey 抹为空串（config-redact 规则②：按键名），其它字段原样，
 *   没带凭据的条目不记 redactions；原文不出现在导出的任何位置。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import {
  ConfigValidationError,
  SAVED_BRAIN_MODELS_KEY,
  SAVED_VOICE_ENDPOINTS_KEY,
  savedBrainModelSchema,
  savedVoiceEndpointSchema,
  type ConfigGateway,
  type SavedBrainModel,
  type SavedVoiceEndpoint,
} from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { createConfigGateway } from '../src/services/configurable';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import { brainConfigSpec } from '../src/plugins/brain';
import { o5ConfigSpec } from '../src/plugins/o5-adapter';

const contexts: Context[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

// 伪造凭据：VOICE_TOKEN 故意不像任何已知密钥形态——验证的是「按键名」脱敏（规则②），不是值形态（规则③）
const VOICE_TOKEN = 'o5-backend-pass-0123456789';
const BRAIN_KEY = 'sk-brain0123456789abcdefghij';

const endpointA: SavedVoiceEndpoint = {
  id: 've_a',
  label: '网关 A',
  backendWsUrl: 'wss://o5.example.com/ws',
  backendToken: VOICE_TOKEN,
  dialect: 'semantic-v3',
  checkpointProfileId: 'demo_checkpoint_v1',
  ttsPromptAudioPath: '/data/ref06.wav',
  note: '主力部署',
  createdAt: 1_760_000_000_000,
  updatedAt: 1_760_000_000_001,
};
const endpointB: SavedVoiceEndpoint = {
  id: 've_b',
  label: 'realtime 直连',
  backendWsUrl: 'ws://10.0.0.8:9000/ws',
  dialect: 'realtime-plain',
  createdAt: 1_760_000_000_002,
  updatedAt: 1_760_000_000_002,
};
const modelA: SavedBrainModel = {
  id: 'bm_a',
  label: 'DeepSeek V4',
  provider: 'deepseek',
  endpoint: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  apiKey: BRAIN_KEY,
  createdAt: 1_760_000_000_000,
  updatedAt: 1_760_000_000_000,
};
const modelB: SavedBrainModel = {
  id: 'bm_b',
  label: '本机 Ollama',
  provider: 'ollama',
  endpoint: 'http://localhost:11434/v1',
  model: 'qwen3:32b',
  note: '免 key',
  createdAt: 1_760_000_000_003,
  updatedAt: 1_760_000_000_003,
};

async function boot(): Promise<{ ctx: Context; gateway: ConfigGateway }> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin);
  await ctx.start();
  contexts.push(ctx);
  return { ctx, gateway: createConfigGateway(ctx.configRegistry, ctx.configCenter) };
}

function fieldOf(gateway: ConfigGateway, namespace: string, key: string) {
  const field = gateway.describe(namespace)?.fields.find((item) => item.key === key);
  if (!field) throw new Error(`field not found: ${namespace}.${key}`);
  return field;
}

describe('协议契约（saved-models.ts）', () => {
  it('合法条目通过；缺 id / label、label 超长、方言不在词表、provider 空 → 拒绝', () => {
    expect(savedVoiceEndpointSchema.safeParse(endpointA).success).toBe(true);
    expect(savedVoiceEndpointSchema.safeParse(endpointB).success).toBe(true);
    expect(savedVoiceEndpointSchema.safeParse({ ...endpointA, id: '' }).success).toBe(false);
    expect(savedVoiceEndpointSchema.safeParse({ ...endpointA, label: 'x'.repeat(81) }).success).toBe(false);
    expect(savedVoiceEndpointSchema.safeParse({ ...endpointA, dialect: 'strict-mock' }).success).toBe(false);
    // provider 可选（旧条目没有）；给了就必须非空、≤32
    expect(savedVoiceEndpointSchema.safeParse({ ...endpointA, provider: 'gpt-live' }).success).toBe(true);
    expect(savedVoiceEndpointSchema.safeParse({ ...endpointA, provider: '' }).success).toBe(false);
    expect(savedVoiceEndpointSchema.safeParse({ ...endpointA, provider: 'x'.repeat(33) }).success).toBe(false);
    expect(savedVoiceEndpointSchema.parse({ ...endpointA, provider: 'omni' }).provider).toBe('omni');
    const { label: _voiceLabel, ...voiceWithoutLabel } = endpointB;
    void _voiceLabel;
    expect(savedVoiceEndpointSchema.safeParse(voiceWithoutLabel).success).toBe(false);

    expect(savedBrainModelSchema.safeParse(modelA).success).toBe(true);
    expect(savedBrainModelSchema.safeParse(modelB).success).toBe(true);
    expect(savedBrainModelSchema.safeParse({ ...modelA, provider: '' }).success).toBe(false);
    const { id: _modelId, ...modelWithoutId } = modelB;
    void _modelId;
    expect(savedBrainModelSchema.safeParse(modelWithoutId).success).toBe(false);
  });
});

describe('配置面注册', () => {
  it('两个键按协议常量注册在各自配置面：kind=json、默认 []、高级档、非 secret', async () => {
    const { gateway } = await boot();
    expect(SAVED_VOICE_ENDPOINTS_KEY).toBe('savedEndpoints');
    expect(SAVED_BRAIN_MODELS_KEY).toBe('savedModels');
    expect(Object.keys(o5ConfigSpec.schema.shape)).toContain(SAVED_VOICE_ENDPOINTS_KEY);
    expect(Object.keys(brainConfigSpec.schema.shape)).toContain(SAVED_BRAIN_MODELS_KEY);

    const voice = fieldOf(gateway, 'o5-adapter', SAVED_VOICE_ENDPOINTS_KEY);
    expect(voice).toMatchObject({ kind: 'json', defaultValue: [], value: [] });
    expect(voice.uiHint).toMatchObject({ label: '已保存的语音模型端点', tier: 'advanced' });
    expect(voice.uiHint.secret).toBeUndefined();
    expect(voice.uiHint.help).toContain('脱敏');

    const brain = fieldOf(gateway, 'brain', SAVED_BRAIN_MODELS_KEY);
    expect(brain).toMatchObject({ kind: 'json', defaultValue: [], value: [] });
    expect(brain.uiHint).toMatchObject({ label: '已保存的任务模型', tier: 'advanced' });
    expect(brain.uiHint.secret).toBeUndefined();
    expect(brain.uiHint.help).toContain('脱敏');

    // registry 全量枚举同口径
    const registry = gateway.describeAll();
    const pick = (namespace: string, key: string) =>
      registry.find((item) => item.namespace === namespace)?.fields.find((field) => field.key === key);
    expect(pick('o5-adapter', SAVED_VOICE_ENDPOINTS_KEY)).toMatchObject({ kind: 'json', defaultValue: [] });
    expect(pick('brain', SAVED_BRAIN_MODELS_KEY)).toMatchObject({ kind: 'json', defaultValue: [] });
  });
});

describe('写入语义', () => {
  it('合法数组写入：整数组覆盖（不按 id 合并）、describe 原样回明文、插件 config 热生效、运行键不联动', async () => {
    const { ctx, gateway } = await boot();
    const result = gateway.update('o5-adapter', { savedEndpoints: [endpointA, endpointB] });
    expect(result.namespace).toBe('o5-adapter');
    const voice = fieldOf(gateway, 'o5-adapter', SAVED_VOICE_ENDPOINTS_KEY);
    expect(voice).toMatchObject({ source: 'db', value: [endpointA, endpointB] });
    // describe 不脱敏：原文（不是 {set, masked}）——与 secret 字段「存库明文」口径一致，前端靠它完成「使用」
    expect((voice.value as SavedVoiceEndpoint[])[0]?.backendToken).toBe(VOICE_TOKEN);
    expect(ctx.o5.config.savedEndpoints).toEqual([endpointA, endpointB]);

    gateway.update('brain', { savedModels: [modelA, modelB] });
    expect(fieldOf(gateway, 'brain', SAVED_BRAIN_MODELS_KEY)).toMatchObject({ source: 'db', value: [modelA, modelB] });
    expect(ctx.brain.config.savedModels).toEqual([modelA, modelB]);

    // 整体覆盖：再写只含 B 的数组 → A 消失；写 [] → 清空
    gateway.update('o5-adapter', { savedEndpoints: [endpointB] });
    expect(ctx.o5.config.savedEndpoints).toEqual([endpointB]);
    gateway.update('brain', { savedModels: [] });
    expect(ctx.brain.config.savedModels).toEqual([]);

    // 保存列表不碰运行键（「使用」由前端显式写 backendWsUrl / endpoint 等）
    expect(ctx.o5.config.backendWsUrl).toBe(o5ConfigSpec.defaults.backendWsUrl);
    expect(ctx.o5.config.dialect).toBe(o5ConfigSpec.defaults.dialect);
    expect(ctx.brain.config.endpoint).toBe(brainConfigSpec.defaults.endpoint);
    expect(ctx.brain.config.model).toBe(brainConfigSpec.defaults.model);
  });

  it('前台条目的 provider 写入后原样存回（describe / 插件 config / 导出都在）；没带 provider 的旧条目照常通过', async () => {
    const { ctx, gateway } = await boot();
    const live: SavedVoiceEndpoint = {
      id: 've_live',
      label: 'GPT-Live 官方',
      provider: 'gpt-live',
      backendWsUrl: 'wss://api.openai.com/v1/live/sessions',
      backendToken: VOICE_TOKEN,
      createdAt: 1_760_000_000_010,
      updatedAt: 1_760_000_000_010,
    };
    const omni: SavedVoiceEndpoint = { ...endpointA, provider: 'omni' };
    gateway.update('o5-adapter', { savedEndpoints: [omni, live, endpointB] });
    const stored = fieldOf(gateway, 'o5-adapter', SAVED_VOICE_ENDPOINTS_KEY).value as SavedVoiceEndpoint[];
    expect(stored.map((item) => item.provider)).toEqual(['omni', 'gpt-live', undefined]);
    expect(stored).toEqual([omni, live, endpointB]);
    expect(ctx.o5.config.savedEndpoints.map((item) => item.provider)).toEqual(['omni', 'gpt-live', undefined]);
    const exported = (gateway.exportConfig().document as Record<string, Record<string, unknown>>)['o5-adapter']?.savedEndpoints as SavedVoiceEndpoint[];
    expect(exported[1]).toEqual({ ...live, backendToken: '' });
    expect(() => gateway.update('o5-adapter', { savedEndpoints: [{ ...live, provider: '' }] })).toThrow(/savedEndpoints\.0\.provider/);
  });

  it('非法写入整体拒绝（ConfigValidationError，文案带条目路径），原值不动：缺 id / label、方言不在词表、非数组', async () => {
    const { ctx, gateway } = await boot();
    gateway.update('o5-adapter', { savedEndpoints: [endpointA] });
    gateway.update('brain', { savedModels: [modelA] });

    const { id: _id, ...endpointWithoutId } = endpointB;
    void _id;
    expect(() => gateway.update('o5-adapter', { savedEndpoints: [endpointA, endpointWithoutId] })).toThrow(ConfigValidationError);
    expect(() => gateway.update('o5-adapter', { savedEndpoints: [endpointA, endpointWithoutId] })).toThrow(/savedEndpoints\.1\.id/);
    expect(() => gateway.update('o5-adapter', { savedEndpoints: [{ ...endpointA, dialect: 'strict-mock' }] })).toThrow(/savedEndpoints\.0\.dialect/);
    expect(() => gateway.update('o5-adapter', { savedEndpoints: [{ ...endpointA, label: '' }] })).toThrow(/savedEndpoints\.0\.label/);
    expect(() => gateway.update('o5-adapter', { savedEndpoints: { ve_a: endpointA } })).toThrow(/savedEndpoints/);

    const { label: _label, ...modelWithoutLabel } = modelB;
    void _label;
    expect(() => gateway.update('brain', { savedModels: [modelWithoutLabel] })).toThrow(/savedModels\.0\.label/);
    expect(() => gateway.update('brain', { savedModels: [{ ...modelA, model: '' }] })).toThrow(/savedModels\.0\.model/);
    expect(() => gateway.update('brain', { savedModels: 'deepseek' })).toThrow(ConfigValidationError);

    expect(ctx.o5.config.savedEndpoints).toEqual([endpointA]);
    expect(ctx.brain.config.savedModels).toEqual([modelA]);
  });
});

describe('导出脱敏（gateway.exportConfig → GET /config/export）', () => {
  it('每条 backendToken / apiKey 抹为空串、其它字段原样；没带凭据的条目不记；原文不出现在导出的任何位置', async () => {
    const { gateway } = await boot();
    gateway.update('o5-adapter', { savedEndpoints: [endpointA, endpointB] });
    gateway.update('brain', { savedModels: [modelA, modelB] });

    const result = gateway.exportConfig();
    const document = result.document as Record<string, Record<string, unknown>>;
    expect(document['o5-adapter']?.savedEndpoints).toEqual([{ ...endpointA, backendToken: '' }, endpointB]);
    expect(document.brain?.savedModels).toEqual([{ ...modelA, apiKey: '' }, modelB]);
    const listed = result.redactions.filter((item) => item.includes('savedEndpoints') || item.includes('savedModels'));
    expect(listed).toEqual(['brain.savedModels[0].apiKey', 'o5-adapter.savedEndpoints[0].backendToken']);
    expect(document.$redacted).toEqual(result.redactions);
    expect(result.warnings).toEqual([]);

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(VOICE_TOKEN);
    expect(serialized).not.toContain(BRAIN_KEY);
    // 对照：describe 路径不脱敏（本地单机库、前端要靠明文「使用」）
    expect(JSON.stringify(gateway.describe('o5-adapter'))).toContain(VOICE_TOKEN);
    expect(JSON.stringify(gateway.describe('brain'))).toContain(BRAIN_KEY);
  });
});
