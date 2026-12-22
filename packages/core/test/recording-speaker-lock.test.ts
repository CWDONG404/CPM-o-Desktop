/**
 * recording × 声纹锁接线回归（6059b7b 接入，e637f8d9「助手口播按 spoken turn 一回合一行（合并修复）」整段丢失过，
 * 0.2.11–0.2.14 选「拦截」完全不生效）：
 * - enforce + 判为非主人 → 不落库、不触发转写、不开回合锚点；出过临时字的段发撤销；
 * - observe（shouldDiscard=false）→ 照常落库 + 转写；
 * - speakerLock 缺席 / 不在门控（mode=off、模型没就绪）→ 照常落库，且不调 decideSegment；
 * - decideSegment 抛错 → 放行落库（旁路纪律）；
 * - 会话结束通知 speakerLock.endSession；
 * - 判定中的段计入 drainTranscripts（会话切换前要等它）。
 * 用假 speakerLock / 假 asr（ctx.provide），不起 worker、不读模型。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { INPUT_SAMPLE_RATE } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as recordingPlugin from '../src/plugins/recording';
import type { UserPartialEvent } from '../src/plugins/recording';
import type { SpeakerLockCenter, SpeakerSegmentResult } from '../src/plugins/speaker-lock';
import type { AsrCenter } from '../src/plugins/asr';

const contexts: Context[] = [];
const tmpRoots: string[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const root of tmpRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface FakeLock {
  enabled: boolean;
  gating: boolean;
  decideSegment: ReturnType<typeof vi.fn>;
  endSession: ReturnType<typeof vi.fn>;
}

function fakeLock(verdict: Partial<SpeakerSegmentResult> | (() => Promise<SpeakerSegmentResult>), gating = true): FakeLock {
  const decide =
    typeof verdict === 'function'
      ? vi.fn(verdict)
      : vi.fn(async () => ({ shouldDiscard: false, decision: 'pass', reason: 'test', score: 0.5, hasScore: true, ...verdict }));
  return { enabled: true, gating, decideSegment: decide, endSession: vi.fn() };
}

function fakeAsr() {
  return {
    enabled: true,
    transcribe: vi.fn(async () => '你好'),
    streamBegin: vi.fn(() => true),
    streamAudio: vi.fn(),
    streamEnd: vi.fn(),
    noteSessionActive: vi.fn(),
    noteSessionEnded: vi.fn(),
  };
}

async function createHarness(options: { lock?: FakeLock; asr?: ReturnType<typeof fakeAsr> } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-rec-speaker-'));
  tmpRoots.push(root);
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  if (options.lock !== undefined) ctx.provide('speakerLock', options.lock as unknown as SpeakerLockCenter);
  if (options.asr !== undefined) ctx.provide('asr', options.asr as unknown as AsrCenter);
  ctx.plugin(recordingPlugin, { recordingsRoot: root });
  await tick();
  if (!ctx.recording) throw new Error('recording plugin failed to load');
  contexts.push(ctx);
  const rows = (sessionId: string) =>
    ctx.sqlite.db.prepare('SELECT id, role, text, text_source FROM utterances WHERE session_id = ? ORDER BY started_at').all(sessionId) as Array<{
      id: string;
      role: string;
      text: string;
      text_source: string;
    }>;
  return { ctx, root, rows };
}

/** 一句话：600ms 有声 + 800ms 静音（默认 VAD 参数下收一段）。 */
function speak(ctx: Context, sessionId: string): void {
  const loud = new Uint8Array(new Int16Array(INPUT_SAMPLE_RATE / 10).fill(8_000).buffer.slice(0));
  const silence = new Uint8Array((INPUT_SAMPLE_RATE / 10) * 2);
  for (let i = 0; i < 6; i++) ctx.recording.feedUserAudio(sessionId, loud);
  for (let i = 0; i < 10; i++) ctx.recording.feedUserAudio(sessionId, silence);
}

