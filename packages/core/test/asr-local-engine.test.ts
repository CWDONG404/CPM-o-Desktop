/**
 * LocalAsrEngine 单测（真 worker_threads + 假 worker 脚本，不碰真模型）：
 * - 懒加载、严格 FIFO 单飞、队列封顶丢最旧、单条超时不 terminate；
 * - 停止握手：初始化（native 段）中 stop / ready 后 stop 都等 worker 在安全点自行退出，绝不 terminate；
 * - 崩溃重排一次、第二次判毒丸；重启超限标记失败、resetFailure 恢复；fatal 不重启；
 * - 换模型：旧 worker 退完才起新的（两份模型不同时在内存）；空闲释放与会话 pin；
 * - 进程退出守卫按函数名 holdExitUntilAsrSafe 认领：exit 时同步等 worker 走出 native 段；
 * - SHA256 校验结果本进程缓存：同一文件第二次拉起不再校验；
 * - 子进程：有在途转写时进程等它做完，闲着的在役 worker 不拦进程自然退出（unref 必须在挂 message 监听之后）。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalAsrEngine, type LocalAsrEngineOptions, type LocalAsrTarget } from '../src/plugins/asr/local-engine';
import { ASR_CONTROL_BUSY, ASR_CONTROL_STOP } from '../src/plugins/asr/local-protocol';

const EXIT_GUARD_NAME = 'holdExitUntilAsrSafe';
const ASR_SRC = path.resolve(__dirname, '../src/plugins/asr');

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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function readEvents(log: string): string[] {
  return existsSync(log) ? readFileSync(log, 'utf-8').split('\n').filter((line) => line !== '') : [];
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'cpm-asr-engine-test-'));
});

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.stop()));
  await waitFor(() => exitGuard() === undefined, 'all ASR workers exited');
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

interface FakeWorkerSpec {
  /** 模拟 native 初始化（同步阻塞，期间 BUSY 保持宿主预置的 1）。 */
  initMs?: number;
  /** 初始化直接报 fatal。 */
  fatal?: boolean;
  /** 每条 job 的模拟解码耗时（ms，按文件名里的 `-<ms>ms` 覆盖）。 */
  decodeMs?: number;
  /** 收到 stop：exit=安全点退出（默认）；ignore=装死。 */
  onStop?: 'exit' | 'ignore';
}

/** 假 worker：按 local-protocol.ts 握手；job 结果 = 文件名；文件名含 poison 就崩（exit 7），含 bad 回 job-error。 */
function writeFakeWorker(spec: FakeWorkerSpec): { script: string; log: string } {
  const log = path.join(dir, 'fake-worker.log');
  const script = path.join(dir, 'fake-worker.cjs');
  writeFileSync(
    script,
    `
const { parentPort, workerData } = require('node:worker_threads');
const { appendFileSync } = require('node:fs');
const path = require('node:path');
const STOP = ${ASR_CONTROL_STOP};
const BUSY = ${ASR_CONTROL_BUSY};
const spec = ${JSON.stringify(spec)};
const control = workerData.control;
const log = (event) => appendFileSync(${JSON.stringify(log)}, event + '\\n');
const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const leaveNative = () => { Atomics.store(control, BUSY, 0); Atomics.notify(control, BUSY); };
const exitSafely = (why) => { log('exit:' + why); leaveNative(); process.exit(0); };
log('start:' + workerData.recognizerConfig.name + ':verify=' + workerData.verify.length);
block(spec.initMs || 0);
log('init-done');
if (spec.fatal) { leaveNative(); parentPort.postMessage({ type: 'fatal', error: 'bad model' }); return; }
if (Atomics.load(control, STOP)) exitSafely('stop-during-init');
parentPort.on('message', (message) => {
  if (message.type === 'stop') {
    log('stop');
    if (spec.onStop === 'ignore') return;
    return exitSafely('stop');
  }
  const name = path.basename(message.wavPath);
  if (name.includes('poison')) { log('crash:' + name); process.exit(7); }
  Atomics.store(control, BUSY, 1);
  const custom = /-(\\d+)ms/.exec(name);
  log('job-start:' + name);
  block(custom ? Number(custom[1]) : (spec.decodeMs || 0));
  log('job-end:' + name);
  leaveNative();
  if (name.includes('bad')) return parentPort.postMessage({ type: 'job-error', id: message.id, error: 'bad wav' });
  parentPort.postMessage({ type: 'result', id: message.id, text: name, audioMs: 1000, decodeMs: 5 });
});
leaveNative();
parentPort.postMessage({ type: 'ready', loadMs: spec.initMs || 0 });
log('ready');
`,
  );
  return { script, log };
}

