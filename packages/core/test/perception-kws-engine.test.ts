/**
 * WorkerKwsEngine 停止握手单测（真 worker_threads，不碰真模型）：
 * - 假 worker 脚本：按 kws-protocol.ts 的握手行事，用同步阻塞模拟 sherpa native 构造（不让出线程）；
 * - 真 kws-worker.ts（现场转译）+ 假 sherpa-onnx-node 模块：验证 worker 侧的检查点与 BUSY 维护。
 * 核心不变式：worker 处于 native 段时绝不 terminate（真实环境里那会让整个进程 SIGABRT），
 * 停止一律等它走到安全点自行退出；退役 worker 的消息/退出不再影响引擎（不串台、不重启）。
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KWS_WORKER_MAX_RESTARTS } from '../src/constants';
import { WorkerKwsEngine, type KwsEngineOptions } from '../src/plugins/perception/kws-engine';
import { KWS_CONTROL_BUSY, KWS_CONTROL_STOP } from '../src/plugins/perception/kws-protocol';

const PERCEPTION_SRC = path.resolve(__dirname, '../src/plugins/perception');
/** kws-engine.ts 的进程退出守卫（按函数名认领，免得为测试导出内部函数）。 */
const EXIT_GUARD_NAME = 'holdExitUntilSafe';

let dir: string;
const engines: WorkerKwsEngine[] = [];

const exitGuard = (): (() => void) | undefined =>
  process.listeners('exit').find((listener) => listener.name === EXIT_GUARD_NAME) as (() => void) | undefined;

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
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

function track(engine: WorkerKwsEngine): WorkerKwsEngine {
  engines.push(engine);
  return engine;
}

function engineOptions() {
  const onHit = vi.fn<(keyword: string) => void>();
  const onFatal = vi.fn<(error: string) => void>();
  const options: KwsEngineOptions = {
    modelPaths: { vadModel: 'vad.onnx', encoder: 'enc.onnx', decoder: 'dec.onnx', joiner: 'joiner.onnx', tokens: 'tokens.txt' },
    keywordsFileContent: 'x iǎo zh ù sh ǒu @小助手\n',
    keywordsScore: 2.5,
    keywordsThreshold: 0.2,
    onHit,
    onFatal,
  };
  return { options, onHit, onFatal };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'cpm-kws-engine-test-'));
});

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.stop()));
  // 宽限放弃时 stop 先兑现、worker 稍后才退：等全部真正退出（守卫摘除），用例之间互不串
  await waitFor(() => exitGuard() === undefined, 'all KWS workers exited');
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

// ─── 假 worker 脚本（宿主侧握手） ──────────────────────────────

interface FakeWorkerSpec {
  /** 模拟 native 初始化时长（ms）：同步阻塞，期间 BUSY 保持宿主预置的 1。 */
  initMs: number;
  /** 收到 stop 的反应：exit=安全点自行退出（默认）；ignore=空闲装死；crash=发 fatal 再抛未捕获异常（宿主收 error + 非 0 exit）。 */
  onStop?: 'exit' | 'ignore' | 'crash';
  /** 构造一结束就回报的命中词（发在 STOP 检查之前：模拟退役前后都可能到达的迟到消息）。 */
  hitAfterInit?: string;
  /** ready 后多久意外崩溃（exit code 7）。 */
  crashAfterReadyMs?: number;
}

