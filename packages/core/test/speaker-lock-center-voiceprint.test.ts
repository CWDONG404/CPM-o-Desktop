/**
 * SpeakerLockCenter 账号声纹 + 前台实时门控单测（假 worker + 假模型仓，不联网、不加载 sherpa）：
 * - enrollVoiceprint：模型就绪时提取嵌入、落盘 enrollment.json、种入所有在跑会话门；太短 / 模型未就绪抛错；
 * - 账号声纹持久化：写好 enrollment.json 后新建中心即载入，status.voiceprint 如实、新会话门一建即冻结为主人
 *   （decideSegment：主人放行、他人硬拒绝）；
 * - foregroundDecision：enforce + 他人 → 判回后 suppress；主人一直 forward；判定未回期间 forward（旁路）；
 *   observe 模式永不 suppress；不在门控（mode=off）直接 forward；
 * - clearVoiceprint：删盘 + 清内存 + 撤下在跑会话门的冻结向量。
 *
 * 假 worker（fixtures/fake-speaker-worker.cjs）按输入 PCM 首样本符号给 192 维单位向量：正=主人轴0、负=他人轴1。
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
import {
  SPEAKER_LOCK_ENROLLMENT_FILE,
  SPEAKER_LOCK_MODEL,
  SPEAKER_LOCK_MODEL_DIR,
  type SpeakerLockModelFile,
} from '../src/plugins/speaker-lock';

const FAKE_WORKER = path.resolve(__dirname, 'fixtures/fake-speaker-worker.cjs');

const contexts: Context[] = [];
const tmpRoots: string[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const root of tmpRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function waitFor(cond: () => boolean, timeoutMs = 4_000): Promise<void> {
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
  sources: ['https://a.example.test/campplus.onnx'],
};
const DOWNLOAD = { attemptsPerSource: 1, retryDelayMs: 0, freeBytes: async () => undefined };

function stubFetch(mode: 'ok' | 'fail' = 'ok') {
  const fetchImpl = vi.fn(async () => {
    if (mode === 'fail') return new Response('nope', { status: 404 });
    return new Response(BODY, { status: 200, headers: { 'content-length': String(BODY.length) } });
  });
  return fetchImpl as unknown as typeof fetch;
}

/** 一段 PCM16（16kHz mono）：sign>0 = 主人（轴0）、sign<0 = 他人（轴1）；bytes 决定时长。 */
function pcm(sign: 1 | -1, bytes: number): Uint8Array {
  const samples = new Int16Array(Math.floor(bytes / 2)).fill(sign * 8_000);
  return new Uint8Array(samples.buffer.slice(0));
}

async function createCenter(options: {
  mode?: 'off' | 'observe' | 'enforce';
  fetch?: 'ok' | 'fail';
  root?: string;
  earlyScoreSec?: number;
} = {}): Promise<{ root: string; center: () => speakerLockPlugin.SpeakerLockCenter }> {
  const root = options.root ?? tmpDir('cpm-spk-vp-');
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  const preset: Record<string, unknown> = {};
  if (options.mode !== undefined) preset.mode = options.mode;
  if (options.earlyScoreSec !== undefined) preset.earlyScoreSec = options.earlyScoreSec;
  if (Object.keys(preset).length > 0) ctx.configCenter.setMany('speakerLock', preset);
  ctx.plugin(speakerLockPlugin, {
    modelsRoot: root,
    workerScript: FAKE_WORKER,
    modelStore: { file: FILE, fetchImpl: stubFetch(options.fetch ?? 'ok'), download: DOWNLOAD },
    autoDownload: true,
    autoDownloadDelayMs: 0,
  });
  await tick();
  if (!ctx.speakerLock) throw new Error('speaker-lock plugin failed to load');
  contexts.push(ctx);
  return { root, center: () => ctx.speakerLock };
}

/** 直接写一份 192 维主人（轴0）声纹到 enrollment.json。 */
function writeOwnerEnrollment(root: string): void {
  fs.mkdirSync(root, { recursive: true });
  const centroid = new Array(SPEAKER_LOCK_MODEL.dim).fill(0);
  centroid[0] = 1;
  fs.writeFileSync(
    path.join(root, SPEAKER_LOCK_ENROLLMENT_FILE),
    JSON.stringify({ version: 1, modelId: SPEAKER_LOCK_MODEL.id, dim: SPEAKER_LOCK_MODEL.dim, enrolledSec: 6, updatedAt: 123, centroid }),
  );
}

