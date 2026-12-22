/**
 * 声纹锁模型管理单测（stub fetch + 临时目录 + 64KB 假模型文件，不联网、不碰真实数据根）：
 * - SpeakerLockModelStore：未下载 → 下载 → 已就绪；下载中再点不重复起；所有源失败 → failed（带中文原因），重试成功；
 *   体积不符 → sizeMismatch；删除清掉文件与空目录；
 * - SpeakerLockCenter 自动下载口径：默认 mode=off 启动 / 运行都不下载；off → observe 自动下载、下完热接上（effective=true）；
 *   启动时 mode 已非 off 且缺模型自动下一次；自动下载失败后不再自动下（mode 再切也不下），用户点下载才再下；
 *   用户删了模型本次运行不再自动下回来；自定义模型目录不自动下载，界面下载 / 删除都回明确报错；
 * - status()：默认模型元信息、路径、自定义目录标记、effective / unavailable。
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as speakerLockPlugin from '../src/plugins/speaker-lock';
import { SPEAKER_LOCK_MODEL, SPEAKER_LOCK_MODEL_DIR, SpeakerLockModelStore, type SpeakerLockModelFile } from '../src/plugins/speaker-lock';

const contexts: Context[] = [];
const tmpRoots: string[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const root of tmpRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

const BODY = randomBytes(64 * 1024);
const FILE: SpeakerLockModelFile = {
  rel: 'model.onnx',
  size: BODY.length,
  sha256: createHash('sha256').update(BODY).digest('hex'),
  sources: ['https://a.example.test/campplus.onnx', 'https://b.example.test/campplus.onnx'],
};
const DOWNLOAD = { attemptsPerSource: 1, retryDelayMs: 0, freeBytes: async () => undefined };

/** stub fetch：ok = 回假模型；fail = 全部 404；gate = 等 release() 才回（看「下载中」）。 */
function stubFetch(mode: 'ok' | 'fail' | 'gate' = 'ok') {
  let release: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => (release = resolve));
  const fetchImpl = vi.fn(async (_url: string | URL | Request) => {
    if (mode === 'fail') return new Response('nope', { status: 404 });
    if (mode === 'gate') await opened;
    return new Response(BODY, { status: 200, headers: { 'content-length': String(BODY.length) } });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls: fetchImpl, release };
}