function writeFakeWorker(spec: FakeWorkerSpec): { script: string; log: string } {
  const log = path.join(dir, 'fake-worker.log');
  const script = path.join(dir, 'fake-worker.cjs');
  writeFileSync(
    script,
    `
const { parentPort, workerData } = require('node:worker_threads');
const { appendFileSync } = require('node:fs');
const STOP = ${KWS_CONTROL_STOP};
const BUSY = ${KWS_CONTROL_BUSY};
const spec = ${JSON.stringify(spec)};
const control = workerData.control;
const log = (event) => appendFileSync(${JSON.stringify(log)}, event + '\\n');
const block = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const leaveNative = () => { Atomics.store(control, BUSY, 0); Atomics.notify(control, BUSY); };
const exitSafely = (why) => { log('exit:' + why); leaveNative(); process.exit(0); };
log('start');
block(spec.initMs);
log('init-done');
if (spec.hitAfterInit) parentPort.postMessage({ type: 'hit', keyword: spec.hitAfterInit });
if (Atomics.load(control, STOP)) exitSafely('stop-during-init');
parentPort.on('message', (message) => {
  if (message.type !== 'stop') return;
  log('stop');
  if (spec.onStop === 'ignore') return;
  if (spec.onStop === 'crash') {
    parentPort.postMessage({ type: 'fatal', error: 'boom on stop' });
    throw new Error('boom on stop');
  }
  exitSafely('stop');
});
leaveNative();
parentPort.postMessage({ type: 'ready' });
log('ready');
if (spec.crashAfterReadyMs !== undefined) setTimeout(() => process.exit(7), spec.crashAfterReadyMs);
`,
  );
  return { script, log };
}