describe('SpeakerLockCenter · 账号声纹录入', () => {
  it('enforce：录入主人 → status.voiceprint 如实、落盘 enrollment.json', async () => {
    const { root, center } = await createCenter({ mode: 'enforce' });
    await waitFor(() => center().status().modelInstalled);
    const status = await center().enrollVoiceprint(pcm(1, 32_000), 4);
    expect(status.voiceprint).toMatchObject({ enrolled: true, enrolledSec: 4, dim: SPEAKER_LOCK_MODEL.dim });
    expect(status.voiceprint.updatedAt).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(root, SPEAKER_LOCK_ENROLLMENT_FILE))).toBe(true);
  });

  it('录音太短 → 抛错、不落盘', async () => {
    const { root, center } = await createCenter({ mode: 'enforce' });
    await waitFor(() => center().status().modelInstalled);
    await expect(center().enrollVoiceprint(pcm(1, 32_000), 2)).rejects.toThrow(/太短/);
    expect(fs.existsSync(path.join(root, SPEAKER_LOCK_ENROLLMENT_FILE))).toBe(false);
    expect(center().status().voiceprint.enrolled).toBe(false);
  });

  it('模型未就绪 → 抛错', async () => {
    const { center } = await createCenter({ mode: 'off' }); // off 不自动下载 → 模型缺失
    await tick();
    await expect(center().enrollVoiceprint(pcm(1, 32_000), 4)).rejects.toThrow(/模型未就绪/);
  });

  it('持久化：新建中心载入账号声纹，新会话门一建即冻结为主人（他人段被硬拒绝、主人段放行）', async () => {
    const root = tmpDir('cpm-spk-vp-persist-');
    writeOwnerEnrollment(root);
    const { center } = await createCenter({ mode: 'enforce', root });
    await waitFor(() => center().status().modelInstalled);
    expect(center().status().voiceprint).toMatchObject({ enrolled: true, dim: SPEAKER_LOCK_MODEL.dim });
    // 新会话：他人段（轴1）→ 硬拒绝丢弃
    const intruder = await center().decideSegment('persist-sess', Buffer.from(pcm(-1, 32_000)), 1.0);
    expect(intruder.shouldDiscard).toBe(true);
    // 另一会话：主人段（轴0）→ 放行
    const owner = await center().decideSegment('persist-owner', Buffer.from(pcm(1, 32_000)), 1.0);
    expect(owner.shouldDiscard).toBe(false);
  });

  it('clearVoiceprint：删盘 + 清内存 + 撤下在跑会话门的冻结向量', async () => {
    const root = tmpDir('cpm-spk-vp-clear-');
    writeOwnerEnrollment(root);
    const { center } = await createCenter({ mode: 'enforce', root });
    await waitFor(() => center().status().modelInstalled);
    // 先让一个会话门成形并被种入
    await center().decideSegment('clear-sess', Buffer.from(pcm(-1, 32_000)), 1.0);
    const after = center().clearVoiceprint();
    expect(after.voiceprint.enrolled).toBe(false);
    expect(fs.existsSync(path.join(root, SPEAKER_LOCK_ENROLLMENT_FILE))).toBe(false);
    // 冻结向量已撤：他人段不再被账号声纹拦（回到首句隐式注册语义——本段成了首句注册 enroll，不丢弃）
    const again = await center().decideSegment('clear-sess', Buffer.from(pcm(-1, 32_000)), 1.0);
    expect(again.shouldDiscard).toBe(false);
  });
});

describe('SpeakerLockCenter · 前台实时门控 foregroundDecision', () => {
  it('enforce + 他人：判回后 suppress；主人一直 forward；判定未回期间 forward（旁路）', async () => {
    const root = tmpDir('cpm-spk-fg-');
    writeOwnerEnrollment(root);
    const { center } = await createCenter({ mode: 'enforce', root, earlyScoreSec: 1.0 });
    await waitFor(() => center().status().modelInstalled);
    const owner = pcm(1, 3_200);
    const intruder = pcm(-1, 3_200);

    // 主人会话：喂满一窗 + 判回，始终 forward
    for (let i = 0; i < 12; i++) expect(center().foregroundDecision('fg-owner', owner)).toBe('forward');
    await tick();
    await tick();
    expect(center().foregroundDecision('fg-owner', owner)).toBe('forward');

    // 他人会话：头几片（判定未回）forward，判回后转 suppress
    const first = center().foregroundDecision('fg-intruder', intruder);
    expect(first).toBe('forward'); // 旁路：第一片判定必然还没回
    for (let i = 0; i < 12; i++) center().foregroundDecision('fg-intruder', intruder);
    await waitFor(() => center().foregroundDecision('fg-intruder', intruder) === 'suppress');
    expect(center().foregroundDecision('fg-intruder', intruder)).toBe('suppress');
  });

  it('observe 模式：判为他人也永不 suppress（只观察）', async () => {
    const root = tmpDir('cpm-spk-fg-observe-');
    writeOwnerEnrollment(root);
    const { center } = await createCenter({ mode: 'observe', root, earlyScoreSec: 1.0 });
    await waitFor(() => center().status().modelInstalled);
    const intruder = pcm(-1, 3_200);
    for (let i = 0; i < 20; i++) center().foregroundDecision('obs-sess', intruder);
    await tick();
    await tick();
    for (let i = 0; i < 10; i++) expect(center().foregroundDecision('obs-sess', intruder)).toBe('forward');
  });

  it('mode=off（不在门控）：直接 forward，不建前台门', async () => {
    const { center } = await createCenter({ mode: 'off' });
    await tick();
    expect(center().foregroundDecision('off-sess', pcm(-1, 3_200))).toBe('forward');
    expect(center().status().activeSessions).toBe(0);
  });
});
