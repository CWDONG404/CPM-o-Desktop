/**
 * 本机转写 worker 单测：真 local-worker.ts（现场转译进临时目录）+ 旁边放一个假 sherpa-onnx-node 模块
 * （require 就近解析到它），验证 worker 侧的检查点、BUSY 维护与识别链路；另测纯函数 local-audio.ts。
 * - 识别链路：WAV 解析 → VAD 门控（无人声直接回空串，不 decode）→ 长段切块逐块 decode → 拼接；
 * - 模型 SHA256 校验不符 → fatal，且根本不加载 sherpa；
 * - stop 落在识别器构造中：构造照常返回，此后不再进任何 native 调用；
 * - 坏 WAV 只回 job-error，worker 继续活着；构造失败 fatal 前已清 BUSY。
 */
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Worker } from 'node:worker_threads';
import { decodeWav, joinTranscripts, splitForDecode } from '../src/plugins/asr/local-audio';
import { LocalAsrEngine, type LocalAsrTarget } from '../src/plugins/asr/local-engine';
import { pcm16WavBytes } from '../src/plugins/recording/wav';

const ASR_SRC = path.resolve(__dirname, '../src/plugins/asr');
const EXIT_GUARD_NAME = 'holdExitUntilAsrSafe';

let dir: string;
const engines: LocalAsrEngine[] = [];

const exitGuard = (): (() => void) | undefined =>
  process.listeners('exit').find((listener) => listener.name === EXIT_GUARD_NAME) as (() => void) | undefined;

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function readEvents(log: string): string[] {
  return existsSync(log) ? readFileSync(log, 'utf-8').split('\n').filter((line) => line !== '') : [];
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'cpm-asr-worker-test-'));
});

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.stop()));
  await waitFor(() => exitGuard() === undefined, 'all ASR workers exited');
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

interface FakeSherpaSpec {
  /** OfflineRecognizer 构造耗时（ms，同步阻塞）。 */
  ctorMs?: number;
  ctorThrows?: boolean;
  /** VAD 判有人声。 */
  speech?: boolean;
}

