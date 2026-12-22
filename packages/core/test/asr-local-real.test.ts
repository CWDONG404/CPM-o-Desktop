/**
 * 本机转写真模型用例（默认跳过；CPM_ASR_REAL=1 才跑，要联网下载约 320MB 模型、要 macOS 的 say 合成测试音频）：
 *   CPM_ASR_REAL=1 pnpm -F @cpmo/core exec vitest run test/asr-local-real.test.ts
 * 可选 CPM_ASR_REAL_MODELS=<模型根>（已下好的 <数据根>/models/asr；缺省 $TMPDIR/cpm-asr-real-models/asr，没有就真下载）。
 * - 真下载：本次实现的下载器从 hf-mirror / ModelScope 下两个模型（已在就跳过），SHA256 校验；
 * - 真识别：真 local-worker（现场转译）+ 真 sherpa-onnx-node 1.12.34，经 AsrCenter（cordis 插件）与引擎两条路径各跑一遍，
 *   记录出字延迟，并断言识别期间主线程事件循环最大延迟 < 50ms（解码全在 worker 里）；
 * - 反复启停 10 次（加载中 / 解码中 stop）不崩（SIGABRT 会直接带走测试进程）。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as asrPlugin from '../src/plugins/asr';
import { LocalAsrEngine } from '../src/plugins/asr/local-engine';
import { AsrModelStore } from '../src/plugins/asr/local-model-store';
import { ASR_LOCAL_MODELS, asrModelDir, asrRecognizerConfig } from '../src/plugins/asr/local-models';

const REAL = process.env.CPM_ASR_REAL === '1' && process.platform === 'darwin' && fs.existsSync('/usr/bin/say');
const ASR_SRC = path.resolve(__dirname, '../src/plugins/asr');
const MODELS_ROOT = process.env.CPM_ASR_REAL_MODELS ?? path.join(os.tmpdir(), 'cpm-asr-real-models', 'asr');
const TIMEOUT = 15 * 60_000;

let work: string;
let workerScript: string;
const sentences = {
  weather: { text: '今天天气很好，我们出去散步吧。', expect: ['天气', '散步'] },
  meeting: { text: '请帮我把明天上午的会议改到下午三点，顺便通知一下项目组的同事。', expect: ['会议', '下午', '项目组'] },
};
const audio: Record<string, string> = {};

/** say 合成 → afconvert 转 16kHz mono PCM16 WAV（与录音插件写的格式一致）。 */
function synthesize(name: string, text: string): string {
  const aiff = path.join(work, `${name}.aiff`);
  const wav = path.join(work, `${name}.wav`);
  execFileSync('/usr/bin/say', ['-v', 'Tingting', '-o', aiff, text]);
  execFileSync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', aiff, wav]);
  return wav;
}

/** 解码期间主线程事件循环延迟（10ms 定时器漂移的最大值，ms）。 */
async function measureLag<T>(run: () => Promise<T>): Promise<{ result: T; maxLagMs: number; elapsedMs: number }> {
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  histogram.enable();
  let maxLagMs = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxLagMs = Math.max(maxLagMs, now - last - 10);
    last = now;
  }, 10);
  const startedAt = performance.now();
  try {
    const result = await run();
    return { result, maxLagMs: Math.max(maxLagMs, histogram.max / 1e6 - 10), elapsedMs: performance.now() - startedAt };
  } finally {
    clearInterval(timer);
    histogram.disable();
  }
}

function realTarget(id: keyof typeof ASR_LOCAL_MODELS) {
  const spec = ASR_LOCAL_MODELS[id];
  const dir = asrModelDir(MODELS_ROOT, spec);
  return {
    modelId: id,
    key: `${id}-real`,
    recognizerConfig: asrRecognizerConfig(spec, MODELS_ROOT, 2),
    files: [
      { path: path.join(dir, spec.model.rel), sha256: spec.model.sha256 },
      { path: path.join(dir, spec.tokens.rel), sha256: spec.tokens.sha256 },
    ],
  };
}

