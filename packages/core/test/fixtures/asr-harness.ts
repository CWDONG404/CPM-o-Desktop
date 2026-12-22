/**
 * asr 插件测试共用的装配件：内存库（或指定库文件）+ config-center + asr 插件，可预置旧库行 / 配置文件；
 * 本机引擎替身（记录装配目标 / pin / 转写）、流式引擎替身（记录 begin / audio / end，按脚本吐临时字）；
 * 按清单体积造模型文件（稀疏文件）；内存里的假下载源（fetch 替身，离线 SenseVoice + 流式模型都换成小文件）。
 * 绝不碰外网：自动下载用例一律走 fakeModelSource，不经真实下载源。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context } from 'cordis';
import { MEMORY_DB } from '../../src/constants';
import { SqliteService } from '../../src/services/sqlite';
import { AgentBusService } from '../../src/services/agent-bus';
import * as configCenterPlugin from '../../src/plugins/config-center';
import * as asrPlugin from '../../src/plugins/asr';
import { ASR_LOCAL_MODELS } from '../../src/plugins/asr';
import type { LocalAsrEngineLike, LocalAsrTarget } from '../../src/plugins/asr/local-engine';
import { ASR_STREAMING_MODELS, type AsrLocalModelSpec } from '../../src/plugins/asr/local-models';
import type { StreamingAsrEngineLike, StreamingAsrTarget } from '../../src/plugins/asr/streaming-engine';

export const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await sleep(5);
  }
}

export interface FakeEngine extends LocalAsrEngineLike {
  targets: Array<LocalAsrTarget | undefined>;
  reasons: string[];
  pins: string[];
  unpins: string[];
  transcribed: string[];
  /** 下一次转写抛这个错（用一次清掉）。 */
  failNext?: string;
}

