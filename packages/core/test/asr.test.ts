/**
 * asr 插件单测：
 * - 外部服务（provider=remote，OpenAI-compatible /audio/transcriptions）：未启用/未配端点抛错；请求形状；响应解析；
 * - 本机自启（provider=local，默认）：走本机引擎（测试替身）；引擎按「开关 + 方式 + 模型是否齐备」装配，
 *   模型不在时给出指路原因；auto 按内存选模型；status / 网关；
 * - 旧配置兼容：旧库 / 旧配置文件里 asr.provider 是外部协议三档 → 原来能用的外部转写照常生效，没碰过的回到新默认。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as asrPlugin from '../src/plugins/asr';
import { ASR_LOCAL_MODELS, createAsrGateway } from '../src/plugins/asr';
import type { LocalAsrEngineLike, LocalAsrTarget } from '../src/plugins/asr/local-engine';

const contexts: Context[] = [];
const tmpDirs: string[] = [];

const tick = () => new Promise((resolve) => setImmediate(resolve));

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

interface FakeEngine extends LocalAsrEngineLike {
  targets: Array<LocalAsrTarget | undefined>;
  reasons: string[];
  pins: string[];
  unpins: string[];
  transcribed: string[];
}

function fakeEngine(texts: string[] = []): FakeEngine {
  const engine: FakeEngine = {
    targets: [],
    reasons: [],
    pins: [],
    unpins: [],
    transcribed: [],
    configure(target, reason) {
      engine.targets.push(target);
      if (reason !== undefined) engine.reasons.push(reason);
    },
    setIdleRelease: () => undefined,
    async transcribe(wavPath) {
      engine.transcribed.push(wavPath);
      return { text: texts.shift() ?? '', audioMs: 1_000, decodeMs: 20 };
    },
    pin: (id) => void engine.pins.push(id),
    unpin: (id) => void engine.unpins.push(id),
    status: () => ({ state: 'idle', queueLength: 0, ...(engine.targets.at(-1) !== undefined ? { modelId: engine.targets.at(-1)!.modelId } : {}) }),
    resetFailure: () => undefined,
    unload: async () => undefined,
    stop: async () => undefined,
  };
  return engine;
}

interface HarnessOptions extends asrPlugin.AsrPluginConfig {
  /** 插件装载前往 configs 表里预置的行（模拟旧库）。 */
  seedRows?: Array<{ key: string; value: unknown; version: number }>;
  configFile?: string;
}

async function createHarness(options: HarnessOptions = {}): Promise<Context> {
  const { seedRows, configFile, ...pluginConfig } = options;
  const ctx = new Context();
  if (configFile !== undefined) ctx.configFile = configFile;
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  await ctx.start();
  for (const row of seedRows ?? []) {
    ctx.sqlite.db
      .prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('asr', row.key, JSON.stringify(row.value), row.version, Date.now());
  }
  ctx.plugin(configCenterPlugin);
  await tick();
  ctx.plugin(asrPlugin, { modelsRoot: path.join(tempDir('cpm-asr-models-'), 'asr'), ...pluginConfig });
  await tick();
  if (!ctx.asr) throw new Error('asr plugin failed to load');
  contexts.push(ctx);
  return ctx;
}

let wavFile: string | undefined;
function tempWav(): string {
  if (wavFile === undefined) {
    wavFile = path.join(tempDir('cpm-asr-'), 'probe.wav');
    fs.writeFileSync(wavFile, Buffer.alloc(64));
  }
  return wavFile;
}

/** 按清单体积造出模型文件（稀疏文件，不占盘）。 */
function installFakeModel(modelsRoot: string, id: keyof typeof ASR_LOCAL_MODELS): void {
  const spec = ASR_LOCAL_MODELS[id];
  const dir = path.join(modelsRoot, spec.dirName);
  fs.mkdirSync(dir, { recursive: true });
  for (const file of [spec.model, spec.tokens]) {
    const target = path.join(dir, file.rel);
    fs.writeFileSync(target, '');
    fs.truncateSync(target, file.size);
  }
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  wavFile = undefined;
  vi.restoreAllMocks();
});