describe('WorkerKwsEngine 停止握手（假 worker）', () => {
  it('初始化（native 段）中 stop：ready 前不 terminate，等构造返回后 worker 在安全点自行退出', async () => {
    const { script, log } = writeFakeWorker({ initMs: 500 });
    const { options, onFatal } = engineOptions();
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const engine = track(new WorkerKwsEngine({ workerScript: script }));
    engine.start(options);
    await waitFor(() => readEvents(log).includes('start'), 'worker started');

    // stop 兑现那一刻读日志：worker 必须已走完「native 构造」并在检查点自行退出
    const stopping = engine.stop().then(() => readEvents(log));
    expect(readEvents(log)).toEqual(['start']); // stop 确实落在构造期间
    expect(engine.running).toBe(false);
    await sleep(100);
    expect(terminate).not.toHaveBeenCalled();

    expect(await stopping).toEqual(['start', 'init-done', 'exit:stop-during-init']);
    expect(terminate).not.toHaveBeenCalled();
    expect(onFatal).not.toHaveBeenCalled();
  });

  it('ready 后 stop：worker 收到 stop 自行退出，同样不 terminate', async () => {
    const { script, log } = writeFakeWorker({ initMs: 30 });
    const { options } = engineOptions();
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const engine = track(new WorkerKwsEngine({ workerScript: script }));
    engine.start(options);
    await waitFor(() => readEvents(log).includes('ready'), 'worker ready');

    await engine.stop();
    expect(terminate).not.toHaveBeenCalled();
    expect(readEvents(log)).toEqual(['start', 'init-done', 'ready', 'stop', 'exit:stop']);
  });

  it('主动停止期间不重启：退役 worker 发 fatal、抛未捕获异常一律作废', async () => {
    const { script, log } = writeFakeWorker({ initMs: 30, onStop: 'crash' });
    const { options, onFatal } = engineOptions();
    const engine = track(new WorkerKwsEngine({ workerScript: script }));
    engine.start(options);
    await waitFor(() => readEvents(log).includes('ready'), 'worker ready');

    await engine.stop();
    await sleep(100); // 给（错误的）重启留出发生的时间
    expect(readEvents(log).filter((event) => event === 'start')).toHaveLength(1);
    expect(onFatal).not.toHaveBeenCalled();
  });

  it('快速重启：初始化中被替换的旧 worker 自行退出，其迟到消息不串到新配置', async () => {
    const { script, log } = writeFakeWorker({ initMs: 500, hitAfterInit: '小助手' });
    const first = engineOptions();
    const second = engineOptions();
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const engine = track(new WorkerKwsEngine({ workerScript: script }));
    engine.start(first.options);
    await waitFor(() => readEvents(log).includes('start'), 'first worker started');
    engine.start(second.options);
    expect(readEvents(log)).toEqual(['start']); // 替换确实发生在旧 worker 构造期间

    await waitFor(() => second.onHit.mock.calls.length === 1, 'hit from the new worker');
    await waitFor(() => readEvents(log).includes('exit:stop-during-init'), 'old worker exited');
    expect(first.onHit).not.toHaveBeenCalled();
    expect(terminate).not.toHaveBeenCalled();
    expect(engine.running).toBe(true);
    const events = readEvents(log);
    expect(events.filter((event) => event === 'start')).toHaveLength(2);
    expect(events.filter((event) => event === 'ready')).toHaveLength(1);
  });

  it('热重载：已就绪的旧 worker 退役时发 fatal、抛异常，不影响新 worker（不降级、不重启）', async () => {
    const { script, log } = writeFakeWorker({ initMs: 30, onStop: 'crash' });
    const first = engineOptions();
    const second = engineOptions();
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const engine = track(new WorkerKwsEngine({ workerScript: script }));
    engine.start(first.options);
    await waitFor(() => readEvents(log).includes('ready'), 'first worker ready');
    engine.start(second.options);

    await waitFor(() => readEvents(log).filter((event) => event === 'ready').length === 2, 'second worker ready');
    await waitFor(() => readEvents(log).includes('stop'), 'old worker got stop');
    await sleep(100); // 旧 worker 的 fatal / error / exit 都已派发
    expect(first.onFatal).not.toHaveBeenCalled();
    expect(second.onFatal).not.toHaveBeenCalled();
    expect(engine.running).toBe(true);
    expect(terminate).not.toHaveBeenCalled();
    expect(readEvents(log).filter((event) => event === 'start')).toHaveLength(2);
  });

  it('意外崩溃仍自动重启，超限降级 onFatal', async () => {
    const { script, log } = writeFakeWorker({ initMs: 10, crashAfterReadyMs: 10 });
    const { options, onFatal } = engineOptions();
    const engine = track(new WorkerKwsEngine({ workerScript: script }));
    engine.start(options);

    await waitFor(() => onFatal.mock.calls.length === 1, 'fatal after restarts', 5_000);
    expect(readEvents(log).filter((event) => event === 'start')).toHaveLength(KWS_WORKER_MAX_RESTARTS + 1);
    expect(onFatal.mock.calls[0]?.[0]).toContain('重启超限');
    expect(engine.running).toBe(false);
  });

  it('宽限兜底：空闲（BUSY=0）却不响应 stop 的 worker，超时后才 terminate', async () => {
    const { script, log } = writeFakeWorker({ initMs: 10, onStop: 'ignore' });
    const { options } = engineOptions();
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const engine = track(new WorkerKwsEngine({ workerScript: script, stopTimeoutMs: 150 }));
    engine.start(options);
    await waitFor(() => readEvents(log).includes('ready'), 'worker ready');

    const stoppedAt = Date.now();
    await engine.stop();
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(Date.now() - stoppedAt).toBeGreaterThanOrEqual(100);
  });

  it('宽限兜底：期满仍在 native 段绝不 terminate，放手等它自行退出', async () => {
    const { script, log } = writeFakeWorker({ initMs: 600 });
    const { options } = engineOptions();
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const engine = track(new WorkerKwsEngine({ workerScript: script, stopTimeoutMs: 100 }));
    engine.start(options);
    await waitFor(() => readEvents(log).includes('start'), 'worker started');

    await engine.stop(); // 宽限期满即放弃等待
    expect(terminate).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    await waitFor(() => readEvents(log).includes('exit:stop-during-init'), 'worker exits by itself');
    await waitFor(() => exitGuard() === undefined, 'worker exited');
    expect(terminate).not.toHaveBeenCalled();
  });

  it('进程退出守卫：有存活 worker 时挂上，exit 时同步等 worker 走出 native 段，全部退出后摘除', async () => {
    const { script, log } = writeFakeWorker({ initMs: 500 });
    const { options } = engineOptions();
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const engine = track(new WorkerKwsEngine({ workerScript: script }));
    expect(exitGuard()).toBeUndefined();
    engine.start(options);
    const guard = exitGuard();
    expect(guard).toBeDefined();
    await waitFor(() => readEvents(log).includes('start'), 'worker started');

    guard?.(); // 模拟进程退出：'exit' 事件里同步阻塞
    // 守卫返回那一刻 worker 必已走出「native 构造」，并因 STOP 在检查点就地收尾
    expect(readEvents(log)).toEqual(['start', 'init-done', 'exit:stop-during-init']);

    await engine.stop();
    await waitFor(() => exitGuard() === undefined, 'exit guard removed');
    expect(terminate).not.toHaveBeenCalled();
  });

  it('子进程：闲着的在役 worker 不拦进程自然退出', () => {
    const { script, log } = writeFakeWorker({ initMs: 20 });
    const perceptionDir = path.join(dir, 'src', 'plugins', 'perception');
    mkdirSync(perceptionDir, { recursive: true });
    for (const name of ['kws-engine', 'kws-protocol']) {
      const source = readFileSync(path.join(PERCEPTION_SRC, `${name}.ts`), 'utf-8');
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      });
      writeFileSync(path.join(perceptionDir, `${name}.js`), outputText);
    }
    // kws-engine.ts only needs this one constant; keep the child fixture independent of the full core build.
    writeFileSync(path.join(dir, 'src', 'constants.js'), `module.exports = { KWS_WORKER_MAX_RESTARTS: ${KWS_WORKER_MAX_RESTARTS} };\n`);
    const child = path.join(dir, 'child.cjs');
    writeFileSync(
      child,
      `
const { existsSync, readFileSync } = require('node:fs');
const { WorkerKwsEngine } = require('./src/plugins/perception/kws-engine.js');
const engine = new WorkerKwsEngine({ workerScript: ${JSON.stringify(script)} });
engine.start({
  modelPaths: { vadModel: 'vad.onnx', encoder: 'enc.onnx', decoder: 'dec.onnx', joiner: 'joiner.onnx', tokens: 'tokens.txt' },
  keywordsFileContent: '',
  keywordsScore: 2.5,
  keywordsThreshold: 0.2,
  onHit: () => {},
  onFatal: () => {},
});
const waitForReady = setInterval(() => {
  if (!existsSync(${JSON.stringify(log)}) || !readFileSync(${JSON.stringify(log)}, 'utf8').includes('ready\\n')) return;
  clearInterval(waitForReady);
  process.stdout.write('ready\\n');
}, 5);
process.on('exit', (code) => process.stdout.write('exit:' + code + '\\n'));
`,
    );

    const result = spawnSync(process.execPath, [child], { encoding: 'utf8', timeout: 5_000 });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual(['ready', 'exit:0']);
  });
});