export function fakeEngine(texts: string[] = []): FakeEngine {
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
      if (engine.failNext !== undefined) {
        const message = engine.failNext;
        engine.failNext = undefined;
        throw new Error(message);
      }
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

export interface FakeStreamingEngine extends StreamingAsrEngineLike {
  targets: Array<StreamingAsrTarget | undefined>;
  reasons: string[];
  pins: string[];
  unpins: string[];
  /** 每段收到的音频字节数（含开段音频）。 */
  fed: Map<string, number>;
  began: Array<{ id: string; openingBytes: number }>;
  ended: string[];
}

/** 流式引擎替身：有目标才 begin 成功；每次喂料吐一次「临时<累计字节>」，end 吐「临时完」。 */
export function fakeStreamingEngine(): FakeStreamingEngine {
  const callbacks = new Map<string, (text: string) => void>();
  const engine: FakeStreamingEngine = {
    targets: [],
    reasons: [],
    pins: [],
    unpins: [],
    fed: new Map(),
    began: [],
    ended: [],
    configure(target, reason) {
      engine.targets.push(target);
      if (reason !== undefined) engine.reasons.push(reason);
    },
    setIdleRelease: () => undefined,
    begin(id, opening, onText) {
      if (engine.targets.at(-1) === undefined) return false;
      callbacks.set(id, onText);
      engine.began.push({ id, openingBytes: opening.length });
      engine.fed.set(id, opening.length);
      onText(`临时${opening.length}`);
      return true;
    },
    audio(id, pcm) {
      const onText = callbacks.get(id);
      if (onText === undefined) return;
      const total = (engine.fed.get(id) ?? 0) + pcm.length;
      engine.fed.set(id, total);
      onText(`临时${total}`);
    },
    end(id) {
      engine.ended.push(id);
      callbacks.get(id)?.('临时完');
      callbacks.delete(id);
    },
    pin: (id) => void engine.pins.push(id),
    unpin: (id) => void engine.unpins.push(id),
    status: () => ({ state: 'idle', streams: callbacks.size }),
    resetFailure: () => undefined,
    unload: async () => undefined,
    stop: async () => undefined,
  };
  return engine;
}

export interface AsrHarnessOptions extends asrPlugin.AsrPluginConfig {
  /** 插件装载前往 configs 表里预置的 asr 行（模拟旧库）。 */
  seedRows?: Array<{ key: string; value: unknown; version: number }>;
  configFile?: string;
  /** 库文件（缺省内存库）：同一个文件装两次 = 模拟重启。 */
  dbPath?: string;
}

export class AsrTestBed {
  readonly contexts: Context[] = [];
  readonly tmpDirs: string[] = [];

  tempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    this.tmpDirs.push(dir);
    return dir;
  }

  async create(options: AsrHarnessOptions = {}): Promise<Context> {
    const { seedRows, configFile, dbPath, ...pluginConfig } = options;
    const ctx = new Context();
    if (configFile !== undefined) ctx.configFile = configFile;
    ctx.plugin(SqliteService, { path: dbPath ?? MEMORY_DB });
    ctx.plugin(AgentBusService);
    await ctx.start();
    for (const row of seedRows ?? []) {
      ctx.sqlite.db
        .prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('asr', row.key, JSON.stringify(row.value), row.version, Date.now());
    }
    ctx.plugin(configCenterPlugin);
    await tick();
    ctx.plugin(asrPlugin, { modelsRoot: path.join(this.tempDir('cpm-asr-models-'), 'asr'), ...pluginConfig });
    await tick();
    if (!ctx.asr) throw new Error('asr plugin failed to load');
    this.contexts.push(ctx);
    return ctx;
  }

  /** 停掉一个上下文（模拟退出；库在本轮卸载后关闭）。 */
  async stop(ctx: Context): Promise<void> {
    const index = this.contexts.indexOf(ctx);
    if (index >= 0) this.contexts.splice(index, 1);
    await ctx.stop();
    await sleep(5);
  }

  async cleanup(): Promise<void> {
    for (const ctx of this.contexts.splice(0)) await ctx.stop();
    await sleep(5);
    for (const dir of this.tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  }

  wav(): string {
    const file = path.join(this.tempDir('cpm-asr-wav-'), 'probe.wav');
    fs.writeFileSync(file, Buffer.alloc(64));
    return file;
  }
}

/** 按清单体积造出模型文件（稀疏文件，不占盘）。 */
export function installFakeModel(modelsRoot: string, id: keyof typeof ASR_LOCAL_MODELS | keyof typeof ASR_STREAMING_MODELS): void {
  const spec = id in ASR_LOCAL_MODELS ? ASR_LOCAL_MODELS[id as keyof typeof ASR_LOCAL_MODELS] : ASR_STREAMING_MODELS[id as keyof typeof ASR_STREAMING_MODELS];
  const dir = path.join(modelsRoot, spec.dirName);
  fs.mkdirSync(dir, { recursive: true });
  for (const file of [spec.model, spec.tokens]) {
    const target = path.join(dir, file.rel);
    fs.writeFileSync(target, '');
    fs.truncateSync(target, file.size);
  }
}

function pseudoRandom(size: number, seed: number): Buffer {
  const out = Buffer.alloc(size);
  let state = seed;
  for (let index = 0; index < size; index += 1) {
    state = (state * 1_103_515_245 + 12_345) >>> 0;
    out[index] = state >>> 24;
  }
  return out;
}

/** 假下载源里 SenseVoice 的两个文件 URL（离线模型在前）。 */
export const FAKE_SENSEVOICE_URLS = ['http://models.test/sensevoice/model.int8.onnx', 'http://models.test/sensevoice/tokens.txt'];
/** 假下载源里流式模型的两个文件 URL。 */
export const FAKE_STREAMING_URLS = ['http://models.test/streaming/model.int8.onnx', 'http://models.test/streaming/tokens.txt'];

/**
 * 内存里的假下载源：SenseVoice 与流式模型都换成小文件（同目录名 / 文件名，体积与哈希按假数据算），fetch 替身按 URL 吐数据。
 * mode='fail' 时一律 404（模拟所有源都失败）。calls 记下每次请求的 URL。
 */
export function fakeModelSource(options: { modelBytes?: number; mode?: 'ok' | 'fail' } = {}) {
  const real = ASR_LOCAL_MODELS['sensevoice-small'];
  const realStreaming = ASR_STREAMING_MODELS['zipformer-ctc-small-zh'];
  const bodies = new Map<string, Buffer>();
  const file = (folder: string, rel: string, body: Buffer) => {
    const url = `http://models.test/${folder}/${rel}`;
    bodies.set(url, body);
    return { rel, size: body.length, sha256: createHash('sha256').update(body).digest('hex'), sources: [url] };
  };
  const spec: AsrLocalModelSpec = {
    ...real,
    model: file('sensevoice', real.model.rel, pseudoRandom(options.modelBytes ?? 32 * 1024, 7)),
    tokens: file('sensevoice', real.tokens.rel, pseudoRandom(2 * 1024, 11)),
  };
  const streamingSpec: AsrLocalModelSpec = {
    ...realStreaming,
    model: file('streaming', realStreaming.model.rel, pseudoRandom(8 * 1024, 13)),
    tokens: file('streaming', realStreaming.tokens.rel, pseudoRandom(1024, 17)),
  };
  const source = {
    mode: options.mode ?? 'ok',
    calls: [] as string[],
    catalog: { 'sensevoice-small': spec, 'zipformer-ctc-small-zh': streamingSpec },
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      source.calls.push(url);
      const body = bodies.get(url);
      if (source.mode === 'fail' || body === undefined) return new Response('nope', { status: 404 });
      return new Response(new Uint8Array(body), { status: 200, headers: { 'content-length': String(body.length) } });
    }) as unknown as typeof fetch,
  };
  return source;
}

/** 假下载源的通用插件选项（自动下载开、零延迟、快速失败、不查磁盘余量；32GB 内存 → auto 选 SenseVoice）。 */
export function autoDownloadOptions(source: ReturnType<typeof fakeModelSource>, extra: asrPlugin.AsrPluginConfig = {}): asrPlugin.AsrPluginConfig {
  return {
    autoDownload: true,
    autoDownloadDelayMs: 5,
    fetchImpl: source.fetchImpl,
    totalMemoryBytes: 32 * 1024 ** 3,
    modelStore: { catalog: source.catalog, download: { retryDelayMs: 1, stallTimeoutMs: 1_000, attemptsPerSource: 1, freeBytes: async () => undefined } },
    ...extra,
  };
}