describe('asr / 外部服务（provider=remote）', () => {
  const remote = (ctx: Context, values: Record<string, unknown>) => ctx.configCenter.setMany('asr', { enabled: true, provider: 'remote', ...values });

  it('关掉 enabled：transcribe 抛「已停用」；启用但未配端点也抛错', async () => {
    const ctx = await createHarness({ fetchImpl: (async () => new Response('{}')) as unknown as typeof fetch });
    ctx.configCenter.set('asr', 'enabled', false);
    await expect(ctx.asr.transcribe(tempWav())).rejects.toThrow(/已停用/);
    remote(ctx, {});
    await expect(ctx.asr.transcribe(tempWav())).rejects.toThrow(/endpoint 未配置/);
  });

  it('请求形状：POST {endpoint}/audio/transcriptions + multipart(file/model/language) + Bearer', async () => {
    let seenUrl = '';
    let seenAuth: string | undefined;
    let seenForm: FormData | undefined;
    const fetchStub = (async (url: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(url);
      seenAuth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      seenForm = init?.body as FormData;
      return new Response(JSON.stringify({ text: '  你好世界  ' }), { status: 200 });
    }) as unknown as typeof fetch;
    const ctx = await createHarness({ fetchImpl: fetchStub });
    remote(ctx, { endpoint: 'http://asr.local/v1/', apiKey: 'sk-test-123' }); // 尾斜杠应被归一
    const text = await ctx.asr.transcribe(tempWav());
    expect(text).toBe('你好世界'); // trim
    expect(seenUrl).toBe('http://asr.local/v1/audio/transcriptions');
    expect(seenAuth).toBe('Bearer sk-test-123');
    expect(seenForm?.get('model')).toBe('whisper-1');
    expect(seenForm?.get('language')).toBe('zh');
    expect(seenForm?.get('file')).toBeInstanceOf(Blob);
  });

  it('非 2xx / 非 JSON 响应抛错（调用方旁路降级）', async () => {
    let mode: 'http500' | 'not-json' = 'http500';
    const fetchStub = (async () =>
      mode === 'http500' ? new Response('boom', { status: 500 }) : new Response('<html>', { status: 200 })) as unknown as typeof fetch;
    const ctx = await createHarness({ fetchImpl: fetchStub });
    remote(ctx, { endpoint: 'http://asr.local' });
    await expect(ctx.asr.transcribe(tempWav())).rejects.toThrow(/HTTP 500/);
    mode = 'not-json';
    await expect(ctx.asr.transcribe(tempWav())).rejects.toThrow(/非 JSON/);
  });

  it('remote 下本机引擎不装配；外部服务不走本机引擎', async () => {
    const engine = fakeEngine(['不该被调用']);
    const fetchStub = (async () => new Response(JSON.stringify({ text: '外部结果' }))) as unknown as typeof fetch;
    const ctx = await createHarness({ fetchImpl: fetchStub, localEngine: engine });
    remote(ctx, { endpoint: 'http://asr.local' });
    expect(await ctx.asr.transcribe(tempWav())).toBe('外部结果');
    expect(engine.transcribed).toEqual([]);
    expect(engine.targets.at(-1)).toBeUndefined();
    expect(engine.reasons.at(-1)).toContain('外部服务');
  });

  it('custom-http：POST {endpoint}/api/v1/asr/transcriptions + multipart(audio) + Bearer，解析 data.text', async () => {
    let seenUrl = '';
    let seenMethod = '';
    let seenAuth: string | undefined;
    let seenForm: FormData | undefined;
    const fetchStub = (async (url: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(url);
      seenMethod = init?.method ?? '';
      seenAuth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      seenForm = init?.body as FormData;
      return new Response(JSON.stringify({ code: 0, msg: 'ok', data: { text: '  自定义结果  ' } }), { status: 200 });
    }) as unknown as typeof fetch;
    const ctx = await createHarness({ fetchImpl: fetchStub });
    remote(ctx, { remoteProvider: 'custom-http', endpoint: 'http://custom-asr.local/base/', apiKey: 'sk-custom-456', model: 'ignored-model', language: 'en' });
    expect(ctx.asr.config.remoteProvider).toBe('custom-http');
    const text = await ctx.asr.transcribe(tempWav());
    expect(text).toBe('自定义结果');
    expect(seenMethod).toBe('POST');
    expect(seenUrl).toBe('http://custom-asr.local/base/api/v1/asr/transcriptions');
    expect(seenAuth).toBe('Bearer sk-custom-456');
    expect(seenForm?.get('audio')).toBeInstanceOf(Blob);
    expect(seenForm?.has('file')).toBe(false);
    expect(seenForm?.has('model')).toBe(false);
    expect(seenForm?.has('language')).toBe(false);
  });

  it('custom-http：业务 code 非 0 抛错；非 2xx / 非 JSON 也抛错', async () => {
    let mode: 'code' | 'http500' | 'not-json' = 'code';
    const fetchStub = (async () => {
      if (mode === 'code') return new Response(JSON.stringify({ code: 1001, msg: 'bad audio', data: { text: '' } }), { status: 200 });
      if (mode === 'http500') return new Response('boom', { status: 500 });
      return new Response('<html>', { status: 200 });
    }) as unknown as typeof fetch;
    const ctx = await createHarness({ fetchImpl: fetchStub });
    remote(ctx, { remoteProvider: 'custom-http', endpoint: 'http://custom-asr.local', apiKey: 'sk-custom-456' });
    await expect(ctx.asr.transcribe(tempWav())).rejects.toThrow(/业务错误 code=1001/);
    mode = 'http500';
    await expect(ctx.asr.transcribe(tempWav())).rejects.toThrow(/HTTP 500/);
    mode = 'not-json';
    await expect(ctx.asr.transcribe(tempWav())).rejects.toThrow(/非 JSON/);
  });

  it('custom-http：缺 apiKey / 缺 endpoint 明确报错', async () => {
    const fetchStub = vi.fn(async () => new Response('{}')) as unknown as typeof fetch;
    const ctx = await createHarness({ fetchImpl: fetchStub });
    remote(ctx, { remoteProvider: 'custom-http', endpoint: 'http://custom-asr.local' });
    await expect(ctx.asr.transcribe(tempWav())).rejects.toThrow(/asr\.apiKey 未配置（custom-http 需要 API Key；环境变量 ASR_API_KEY）/);
    remote(ctx, { remoteProvider: 'custom-http', endpoint: '  ', apiKey: 'sk-custom-456' });
    await expect(ctx.asr.transcribe(tempWav())).rejects.toThrow(/asr\.endpoint 未配置（custom-http 需要基地址）/);
    remote(ctx, { remoteProvider: 'custom-http', endpoint: '', apiKey: 'sk-custom-456' });
    await expect(ctx.asr.transcribe(tempWav())).rejects.toThrow(/asr\.endpoint 未配置（custom-http 需要基地址）/);
    expect(fetchStub).not.toHaveBeenCalled();
  });
});

