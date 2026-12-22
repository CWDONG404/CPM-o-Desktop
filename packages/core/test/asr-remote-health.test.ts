/**
 * 外部转写（provider=remote）失败可见 + 回退本机：
 * - classifyRemoteFailure / remoteErrorMessage：报错归类（未配置 / 鉴权 / 超时 / 连不上 / 服务端报错）、带 fetch 底层原因码；
 * - RemoteAsrHealth：熔断窗口（连续失败到阈值 → 窗口内跳过外部服务 → 过窗口放一段去试 → 成功恢复）；流水账不刷屏；
 * - AsrCenter：失败如实记账（status().remote）；本机模型已下载且开关开着时这一段改用本机转写，没下载不回退（绝不为回退下载）；
 *   熔断窗口内不再请求外部服务；外部方式不预热本机模型，切回本机方式时替进行中的会话补 pin。
 */
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteAsrHealth, classifyRemoteFailure, remoteErrorMessage } from '../src/plugins/asr/remote-health';
import { AsrTestBed, fakeEngine, installFakeModel } from './fixtures/asr-harness';

const bed = new AsrTestBed();

afterEach(async () => {
  await bed.cleanup();
  vi.restoreAllMocks();
});

describe('classifyRemoteFailure / remoteErrorMessage', () => {
  it('按报错文本归类；WS 握手被 401 拒绝算鉴权失败而不是连不上', () => {
    const cases: Array<[string, string]> = [
      ['asr.endpoint 未配置（配置页「语音转写」填入转写端点）', 'config'],
      ['asr HTTP 401: {"error":"invalid api key"}', 'auth'],
      ['asr(dashscope-ws) 连接失败：Error: Unexpected server response: 403', 'auth'],
      ['asr(dashscope-ws) task failed (InvalidApiKey): bad key', 'auth'],
      ['The operation was aborted due to timeout', 'timeout'],
      ['asr(dashscope-ws) 超时（30000ms）', 'timeout'],
      ['fetch failed（ECONNREFUSED）', 'unreachable'],
      ['asr(dashscope-ws) 连接失败：Error: getaddrinfo ENOTFOUND llm.example', 'unreachable'],
      ['asr(dashscope-ws) 连接在任务完成前关闭', 'unreachable'],
      ['asr HTTP 500: boom', 'protocol'],
      ['asr 响应非 JSON：<html>', 'protocol'],
      ['asr(dashscope-ws) task failed (ModelNotFound): no such model', 'protocol'],
      ['something odd', 'other'],
    ];
    for (const [message, kind] of cases) expect([message, classifyRemoteFailure(message)]).toEqual([message, kind]);
  });

  it('fetch 只说 fetch failed 时补上底层原因码；超长报错截断', () => {
    const error = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' }) });
    expect(remoteErrorMessage(error)).toBe('fetch failed（ECONNREFUSED）');
    expect(remoteErrorMessage(new Error('x'.repeat(1_000))).length).toBeLessThanOrEqual(401);
  });
});

describe('RemoteAsrHealth', () => {
  it('熔断：连续失败到阈值后窗口内跳过外部服务；过了窗口放一段去试，失败再开窗口，成功即恢复', () => {
    let now = 1_000;
    const health = new RemoteAsrHealth({ breakerFailures: 2, breakerSkipMs: 60_000, now: () => now });
    health.noteFailure(new Error('asr HTTP 502: bad gateway'));
    expect(health.breakerOpen()).toBe(false);
    health.noteFailure(new Error('asr HTTP 502: bad gateway'));
    expect(health.breakerOpen()).toBe(true);
    now += 60_001;
    expect(health.breakerOpen()).toBe(false); // 半开：放一段去试
    health.noteFailure(new Error('asr HTTP 502: bad gateway'));
    expect(health.breakerOpen()).toBe(true);
    health.noteSuccess();
    expect(health.breakerOpen()).toBe(false);
    const snapshot = health.snapshot({ enabled: true, ready: false });
    expect(snapshot).toMatchObject({ consecutiveFailures: 0, failures: 3, successes: 1, fallbackEnabled: true, fallbackReady: false, lastSuccessAt: now });
    expect(snapshot.lastFailure).toMatchObject({ kind: 'protocol', error: 'asr HTTP 502: bad gateway' });
  });

  it('流水账不刷屏：同样的失败连续只记一条；原因变了、或成功之后再失败才再记；回退每段失败连续期记一次', () => {
    const log = vi.fn();
    const health = new RemoteAsrHealth({ log });
    for (let index = 0; index < 5; index += 1) health.noteFailure(new Error('asr HTTP 401: denied'));
    health.noteFallback();
    health.noteFallback();
    health.noteFailure(new Error('asr HTTP 500: boom'));
    health.noteSuccess();
    health.noteFailure(new Error('asr HTTP 500: boom'));
    health.noteFallback();
    expect(log.mock.calls.map(([kind]) => kind)).toEqual(['asr.remote.failed', 'asr.remote.fallback', 'asr.remote.failed', 'asr.remote.failed', 'asr.remote.fallback']);
    expect(String(log.mock.calls[0]?.[1])).toContain('鉴权失败');
  });
});

