/**
 * 本机转写模型下载器单测（本机 HTTP 服务模拟下载源，不碰外网）：
 * - 多源回退：第一个源 404 / 5xx / 断流，换下一个源；4xx 不在同源重试；
 * - 断点续传：.part 续传带 Range，206 与「200 + Content-Range」（ModelScope 的写法）都认；
 *   带了 Range 却回 200 且无 Content-Range 的丢掉临时文件从头下；小文件不续传；
 * - 校验：体积不符 / SHA256 不符删掉换源；全部失败给中文报错且保留 .part；
 * - 进度回报、取消、磁盘空间不足；模型管理（下载 / 状态 / 删除）；
 * - 会话期限速：令牌桶（满桶突发一秒的量，之后按限速等；开关 / 改值立即生效），进度里带 limitBytesPerSecond；
 * - 失败大类：网络异常 / HTTP 状态码 / 多源汇总的机器码分类（界面按它给指路文案）。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ModelDownloadAbortedError,
  ModelDownloadError,
  Throttle,
  aggregateKind,
  classifyHttpStatus,
  classifyNetworkError,
  downloadModelFiles,
  parseContentRange,
} from '../src/plugins/asr/local-download';
import { AsrModelStore } from '../src/plugins/asr/local-model-store';
import { ASR_LOCAL_MODELS, type AsrModelFile } from '../src/plugins/asr/local-models';

type Behavior =
  | 'ok'
  | 'notfound'
  | 'error500'
  | 'cut' // 只发一半就断开
  | 'ignore-range' // 忽略 Range，200 整文件（合规服务器不支持续传）
  | 'modelscope' // Range 回 200 + Content-Range + 剩余字节
  | 'corrupt' // 内容被改（体积对、哈希错）
  | 'stall'; // 发一点就不动

interface Route {
  body: Buffer;
  behavior: Behavior;
  hits: Array<{ range: string | undefined }>;
}

let server: http.Server;
let base = '';
let dir: string;
const routes = new Map<string, Route>();

function serve(name: string, body: Buffer, behavior: Behavior): string {
  routes.set(`/${name}`, { body, behavior, hits: [] });
  return `${base}/${name}`;
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-asr-dl-'));
  server = http.createServer((req, res) => {
    const route = routes.get(req.url ?? '');
    if (route === undefined) {
      res.writeHead(404).end();
      return;
    }
    const range = req.headers.range;
    route.hits.push({ range });
    const { body, behavior } = route;
    const start = range !== undefined ? Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0) : 0;
    if (behavior === 'notfound') return void res.writeHead(404).end('nope');
    if (behavior === 'error500') return void res.writeHead(500).end('boom');
    if (behavior === 'corrupt') {
      const bad = Buffer.from(body);
      bad[0] = (bad[0] ?? 0) ^ 0xff;
      return void res.writeHead(200, { 'Content-Length': String(bad.length) }).end(bad);
    }
    if (behavior === 'cut') {
      res.writeHead(200, { 'Content-Length': String(body.length) });
      res.write(body.subarray(0, Math.floor(body.length / 2)));
      setTimeout(() => res.destroy(), 20);
      return;
    }
    if (behavior === 'stall') {
      res.writeHead(200, { 'Content-Length': String(body.length) });
      res.write(body.subarray(0, 10));
      return; // 不再发
    }
    if (range !== undefined && behavior === 'ok') {
      res.writeHead(206, { 'Content-Length': String(body.length - start), 'Content-Range': `bytes ${start}-${body.length - 1}/${body.length}` });
      return void res.end(body.subarray(start));
    }
    if (range !== undefined && behavior === 'modelscope') {
      res.writeHead(200, { 'Content-Length': String(body.length - start), 'Content-Range': `bytes ${start}-${body.length - 1}/${body.length}` });
      return void res.end(body.subarray(start));
    }
    res.writeHead(200, { 'Content-Length': String(body.length) });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  routes.clear();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
});

function blob(size: number, seed = 7): Buffer {
  const out = Buffer.alloc(size);
  let state = seed;
  for (let index = 0; index < size; index += 1) {
    state = (state * 1_103_515_245 + 12_345) >>> 0;
    out[index] = state >>> 24;
  }
  return out;
}

function fileOf(rel: string, body: Buffer, sources: string[]): AsrModelFile {
  return { rel, size: body.length, sha256: createHash('sha256').update(body).digest('hex'), sources };
}

const FAST = { retryDelayMs: 1, stallTimeoutMs: 300, freeBytes: async () => undefined };
/** 走续传的体积下限是 4MB：大文件用例用 5MB。 */
const BIG = 5 * 1024 * 1024;

