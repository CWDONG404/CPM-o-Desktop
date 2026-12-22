/**
 * 流式转写（两遍式第一遍）worker / 引擎单测：真 streaming-worker.ts（现场转译进临时目录）——
 * - 假 sherpa-onnx-node（OnlineRecognizer：每 4096 样本多出一个字，inputFinished 后补「。」）：
 *   节流（临时字间隔 ≥ throttleMs、只在变了时发、最后一次变化由补发定时器送达）、end 补静音收尾回 done、
 *   worker 加载期间的音频先缓存 ready 后补喂、多段并存互不串、模型 SHA256 不符 → failed 且根本不加载 sherpa、停止后退出守卫撤掉；
 * - 真模型（本机有调研时下的流式模型才跑，CPM_ASR_STREAMING_MODEL_DIR 可指定目录）：真 sherpa-onnx-node 1.12.34，
 *   按 128ms 块、实时节奏喂模型自带的 test_wavs/0.wav，临时字逐步变长、done 含关键字，主线程事件循环最大停顿 < 50ms。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StreamingAsrEngine, type StreamingAsrTarget } from '../src/plugins/asr/streaming-engine';
import { cleanStreamingText } from '../src/plugins/asr/streaming-worker';

const ASR_SRC = path.resolve(__dirname, '../src/plugins/asr');
const EXIT_GUARD_NAME = 'holdExitUntilAsrSafe';
const CHUNK_SAMPLES = 2_048;
const REAL_MODEL_DIR = process.env.CPM_ASR_STREAMING_MODEL_DIR ?? '/tmp/asr-bench/models/sherpa-onnx-streaming-zipformer-small-ctc-zh-int8-2025-04-01';
const REAL = fs.existsSync(path.join(REAL_MODEL_DIR, 'model.int8.onnx')) && fs.existsSync(path.join(REAL_MODEL_DIR, 'test_wavs', '0.wav'));

let dir: string;
const engines: StreamingAsrEngine[] = [];

const exitGuard = (): (() => void) | undefined => process.listeners('exit').find((listener) => listener.name === EXIT_GUARD_NAME) as (() => void) | undefined;

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-asr-stream-test-'));
});

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.stop()));
  await waitFor(() => exitGuard() === undefined, 'all ASR workers exited');
  fs.rmSync(dir, { recursive: true, force: true });
});

/** 把真 worker 及其依赖转译进 target 目录。 */
function transpileWorker(target: string): string {
  for (const name of ['streaming-worker', 'streaming-protocol', 'local-protocol']) {
    const source = fs.readFileSync(path.join(ASR_SRC, `${name}.ts`), 'utf-8');
    const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
    fs.writeFileSync(path.join(target, `${name}.js`), outputText);
  }
  return path.join(target, 'streaming-worker.js');
}

/** 假 sherpa：OnlineRecognizer 的文字随喂入样本数增长（每 4096 样本一个字），收尾后补「。」。 */
function setupFakeWorker(spec: { ctorMs?: number } = {}): { script: string; log: string } {
  const log = path.join(dir, 'sherpa.log');
  const script = transpileWorker(dir);
  const fakeModuleDir = path.join(dir, 'node_modules', 'sherpa-onnx-node');
  fs.mkdirSync(fakeModuleDir, { recursive: true });
  fs.writeFileSync(
    path.join(fakeModuleDir, 'index.js'),
    `
const { appendFileSync } = require('node:fs');
const log = (event) => appendFileSync(${JSON.stringify(log)}, event + '\\n');
const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
log('sherpa:loaded');
class OnlineRecognizer {
  constructor(config) { log('ctor:' + JSON.stringify(config.modelConfig)); ${spec.ctorMs !== undefined ? `block(${spec.ctorMs});` : ''} }
  createStream() { return { samples: 0, finished: false, acceptWaveform(input) { this.samples += input.samples.length; }, inputFinished() { this.finished = true; } }; }
  isReady() { return false; }
  decode() {}
  getResult(stream) { return { text: '字'.repeat(Math.floor(stream.samples / 4096)) + (stream.finished ? '。' : '') }; }
}
module.exports = { OnlineRecognizer };
`,
  );
  return { script, log };
}