function target(name = 'model-a', files: LocalAsrTarget['files'] = []): LocalAsrTarget {
  return { modelId: 'sensevoice-small', key: name, recognizerConfig: { name }, files };
}

function track(options: LocalAsrEngineOptions): LocalAsrEngine {
  const engine = new LocalAsrEngine(options);
  engines.push(engine);
  return engine;
}

/** wav 路径只当标签用（假 worker 不读文件）；时长按文件体积估，文件不存在 = 0。 */
const wav = (name: string): string => path.join(dir, `${name}.wav`);

describe('LocalAsrEngine', () => {
  it('懒加载：配置好也不起 worker，第一条转写才拉起；结果按 job 回填', async () => {
    const { script, log } = writeFakeWorker({ initMs: 20 });
    const engine = track({ workerScript: script });
    engine.configure(target());
    await sleep(50);
    expect(readEvents(log)).toEqual([]);
    expect(engine.status().state).toBe('idle');
    const result = await engine.transcribe(wav('hello'));
    expect(result.text).toBe('hello.wav');
    expect(engine.status()).toMatchObject({ state: 'ready', modelId: 'sensevoice-small', queueLength: 0, loadMs: 20 });
  });

  it('严格 FIFO 单飞：同一时刻只有一条在 worker 里，兑现顺序 = 投递顺序', async () => {
    const { script, log } = writeFakeWorker({ initMs: 10 });
    const engine = track({ workerScript: script });
    engine.configure(target());
    const order: string[] = [];
    const jobs = ['a-80ms', 'b-5ms', 'c-30ms'].map((name) => engine.transcribe(wav(name)).then((result) => order.push(result.text)));
    expect(engine.status().queueLength).toBe(3);
    await Promise.all(jobs);
    expect(order).toEqual(['a-80ms.wav', 'b-5ms.wav', 'c-30ms.wav']);
    const events = readEvents(log).filter((event) => event.startsWith('job-'));
    expect(events).toEqual(['job-start:a-80ms.wav', 'job-end:a-80ms.wav', 'job-start:b-5ms.wav', 'job-end:b-5ms.wav', 'job-start:c-30ms.wav', 'job-end:c-30ms.wav']);
  });

  it('队列封顶：超了丢最旧（在途那条不丢）', async () => {
    const { script } = writeFakeWorker({ initMs: 10, decodeMs: 60 });
    const engine = track({ workerScript: script, maxQueue: 2 });
    engine.configure(target());
    const first = engine.transcribe(wav('j1'));
    await waitFor(() => engine.status().state === 'ready', 'ready');
    await sleep(5);
    const rest = ['j2', 'j3', 'j4'].map((name) => engine.transcribe(wav(name)).then((result) => result.text, (error: Error) => error.message));
    expect(await first).toMatchObject({ text: 'j1.wav' });
    expect(await Promise.all(rest)).toEqual([expect.stringContaining('丢弃了最早的一段'), 'j3.wav', 'j4.wav']);
  });

  it('单条超时只判这一条失败，不 terminate；worker 做完后接着处理下一条', async () => {
    const { script } = writeFakeWorker({ initMs: 10 });
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const engine = track({ workerScript: script, jobTimeoutBaseMs: 50, jobTimeoutPerAudioSecondMs: 0 });
    engine.configure(target());
    const slow = engine.transcribe(wav('slow-200ms'));
    const next = engine.transcribe(wav('next'));
    await expect(slow).rejects.toThrow(/本机转写超时/);
    expect(await next).toMatchObject({ text: 'next.wav' });
    expect(terminate).not.toHaveBeenCalled();
  });

  it('job-error 只拒这一条，worker 继续活着', async () => {
    const { script, log } = writeFakeWorker({ initMs: 10 });
    const engine = track({ workerScript: script });
    engine.configure(target());
    await expect(engine.transcribe(wav('bad'))).rejects.toThrow('bad wav');
    expect(await engine.transcribe(wav('good'))).toMatchObject({ text: 'good.wav' });
    expect(readEvents(log).filter((event) => event.startsWith('start:'))).toHaveLength(1);
  });

  it('初始化（native 段）中 stop：不 terminate，等构造返回后 worker 在安全点自行退出；排队的拒绝', async () => {
    const { script, log } = writeFakeWorker({ initMs: 400 });
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const engine = track({ workerScript: script });
    engine.configure(target());
    const pending = engine.transcribe(wav('never'));
    await waitFor(() => readEvents(log).length > 0, 'worker started');
    const stopping = engine.stop().then(() => readEvents(log));
    await expect(pending).rejects.toThrow(/已停止/);
    expect(readEvents(log)).not.toContain('init-done'); // stop 确实落在构造期间
    expect(await stopping).toEqual(['start:model-a:verify=0', 'init-done', 'exit:stop-during-init']);
    expect(terminate).not.toHaveBeenCalled();
    await expect(engine.transcribe(wav('after'))).rejects.toThrow(/已停止/);
  });

  it('崩溃：在途那条重排一次，同一条第二次弄崩判毒丸；其余照常、重启后继续', async () => {
    const { script, log } = writeFakeWorker({ initMs: 10 });
    const engine = track({ workerScript: script });
    engine.configure(target());
    const poison = engine.transcribe(wav('poison'));
    const after = engine.transcribe(wav('after'));
    await expect(poison).rejects.toThrow(/两次导致本机识别线程崩溃/);
    expect(await after).toMatchObject({ text: 'after.wav' });
    expect(readEvents(log).filter((event) => event.startsWith('crash:'))).toHaveLength(2);
    expect(readEvents(log).filter((event) => event.startsWith('start:'))).toHaveLength(3);
  });

  it('重启超限标记失败（拒绝新转写），resetFailure 后恢复', async () => {
    const { script } = writeFakeWorker({ initMs: 5 });
    const engine = track({ workerScript: script, maxRestarts: 1 });
    engine.configure(target());
    const results = await Promise.allSettled([engine.transcribe(wav('poison-1')), engine.transcribe(wav('poison-2'))]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(engine.status().state).toBe('failed');
    expect(engine.status().detail).toMatch(/重启超过 1 次/);
    await expect(engine.transcribe(wav('x'))).rejects.toThrow(/重启超过/);
    engine.resetFailure();
    expect(await engine.transcribe(wav('ok'))).toMatchObject({ text: 'ok.wav' });
  });

  it('fatal（模型加载失败）不重启，直接标记失败', async () => {
    const { script, log } = writeFakeWorker({ fatal: true });
    const engine = track({ workerScript: script });
    engine.configure(target());
    await expect(engine.transcribe(wav('x'))).rejects.toThrow('bad model');
    await sleep(50);
    expect(readEvents(log).filter((event) => event.startsWith('start:'))).toHaveLength(1);
    expect(engine.status()).toMatchObject({ state: 'failed', detail: 'bad model' });
  });

  it('换模型：旧 worker 退役完才起新的，在途那条交给新 worker；不 terminate', async () => {
    const { script, log } = writeFakeWorker({ initMs: 10 });
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const engine = track({ workerScript: script });
    engine.configure(target('model-a'));
    const busy = engine.transcribe(wav('long-150ms'));
    await waitFor(() => readEvents(log).includes('job-start:long-150ms.wav'), 'decoding on model-a');
    engine.configure(target('model-b'));
    expect((await busy).text).toBe('long-150ms.wav');
    const events = readEvents(log);
    const exitA = events.indexOf('exit:stop');
    const startB = events.indexOf('start:model-b:verify=0');
    expect(exitA).toBeGreaterThan(-1);
    expect(startB).toBeGreaterThan(exitA); // 新 worker 在旧的退出之后才起
    expect(events.filter((event) => event === 'job-start:long-150ms.wav')).toHaveLength(2); // 新 worker 重做了在途那条
    expect(terminate).not.toHaveBeenCalled();
  });

  it('同 key 重复 configure 不重启；configure(undefined) 拒绝排队并给原因', async () => {
    const { script, log } = writeFakeWorker({ initMs: 10, decodeMs: 50 });
    const engine = track({ workerScript: script });
    engine.configure(target());
    await engine.transcribe(wav('one'));
    engine.configure(target());
    expect(readEvents(log).filter((event) => event.startsWith('start:'))).toHaveLength(1);
    const pending = engine.transcribe(wav('two'));
    engine.configure(undefined, '本机模型未下载');
    await expect(pending).rejects.toThrow('本机模型未下载');
    await expect(engine.transcribe(wav('three'))).rejects.toThrow('本机模型未下载');
    expect(engine.status().detail).toBe('本机模型未下载');
  });

  it('pin 预热、会话期间不释放；unpin 后空闲到点释放；0 = 不自动释放', async () => {
    const { script, log } = writeFakeWorker({ initMs: 10 });
    const engine = track({ workerScript: script });
    engine.setIdleRelease(80);
    engine.configure(target());
    engine.pin('sess-1');
    await waitFor(() => engine.status().state === 'ready', 'warmed up by pin');
    await sleep(150);
    expect(engine.status().state).toBe('ready'); // 有活跃会话：不释放
    engine.unpin('sess-1');
    await waitFor(() => readEvents(log).includes('exit:stop'), 'idle release');
    expect(engine.status().state).toBe('idle');

    engine.setIdleRelease(0);
    await engine.transcribe(wav('again'));
    await sleep(150);
    expect(engine.status().state).toBe('ready');
  });

  it('进程退出守卫：worker 存活时挂上，exit 时同步等它走出 native 段，全部退出后摘除', async () => {
    const { script, log } = writeFakeWorker({ initMs: 400 });
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const engine = track({ workerScript: script });
    expect(exitGuard()).toBeUndefined();
    engine.configure(target());
    engine.pin('sess');
    const guard = exitGuard();
    expect(guard).toBeDefined();
    await waitFor(() => readEvents(log).length > 0, 'worker started');
    guard?.(); // 模拟进程退出：'exit' 事件里同步阻塞
    expect(readEvents(log)).toEqual(['start:model-a:verify=0', 'init-done', 'exit:stop-during-init']);
    await engine.stop();
    await waitFor(() => exitGuard() === undefined, 'exit guard removed');
    expect(terminate).not.toHaveBeenCalled();
  });

  it('宽限兜底：空闲（BUSY=0）却不响应 stop 的 worker，超时后才 terminate', async () => {
    const { script } = writeFakeWorker({ initMs: 10, onStop: 'ignore' });
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const engine = track({ workerScript: script, stopTimeoutMs: 120 });
    engine.configure(target());
    await engine.transcribe(wav('x'));
    const stoppedAt = Date.now();
    await engine.stop();
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(Date.now() - stoppedAt).toBeGreaterThanOrEqual(100);
  });

  it('子进程：有活要干时等转写做完再退；闲着的在役 worker 不拦进程自然退出', () => {
    const { script } = writeFakeWorker({ initMs: 50, decodeMs: 100 });
    for (const name of ['local-engine', 'local-job-queue', 'local-protocol', 'local-worker-host']) {
      const source = readFileSync(path.join(ASR_SRC, `${name}.ts`), 'utf-8');
      const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
      writeFileSync(path.join(dir, `${name}.js`), outputText);
    }
    const child = path.join(dir, 'child.cjs');
    writeFileSync(
      child,
      `
const { LocalAsrEngine } = require('./local-engine.js');
const engine = new LocalAsrEngine({ workerScript: ${JSON.stringify(script)} });
engine.configure({ modelId: 'sensevoice-small', key: 'k', recognizerConfig: { name: 'k' }, files: [] });
// 不 await、不 stop：只靠在途转写 ref 住进程
engine.transcribe(${JSON.stringify(wav('job'))}).then((result) => console.log('done:' + result.text));
process.on('exit', (code) => console.log('exit:' + code));
`,
    );
    const startedAt = Date.now();
    const result = spawnSync(process.execPath, [child], { encoding: 'utf8', timeout: 15_000 });
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(['done:job.wav', 'exit:0']);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  });

  it('SHA256 校验结果本进程缓存：ready 之后同一文件再拉起 worker 不再带去校验', async () => {
    const { script, log } = writeFakeWorker({ initMs: 5 });
    const model = path.join(dir, 'model.onnx');
    writeFileSync(model, 'model-bytes');
    const engine = track({ workerScript: script });
    engine.configure(target('model-a', [{ path: model, sha256: 'x' }]));
    await engine.transcribe(wav('one'));
    await engine.unload();
    await engine.transcribe(wav('two'));
    expect(readEvents(log).filter((event) => event.startsWith('start:'))).toEqual(['start:model-a:verify=1', 'start:model-a:verify=0']);
    // 文件被替换（体积 / 修改时间变了）：重新校验
    appendFileSync(model, '-changed');
    await engine.unload();
    await engine.transcribe(wav('three'));
    expect(readEvents(log).filter((event) => event.startsWith('start:')).at(-1)).toBe('start:model-a:verify=1');
  });
});