describe('downloadModelFiles', () => {
  it('第一个源 404 换下一个源；落盘文件与哈希一致、.part 不留', async () => {
    const body = blob(64 * 1024);
    const file = fileOf('tokens.txt', body, [serve('a/tokens.txt', body, 'notfound'), serve('b/tokens.txt', body, 'ok')]);
    const progress: number[] = [];
    await downloadModelFiles({ dir, files: [file], ...FAST, onProgress: (event) => progress.push(event.receivedBytes) });
    expect(fs.readFileSync(path.join(dir, 'tokens.txt')).equals(body)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'tokens.txt.part'))).toBe(false);
    expect(routes.get('/a/tokens.txt')?.hits).toHaveLength(1); // 4xx 不在同源重试
    expect(progress.at(-1)).toBe(body.length);
  });

  it('rel 带子目录（如 onnx/model_int8.onnx）：先建父目录再落 .part', async () => {
    const body = blob(32 * 1024);
    const file = fileOf('onnx/model_int8.onnx', body, [serve('onnx/model_int8.onnx', body, 'ok')]);
    await downloadModelFiles({ dir, files: [file], ...FAST });
    expect(fs.readFileSync(path.join(dir, 'onnx', 'model_int8.onnx')).equals(body)).toBe(true);
  });

  it('5xx 在同源重试，次数用完换源', async () => {
    const body = blob(1024);
    const file = fileOf('t.txt', body, [serve('a/t.txt', body, 'error500'), serve('b/t.txt', body, 'ok')]);
    await downloadModelFiles({ dir, files: [file], ...FAST, attemptsPerSource: 2 });
    expect(routes.get('/a/t.txt')?.hits).toHaveLength(2);
    expect(fs.readFileSync(path.join(dir, 't.txt')).equals(body)).toBe(true);
  });

  it('大文件断流后从 .part 续传（206）', async () => {
    const body = blob(BIG);
    const url = serve('m.onnx', body, 'cut');
    const file = fileOf('m.onnx', body, [url]);
    await expect(downloadModelFiles({ dir, files: [file], ...FAST, attemptsPerSource: 1 })).rejects.toThrow(ModelDownloadError);
    const partial = fs.statSync(path.join(dir, 'm.onnx.part')).size;
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(body.length);
    routes.get('/m.onnx')!.behavior = 'ok';
    await downloadModelFiles({ dir, files: [file], ...FAST });
    expect(routes.get('/m.onnx')?.hits.at(-1)?.range).toBe(`bytes=${partial}-`);
    expect(fs.readFileSync(path.join(dir, 'm.onnx')).equals(body)).toBe(true);
  });

  it('ModelScope 写法（Range 回 200 + Content-Range）按续传处理', async () => {
    const body = blob(BIG, 11);
    fs.writeFileSync(path.join(dir, 'm.onnx.part'), body.subarray(0, 1_000_000));
    const file = fileOf('m.onnx', body, [serve('ms/m.onnx', body, 'modelscope')]);
    await downloadModelFiles({ dir, files: [file], ...FAST });
    expect(routes.get('/ms/m.onnx')?.hits).toEqual([{ range: 'bytes=1000000-' }]);
    expect(fs.readFileSync(path.join(dir, 'm.onnx')).equals(body)).toBe(true);
  });

  it('带了 Range 却回 200 且没有 Content-Range：丢掉临时文件从头下', async () => {
    const body = blob(BIG, 13);
    fs.writeFileSync(path.join(dir, 'm.onnx.part'), body.subarray(0, 2_000_000));
    const file = fileOf('m.onnx', body, [serve('m.onnx', body, 'ignore-range')]);
    await downloadModelFiles({ dir, files: [file], ...FAST });
    expect(routes.get('/m.onnx')?.hits.map((hit) => hit.range)).toEqual(['bytes=2000000-', undefined]);
    expect(fs.readFileSync(path.join(dir, 'm.onnx')).equals(body)).toBe(true);
  });

  it('小文件不续传：残留的 .part 删掉、不带 Range 从头下', async () => {
    const body = blob(4096);
    fs.writeFileSync(path.join(dir, 't.txt.part'), Buffer.from('garbage'));
    const file = fileOf('t.txt', body, [serve('t.txt', body, 'modelscope')]);
    await downloadModelFiles({ dir, files: [file], ...FAST });
    expect(routes.get('/t.txt')?.hits).toEqual([{ range: undefined }]);
    expect(fs.readFileSync(path.join(dir, 't.txt')).equals(body)).toBe(true);
  });

  it('SHA256 不符：删掉换下一个源；全部失败给中文报错', async () => {
    const body = blob(2048);
    const file = fileOf('t.txt', body, [serve('a/t.txt', body, 'corrupt'), serve('b/t.txt', body, 'ok')]);
    await downloadModelFiles({ dir, files: [file], ...FAST });
    expect(routes.get('/a/t.txt')?.hits).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, 't.txt')).equals(body)).toBe(true);

    const other = blob(2048, 99);
    const bad = fileOf('u.txt', other, [serve('c/u.txt', other, 'corrupt'), serve('d/u.txt', other, 'notfound')]);
    const error = await downloadModelFiles({ dir, files: [bad], ...FAST }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ModelDownloadError);
    expect(String((error as Error).message)).toMatch(/u\.txt 所有下载源都失败.*SHA256 校验不符.*HTTP 404/);
    expect(fs.existsSync(path.join(dir, 'u.txt'))).toBe(false);
  });

  it('上游体积与清单不符（Content-Length）直接换源', async () => {
    const body = blob(2048);
    const file = fileOf('t.txt', body, [serve('a/t.txt', blob(1000), 'ok'), serve('b/t.txt', body, 'ok')]);
    await downloadModelFiles({ dir, files: [file], ...FAST });
    expect(routes.get('/a/t.txt')?.hits).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, 't.txt')).equals(body)).toBe(true);
  });

  it('停滞超时算可重试错误；取消抛 ModelDownloadAbortedError', async () => {
    const body = blob(BIG);
    const file = fileOf('m.onnx', body, [serve('m.onnx', body, 'stall')]);
    const error = await downloadModelFiles({ dir, files: [file], ...FAST, attemptsPerSource: 1 }).catch((reason: unknown) => reason);
    expect(String((error as Error).message)).toMatch(/没有收到数据/);

    const controller = new AbortController();
    const running = downloadModelFiles({ dir, files: [file], ...FAST, stallTimeoutMs: 10_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await expect(running).rejects.toBeInstanceOf(ModelDownloadAbortedError);
  });

  it('磁盘空间不足：一开始就报，给出需要与剩余的量', async () => {
    const body = blob(4096);
    const file = fileOf('t.txt', body, [serve('t.txt', body, 'ok')]);
    await expect(downloadModelFiles({ dir, files: [file], ...FAST, freeBytes: async () => 1024 })).rejects.toThrow(/磁盘空间不足/);
    expect(routes.get('/t.txt')?.hits).toHaveLength(0);
  });

  it('已齐的文件跳过（不发请求）', async () => {
    const body = blob(1024);
    fs.writeFileSync(path.join(dir, 't.txt'), body);
    const file = fileOf('t.txt', body, [serve('t.txt', body, 'ok')]);
    await downloadModelFiles({ dir, files: [file], ...FAST });
    expect(routes.get('/t.txt')?.hits).toHaveLength(0);
  });

  it('限速：进度里带 limitBytesPerSecond（没限速时不带）', async () => {
    const body = blob(64 * 1024, 5);
    const file = fileOf('t.bin', body, [serve('t.bin', body, 'ok')]);
    const limited: Array<number | undefined> = [];
    await downloadModelFiles({ dir, files: [file], ...FAST, maxBytesPerSecond: () => 10 * 1024 * 1024, onProgress: (event) => limited.push(event.limitBytesPerSecond) });
    expect(limited.length).toBeGreaterThan(0);
    expect(limited.filter((value) => value !== undefined).every((value) => value === 10 * 1024 * 1024)).toBe(true);
    expect(limited[0]).toBe(10 * 1024 * 1024);
    const free: Array<number | undefined> = [];
    const other = fileOf('u.bin', body, [serve('u.bin', body, 'ok')]);
    await downloadModelFiles({ dir, files: [other], ...FAST, maxBytesPerSecond: () => undefined, onProgress: (event) => free.push(event.limitBytesPerSecond) });
    expect(free.every((value) => value === undefined)).toBe(true);
  });

  it('Throttle：满桶先过一秒的量，之后按限速等；限速关掉立即不等，再开从满桶起', () => {
    let now = 0;
    let limit: number | undefined = 1_000;
    const throttle = new Throttle(() => limit, () => now);
    expect(throttle.delayFor(1_000)).toBe(0);
    expect(throttle.delayFor(500)).toBe(500);
    now += 500;
    expect(throttle.delayFor(0)).toBe(0);
    limit = undefined;
    expect(throttle.delayFor(10_000)).toBe(0);
    limit = 2_000;
    expect(throttle.delayFor(2_000)).toBe(0);
    expect(throttle.delayFor(1_000)).toBe(500);
    limit = 0; // ≤0 视为不限速
    expect(throttle.delayFor(1_000_000)).toBe(0);
  });

  it('parseContentRange', () => {
    expect(parseContentRange('bytes 100-199/1000')).toEqual({ start: 100, total: 1000 });
    expect(parseContentRange('bytes 0-0/*')).toEqual({ start: 0, total: undefined });
    expect(parseContentRange(null)).toBeUndefined();
    expect(parseContentRange('items 1-2/3')).toBeUndefined();
  });
});