describe('asr / 本机自启（provider=local）', () => {
  it('默认 provider=local、enabled=true：转写交给本机引擎，结果 trim；测试环境不自动下载模型', async () => {
    const engine = fakeEngine(['  今天天气很好。  ']);
    const fetchStub = vi.fn(async () => new Response('{}')) as unknown as typeof fetch;
    const ctx = await createHarness({ localEngine: engine, fetchImpl: fetchStub });
    expect(ctx.asr.config.provider).toBe('local');
    expect(ctx.asr.enabled).toBe(true);
    expect(ctx.asr.status().autoDownload).toBe(false); // vitest.config 设了 CPM_ASR_AUTO_DOWNLOAD=0
    expect(await ctx.asr.transcribe(tempWav())).toBe('今天天气很好。');
    expect(engine.transcribed).toEqual([tempWav()]);
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('模型没下载：引擎不装配并给出指路原因；模型齐备后按模型 / 线程装配（同模型同线程不重复装配）', async () => {
    const engine = fakeEngine();
    const modelsRoot = path.join(tempDir('cpm-asr-root-'), 'asr');
    const ctx = await createHarness({ localEngine: engine, modelsRoot, totalMemoryBytes: 32 * 1024 ** 3 });
    ctx.configCenter.set('asr', 'enabled', true);
    expect(engine.targets.at(-1)).toBeUndefined();
    expect(engine.reasons.at(-1)).toMatch(/SenseVoice.*未下载/);

    installFakeModel(modelsRoot, 'sensevoice-small');
    ctx.configCenter.set('asr', 'localThreads', 3);
    const target = engine.targets.at(-1);
    expect(target?.modelId).toBe('sensevoice-small');
    const modelConfig = (target?.recognizerConfig as { modelConfig: Record<string, unknown> }).modelConfig;
    expect(modelConfig.numThreads).toBe(Math.min(3, os.availableParallelism()));
    expect(modelConfig.provider).toBe('cpu');
    expect((modelConfig.senseVoice as Record<string, unknown>).language).toBe('zh'); // asr.localLanguage 默认 zh（auto 在短句上误判日语）
    expect(target?.files.map((file) => path.basename(file.path))).toEqual(['model.int8.onnx', 'tokens.txt']);
  });

  it('auto：内存 ≤8GB 选 Paraformer，其余选 SenseVoice；手动选择优先', async () => {
    const small = await createHarness({ localEngine: fakeEngine(), totalMemoryBytes: 8 * 1024 ** 3 });
    expect(small.asr.status().effectiveModelId).toBe('paraformer-zh-small');
    expect(small.asr.status().autoModelId).toBe('paraformer-zh-small');
    small.configCenter.set('asr', 'localModel', 'sensevoice-small');
    expect(small.asr.status().effectiveModelId).toBe('sensevoice-small');
    const big = await createHarness({ localEngine: fakeEngine(), totalMemoryBytes: 32 * 1024 ** 3 });
    expect(big.asr.status().effectiveModelId).toBe('sensevoice-small');
  });

  it('会话钩子：noteSessionActive / noteSessionEnded 转给引擎 pin / unpin', async () => {
    const engine = fakeEngine();
    const ctx = await createHarness({ localEngine: engine });
    ctx.asr.noteSessionActive('sess-1');
    ctx.asr.noteSessionEnded('sess-1');
    expect(engine.pins).toEqual(['sess-1']);
    expect(engine.unpins).toEqual(['sess-1']);
  });

  it('status / 网关：两个模型的体积、是否齐备、目录；未知模型下载抛错', async () => {
    const modelsRoot = path.join(tempDir('cpm-asr-root-'), 'asr');
    const ctx = await createHarness({ localEngine: fakeEngine(), modelsRoot });
    installFakeModel(modelsRoot, 'paraformer-zh-small');
    const gateway = createAsrGateway(ctx.asr);
    const status = gateway!.status();
    expect(status.modelsRoot).toBe(modelsRoot);
    expect(status.models.map((model) => [model.id, model.installed, model.sizeBytes])).toEqual([
      ['sensevoice-small', false, 239_233_841 + 315_894],
      ['paraformer-zh-small', true, 81_828_675 + 75_352],
    ]);
    expect(status.models[0]?.dir).toBe(path.join(modelsRoot, 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17'));
    expect(() => gateway!.downloadModel('sense-voice-2025-09-09')).toThrow(/未知的本机转写模型/);
    expect(createAsrGateway(undefined)).toBeUndefined();
  });

  it('删除模型：等引擎卸下后删清单里的文件（目录里别的文件不动）', async () => {
    const engine = fakeEngine();
    const unload = vi.spyOn(engine, 'unload');
    const modelsRoot = path.join(tempDir('cpm-asr-root-'), 'asr');
    const ctx = await createHarness({ localEngine: engine, modelsRoot, totalMemoryBytes: 32 * 1024 ** 3 });
    installFakeModel(modelsRoot, 'sensevoice-small');
    const dir = path.join(modelsRoot, ASR_LOCAL_MODELS['sensevoice-small'].dirName);
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep');
    ctx.configCenter.set('asr', 'enabled', true);
    expect(engine.targets.at(-1)?.modelId).toBe('sensevoice-small');
    // 删别的（没在用的）模型：不打扰在用的
    installFakeModel(modelsRoot, 'paraformer-zh-small');
    await ctx.asr.deleteModel('paraformer-zh-small');
    expect(unload).not.toHaveBeenCalled();
    expect(engine.targets.at(-1)?.modelId).toBe('sensevoice-small');
    const status = await ctx.asr.deleteModel('sensevoice-small');
    expect(unload).toHaveBeenCalled();
    expect(status.models[0]?.installed).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['notes.txt']);
    expect(engine.targets.at(-1)).toBeUndefined();
  });

  it('asr.modelsDir：切换根目录后 status / 已安装 / 引擎装配都跟着走（不自动下载到自定义目录）', async () => {
    const defaultRoot = path.join(tempDir('cpm-asr-root-'), 'asr');
    const customRoot = tempDir('cpm-asr-custom-');
    const engine = fakeEngine();
    const ctx = await createHarness({ localEngine: engine, modelsRoot: defaultRoot, totalMemoryBytes: 32 * 1024 ** 3 });
    installFakeModel(customRoot, 'paraformer-zh-small');
    ctx.configCenter.set('asr', 'modelsDir', customRoot);
    ctx.configCenter.set('asr', 'localModel', 'paraformer-zh-small');
    const status = ctx.asr.status();
    expect(status.modelsRoot).toBe(customRoot);
    expect(status.models.find((model) => model.id === 'paraformer-zh-small')?.installed).toBe(true);
    expect(status.models.find((model) => model.id === 'sensevoice-small')?.dir).toBe(path.join(customRoot, ASR_LOCAL_MODELS['sensevoice-small'].dirName));
    expect(engine.targets.at(-1)?.modelId).toBe('paraformer-zh-small');
    expect(engine.targets.at(-1)?.files[0]?.path.startsWith(customRoot)).toBe(true);
    // 清空恢复默认目录
    ctx.configCenter.set('asr', 'modelsDir', '');
    expect(ctx.asr.status().modelsRoot).toBe(defaultRoot);
    expect(ctx.asr.status().models.find((model) => model.id === 'paraformer-zh-small')?.installed).toBe(false);
  });

  it('verifyModel：逐文件核对体积与 SHA256，分别报告 missing / size / sha256 / ok；未知模型抛错', async () => {
    const root = tempDir('cpm-asr-verify-');
    const { AsrModelStore } = await import('../src/plugins/asr/local-model-store');
    const { createHash } = await import('node:crypto');
    const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
    const spec = {
      id: 'sensevoice-small' as const,
      dirName: 'mini',
      label: 'mini',
      origin: '',
      residentMb: 1,
      punctuation: false,
      languages: '',
      kind: 'sense-voice' as const,
      model: { rel: 'model.int8.onnx', size: 3, sha256: digest('abc'), sources: [] },
      tokens: { rel: 'tokens.txt', size: 2, sha256: digest('hi'), sources: [] },
    };
    const store = new AsrModelStore(root, { catalog: { 'sensevoice-small': spec } });
    const dir = path.join(root, 'mini');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'model.int8.onnx'), 'abc');
    fs.writeFileSync(path.join(dir, 'tokens.txt'), 'hi');
    expect((await store.verify('sensevoice-small')).ok).toBe(true);
    // 同体积但内容不对 → sha256
    fs.writeFileSync(path.join(dir, 'model.int8.onnx'), 'abd');
    let result = await store.verify('sensevoice-small');
    expect(result.ok).toBe(false);
    expect(result.files.map((file) => [file.rel, file.state])).toEqual([['model.int8.onnx', 'sha256'], ['tokens.txt', 'ok']]);
    expect(result.files[0]?.sha256).toBe(digest('abd'));
    // 体积不对 → size（不算哈希）
    fs.writeFileSync(path.join(dir, 'tokens.txt'), 'hello');
    result = await store.verify('sensevoice-small');
    expect(result.files[1]).toMatchObject({ rel: 'tokens.txt', state: 'size', size: 5, expectedSize: 2 });
    expect(result.files[1]?.sha256).toBeUndefined();
    // 缺文件 → missing
    fs.rmSync(path.join(dir, 'tokens.txt'));
    result = await store.verify('sensevoice-small');
    expect(result.files[1]).toMatchObject({ rel: 'tokens.txt', state: 'missing' });
    expect(result.ok).toBe(false);
    await expect(store.verify('no-such-model')).rejects.toThrow(/未知的本机转写模型/);
  });
});

describe('asr / 旧配置兼容（provider 原是外部协议三档）', () => {
  it('从没碰过的种子行（v1 openai-compatible，没配外部服务）→ 回到新默认 local', async () => {
    const ctx = await createHarness({ localEngine: fakeEngine(), seedRows: [{ key: 'provider', value: 'openai-compatible', version: 1 }] });
    expect(ctx.asr.config.provider).toBe('local');
    expect(ctx.configCenter.dbVersion('asr', 'provider')).toBe(1);
    expect(ctx.asr.config.remoteProvider).toBe('openai-compatible');
  });

  it('种子行没改过但外部服务已配好（开着 + 端点）→ provider=remote，原外部转写照常', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetchStub = (async () => new Response(JSON.stringify({ text: '照常转写' }))) as unknown as typeof fetch;
    const ctx = await createHarness({
      fetchImpl: fetchStub,
      localEngine: fakeEngine(),
      seedRows: [
        { key: 'provider', value: 'openai-compatible', version: 1 },
        { key: 'enabled', value: true, version: 2 },
        { key: 'endpoint', value: 'http://asr.local/v1', version: 2 },
      ],
    });
    expect(ctx.asr.config.provider).toBe('remote');
    expect(ctx.asr.config.remoteProvider).toBe('openai-compatible');
    expect(await ctx.asr.transcribe(tempWav())).toBe('照常转写');
    expect(warn.mock.calls.some(([message]) => String(message).includes('已迁移'))).toBe(true);
  });

  it('设置页改过的 dashscope（v3）→ provider=remote + remoteProvider=dashscope', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ctx = await createHarness({ localEngine: fakeEngine(), seedRows: [{ key: 'provider', value: 'dashscope', version: 3 }] });
    expect(ctx.asr.config.provider).toBe('remote');
    expect(ctx.asr.config.remoteProvider).toBe('dashscope');
  });

  it('配置文件写了旧值（provider=dashscope-ws）→ 折算进配置中心并告警指路改文件；文件其它键照常生效', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const dir = tempDir('cpm-asr-cfg-');
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ asr: { enabled: true, provider: 'dashscope-ws', workspaceId: 'ws-1' } }));
    const ctx = await createHarness({ localEngine: fakeEngine(), configFile: file });
    expect(ctx.asr.config.provider).toBe('remote');
    expect(ctx.asr.config.remoteProvider).toBe('dashscope-ws');
    expect(ctx.asr.config.workspaceId).toBe('ws-1');
    expect(ctx.configCenter.hasFile('asr', 'provider')).toBe(false);
    expect(warn.mock.calls.some(([message]) => String(message).includes('旧写法'))).toBe(true);
  });
});