function modelFile(name: string, content: string): { path: string; sha256: string } {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return { path: file, sha256: createHash('sha256').update(content).digest('hex') };
}

function fakeTarget(files = [modelFile('model.int8.onnx', 'm'), modelFile('tokens.txt', 't')]): StreamingAsrTarget {
  return { modelId: 'zipformer-ctc-small-zh', key: 'k1', recognizerConfig: { modelConfig: { zipformer2Ctc: { model: files[0]!.path } } }, files };
}

const chunk = (amplitude = 1_000): Uint8Array => new Uint8Array(new Int16Array(CHUNK_SAMPLES).fill(amplitude).buffer.slice(0));

describe('cleanStreamingText', () => {
  it('去掉流式模型拼不出英文词时出的 <unk>、压掉多余空白；非字符串当空', () => {
    expect(cleanStreamingText('写一个<unk> 介绍的<unk> 然后并且')).toBe('写一个 介绍的 然后并且');
    expect(cleanStreamingText('<unk><UNK>')).toBe('');
    expect(cleanStreamingText('  你好  你好 ')).toBe('你好 你好');
    expect(cleanStreamingText(undefined)).toBe('');
  });
});

describe('流式 worker + 引擎（假 sherpa）', () => {
  it('节流：临时字只在变了时发、间隔 ≥ throttleMs，最后一次变化由补发送达；end 补静音收尾回 done', async () => {
    const { script } = setupFakeWorker();
    const engine = new StreamingAsrEngine({ workerScript: script, throttleMs: 120, tailPaddingSeconds: 0.256 });
    engines.push(engine);
    engine.configure(fakeTarget());
    engine.pin('sess');
    await waitFor(() => engine.status().state === 'ready', 'worker ready');
    const texts: Array<{ text: string; at: number }> = [];
    expect(engine.begin('utt-1', chunk(), (text) => texts.push({ text, at: Date.now() }))).toBe(true);
    for (let index = 0; index < 9; index += 1) engine.audio('utt-1', chunk()); // 共 10 块 = 20480 样本 → 5 个字
    await waitFor(() => texts.at(-1)?.text === '字'.repeat(5), 'trailing partial');
    expect(texts[0]?.text).toBe('字');
    expect(texts.length).toBeLessThanOrEqual(3);
    for (let index = 1; index < texts.length; index += 1) expect(texts[index]!.at - texts[index - 1]!.at).toBeGreaterThanOrEqual(100);
    engine.end('utt-1');
    // 收尾补 0.256s 静音（4096 样本）→ 6 个字 + 「。」
    await waitFor(() => texts.at(-1)?.text === `${'字'.repeat(6)}。`, 'done text');
    expect(engine.status().streams).toBe(0);
    engine.audio('utt-1', chunk()); // 收段后的块不再喂
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(texts.at(-1)?.text).toBe(`${'字'.repeat(6)}。`);
  });

  it('worker 加载期间的音频先缓存，ready 后补喂；两段并存互不串', async () => {
    const { script } = setupFakeWorker({ ctorMs: 200 });
    const engine = new StreamingAsrEngine({ workerScript: script, throttleMs: 1, tailPaddingSeconds: 0 });
    engines.push(engine);
    engine.configure(fakeTarget());
    const a: string[] = [];
    const b: string[] = [];
    engine.begin('a', new Uint8Array(0), (text) => a.push(text));
    engine.begin('b', chunk(), (text) => b.push(text));
    for (let index = 0; index < 3; index += 1) engine.audio('a', chunk()); // 3 块 = 6144 样本 → 1 个字（缓存中）
    expect(engine.status().state).toBe('loading');
    engine.audio('b', chunk()); // b：2 块 → 1 个字
    engine.end('b'); // 加载期间收段：ready 后补发 begin + 缓存 + end
    await waitFor(() => engine.status().state === 'ready', 'worker ready');
    await waitFor(() => a.includes('字') && b.at(-1)?.endsWith('。') === true, 'both streams');
    expect(b.at(-1)).toBe('字。');
    expect(a.every((text) => !text.endsWith('。'))).toBe(true);
    engine.end('a');
    await waitFor(() => a.at(-1)?.endsWith('。') === true, 'a done');
  });

  it('模型 SHA256 不符：failed，根本不加载 sherpa；不可用时 begin 返回 false', async () => {
    const { script, log } = setupFakeWorker();
    const engine = new StreamingAsrEngine({ workerScript: script });
    engines.push(engine);
    const good = modelFile('model.int8.onnx', 'm');
    engine.configure(fakeTarget([{ ...good, sha256: '0'.repeat(64) }]));
    engine.pin('sess');
    await waitFor(() => engine.status().state === 'failed', 'failed');
    expect(engine.status().detail).toMatch(/校验不符/);
    expect(fs.existsSync(log) ? fs.readFileSync(log, 'utf-8') : '').not.toContain('sherpa:loaded');
    expect(engine.begin('x', chunk(), () => undefined)).toBe(false);
    engine.configure(undefined, '边说边出字已关闭');
    expect(engine.begin('y', chunk(), () => undefined)).toBe(false);
    expect(engine.status().detail).toBe('边说边出字已关闭');
  });
});