describe('asr / 外部失败可见 + 回退本机', () => {
  const remoteRows = [
    { key: 'enabled', value: true, version: 2 },
    { key: 'provider', value: 'remote', version: 2 },
    { key: 'endpoint', value: 'http://asr.local/v1', version: 2 },
  ];
  const failingFetch = (status = 401) => vi.fn(async () => new Response('{"error":"denied"}', { status })) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

  it('外部失败如实记账（时间 / 大类 / 原因）；本机模型没下载时不回退、照常抛错（调用方降级 none）', async () => {
    const engine = fakeEngine(['不该被用到']);
    const fetchImpl = failingFetch(401);
    const ctx = await bed.create({ localEngine: engine, fetchImpl, seedRows: remoteRows, totalMemoryBytes: 32 * 1024 ** 3 });
    const before = Date.now();
    await expect(ctx.asr.transcribe(bed.wav())).rejects.toThrow(/HTTP 401/);
    const remote = ctx.asr.status().remote;
    expect(remote.lastFailure).toMatchObject({ kind: 'auth' });
    expect(remote.lastFailure?.error).toContain('HTTP 401');
    expect(remote.lastFailure?.at).toBeGreaterThanOrEqual(before);
    expect(remote).toMatchObject({ consecutiveFailures: 1, failures: 1, successes: 0, fallbackEnabled: true, fallbackReady: false, fallbacks: 0 });
    expect(engine.transcribed).toEqual([]);
    expect(engine.reasons.at(-1)).toMatch(/外部服务.*未下载.*无法改用本机/);
  });

  it('本机模型已下载：外部失败这一段改用本机转写；成功一次清零；关掉 remoteFallbackLocal 就不回退', async () => {
    const engine = fakeEngine(['本机转出来的字', '又一段']);
    const modelsRoot = path.join(bed.tempDir('cpm-asr-root-'), 'asr');
    installFakeModel(modelsRoot, 'sensevoice-small');
    let ok = false;
    const fetchImpl = vi.fn(async () => (ok ? new Response(JSON.stringify({ text: '外部恢复了' })) : new Response('boom', { status: 500 }))) as unknown as typeof fetch;
    const ctx = await bed.create({ localEngine: engine, fetchImpl, modelsRoot, seedRows: remoteRows, totalMemoryBytes: 32 * 1024 ** 3 });
    expect(engine.targets.at(-1)?.modelId).toBe('sensevoice-small'); // 外部方式下也装配好本机目标（回退用；不 pin 不预热）
    expect(await ctx.asr.transcribe(bed.wav())).toBe('本机转出来的字');
    expect(ctx.asr.status().remote).toMatchObject({ fallbackReady: true, fallbacks: 1, consecutiveFailures: 1 });
    ok = true;
    expect(await ctx.asr.transcribe(bed.wav())).toBe('外部恢复了');
    expect(ctx.asr.status().remote).toMatchObject({ consecutiveFailures: 0, successes: 1 });
    ok = false;
    ctx.configCenter.set('asr', 'remoteFallbackLocal', false);
    await expect(ctx.asr.transcribe(bed.wav())).rejects.toThrow(/HTTP 500/);
    expect(ctx.asr.status().remote).toMatchObject({ fallbackEnabled: false, fallbackReady: false, fallbacks: 1 });
  });

  it('本机也失败：两边原因拼在一起抛出', async () => {
    const engine = fakeEngine();
    engine.failNext = '本机识别线程异常';
    const modelsRoot = path.join(bed.tempDir('cpm-asr-root-'), 'asr');
    installFakeModel(modelsRoot, 'sensevoice-small');
    const ctx = await bed.create({ localEngine: engine, fetchImpl: failingFetch(503), modelsRoot, seedRows: remoteRows, totalMemoryBytes: 32 * 1024 ** 3 });
    await expect(ctx.asr.transcribe(bed.wav())).rejects.toThrow(/HTTP 503.*改用本机转写也失败：本机识别线程异常/);
  });

  it('熔断窗口内不再请求外部服务（不让每段白等超时），直接走本机', async () => {
    const engine = fakeEngine(['一', '二', '三']);
    const modelsRoot = path.join(bed.tempDir('cpm-asr-root-'), 'asr');
    installFakeModel(modelsRoot, 'sensevoice-small');
    const fetchImpl = failingFetch(504);
    const ctx = await bed.create({ localEngine: engine, fetchImpl, modelsRoot, seedRows: remoteRows, totalMemoryBytes: 32 * 1024 ** 3, remoteBreaker: { failures: 2, skipMs: 60_000 } });
    expect(await ctx.asr.transcribe(bed.wav())).toBe('一');
    expect(await ctx.asr.transcribe(bed.wav())).toBe('二');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(await ctx.asr.transcribe(bed.wav())).toBe('三');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(ctx.asr.status().remote).toMatchObject({ fallbacks: 3, consecutiveFailures: 2 });
  });

  it('外部方式不预热本机模型（不 pin）；切到本机方式时替进行中的会话补 pin，切回外部放掉', async () => {
    const engine = fakeEngine();
    const ctx = await bed.create({ localEngine: engine, seedRows: remoteRows });
    ctx.asr.noteSessionActive('sess-r');
    expect(engine.pins).toEqual([]);
    ctx.configCenter.set('asr', 'provider', 'local');
    expect(engine.pins).toEqual(['sess-r']);
    ctx.configCenter.set('asr', 'provider', 'remote');
    expect(engine.unpins).toEqual(['sess-r']);
    ctx.asr.noteSessionEnded('sess-r');
  });
});