describe.skipIf(!REAL)('本机转写真模型（CPM_ASR_REAL=1）', () => {
  beforeAll(async () => {
    // worker 转译进临时目录，旁边软链真 sherpa-onnx-node（require 就近解析到它；包内再按真实路径找平台包）
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-asr-real-'));
    fs.mkdirSync(path.join(work, 'node_modules'));
    fs.symlinkSync(path.resolve(__dirname, '../node_modules/sherpa-onnx-node'), path.join(work, 'node_modules', 'sherpa-onnx-node'));
    for (const name of ['local-worker', 'local-protocol', 'local-audio']) {
      const source = fs.readFileSync(path.join(ASR_SRC, `${name}.ts`), 'utf-8');
      const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
      fs.writeFileSync(path.join(work, `${name}.js`), outputText);
    }
    workerScript = path.join(work, 'local-worker.js');
    for (const [name, sentence] of Object.entries(sentences)) audio[name] = synthesize(name, sentence.text);
  }, TIMEOUT);

  afterAll(() => {
    if (work !== undefined) fs.rmSync(work, { recursive: true, force: true });
  });

  it('真下载两个模型（hf-mirror → ModelScope，断点续传 + SHA256），已在就跳过', async () => {
    const store = new AsrModelStore(MODELS_ROOT);
    for (const id of ['sensevoice-small', 'paraformer-zh-small'] as const) {
      const startedAt = Date.now();
      store.download(id);
      while (store.downloading(id)) await new Promise((resolve) => setTimeout(resolve, 200));
      const info = store.info(id);
      expect(info.download.error).toBeUndefined();
      expect(info.installed).toBe(true);
      console.log(`[asr-real] ${id} 就绪（${((Date.now() - startedAt) / 1000).toFixed(1)}s）`);
    }
  }, TIMEOUT);

  it('经 AsrCenter（provider=local，SenseVoice）真识别：带标点的中文，主线程不被阻塞', async () => {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    await ctx.start();
    ctx.plugin(configCenterPlugin);
    await new Promise((resolve) => setImmediate(resolve));
    ctx.plugin(asrPlugin, { modelsRoot: MODELS_ROOT, totalMemoryBytes: 32 * 1024 ** 3, engine: { workerScript } });
    await new Promise((resolve) => setImmediate(resolve));
    try {
      ctx.configCenter.setMany('asr', { enabled: true, provider: 'local', localModel: 'sensevoice-small' });
      const cold = await measureLag(() => ctx.asr.transcribe(audio.weather!));
      const warm = await measureLag(() => ctx.asr.transcribe(audio.meeting!));
      console.log(`[asr-real] SenseVoice 冷启动 ${cold.elapsedMs.toFixed(0)}ms「${cold.result}」主线程最大延迟 ${cold.maxLagMs.toFixed(1)}ms`);
      console.log(`[asr-real] SenseVoice 热解码 ${warm.elapsedMs.toFixed(0)}ms「${warm.result}」主线程最大延迟 ${warm.maxLagMs.toFixed(1)}ms`);
      for (const word of sentences.weather.expect) expect(cold.result).toContain(word);
      for (const word of sentences.meeting.expect) expect(warm.result).toContain(word);
      expect(cold.result).toMatch(/[，。]/); // SenseVoice 带标点
      expect(cold.maxLagMs).toBeLessThan(50);
      expect(warm.maxLagMs).toBeLessThan(50);
      expect(ctx.asr.status().engine).toMatchObject({ state: 'ready', modelId: 'sensevoice-small' });
    } finally {
      await ctx.stop();
    }
  }, TIMEOUT);

  it('引擎直跑 Paraformer：中文正确、无标点', async () => {
    const engine = new LocalAsrEngine({ workerScript });
    try {
      engine.configure(realTarget('paraformer-zh-small'));
      const result = await engine.transcribe(audio.weather!);
      console.log(`[asr-real] Paraformer 「${result.text}」解码 ${result.decodeMs}ms / 音频 ${result.audioMs}ms`);
      for (const word of sentences.weather.expect) expect(result.text).toContain(word);
      expect(result.text).not.toMatch(/[，。]/);
    } finally {
      await engine.stop();
    }
  }, TIMEOUT);

  it('反复启停 10 次（加载中 stop / 解码中 stop / 正常 stop）不崩', async () => {
    for (let round = 0; round < 10; round += 1) {
      const engine = new LocalAsrEngine({ workerScript });
      engine.configure(realTarget(round % 2 === 0 ? 'paraformer-zh-small' : 'sensevoice-small'));
      const pending = engine.transcribe(audio.meeting!).catch((error: Error) => error.message);
      await new Promise((resolve) => setTimeout(resolve, [50, 300, 800][round % 3]));
      await engine.stop();
      const outcome = await pending;
      expect(typeof outcome === 'string' ? outcome : outcome.text).toBeTruthy();
    }
  }, TIMEOUT);
});