describe('SpeakerLockModelStore', () => {
  it('未下载 → 下载 → 已就绪；下载中再点不重复起；进度带体积', async () => {
    const dir = path.join(tmpDir('cpm-spk-store-'), SPEAKER_LOCK_MODEL_DIR);
    const net = stubFetch('gate');
    const onChange = vi.fn();
    const store = new SpeakerLockModelStore({ file: FILE, fetchImpl: net.fetchImpl, download: DOWNLOAD, onChange });
    expect(store.state(dir)).toBe('missing');
    expect(store.downloadState(dir)).toEqual({ phase: 'idle', receivedBytes: 0, totalBytes: FILE.size });
    store.download(dir);
    store.download(dir);
    expect(store.state(dir)).toBe('downloading');
    expect(store.downloadState(dir).phase).toBe('downloading');
    net.release();
    await waitFor(() => store.state(dir) === 'installed');
    expect(net.calls).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(store.filePath(dir)).equals(BODY)).toBe(true);
    expect(store.downloadState(dir)).toEqual({ phase: 'idle', receivedBytes: FILE.size, totalBytes: FILE.size });
  });

  it('所有源失败 → failed 带中文原因；重试成功', async () => {
    const dir = path.join(tmpDir('cpm-spk-store-'), SPEAKER_LOCK_MODEL_DIR);
    const bad = stubFetch('fail');
    const store = new SpeakerLockModelStore({ file: FILE, fetchImpl: bad.fetchImpl, download: DOWNLOAD });
    store.download(dir);
    await waitFor(() => store.state(dir) === 'failed');
    expect(bad.calls).toHaveBeenCalledTimes(2); // 两个源各一次
    const failed = store.downloadState(dir);
    expect(failed.phase).toBe('error');
    expect(failed.error).toContain('所有下载源都失败');
    expect(failed.error).toContain('a.example.test');
    // 换了目录不算数
    expect(store.state(path.join(dir, '..', 'other'))).toBe('missing');
    const good = new SpeakerLockModelStore({ file: FILE, fetchImpl: stubFetch('ok').fetchImpl, download: DOWNLOAD });
    good.download(dir);
    await waitFor(() => good.state(dir) === 'installed');
  });

  it('体积不符 → sizeMismatch；删除清掉文件与空目录', async () => {
    const dir = path.join(tmpDir('cpm-spk-store-'), SPEAKER_LOCK_MODEL_DIR);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'model.onnx'), Buffer.alloc(100));
    const store = new SpeakerLockModelStore({ file: FILE, fetchImpl: stubFetch('ok').fetchImpl, download: DOWNLOAD });
    expect(store.state(dir)).toBe('sizeMismatch');
    expect(store.fileBytes(dir)).toBe(100);
    await store.remove(dir);
    expect(fs.existsSync(dir)).toBe(false);
    expect(store.state(dir)).toBe('missing');
  });

  it('缺省清单 = spec 的 CAM++（27MB / 192 维 / 两个源）', () => {
    const store = new SpeakerLockModelStore();
    // 体积 / 哈希是硬校验的事实源，写错一个字节整个模型就永远下不下来（2026-12-18 内测反馈）。
    // 这两个值 2026-12-21 经 GitHub release 与 hf-mirror 实测核对；联网复核见 model-manifest-real.test.ts。
    expect(store.file.size).toBe(28_281_139);
    expect(store.file.sha256).toBe('e6af4d4c444f3dab01d991bb9b7d5af98eb979e329f6c8880a19d5553561ed25');
    expect(SPEAKER_LOCK_MODEL.dim).toBe(192);
    expect(SPEAKER_LOCK_MODEL.label).toBe('3D-Speaker CAM++');
    expect(store.file.sources).toHaveLength(2);
  });
});

interface CenterHarness {
  ctx: Context;
  root: string;
  net: ReturnType<typeof stubFetch>;
  center: () => speakerLockPlugin.SpeakerLockCenter;
}

async function createCenter(options: { fetch?: 'ok' | 'fail' | 'gate'; preset?: Record<string, unknown>; root?: string } = {}): Promise<CenterHarness> {
  const root = options.root ?? tmpDir('cpm-spk-models-');
  const net = stubFetch(options.fetch ?? 'ok');
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  const config = { modelsRoot: root, modelStore: { file: FILE, fetchImpl: net.fetchImpl, download: DOWNLOAD }, autoDownload: true, autoDownloadDelayMs: 0 };
  // 插件装载前就写进配置中心：模拟「启动时 mode 已非 off」（上次运行里开过）
  if (options.preset !== undefined) ctx.configCenter.setMany('speakerLock', options.preset);
  ctx.plugin(speakerLockPlugin, config);
  await tick();
  if (!ctx.speakerLock) throw new Error('speaker-lock plugin failed to load');
  contexts.push(ctx);
  return { ctx, root, net, center: () => ctx.speakerLock };
}

const modelFile = (root: string): string => path.join(root, SPEAKER_LOCK_MODEL_DIR, 'model.onnx');

