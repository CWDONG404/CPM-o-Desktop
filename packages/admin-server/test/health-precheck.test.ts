/**
 * 就绪体检的处置入口（action）与「配置关闭」标记（off）——界面据此把每一行做成可点击、落到具体字段。
 * 覆盖：未配置 / 缺 Key / 已配置 三种态的 href 落点；ASR 与感知引擎关闭时的 off；旧契约字段（key/label/status/detail）不变。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type {
  AgentCliStatus,
  AgentRunnerGateway,
  AsrGateway,
  AsrLocalModelInfo,
  AsrStatus,
  ConfigFieldDescriptor,
  ConfigGateway,
  ConfigNamespaceDescriptor,
  PerceptionEngineStatus,
  PerceptionGateway,
  EmbeddingLocalModelInfo,
  SearchEmbeddingGateway,
  SearchEmbeddingStatus,
} from '@cpmo/protocol';
import { pickPrecheckLang, runPrecheck, type HealthPrecheckItem } from '../src/routes-health';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-precheck-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

type Values = Record<string, unknown>;

function field(key: string, value: unknown): ConfigFieldDescriptor {
  const secret = typeof value === 'object' && value !== null && 'set' in (value as object);
  return { key, kind: secret ? 'secret' : typeof value === 'boolean' ? 'boolean' : 'string', defaultValue: value, value, uiHint: { label: key, tier: 'common' } };
}

function descriptor(namespace: string, values: Values): ConfigNamespaceDescriptor {
  return { namespace, label: namespace, version: 1, fields: Object.entries(values).map(([key, value]) => field(key, value)) };
}

/** 只实现体检用到的 describe / describeAll。 */
function gateway(namespaces: Record<string, Values>): ConfigGateway {
  const all = Object.entries(namespaces).map(([namespace, values]) => descriptor(namespace, values));
  return {
    describeAll: () => all,
    describe: (namespace: string) => all.find((entry) => entry.namespace === namespace),
  } as unknown as ConfigGateway;
}

function perception(kws: Partial<PerceptionEngineStatus>, face: Partial<PerceptionEngineStatus>): PerceptionGateway {
  const engine = (partial: Partial<PerceptionEngineStatus>): PerceptionEngineStatus =>
    ({ enabled: true, running: false, modelsPresent: true, missingModels: [], ...partial }) as PerceptionEngineStatus;
  return { status: () => ({ kws: engine(kws), face: engine(face) }) } as unknown as PerceptionGateway;
}

const SECRET_SET = { set: true, masked: '••••' };
const SECRET_EMPTY = { set: false, masked: '' };

function byKey(items: HealthPrecheckItem[], key: string): HealthPrecheckItem {
  const item = items.find((entry) => entry.key === key);
  if (item === undefined) throw new Error(`missing precheck item ${key}`);
  return item;
}