describe.skipIf(!REAL)('流式 worker（真模型 zipformer CTC small zh）', () => {
  it('128ms 块实时节奏喂 test_wavs/0.wav：临时字逐步变长、done 含关键字，主线程事件循环最大停顿 < 50ms', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-asr-stream-real-'));
    try {
      fs.mkdirSync(path.join(work, 'node_modules'));
      fs.symlinkSync(path.resolve(__dirname, '../node_modules/sherpa-onnx-node'), path.join(work, 'node_modules', 'sherpa-onnx-node'));
      const script = transpileWorker(work);
      const engine = new StreamingAsrEngine({ workerScript: script, throttleMs: 250 });
      engines.push(engine);
      const files = ['model.int8.onnx', 'tokens.txt'].map((name) => {
        const file = path.join(REAL_MODEL_DIR, name);
        return { path: file, sha256: createHash('sha256').update(fs.readFileSync(file)).digest('hex') };
      });
      engine.configure({
        modelId: 'zipformer-ctc-small-zh',
        key: 'real',
        recognizerConfig: {
          featConfig: { sampleRate: 16_000, featureDim: 80 },
          modelConfig: { zipformer2Ctc: { model: files[0]!.path }, tokens: files[1]!.path, numThreads: 1, provider: 'cpu', debug: 0 },
          decodingMethod: 'greedy_search',
          enableEndpoint: 0,
        },
        files,
      });
      engine.pin('sess');
      await waitFor(() => engine.status().state === 'ready', 'real model ready', 30_000);
      const wav = fs.readFileSync(path.join(REAL_MODEL_DIR, 'test_wavs', '0.wav'));
      const pcm = wav.subarray(44);
      const texts: string[] = [];
      const histogram = monitorEventLoopDelay({ resolution: 1 });
      histogram.enable();
      engine.begin('real-1', new Uint8Array(0), (text) => texts.push(text));
      const chunkBytes = CHUNK_SAMPLES * 2;
      const startedAt = Date.now();
      for (let offset = 0, index = 0; offset < pcm.length; offset += chunkBytes, index += 1) {
        const due = startedAt + index * 128;
        const wait = due - Date.now();
        if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        engine.audio('real-1', new Uint8Array(pcm.subarray(offset, Math.min(pcm.length, offset + chunkBytes))));
      }
      engine.end('real-1');
      await waitFor(() => engine.status().streams === 0, 'done', 10_000);
      histogram.disable();
      const final = texts.at(-1) ?? '';
      expect(texts.length).toBeGreaterThanOrEqual(3);
      for (let index = 1; index < texts.length; index += 1) expect(texts[index]!.length).toBeGreaterThanOrEqual(texts[index - 1]!.length - 1);
      expect(final).toContain('介绍');
      expect(final).toContain('研究');
      expect(histogram.max / 1e6).toBeLessThan(50);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }, 60_000);
});