/** 转译真 worker 进临时目录 + 假 native 模块；decode 结果 = 「块<n>:<样本数>」。 */
function setupRealWorker(spec: FakeSherpaSpec): { script: string; log: string } {
  const log = path.join(dir, 'sherpa.log');
  for (const name of ['local-worker', 'local-protocol', 'local-audio']) {
    const source = readFileSync(path.join(ASR_SRC, `${name}.ts`), 'utf-8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    });
    writeFileSync(path.join(dir, `${name}.js`), outputText);
  }
  const fakeModuleDir = path.join(dir, 'node_modules', 'sherpa-onnx-node');
  mkdirSync(fakeModuleDir, { recursive: true });
  writeFileSync(
    path.join(fakeModuleDir, 'index.js'),
    `
const { appendFileSync } = require('node:fs');
const spec = ${JSON.stringify(spec)};
const log = (event) => appendFileSync(${JSON.stringify(log)}, event + '\\n');
const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
log('sherpa:loaded');
class Vad {
  constructor(config) { log('vad:ctor:' + config.sileroVad.model); }
  acceptWaveform() {}
  isDetected() { return spec.speech !== false; }
  isEmpty() { return true; }
  front() {}
  pop() {}
  flush() {}
  reset() {}
}
let chunk = 0;
class OfflineRecognizer {
  constructor(config) {
    log('rec:ctor:start:' + config.modelConfig.numThreads);
    if (spec.ctorThrows) throw new Error('bad model');
    block(spec.ctorMs || 0);
    log('rec:ctor:end');
  }
  createStream() {
    log('rec:createStream');
    const stream = { samples: 0, sampleRate: 0, acceptWaveform(input) { stream.samples = input.samples.length; stream.sampleRate = input.sampleRate; } };
    return stream;
  }
  decode(stream) { log('rec:decode:' + stream.samples + '@' + stream.sampleRate); }
  getResult(stream) { chunk += 1; return { text: '块' + chunk + ':' + stream.samples, lang: '<|zh|>', emotion: '<|NEUTRAL|>', event: '<|Speech|>' }; }
}
module.exports = { Vad, OfflineRecognizer };
`,
  );
  return { script: path.join(dir, 'local-worker.js'), log };
}

/** 16kHz mono PCM16 WAV（幅度 3000 的方波）。 */
function writeWav(name: string, seconds: number, sampleRate = 16_000): string {
  const samples = new Int16Array(Math.round(seconds * sampleRate));
  for (let index = 0; index < samples.length; index += 1) samples[index] = index % 32 < 16 ? 3_000 : -3_000;
  const file = path.join(dir, name);
  writeFileSync(file, pcm16WavBytes(Buffer.from(samples.buffer), sampleRate));
  return file;
}

function target(files: LocalAsrTarget['files'] = [], vadModel?: string): LocalAsrTarget {
  return {
    modelId: 'sensevoice-small',
    key: `k-${files.length}-${vadModel ?? ''}`,
    recognizerConfig: { modelConfig: { numThreads: 2 } },
    files,
    ...(vadModel !== undefined ? { vadModel } : {}),
  };
}

function track(engine: LocalAsrEngine): LocalAsrEngine {
  engines.push(engine);
  return engine;
}

describe('local-worker（真 worker 脚本 + 假 sherpa）', () => {
  it('识别链路：VAD 有人声 → 长段按 maxChunkSeconds 切块逐块 decode → 拼接；带回语种等标签', async () => {
    const { script, log } = setupRealWorker({ speech: true });
    const engine = track(new LocalAsrEngine({ workerScript: script, maxChunkSeconds: 2 }));
    engine.configure(target([], path.join(dir, 'silero_vad.onnx')));
    const result = await engine.transcribe(writeWav('long.wav', 5));
    expect(result.audioMs).toBe(5_000);
    expect(result.lang).toBe('<|zh|>');
    expect(result.noSpeech).toBeUndefined();
    const decodes = readEvents(log).filter((event) => event.startsWith('rec:decode:'));
    expect(decodes.length).toBe(3);
    expect(decodes.every((event) => event.endsWith('@16000'))).toBe(true);
    const samples = decodes.map((event) => Number(/rec:decode:(\d+)@/.exec(event)?.[1]));
    expect(samples.reduce((sum, value) => sum + value, 0)).toBe(80_000);
    expect(Math.max(...samples)).toBeLessThanOrEqual(32_000);
    expect(result.text).toBe(samples.map((value, index) => `块${index + 1}:${value}`).join(''));
  });

  it('VAD 判没有人声：直接回空串（noSpeech），不 decode', async () => {
    const { script, log } = setupRealWorker({ speech: false });
    const engine = track(new LocalAsrEngine({ workerScript: script }));
    engine.configure(target([], path.join(dir, 'silero_vad.onnx')));
    const result = await engine.transcribe(writeWav('noise.wav', 1));
    expect(result).toMatchObject({ text: '', noSpeech: true, audioMs: 1_000 });
    expect(readEvents(log).filter((event) => event.startsWith('rec:decode'))).toEqual([]);
  });

  it('没有 VAD 模型就不门控；非 16k 的 WAV 原采样率交给 sherpa（它自己重采样）', async () => {
    const { script, log } = setupRealWorker({ speech: false });
    const engine = track(new LocalAsrEngine({ workerScript: script }));
    engine.configure(target());
    const result = await engine.transcribe(writeWav('a.wav', 0.5, 24_000));
    expect(result.text).toBe('块1:12000');
    expect(readEvents(log)).toContain('rec:decode:12000@24000');
    expect(readEvents(log).some((event) => event.startsWith('vad:'))).toBe(false);
  });

  it('模型 SHA256 校验不符：fatal 指路重新下载，根本不加载 sherpa；校验通过照常加载', async () => {
    const { script, log } = setupRealWorker({});
    const model = path.join(dir, 'model.int8.onnx');
    writeFileSync(model, 'real-model-bytes');
    const good = createHash('sha256').update('real-model-bytes').digest('hex');
    const bad = track(new LocalAsrEngine({ workerScript: script }));
    bad.configure(target([{ path: model, sha256: '0'.repeat(64) }]));
    await expect(bad.transcribe(writeWav('a.wav', 0.2))).rejects.toThrow(/模型文件校验不符.*重新下载/);
    expect(readEvents(log)).not.toContain('sherpa:loaded');
    const ok = track(new LocalAsrEngine({ workerScript: script }));
    ok.configure(target([{ path: model, sha256: good }]));
    expect((await ok.transcribe(writeWav('b.wav', 0.2))).text).toBe('块1:3200');
  });

  it('stop 落在识别器构造中：构造照常返回，此后不再进任何 native 调用，排队的 job 作废', async () => {
    const { script, log } = setupRealWorker({ ctorMs: 400 });
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const engine = track(new LocalAsrEngine({ workerScript: script }));
    engine.configure(target());
    const pending = engine.transcribe(writeWav('a.wav', 0.2));
    await waitFor(() => readEvents(log).some((event) => event.startsWith('rec:ctor:start')), 'inside OfflineRecognizer constructor');
    appendFileSync(log, 'host:stop\n');
    const stopping = engine.stop();
    await expect(pending).rejects.toThrow(/已停止/);
    expect(readEvents(log)).not.toContain('rec:ctor:end');
    await stopping;
    const events = readEvents(log);
    expect(events.slice(events.indexOf('host:stop') + 1)).toEqual(['rec:ctor:end']);
    expect(terminate).not.toHaveBeenCalled();
  });

  it('坏 WAV 只回 job-error，worker 继续活着', async () => {
    const { script } = setupRealWorker({});
    const engine = track(new LocalAsrEngine({ workerScript: script }));
    engine.configure(target());
    const broken = path.join(dir, 'broken.wav');
    writeFileSync(broken, 'not a wav');
    await expect(engine.transcribe(broken)).rejects.toThrow(/读取音频失败：不是 WAV 文件/);
    await expect(engine.transcribe(path.join(dir, 'missing.wav'))).rejects.toThrow(/读取音频失败/);
    expect((await engine.transcribe(writeWav('ok.wav', 0.1))).text).toBe('块1:1600');
  });

  it('构造失败：fatal 降级不重启，且 fatal 发出前已清 BUSY（进程退出守卫不会空等）', async () => {
    const { script } = setupRealWorker({ ctorThrows: true });
    const engine = track(new LocalAsrEngine({ workerScript: script }));
    engine.configure(target());
    let guardMs = -1;
    const failed = engine.transcribe(writeWav('a.wav', 0.1)).catch((error: Error) => {
      const guard = exitGuard();
      const startedAt = Date.now();
      guard?.();
      guardMs = guard === undefined ? 0 : Date.now() - startedAt;
      return error.message;
    });
    expect(await failed).toMatch(/本机识别模型加载失败：bad model/);
    expect(guardMs).toBeGreaterThanOrEqual(0);
    expect(guardMs).toBeLessThan(100);
    expect(engine.status().state).toBe('failed');
  });
});

describe('local-audio', () => {
  it('decodeWav：44 字节头、带 LIST 块、双声道取平均；非 16 位 / 非 WAV 报中文错', () => {
    const mono = decodeWav(pcm16WavBytes(Buffer.from(new Int16Array([0, 16_384, -32_768]).buffer), 16_000));
    expect(mono.sampleRate).toBe(16_000);
    expect([...mono.samples]).toEqual([0, 0.5, -1]);

    // RIFF + LIST + fmt(stereo) + data
    const list = Buffer.concat([Buffer.from('LIST'), u32(4), Buffer.from('INFO')]);
    const fmt = Buffer.concat([Buffer.from('fmt '), u32(16), u16(1), u16(2), u32(8_000), u32(32_000), u16(4), u16(16)]);
    const pcm = Buffer.from(new Int16Array([1_000, 3_000, -2_000, 2_000]).buffer);
    const data = Buffer.concat([Buffer.from('data'), u32(pcm.length), pcm]);
    const body = Buffer.concat([Buffer.from('WAVE'), list, fmt, data]);
    const stereo = decodeWav(Buffer.concat([Buffer.from('RIFF'), u32(body.length), body]));
    expect(stereo.sampleRate).toBe(8_000);
    expect([...stereo.samples].map((value) => Math.round(value * 32_768))).toEqual([2_000, 0]);

    const float = Buffer.from(fmt);
    float.writeUInt16LE(3, 8);
    expect(() => decodeWav(Buffer.concat([Buffer.from('RIFF'), u32(0), Buffer.from('WAVE'), float, data]))).toThrow(/只支持 16 位 PCM/);
    expect(() => decodeWav(Buffer.from('hello world!'))).toThrow('不是 WAV 文件');
  });

  it('splitForDecode：不超长不切；超长按块尾最安静处切，块长不超上限、样本不丢', () => {
    const rate = 1_000;
    const loud = (seconds: number) => new Float32Array(seconds * rate).fill(0.5);
    expect(splitForDecode(loud(3), rate, 5)).toHaveLength(1);
    const audio = loud(12);
    audio.fill(0, 3_900, 4_100); // 4s 附近有一段静音
    const chunks = splitForDecode(audio, rate, 5);
    expect(chunks.reduce((sum, chunk) => sum + chunk.length, 0)).toBe(audio.length);
    expect(chunks.every((chunk) => chunk.length <= 5 * rate)).toBe(true);
    expect(Math.abs((chunks[0]?.length ?? 0) - 4_000)).toBeLessThanOrEqual(100);
  });

  it('joinTranscripts：中文直接相连，字母数字之间补空格，空块跳过', () => {
    expect(joinTranscripts(['今天天气很好，', ' 我们出去吧。'])).toBe('今天天气很好，我们出去吧。');
    expect(joinTranscripts(['review the', 'roadmap', '', '下周见'])).toBe('review the roadmap下周见');
  });
});

function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value);
  return out;
}

function u16(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16LE(value);
  return out;
}