describe('runPrecheck action / off', () => {
  it('未配置态：语音模型 / 任务模型 / Embedding 的处置入口落到具体字段', () => {
    const items = runPrecheck({
      config: gateway({
        'o5-adapter': { backendWsUrl: '', dialect: 'semantic-v3', generateAudio: true, ttsPromptAudioPath: '' },
        brain: { endpoint: '', model: 'demo-text-model', apiKey: SECRET_EMPTY },
        search: { embeddingProvider: 'remote', embeddingEndpoint: '', embeddingApiKey: SECRET_EMPTY },
        asr: { enabled: false },
        'agent-runner': { defaultProfile: 'claude', profiles: {} },
      }),
      env: {},
      dbFile: path.join(tmp, 'harness.db'),
      dataDir: tmp,
    });
    const o5 = byKey(items, 'o5-adapter');
    expect(o5.status).toBe('fail');
    expect(o5.action).toEqual({ label: '去设置', href: '/settings?ns=o5-adapter&field=backendWsUrl' });
    expect(o5.off).toBeUndefined();

    const brain = byKey(items, 'brain');
    expect(brain.status).toBe('fail');
    expect(brain.action?.href).toBe('/settings?ns=brain&field=endpoint');

    const embedding = byKey(items, 'embedding');
    expect(embedding.status).toBe('warn');
    expect(embedding.action?.href).toBe('/settings?ns=search&field=embeddingEndpoint');

    // ASR 默认关闭：不拦发车（ok）但标 off，入口是「去开启」并落到开关字段
    const asr = byKey(items, 'asr');
    expect(asr.status).toBe('ok');
    expect(asr.off).toBe(true);
    expect(asr.action).toEqual({ label: '去开启', href: '/settings?ns=asr&field=enabled' });

    // 感知网关缺席：两引擎 warn，入口指链路拓扑
    expect(byKey(items, 'perception-kws').action?.href).toBe('/settings?page=topology');
    // 旧契约字段齐全
    for (const item of items) {
      expect(typeof item.key).toBe('string');
      expect(['ok', 'warn', 'fail']).toContain(item.status);
      expect(typeof item.detail).toBe('string');
    }
  });

  it('缺 Key 态：入口落到 apiKey 字段；环境变量给了 Key 视为已配置', () => {
    const config = gateway({
      'o5-adapter': { backendWsUrl: 'wss://o5.example/expose', dialect: 'semantic-v3', generateAudio: false, ttsPromptAudioPath: '' },
      brain: { endpoint: 'https://llm.example/v1', model: 'demo-text-model', apiKey: SECRET_EMPTY },
      search: { embeddingProvider: 'remote', embeddingEndpoint: 'https://emb.example/v1', embeddingApiKey: SECRET_EMPTY },
      asr: { enabled: true, provider: 'remote', remoteProvider: 'openai-compatible', endpoint: 'https://asr.example/v1', model: 'whisper-1', apiKey: SECRET_EMPTY },
    });
    const missing = runPrecheck({ config, env: {}, dbFile: path.join(tmp, 'a.db'), dataDir: tmp });
    expect(byKey(missing, 'brain').status).toBe('fail');
    expect(byKey(missing, 'brain').action).toEqual({ label: '去填 API Key', href: '/settings?ns=brain&field=apiKey' });
    expect(byKey(missing, 'embedding').action?.href).toBe('/settings?ns=search&field=embeddingApiKey');
    expect(byKey(missing, 'asr').status).toBe('warn');
    expect(byKey(missing, 'asr').off).toBeUndefined();
    expect(byKey(missing, 'asr').action?.href).toBe('/settings?ns=asr&field=apiKey');
    expect(byKey(missing, 'o5-adapter').status).toBe('ok');
    expect(byKey(missing, 'o5-adapter').action?.href).toBe('/settings?ns=o5-adapter');

    const viaEnv = runPrecheck({
      config,
      env: { BRAIN_API_KEY: 'k', EMBEDDING_API_KEY: 'k', ASR_API_KEY: 'k' },
      dbFile: path.join(tmp, 'a.db'),
      dataDir: tmp,
    });
    expect(byKey(viaEnv, 'brain').status).toBe('ok');
    expect(byKey(viaEnv, 'brain').action?.href).toBe('/settings?ns=brain');
    expect(byKey(viaEnv, 'embedding').status).toBe('ok');
    expect(byKey(viaEnv, 'asr').status).toBe('ok');
  });

  it('Embedding · 本机方式（默认）：模型不自动下载——未下载 / 下载中 / 下载失败 / 引擎失败 → warn 落到本机模型；就绪 → ok；网关缺席 → warn', () => {
    const model = (patch: Partial<EmbeddingLocalModelInfo>): EmbeddingLocalModelInfo => ({
      id: 'multilingual-e5-small',
      label: 'multilingual-e5-small int8（129MB，384维）',
      dim: 384,
      sizeBytes: 135_000_000,
      residentMb: 250,
      installed: false,
      dir: '/models/embedding/e5-small',
      download: { phase: 'idle', receivedBytes: 0, totalBytes: 135_000_000 },
      ...patch,
    });
    const gatewayFor = (small: EmbeddingLocalModelInfo, engine: SearchEmbeddingStatus['engine'] = { state: 'idle' }): SearchEmbeddingGateway =>
      ({
        status: (): SearchEmbeddingStatus => ({
          provider: 'local',
          localModel: 'multilingual-e5-small',
          models: [small],
          engine,
          vectorEnabled: small.installed && engine.state !== 'failed',
          modelsRoot: '/models/embedding',
        }),
      }) as unknown as SearchEmbeddingGateway;
    const config = gateway({ search: { embeddingProvider: 'local', localModel: 'multilingual-e5-small', embeddingEndpoint: '', embeddingApiKey: SECRET_EMPTY } });
    const run = (searchEmbedding: SearchEmbeddingGateway | undefined): HealthPrecheckItem =>
      byKey(runPrecheck({ config, env: {}, dbFile: path.join(tmp, 'e.db'), dataDir: tmp, ...(searchEmbedding !== undefined ? { searchEmbedding } : {}) }), 'embedding');

    const absent = run(undefined);
    expect(absent.status).toBe('warn');
    expect(absent.action?.href).toBe('/settings?ns=search&field=localModel');

    const notDownloaded = run(gatewayFor(model({})));
    expect(notDownloaded.status).toBe('warn');
    expect(notDownloaded.detail).toContain('约 129MB');
    expect(notDownloaded.detail).toContain('关键词');
    expect(notDownloaded.action).toEqual({ label: '下载模型', href: '/settings?ns=search&field=localModel' });

    const downloading = run(gatewayFor(model({ download: { phase: 'downloading', receivedBytes: 67_500_000, totalBytes: 135_000_000 } })));
    expect(downloading.status).toBe('warn');
    expect(downloading.detail).toContain('50%');

    const failedDownload = run(gatewayFor(model({ download: { phase: 'error', receivedBytes: 0, totalBytes: 135_000_000, error: '文件 SHA256 校验不符' } })));
    expect(failedDownload.status).toBe('warn');
    expect(failedDownload.detail).toContain('SHA256');
    expect(failedDownload.action?.label).toBe('下载模型');

    const engineFailed = run(gatewayFor(model({ installed: true }), { state: 'failed', detail: '模型输出维度不一致' }));
    expect(engineFailed.status).toBe('warn');
    expect(engineFailed.detail).toContain('维度不一致');

    const ready = run(gatewayFor(model({ installed: true }), { state: 'ready', loadMs: 356 }));
    expect(ready.status).toBe('ok');
    expect(ready.detail).toContain('384 维');
    expect(ready.action?.href).toBe('/settings?ns=search');
  });

  it('语音转写 · 本机自启：没下载 / 下载中 / 下载失败 / 识别线程失败 → warn 落到本机模型；就绪 → ok', () => {
    const model = (patch: Partial<AsrLocalModelInfo>): AsrLocalModelInfo => ({
      id: 'sensevoice-small',
      label: 'SenseVoice-Small int8（2024-07-17）',
      origin: 'test',
      sizeBytes: 239_549_735,
      residentMb: 840,
      punctuation: true,
      languages: 'zh',
      installed: false,
      dir: '/tmp/m',
      download: { phase: 'idle', receivedBytes: 0, totalBytes: 239_549_735 },
      ...patch,
    });
    const asrGateway = (info: AsrLocalModelInfo, engine: Partial<AsrStatus['engine']> = {}, autoDownload = true): AsrGateway =>
      ({
        status: (): AsrStatus => ({
          enabled: true,
          provider: 'local',
          localModel: 'auto',
          effectiveModelId: 'sensevoice-small',
          autoModelId: 'sensevoice-small',
          totalMemoryBytes: 32 * 1024 ** 3,
          threads: 2,
          modelsRoot: '/tmp',
          models: [info],
          engine: { state: 'idle', queueLength: 0, idleReleaseMinutes: 5, ...engine },
          autoDownload,
          remote: { consecutiveFailures: 0, failures: 0, successes: 0, fallbackEnabled: true, fallbackReady: false, fallbacks: 0 },
        }),
      }) as unknown as AsrGateway;
    const config = gateway({ asr: { enabled: true, provider: 'local' } });
    const check = (asr: AsrGateway | undefined, lang: 'zh' | 'en' = 'zh') => byKey(runPrecheck({ config, ...(asr !== undefined ? { asr } : {}), env: {}, dbFile: path.join(tmp, 'c.db'), dataDir: tmp }, lang), 'asr');

    const missing = check(asrGateway(model({})));
    expect(missing.status).toBe('warn');
    expect(missing.detail).toContain('（约 228MB）还没下载——会在后台自动下载');
    expect(missing.action).toEqual({ label: '下载模型', href: '/settings?ns=asr&field=localModel' });
    expect(check(asrGateway(model({}), {}, false)).detail).toContain('点「下载模型」');

    const downloading = check(asrGateway(model({ download: { phase: 'downloading', receivedBytes: 120_000_000, totalBytes: 239_549_735, source: 'hf-mirror.com' } })));
    expect(downloading.status).toBe('warn');
    expect(downloading.detail).toContain('正在后台下载本机模型 SenseVoice-Small int8（2024-07-17）：50%（hf-mirror.com）——下载完成后自动生效');
    expect(downloading.action?.label).toBe('看下载进度');
    const limited = check(asrGateway(model({ download: { phase: 'downloading', receivedBytes: 1, totalBytes: 239_549_735, limitBytesPerSecond: 1024 * 1024 } })), 'en');
    expect(limited.detail).toContain('limited to 1 MB/s while a voice session is running');

    const failed = check(asrGateway(model({ download: { phase: 'error', receivedBytes: 1, totalBytes: 2, error: '所有下载源都失败' } })), 'en');
    expect(failed.status).toBe('warn');
    expect(failed.detail).toContain('retrying resumes from there): 所有下载源都失败');
    expect(failed.action?.label).toBe('Download model');

    const broken = check(asrGateway(model({ installed: true }), { state: 'failed', detail: '模型文件校验不符' }));
    expect(broken.status).toBe('warn');
    expect(broken.detail).toContain('本机识别不可用：模型文件校验不符');

    const ready = check(asrGateway(model({ installed: true }), { state: 'ready' }));
    expect(ready.status).toBe('ok');
    expect(ready.off).toBeUndefined();
    expect(ready.detail).toContain('常驻内存约 840MB，当前已加载');

    expect(check(undefined).status).toBe('warn');
  });

  it('语音转写 · 外部服务最近一次失败：warn + 时间 / 大类 / 原因 + 回退本机情况，入口「改用本机」；之后成功一次恢复 ok', () => {
    const config = gateway({ asr: { enabled: true, provider: 'remote', remoteProvider: 'dashscope-ws', endpoint: 'wss://ws.example', model: 'fun-asr-realtime', apiKey: SECRET_SET } });
    const at = new Date(2026, 9, 4, 14, 3, 9).getTime();
    const remoteGateway = (remote: Partial<AsrStatus['remote']>): AsrGateway =>
      ({
        status: () => ({
          autoDownload: true,
          remote: { consecutiveFailures: 3, failures: 3, successes: 0, fallbackEnabled: true, fallbackReady: false, fallbacks: 0, lastFailure: { at, kind: 'auth', error: 'asr(dashscope-ws) 连接失败：Error: Unexpected server response: 401' }, ...remote },
        }),
      }) as unknown as AsrGateway;
    const check = (asr: AsrGateway, lang: 'zh' | 'en' = 'zh') => byKey(runPrecheck({ config, asr, env: {}, dbFile: path.join(tmp, 'r.db'), dataDir: tmp }, lang), 'asr');

    const noModel = check(remoteGateway({}));
    expect(noModel.status).toBe('warn');
    expect(noModel.detail).toMatch(/外部服务最近一次转写失败（(10-04 )?14:03:09，鉴权失败）：asr\(dashscope-ws\) 连接失败.*401；本机模型没下载，无法自动改用本机/);
    expect(noModel.action).toEqual({ label: '改用本机', href: '/settings?ns=asr&field=provider' });

    const fallingBack = check(remoteGateway({ fallbackReady: true, fallbacks: 5 }), 'en');
    expect(fallingBack.detail).toContain('authentication failed');
    expect(fallingBack.detail).toContain('switched to the on-device model automatically (5 segments since start)');
    expect(fallingBack.action?.label).toBe('Use on-device');
    expect(check(remoteGateway({ fallbackEnabled: false })).detail).toContain('「外部失败时改用本机」已关');

    const recovered = check(remoteGateway({ lastSuccessAt: at + 1_000, consecutiveFailures: 0 }));
    expect(recovered.status).toBe('ok');
  });

  it('语音转写 · 外部服务 dashscope-ws：端点可留空（按 workspace / 区域推导），只看 Key', () => {
    const config = gateway({ asr: { enabled: true, provider: 'remote', remoteProvider: 'dashscope-ws', endpoint: '', apiKey: SECRET_SET } });
    const asr = byKey(runPrecheck({ config, env: {}, dbFile: path.join(tmp, 'd.db'), dataDir: tmp }), 'asr');
    expect(asr.status).toBe('ok');
  });

  it('语音转写 · 自定义 HTTP（custom-http）：端点与 Key 都必填', () => {
    const check = (values: Record<string, unknown>) =>
      byKey(
        runPrecheck({
          config: gateway({ asr: { enabled: true, provider: 'remote', remoteProvider: 'custom-http', ...values } }),
          env: {},
          dbFile: path.join(tmp, 'custom-http.db'),
          dataDir: tmp,
        }),
        'asr',
      );
    expect(check({ endpoint: '', apiKey: SECRET_SET }).status).toBe('warn');
    expect(check({ endpoint: 'https://asr.example/v1', apiKey: SECRET_EMPTY }).status).toBe('warn');
    expect(check({ endpoint: 'https://asr.example/v1', apiKey: SECRET_SET }).status).toBe('ok');
  });

  it('语音模型开了生成音频但缺 TTS Prompt 音频：warn 且入口落到该字段', () => {
    const items = runPrecheck({
      config: gateway({ 'o5-adapter': { backendWsUrl: 'wss://o5.example', dialect: '', generateAudio: true, ttsPromptAudioPath: '' } }),
      env: {},
      dbFile: path.join(tmp, 'b.db'),
      dataDir: tmp,
    });
    const o5 = byKey(items, 'o5-adapter');
    expect(o5.status).toBe('warn');
    expect(o5.action?.href).toBe('/settings?ns=o5-adapter&field=ttsPromptAudioPath');
  });

  it('GPT-Live：不报 MiniCPM-o 5.5 专属告警（TTS Prompt 等）；没 Token 判 fail 落 Token 字段，有 Token（配置或环境变量）判 ok', () => {
    const live = (token: unknown, env: NodeJS.ProcessEnv = {}) =>
      byKey(
        runPrecheck({
          config: gateway({
            'o5-adapter': {
              backendWsUrl: 'wss://llm.example/v1/live/sessions',
              dialect: 'gpt-live',
              liveModel: 'gpt-live-1',
              backendToken: token,
              generateAudio: true,
              ttsPromptAudioPath: '',
            },
          }),
          env,
          dbFile: path.join(tmp, 'live.db'),
          dataDir: tmp,
        }),
        'o5-adapter',
      );
    const missing = live(SECRET_EMPTY);
    expect(missing.status).toBe('fail');
    expect(missing.detail).toContain('GPT-Live');
    expect(missing.action?.href).toBe('/settings?ns=o5-adapter&field=backendToken');
    const configured = live(SECRET_SET);
    expect(configured.status).toBe('ok');
    expect(configured.detail).toContain('gpt-live-1');
    expect(configured.detail).not.toContain('TTS');
    expect(live(SECRET_EMPTY, { O5_BACKEND_TOKEN: 'sk-env' }).status).toBe('ok');
  });

  it.each([
    ['gemini-live', 'GEMINI_API_KEY', 'models/gemini-4-live'],
    ['qwen-omni-realtime', 'DASHSCOPE_API_KEY', 'qwen3.8-omni-flash-realtime'],
  ])('第三方前台模型 %s：不报 MiniCPM-o 5.5 专属告警；没 Key 判 fail，Key 来自配置 / O5_BACKEND_TOKEN / %s 都判 ok', (dialect, envName, model) => {
    const check = (token: unknown, env: NodeJS.ProcessEnv = {}) =>
      byKey(
        runPrecheck({
          config: gateway({
            'o5-adapter': { backendWsUrl: 'wss://provider.example/v1/realtime', dialect, providerModel: '', backendToken: token, generateAudio: true, ttsPromptAudioPath: '' },
          }),
          env,
          dbFile: path.join(tmp, `${dialect}.db`),
          dataDir: tmp,
        }),
        'o5-adapter',
      );
    const missing = check(SECRET_EMPTY);
    expect(missing.status).toBe('fail');
    expect(missing.detail).toContain(envName);
    expect(missing.action?.href).toBe('/settings?ns=o5-adapter&field=backendToken');
    const configured = check(SECRET_SET);
    expect(configured.status).toBe('ok');
    expect(configured.detail).toContain(model);
    expect(configured.detail).not.toContain('TTS');
    expect(check(SECRET_EMPTY, { [envName]: 'k' }).status).toBe('ok');
    expect(check(SECRET_EMPTY, { O5_BACKEND_TOKEN: 'k' }).status).toBe('ok');
  });

  it('感知引擎：关闭标 off 落开关字段；模型缺失落模型目录；运行中 ok 落配置面', () => {
    const items = runPrecheck({
      config: gateway({}),
      perception: perception({ enabled: false, detail: 'kwsEnabled=false' }, { enabled: true, modelsPresent: false, missingModels: ['scrfd.onnx'] }),
      env: {},
      dbFile: path.join(tmp, 'c.db'),
      dataDir: tmp,
    });
    const kws = byKey(items, 'perception-kws');
    expect(kws.status).toBe('warn');
    expect(kws.off).toBe(true);
    expect(kws.action).toEqual({ label: '去开启', href: '/settings?ns=perception&field=kwsEnabled' });
    const face = byKey(items, 'perception-face');
    expect(face.off).toBeUndefined();
    expect(face.action?.href).toBe('/settings?ns=perception&field=modelsDir');
    // 源码运行：缺模型给开发者下载命令
    expect(face.detail).toContain('scripts/download-models.mjs');

    // 桌面版：唤醒词模型随安装包提供（启动时补齐），人脸因许可不随包——都不给下载命令
    const desktop = runPrecheck({
      config: gateway({}),
      perception: perception({ enabled: true, modelsPresent: false, missingModels: ['kws/tokens.txt'] }, { enabled: true, modelsPresent: false, missingModels: ['face/det_500m.onnx'] }),
      env: { CPM_DESKTOP: '1' },
      dbFile: path.join(tmp, 'c.db'),
      dataDir: tmp,
    });
    expect(byKey(desktop, 'perception-kws').detail).toContain('随安装包提供');
    expect(byKey(desktop, 'perception-kws').detail).toContain('重启 CPM-o Desktop');
    expect(byKey(desktop, 'perception-face').detail).toContain('不随安装包提供');
    for (const key of ['perception-kws', 'perception-face']) expect(byKey(desktop, key).detail).not.toContain('download-models');

    const running = runPrecheck({
      config: gateway({}),
      perception: perception({ running: true }, { running: true }),
      env: {},
      dbFile: path.join(tmp, 'c.db'),
      dataDir: tmp,
    });
    expect(byKey(running, 'perception-face').status).toBe('ok');
    expect(byKey(running, 'perception-face').action?.href).toBe('/settings?ns=perception');
    // 没有 pet 配置面（老服务端）：KWS 只报引擎状态
    expect(byKey(running, 'perception-kws')).toMatchObject({ status: 'ok', detail: '引擎运行中（模型齐备）', action: { href: '/settings?ns=perception' } });
  });

  it('唤醒词运行中：按桌宠「喊名字开始对话」开关如实说明，关着（默认）时深链到 pet.wakeToTalk', () => {
    const run = (wakeToTalk: boolean, lang: 'zh' | 'en' = 'zh'): HealthPrecheckItem =>
      byKey(
        runPrecheck(
          {
            config: gateway({ pet: { wakeToTalk } }),
            perception: perception({ running: true }, { running: true }),
            env: {},
            dbFile: path.join(tmp, 'w.db'),
            dataDir: tmp,
          },
          lang,
        ),
        'perception-kws',
      );
    const off = run(false);
    expect(off.status).toBe('ok');
    expect(off.detail).toContain('喊名字开始对话');
    expect(off.detail).toContain('默认关');
    expect(off.action).toEqual({ label: '去开启', href: '/settings?ns=pet&field=wakeToTalk' });
    const on = run(true);
    expect(on.status).toBe('ok');
    expect(on.detail).toContain('已开启');
    expect(on.action?.href).toBe('/settings?ns=perception');
    // 英文：同一深链，文案出英文
    const offEn = run(false, 'en');
    expect(offEn.detail).toContain('Call its name to talk');
    expect(offEn.action).toEqual({ label: 'Turn on', href: '/settings?ns=pet&field=wakeToTalk' });
    // face 不受这个开关影响
    expect(byKey(runPrecheck({ config: gateway({ pet: { wakeToTalk: false } }), perception: perception({ running: true }, { running: true }), env: {}, dbFile: path.join(tmp, 'w.db'), dataDir: tmp }), 'perception-face').detail).toBe('引擎运行中（模型齐备）');
  });

  it('未接入配置中心：依赖它的项 fail，仍带处置入口；磁盘项落「关于」', () => {
    const items = runPrecheck({ env: {}, dbFile: path.join(tmp, 'd.db'), dataDir: tmp });
    expect(byKey(items, 'brain').status).toBe('fail');
    expect(byKey(items, 'brain').action?.href).toBe('/settings?ns=brain&field=endpoint');
    expect(byKey(items, 'data-dir').status).toBe('ok');
    expect(byKey(items, 'data-dir').action?.href).toBe('/settings?g=about');
    expect(byKey(items, 'sqlite').action?.href).toBe('/settings?g=about');
    expect(byKey(items, 'config-seed').action?.href).toBe('/settings?page=topology');
  });

  it('英文文案：Accept-Language 非 zh 时 label / detail / action.label 出英文，key / href / status 不变', () => {
    const config = gateway({
      'o5-adapter': { backendWsUrl: '', dialect: 'semantic-v3', generateAudio: true, ttsPromptAudioPath: '' },
      brain: { endpoint: 'https://llm.example/v1', model: 'demo-text-model', apiKey: SECRET_EMPTY },
      asr: { enabled: false },
    });
    const zh = runPrecheck({ config, env: {}, dbFile: path.join(tmp, 'e.db'), dataDir: tmp }, 'zh');
    const en = runPrecheck({ config, env: {}, dbFile: path.join(tmp, 'e.db'), dataDir: tmp }, 'en');
    expect(en.map((item) => item.key)).toEqual(zh.map((item) => item.key));
    expect(en.map((item) => item.status)).toEqual(zh.map((item) => item.status));
    expect(en.map((item) => item.action?.href)).toEqual(zh.map((item) => item.action?.href));
    expect(byKey(en, 'o5-adapter').label).toBe('Voice model (MiniCPM-o 5.5)');
    expect(byKey(en, 'o5-adapter').detail).toMatch(/Voice model not configured/);
    expect(byKey(en, 'brain').action).toEqual({ label: 'Add API key', href: '/settings?ns=brain&field=apiKey' });
    expect(byKey(en, 'asr').off).toBe(true);
    expect(byKey(en, 'asr').action?.label).toBe('Turn on');
    expect(byKey(zh, 'asr').action?.label).toBe('去开启');
    // 英文版没有残留中文
    for (const item of en) expect(`${item.label}${item.detail}${item.action?.label ?? ''}`).not.toMatch(/[一-龥]/);
  });

  it('子智能体网关在场：executor 项逐个列出各 CLI（版本 / 实际模式 / 未安装 / 未启用）；默认档 CLI 缺失 fail；英文无中文残留', () => {
    const status = (name: string, overrides: Partial<AgentCliStatus>): AgentCliStatus => ({
      name,
      driver: name,
      label: name === 'claude' ? 'Claude Code' : name,
      enabled: false,
      builtin: true,
      isDefault: name === 'claude',
      binPath: name,
      mode: 'acp',
      modeExplicit: false,
      approvals: true,
      questions: 'mcp',
      modeSummary: '',
      viaNpx: false,
      found: false,
      installHint: '',
      ...overrides,
    });
    const list: AgentCliStatus[] = [
      status('claude', { enabled: true, mode: 'interactive', found: true, version: '2.1.281 (Claude Code)' }),
      status('codex', { mode: 'headless', found: true, version: 'codex-cli 0.159.2' }),
      status('dsh', { found: false }),
    ];
    const agents: AgentRunnerGateway = { list: () => list, refresh: async () => list };
    const okItem = byKey(runPrecheck({ config: gateway({}), agents, env: {}, dbFile: path.join(tmp, 'g.db'), dataDir: tmp }), 'executor');
    expect(okItem.status).toBe('ok');
    expect(okItem.detail).toContain('claude（Claude Code 2.1.281 · 原生双向协议）');
    expect(okItem.detail).toContain('本机检测：claude ✓2.1.281 · codex ✓0.159.2（未启用） · dsh ✗未安装（未启用）');
    expect(okItem.agents).toHaveLength(3);
    expect(okItem.action?.href).toBe('/settings?ns=agent-runner');
    list[0] = status('claude', { enabled: true, mode: 'interactive', found: false });
    expect(byKey(runPrecheck({ config: gateway({}), agents, env: {}, dbFile: path.join(tmp, 'g.db'), dataDir: tmp }), 'executor').status).toBe('fail');
    list[0] = status('claude', { enabled: false });
    const none = byKey(runPrecheck({ config: gateway({}), agents, env: {}, dbFile: path.join(tmp, 'g.db'), dataDir: tmp }, 'en'), 'executor');
    expect(none.status).toBe('warn');
    expect(`${none.label}${none.detail}`).not.toMatch(/[一-龥（）；、]/);
    expect(none.detail).toContain('detected on this machine: claude ✗not installed (off) · codex ✓0.159.2 (off) · dsh ✗not installed (off)');
  });

  it('默认 ACP 的 claude 适配器没缓存：executor 项 warn 并提示去「预热适配器」；已缓存回到 ok；英文无中文残留', () => {
    const adapterStatus = (cached: boolean): AgentCliStatus => ({
      name: 'claude',
      driver: 'claude',
      label: 'Claude Code',
      enabled: true,
      builtin: true,
      isDefault: true,
      binPath: 'claude',
      mode: 'acp',
      modeExplicit: false,
      approvals: true,
      questions: 'mcp',
      modeSummary: '',
      viaNpx: true,
      found: true,
      installHint: '',
      version: `@agentclientprotocol/claude-agent-acp@0.85.0（${cached ? '已缓存' : 'npx 11.19.0'}）`,
      adapter: { spec: '@agentclientprotocol/claude-agent-acp@0.85.0', version: '0.85.0', cached, downloadMb: 130 },
    });
    const list: AgentCliStatus[] = [adapterStatus(false)];
    const agents: AgentRunnerGateway = { list: () => list, refresh: async () => list };
    const cold = byKey(runPrecheck({ config: gateway({}), agents, env: {}, dbFile: path.join(tmp, 'g.db'), dataDir: tmp }), 'executor');
    expect(cold.status).toBe('warn');
    expect(cold.detail).toContain('claude（Claude Code · ACP · 适配器 0.85.0·未缓存）');
    expect(cold.detail).toContain('适配器还没缓存：claude');
    expect(cold.detail).toContain('预热适配器');
    expect(cold.detail).toContain('本机检测：claude ✓0.85.0（适配器未缓存）');
    const coldEn = byKey(runPrecheck({ config: gateway({}), agents, env: {}, dbFile: path.join(tmp, 'g.db'), dataDir: tmp }, 'en'), 'executor');
    expect(coldEn.status).toBe('warn');
    expect(`${coldEn.label}${coldEn.detail}`).not.toMatch(/[一-龥（）；、]/);
    expect(coldEn.detail).toContain('Warm up adapter');
    list[0] = adapterStatus(true);
    const warm = byKey(runPrecheck({ config: gateway({}), agents, env: {}, dbFile: path.join(tmp, 'g.db'), dataDir: tmp }), 'executor');
    expect(warm.status).toBe('ok');
    expect(warm.detail).toContain('claude（Claude Code · ACP · 适配器 0.85.0）');
    expect(warm.detail).not.toContain('还没缓存');
  });

  it('pickPrecheckLang：zh-* 中文，其它英文，没带头中文', () => {
    expect(pickPrecheckLang(undefined)).toBe('zh');
    expect(pickPrecheckLang('')).toBe('zh');
    expect(pickPrecheckLang('zh-CN,zh;q=0.9,en;q=0.8')).toBe('zh');
    expect(pickPrecheckLang('ZH-hans')).toBe('zh');
    expect(pickPrecheckLang('en-US,en;q=0.9')).toBe('en');
    expect(pickPrecheckLang('fr-FR')).toBe('en');
    expect(pickPrecheckLang('ja-JP')).toBe('en');
  });
});