describe('SpeakerLockCenter · 模型状态与自动下载', () => {
  it('默认 mode=off：启动与运行都不下载；status 带默认模型元信息与自动路径', async () => {
    const { net, root, center } = await createCenter();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(net.calls).not.toHaveBeenCalled();
    const status = center().status();
    expect(status).toMatchObject({ enabled: true, mode: 'off', effective: false, modelInstalled: false, autoDownload: true });
    expect(status.unavailable).toContain('off');
    expect(status.model).toMatchObject({
      id: SPEAKER_LOCK_MODEL_DIR,
      label: '3D-Speaker CAM++',
      sizeBytes: FILE.size,
      dim: 192,
      sampleRateHz: 16_000,
      language: 'zh-CN',
      path: modelFile(root),
      modelsDir: root,
      customDir: false,
      state: 'missing',
    });
    expect(center().gating).toBe(false);
  });

  it('off → observe：自动下载，下完热接上（effective=true、gating=true）', async () => {
    const { ctx, net, root, center } = await createCenter({ fetch: 'gate' });
    ctx.configCenter.set('speakerLock', 'mode', 'observe');
    expect(center().status().model.state).toBe('downloading');
    expect(center().status().unavailable).toContain('下载中');
    expect(center().gating).toBe(false);
    net.release();
    await waitFor(() => center().status().model.state === 'installed');
    expect(net.calls).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(modelFile(root))).toBe(true);
    const status = center().status();
    expect(status.effective).toBe(true);
    expect(status.unavailable).toBeUndefined();
    expect(center().gating).toBe(true);
    // observe → enforce 不再下（已就绪）
    ctx.configCenter.set('speakerLock', 'mode', 'enforce');
    expect(net.calls).toHaveBeenCalledTimes(1);
  });

  it('启动时 mode 已非 off 且缺模型：自动下一次', async () => {
    const { net, center } = await createCenter({ preset: { mode: 'enforce' } });
    await waitFor(() => center().status().model.state === 'installed');
    expect(net.calls).toHaveBeenCalledTimes(1);
    expect(center().status()).toMatchObject({ mode: 'enforce', effective: true });
  });

  it('自动下载失败：不再自动重试（mode 再切也不下），用户点下载才再下', async () => {
    const { ctx, net, center } = await createCenter({ fetch: 'fail' });
    ctx.configCenter.set('speakerLock', 'mode', 'enforce');
    await waitFor(() => center().status().model.state === 'failed');
    expect(net.calls).toHaveBeenCalledTimes(2);
    expect(center().status().model.download.error).toContain('所有下载源都失败');
    ctx.configCenter.set('speakerLock', 'mode', 'off');
    ctx.configCenter.set('speakerLock', 'mode', 'observe');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(net.calls).toHaveBeenCalledTimes(2);
    center().downloadModel();
    expect(center().status().model.state).toBe('downloading');
    await waitFor(() => center().status().model.state === 'failed');
    expect(net.calls).toHaveBeenCalledTimes(4);
  });

  it('删除：只删自动目录那份；之后本次运行不自动下回来；用户点下载可以再下', async () => {
    const { ctx, net, root, center } = await createCenter();
    ctx.configCenter.set('speakerLock', 'mode', 'observe');
    await waitFor(() => center().status().model.state === 'installed');
    const after = await center().deleteModel();
    expect(after.model.state).toBe('missing');
    expect(after.effective).toBe(false);
    expect(fs.existsSync(path.join(root, SPEAKER_LOCK_MODEL_DIR))).toBe(false);
    ctx.configCenter.set('speakerLock', 'mode', 'off');
    ctx.configCenter.set('speakerLock', 'mode', 'observe');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(net.calls).toHaveBeenCalledTimes(1);
    center().downloadModel();
    await waitFor(() => center().status().model.state === 'installed');
    expect(net.calls).toHaveBeenCalledTimes(2);
    // 已就绪再点下载：不重下
    center().downloadModel();
    expect(net.calls).toHaveBeenCalledTimes(2);
  });

  it('自定义模型目录：不自动下载；界面下载 / 删除回明确报错、不动文件', async () => {
    const custom = tmpDir('cpm-spk-custom-');
    const { ctx, net, center } = await createCenter();
    ctx.configCenter.setMany('speakerLock', { modelsDir: custom, mode: 'enforce' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(net.calls).not.toHaveBeenCalled();
    const status = center().status();
    expect(status.model).toMatchObject({ customDir: true, modelsDir: custom, path: modelFile(custom), state: 'missing' });
    expect(status.unavailable).toContain('自定义');
    expect(() => center().downloadModel()).toThrow(/自定义/);
    fs.mkdirSync(path.join(custom, SPEAKER_LOCK_MODEL_DIR), { recursive: true });
    fs.writeFileSync(modelFile(custom), BODY);
    await expect(center().deleteModel()).rejects.toThrow(/自定义/);
    expect(fs.existsSync(modelFile(custom))).toBe(true);
    // 用户自己放好文件 → 改一次设置（热生效）即生效
    ctx.configCenter.set('speakerLock', 'numThreads', 2);
    expect(center().status()).toMatchObject({ effective: true, modelInstalled: true });
  });
});
