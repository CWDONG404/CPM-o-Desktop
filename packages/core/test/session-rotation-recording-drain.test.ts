/**
 * 会话切换对 recording 的补充：drainTranscripts 等本会话已送检、未定稿的 ASR 回填完成（按会话计数，超时返回剩余数）；
 * utterances 行带代次（sessionRotation 缺席 = 1）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { INPUT_SAMPLE_RATE } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as asrPlugin from '../src/plugins/asr';
import * as recordingPlugin from '../src/plugins/recording';

const contexts: Context[] = [];
const tmpRoots: string[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const root of tmpRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function loudChunk(): Uint8Array {
  const samples = new Int16Array(INPUT_SAMPLE_RATE / 10).fill(8_000);
  return new Uint8Array(samples.buffer.slice(0));
}
const silenceChunk = (): Uint8Array => new Uint8Array((INPUT_SAMPLE_RATE / 10) * 2);

async function createHarness(fetchImpl: typeof fetch) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-rotation-recordings-'));
  const modelsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-rotation-asr-models-'));
  tmpRoots.push(root, modelsRoot);
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.plugin(asrPlugin, { modelsRoot, fetchImpl });
  ctx.plugin(recordingPlugin, { recordingsRoot: root });
  await tick();
  if (!ctx.recording || !ctx.asr) throw new Error('plugins failed to load');
  ctx.configCenter.setMany('asr', { enabled: true, provider: 'remote', endpoint: 'http://asr.local/v1' });
  contexts.push(ctx);
  return ctx;
}

const feedSegment = (ctx: Context, sessionId: string): void => {
  for (let i = 0; i < 6; i += 1) ctx.recording.feedUserAudio(sessionId, loudChunk());
  for (let i = 0; i < 8; i += 1) ctx.recording.feedUserAudio(sessionId, silenceChunk());
};

describe('recording.drainTranscripts', () => {
  it('没有待定稿段落立即返回 0；有在途回填时超时返回剩余数，定稿后返回 0；按会话隔离', async () => {
    const releases: Array<() => void> = [];
    const fetchStub = (async () => {
      await new Promise<void>((resolve) => releases.push(resolve));
      return new Response(JSON.stringify({ text: '你好' }), { status: 200 });
    }) as unknown as typeof fetch;
    const ctx = await createHarness(fetchStub);
    await expect(ctx.recording.drainTranscripts('s1', 50)).resolves.toEqual({ pending: 0 });
    feedSegment(ctx, 's1');
    await waitFor(() => releases.length === 1);
    await expect(ctx.recording.drainTranscripts('s1', 30)).resolves.toEqual({ pending: 1 });
    await expect(ctx.recording.drainTranscripts('other', 30)).resolves.toEqual({ pending: 0 });
    const drained = ctx.recording.drainTranscripts('s1', 2_000);
    releases[0]?.();
    await expect(drained).resolves.toEqual({ pending: 0 });
    const row = ctx.sqlite.db.prepare('SELECT text, text_source, generation FROM utterances WHERE session_id = ?').get('s1') as { text: string; text_source: string; generation: number };
    expect(row).toEqual({ text: '你好', text_source: 'asr', generation: 1 });
  });

  it('回填失败也算定稿：计数归零、等待者被唤醒', async () => {
    const fetchStub = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const ctx = await createHarness(fetchStub);
    feedSegment(ctx, 's2');
    await expect(ctx.recording.drainTranscripts('s2', 1_000)).resolves.toEqual({ pending: 0 });
  });
});