describe('recording × 声纹锁接线', () => {
  it('inject 声明了可选的 speakerLock（合并时被删会在这里先红）', () => {
    expect(recordingPlugin.inject).toHaveProperty('speakerLock');
    expect((recordingPlugin.inject as Record<string, { required: boolean }>).speakerLock?.required).toBe(false);
  });

  it('enforce + 非主人：不落库、不转写、出过的临时字撤掉', async () => {
    const lock = fakeLock({ shouldDiscard: true, decision: 'reject', reason: 'low_score', score: 0.1 });
    const asr = fakeAsr();
    const { ctx, rows } = await createHarness({ lock, asr });
    const partials: UserPartialEvent[] = [];
    ctx.recording.onUserPartial((event) => partials.push(event));
    speak(ctx, 'sess-enforce');
    await waitFor(() => lock.decideSegment.mock.calls.length === 1);
    await waitFor(() => partials.some((event) => event.discard === true));
    await tick();
    expect(rows('sess-enforce')).toHaveLength(0);
    expect(asr.transcribe).not.toHaveBeenCalled();
    const [sessionId, pcm, durationSec] = lock.decideSegment.mock.calls[0] as [string, Buffer, number];
    expect(sessionId).toBe('sess-enforce');
    expect(Buffer.isBuffer(pcm) && pcm.length > 0).toBe(true);
    expect(durationSec).toBeGreaterThan(0.4);
    expect(durationSec).toBeLessThan(1.5);
  });

  it('observe（不丢）：照常落库 + 转写回填', async () => {
    const lock = fakeLock({ shouldDiscard: false, decision: 'reject', reason: 'low_score' });
    const asr = fakeAsr();
    const { ctx, rows } = await createHarness({ lock, asr });
    speak(ctx, 'sess-observe');
    await waitFor(() => rows('sess-observe')[0]?.text_source === 'asr');
    expect(lock.decideSegment).toHaveBeenCalledTimes(1);
    expect(asr.transcribe).toHaveBeenCalledTimes(1);
    expect(rows('sess-observe')).toMatchObject([{ role: 'user', text: '你好' }]);
  });

  it('speakerLock 缺席：照常同步落库', async () => {
    const { ctx, rows } = await createHarness();
    speak(ctx, 'sess-none');
    expect(rows('sess-none')).toHaveLength(1);
  });

  it('不在门控（mode=off / 模型没就绪）：不调 decideSegment，同步落库', async () => {
    const lock = fakeLock({ shouldDiscard: true }, /* gating */ false);
    const { ctx, rows } = await createHarness({ lock });
    speak(ctx, 'sess-off');
    expect(rows('sess-off')).toHaveLength(1);
    expect(lock.decideSegment).not.toHaveBeenCalled();
  });

  it('decideSegment 抛错 → 放行落库（旁路纪律）', async () => {
    const lock = fakeLock(async () => {
      throw new Error('worker 崩了');
    });
    const { ctx, rows } = await createHarness({ lock });
    speak(ctx, 'sess-throw');
    await waitFor(() => rows('sess-throw').length === 1);
  });

  it('判定中的段计入 drainTranscripts；会话结束通知 speakerLock.endSession', async () => {
    let release: (result: SpeakerSegmentResult) => void = () => undefined;
    const lock = fakeLock(() => new Promise<SpeakerSegmentResult>((resolve) => (release = resolve)));
    const { ctx, rows } = await createHarness({ lock });
    speak(ctx, 'sess-drain');
    await waitFor(() => lock.decideSegment.mock.calls.length === 1);
    const drained = ctx.recording.drainTranscripts('sess-drain', 2_000);
    let done = false;
    void drained.then(() => (done = true));
    await tick();
    expect(done).toBe(false);
    release({ shouldDiscard: false, decision: 'pass', reason: 'test', score: 0.9, hasScore: true });
    await expect(drained).resolves.toEqual({ pending: 0 });
    expect(rows('sess-drain')).toHaveLength(1);
    ctx.recording.endSession('sess-drain');
    expect(lock.endSession).toHaveBeenCalledWith('sess-drain');
  });
});