/**
 * 失败大类（ModelDownloadFailureKind）：界面按它给「该怎么办」，所以分类必须稳。
 * 重点是 manifest 一类——2026-12-18 内测反馈里声纹模型每个源都报体积不符（清单登记错了），
 * 用户看到一串技术报错以为是自己的网络，反复挂梯子重试，而重试永远不可能成功。
 */
describe('下载失败分类', () => {
  it('网络异常按 cause.code 分到证书 / 连不上', () => {
    const withCause = (code: string): Error => Object.assign(new Error('fetch failed'), { cause: { code } });
    expect(classifyNetworkError(withCause('UNABLE_TO_VERIFY_LEAF_SIGNATURE'))).toBe('tls');
    expect(classifyNetworkError(withCause('SELF_SIGNED_CERT_IN_CHAIN'))).toBe('tls');
    expect(classifyNetworkError(withCause('CERT_HAS_EXPIRED'))).toBe('tls');
    expect(classifyNetworkError(withCause('ENOTFOUND'))).toBe('unreachable');
    expect(classifyNetworkError(withCause('ECONNREFUSED'))).toBe('unreachable');
    expect(classifyNetworkError(withCause('UND_ERR_CONNECT_TIMEOUT'))).toBe('unreachable');
    // 没有 cause 的裸 fetch failed 也算连不上（undici 只在 message 里说这一句）
    expect(classifyNetworkError(new Error('fetch failed'))).toBe('unreachable');
    expect(classifyNetworkError(new Error('说不清'))).toBe('other');
  });

  it('HTTP 状态码分类', () => {
    expect(classifyHttpStatus(404)).toBe('notFound');
    expect(classifyHttpStatus(410)).toBe('notFound');
    expect(classifyHttpStatus(403)).toBe('blocked');
    expect(classifyHttpStatus(451)).toBe('blocked');
    expect(classifyHttpStatus(500)).toBe('server');
    expect(classifyHttpStatus(429)).toBe('server');
    expect(classifyHttpStatus(418)).toBe('other');
  });

  it('只有每个源都对不上清单才判 manifest；混着别的失败时按最能指路的那类报', () => {
    expect(aggregateKind(['manifest', 'manifest'])).toBe('manifest');
    // 一个源坏了而已，不该赖我们的清单
    expect(aggregateKind(['manifest', 'unreachable'])).toBe('unreachable');
    expect(aggregateKind(['unreachable', 'tls'])).toBe('tls');
    expect(aggregateKind(['server', 'notFound'])).toBe('server');
    expect(aggregateKind([])).toBe('other');
  });

  it('两个源的体积都与清单不符 → kind=manifest（声纹模型 2026-12-18 的形态）', async () => {
    const body = blob(2048);
    // 清单声明 2048 字节，两个源上都是 2049 字节——与真实事故一样只差 1 字节
    const file = fileOf('model.onnx', body, [serve('a/model.onnx', blob(2049), 'ok'), serve('b/model.onnx', blob(2049, 9), 'ok')]);
    const error = await downloadModelFiles({ dir, files: [file], ...FAST }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(ModelDownloadError);
    expect((error as ModelDownloadError).kind).toBe('manifest');
    expect((error as ModelDownloadError).message).toMatch(/体积与清单不符/);
  });

  it('SHA256 对不上但两源体积都对 → 同样是 manifest', async () => {
    const body = blob(2048);
    const file = fileOf('model.onnx', body, [serve('a/model.onnx', body, 'corrupt'), serve('b/model.onnx', body, 'corrupt')]);
    const error = await downloadModelFiles({ dir, files: [file], ...FAST, attemptsPerSource: 1 }).catch((reason: unknown) => reason);
    expect((error as ModelDownloadError).kind).toBe('manifest');
  });

  it('连不上 / 404 / 磁盘不足各归各类', async () => {
    const body = blob(1024);
    const missing = fileOf('t.txt', body, [serve('x/t.txt', body, 'notfound')]);
    const notFound = await downloadModelFiles({ dir, files: [missing], ...FAST, attemptsPerSource: 1 }).catch((reason: unknown) => reason);
    expect((notFound as ModelDownloadError).kind).toBe('notFound');

    const stalled = fileOf('s.txt', blob(BIG), [serve('s.txt', blob(BIG), 'stall')]);
    const stall = await downloadModelFiles({ dir, files: [stalled], ...FAST, attemptsPerSource: 1 }).catch((reason: unknown) => reason);
    expect((stall as ModelDownloadError).kind).toBe('unreachable');

    const big = fileOf('d.txt', body, [serve('d/t.txt', body, 'ok')]);
    const disk = await downloadModelFiles({ dir, files: [big], ...FAST, freeBytes: async () => 0 }).catch((reason: unknown) => reason);
    expect((disk as ModelDownloadError).kind).toBe('disk');
  });

  it('store 把失败大类落进下载状态（界面据此给指路文案）', async () => {
    const body = blob(2048);
    const spec = {
      ...ASR_LOCAL_MODELS['paraformer-zh-small'],
      model: fileOf('model.int8.onnx', body, [serve('ms/model.int8.onnx', blob(2049), 'ok')]),
      tokens: fileOf('tokens.txt', body, [serve('ms/tokens.txt', body, 'ok')]),
    };
    const store = new AsrModelStore(dir, { catalog: { 'paraformer-zh-small': spec }, download: { ...FAST, attemptsPerSource: 1 } });
    store.download('paraformer-zh-small');
    await waitFor(() => !store.downloading('paraformer-zh-small'));
    const state = store.downloadState('paraformer-zh-small');
    expect(state.phase).toBe('error');
    expect(state.errorKind).toBe('manifest');
  });
});

describe('AsrModelStore', () => {
  /** 用 paraformer / sensevoice 的清单形状，文件换成本机服务上的测试数据。 */
  function catalogWith(files: { model: AsrModelFile; tokens: AsrModelFile }) {
    const real = ASR_LOCAL_MODELS['paraformer-zh-small'];
    return {
      ...ASR_LOCAL_MODELS,
      'paraformer-zh-small': { ...real, model: files.model, tokens: files.tokens },
    };
  }

  it('下载状态（进度 → 完成）、重新下载、删除', async () => {
    const model = blob(BIG, 21);
    const tokens = blob(2048, 22);
    const catalog = catalogWith({
      model: fileOf('model.int8.onnx', model, [serve('pf/model.int8.onnx', model, 'ok')]),
      tokens: fileOf('tokens.txt', tokens, [serve('pf/tokens.txt', tokens, 'ok')]),
    });
    const changes: string[] = [];
    const store = new AsrModelStore(dir, { download: FAST, catalog, onChange: (id) => changes.push(id) });
    expect(store.info('paraformer-zh-small').installed).toBe(false);
    store.download('paraformer-zh-small');
    expect(store.downloading('paraformer-zh-small')).toBe(true);
    expect(store.info('paraformer-zh-small').download.phase).toBe('downloading');
    store.download('paraformer-zh-small'); // 已在下载：不重复起
    await waitFor(() => !store.downloading('paraformer-zh-small'));
    const info = store.info('paraformer-zh-small');
    expect(info.installed).toBe(true);
    expect(info.download.phase).toBe('idle');
    expect(changes).toEqual(['paraformer-zh-small']);
    expect(routes.get('/pf/model.int8.onnx')?.hits).toHaveLength(1);

    store.download('paraformer-zh-small', { force: true });
    await waitFor(() => !store.downloading('paraformer-zh-small'));
    expect(routes.get('/pf/model.int8.onnx')?.hits).toHaveLength(2);
    expect(store.installed('paraformer-zh-small')).toBe(true);

    await store.remove('paraformer-zh-small');
    expect(store.installed('paraformer-zh-small')).toBe(false);
    expect(fs.existsSync(store.dir('paraformer-zh-small'))).toBe(false);
    expect(() => store.download('whisper-tiny')).toThrow(/未知的本机转写模型/);
  });

  it('下载失败：状态 error + 中文原因；删除时取消在途下载', async () => {
    const model = blob(BIG, 31);
    const tokens = blob(16, 32);
    const failing = new AsrModelStore(dir, {
      download: { ...FAST, attemptsPerSource: 1 },
      catalog: catalogWith({ model: fileOf('model.int8.onnx', model, [serve('x/model', model, 'notfound')]), tokens: fileOf('tokens.txt', tokens, [serve('x/tokens', tokens, 'ok')]) }),
    });
    failing.download('paraformer-zh-small');
    await waitFor(() => !failing.downloading('paraformer-zh-small'));
    const state = failing.info('paraformer-zh-small').download;
    expect(state.phase).toBe('error');
    expect(state.error).toMatch(/model\.int8\.onnx 所有下载源都失败/);

    const stalling = new AsrModelStore(dir, {
      download: { ...FAST, stallTimeoutMs: 10_000 },
      catalog: catalogWith({ model: fileOf('model.int8.onnx', model, [serve('y/model', model, 'stall')]), tokens: fileOf('tokens.txt', tokens, [serve('y/tokens', tokens, 'ok')]) }),
    });
    stalling.download('paraformer-zh-small');
    await waitFor(() => (routes.get('/y/model')?.hits.length ?? 0) > 0);
    await stalling.remove('paraformer-zh-small');
    expect(stalling.downloading('paraformer-zh-small')).toBe(false);
    expect(stalling.info('paraformer-zh-small').download.phase).toBe('idle');
    expect(fs.existsSync(path.join(stalling.dir('paraformer-zh-small'), 'model.int8.onnx.part'))).toBe(false);
  });
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