// ─── 真 kws-worker.ts + 假 sherpa-onnx-node（worker 侧检查点） ───

interface FakeSherpaSpec {
  /** KeywordSpotter 构造耗时（ms，同步阻塞）。 */
  ctorMs?: number;
  /** KeywordSpotter 构造直接抛错（模拟模型坏）。 */
  ctorThrows?: boolean;
  /** getResult 回报的关键词（空串 = 未命中）。 */
  keyword?: string;
}

/** 把真 worker 转译进临时目录，旁边放一个同名假 native 模块（require 就近解析到它）。 */
function setupRealWorker(spec: FakeSherpaSpec): { script: string; log: string } {
  const log = path.join(dir, 'sherpa.log');
  for (const name of ['kws-worker', 'kws-protocol']) {
    const source = readFileSync(path.join(PERCEPTION_SRC, `${name}.ts`), 'utf-8');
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
class Vad {
  constructor() { log('vad:ctor'); }
  acceptWaveform() { log('vad:accept'); }
  isDetected() { return true; }
  isEmpty() { return true; }
  front() {}
  pop() {}
}
class KeywordSpotter {
  constructor() {
    log('kws:ctor:start');
    if (spec.ctorThrows) throw new Error('bad model');
    block(spec.ctorMs || 0);
    log('kws:ctor:end');
  }
  createStream() {
    log('kws:createStream');
    const stream = { pending: 0, acceptWaveform() { log('kws:accept'); stream.pending += 1; } };
    return stream;
  }
  isReady(stream) { return stream.pending > 0; }
  decode(stream) { stream.pending -= 1; }
  getResult() { return { keyword: spec.keyword || '' }; }
  reset() {}
}
module.exports = { Vad, KeywordSpotter };
`,
  );
  return { script: path.join(dir, 'kws-worker.js'), log };
}

describe('kws-worker 停止检查点（真 worker 脚本 + 假 native 模块）', () => {
  it('stop 落在 KeywordSpotter 构造中：构造照常返回，此后不再进任何 native 调用，排队的 PCM 作废', async () => {
    const { script, log } = setupRealWorker({ ctorMs: 400, keyword: '小助手' });
    const { options, onHit, onFatal } = engineOptions();
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const engine = track(new WorkerKwsEngine({ workerScript: script }));
    engine.start(options);
    engine.feed(new Float32Array(1_600)); // 初始化期间投递，排在 worker 端口里
    await waitFor(() => readEvents(log).includes('kws:ctor:start'), 'inside KeywordSpotter constructor');

    appendFileSync(log, 'host:stop\n');
    const stopping = engine.stop();
    expect(readEvents(log)).not.toContain('kws:ctor:end'); // stop 确实落在构造期间
    await stopping;
    expect(terminate).not.toHaveBeenCalled();
    const events = readEvents(log);
    expect(events.slice(events.indexOf('host:stop') + 1)).toEqual(['kws:ctor:end']);
    expect(events).not.toContain('kws:createStream');
    expect(events).not.toContain('vad:accept');
    expect(onHit).not.toHaveBeenCalled();
    expect(onFatal).not.toHaveBeenCalled();
  });

  it('正常路径：初始化期间喂的 PCM 在 ready 后处理、命中回报；stop 后自行退出', async () => {
    const { script, log } = setupRealWorker({ ctorMs: 30, keyword: '小助手' });
    const { options, onHit } = engineOptions();
    const terminate = vi.spyOn(Worker.prototype, 'terminate');
    const engine = track(new WorkerKwsEngine({ workerScript: script }));
    engine.start(options);
    engine.feed(new Float32Array(1_600));

    await waitFor(() => onHit.mock.calls.length === 1, 'keyword hit');
    expect(onHit).toHaveBeenCalledWith('小助手');
    expect(readEvents(log)).toEqual(expect.arrayContaining(['kws:createStream', 'vad:accept', 'kws:accept']));
    await engine.stop();
    expect(terminate).not.toHaveBeenCalled();
  });

  it('初始化失败：fatal 降级不重启，且 fatal 发出前已清 BUSY（进程退出守卫不会空等）', async () => {
    const { script, log } = setupRealWorker({ ctorThrows: true });
    let guardMs = -1;
    const { options, onFatal } = engineOptions();
    onFatal.mockImplementation(() => {
      // fatal 消息先于 exit 事件派发：此刻 worker 仍登记在守卫里
      const guard = exitGuard();
      const startedAt = Date.now();
      guard?.();
      guardMs = guard === undefined ? -1 : Date.now() - startedAt;
    });
    const engine = track(new WorkerKwsEngine({ workerScript: script }));
    engine.start(options);

    await waitFor(() => onFatal.mock.calls.length === 1, 'init fatal');
    expect(onFatal.mock.calls[0]?.[0]).toContain('KWS 初始化失败');
    expect(guardMs).toBeGreaterThanOrEqual(0);
    expect(guardMs).toBeLessThan(100);
    await sleep(100);
    expect(readEvents(log).filter((event) => event === 'kws:ctor:start')).toHaveLength(1);
    expect(engine.running).toBe(false);
  });
});
