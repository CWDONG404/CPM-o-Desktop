/**
 * 两遍式流式转写的接线（流式 / 离线引擎都用替身）：
 * - AsrCenter：只有本机方式 + asr.streaming 开着 + 流式模型与离线模型都已下载才出临时字（streamBegin 返回 true）；
 *   status().streaming；本机方式下会话开始两个引擎都 pin；
 * - recording：VAD 开段 → streamBegin（带开段音频、录音段 id 当场生成）→ 段内每块 streamAudio → 收段 streamEnd；
 *   临时字经 onUserPartial 交出；定稿（onUserTranscript）带同一个录音段 id = 落库的 utterances.id；
 *   离线判无语音 → 发 discard 撤掉临时字；没出过临时字的段不发 discard。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { INPUT_SAMPLE_RATE } from '@cpmo/protocol';
import * as recordingPlugin from '../src/plugins/recording';
import type { UserPartialEvent, UserTranscriptEvent } from '../src/plugins/recording';
import { AsrTestBed, fakeEngine, fakeStreamingEngine, installFakeModel, tick, waitFor } from './fixtures/asr-harness';

const bed = new AsrTestBed();
const extraDirs: string[] = [];

afterEach(async () => {
  await bed.cleanup();
  for (const dir of extraDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 两个模型都装好（SenseVoice + 流式）的模型根。 */
function modelsWithBoth(which: Array<'sensevoice-small' | 'zipformer-ctc-small-zh'> = ['sensevoice-small', 'zipformer-ctc-small-zh']): string {
  const root = path.join(bed.tempDir('cpm-asr-stream-models-'), 'asr');
  for (const id of which) installFakeModel(root, id);
  return root;
}

const BIG_MEMORY = 32 * 1024 ** 3;

describe('asr / 两遍式：什么时候出临时字', () => {
  it('本机方式 + 两个模型都在：streamBegin 成功，status.streaming.active；会话开始两个引擎都 pin', async () => {
    const streaming = fakeStreamingEngine();
    const engine = fakeEngine();
    const ctx = await bed.create({ localEngine: engine, streamingEngine: streaming, modelsRoot: modelsWithBoth(), totalMemoryBytes: BIG_MEMORY });
    expect(streaming.targets.at(-1)?.modelId).toBe('zipformer-ctc-small-zh');
    const status = ctx.asr.status().streaming;
    expect(status).toMatchObject({ enabled: true, active: true });
    expect(status.model).toMatchObject({ id: 'zipformer-ctc-small-zh', installed: true, sizeBytes: 26_342_340 + 13_366 });
    expect(ctx.asr.streamBegin('utt-1', new Uint8Array(4), () => undefined)).toBe(true);
    ctx.asr.noteSessionActive('sess-1');
    expect(engine.pins).toEqual(['sess-1']);
    expect(streaming.pins).toEqual(['sess-1']);
  });

  it('只有流式模型、离线模型没下：不出临时字（免得临时字出来了定稿却出不来又被撤掉）', async () => {
    const streaming = fakeStreamingEngine();
    const ctx = await bed.create({ localEngine: fakeEngine(), streamingEngine: streaming, modelsRoot: modelsWithBoth(['zipformer-ctc-small-zh']), totalMemoryBytes: BIG_MEMORY });
    expect(ctx.asr.status().streaming.active).toBe(false);
    expect(ctx.asr.streamBegin('utt-1', new Uint8Array(4), () => undefined)).toBe(false);
    expect(streaming.began).toEqual([]);
  });

  it('流式模型没下 / 关掉 asr.streaming / 外部方式：都不出临时字，原因写进流式引擎', async () => {
    const streaming = fakeStreamingEngine();
    const ctx = await bed.create({ localEngine: fakeEngine(), streamingEngine: streaming, modelsRoot: modelsWithBoth(['sensevoice-small']), totalMemoryBytes: BIG_MEMORY });
    expect(streaming.reasons.at(-1)).toMatch(/流式模型.*未下载/);
    expect(ctx.asr.streamBegin('a', new Uint8Array(4), () => undefined)).toBe(false);

    const other = fakeStreamingEngine();
    const ctx2 = await bed.create({ localEngine: fakeEngine(), streamingEngine: other, modelsRoot: modelsWithBoth(), totalMemoryBytes: BIG_MEMORY });
    ctx2.configCenter.set('asr', 'streaming', false);
    expect(other.reasons.at(-1)).toMatch(/已关闭/);
    expect(ctx2.asr.streamBegin('b', new Uint8Array(4), () => undefined)).toBe(false);
    expect(ctx2.asr.status().streaming).toMatchObject({ enabled: false, active: false });
    ctx2.configCenter.setMany('asr', { streaming: true, provider: 'remote', endpoint: 'http://asr.local' });
    expect(other.reasons.at(-1)).toMatch(/只在本机转写方式下可用/);
    expect(ctx2.asr.streamBegin('c', new Uint8Array(4), () => undefined)).toBe(false);
  });

  it('删除流式模型：先撤下流式引擎再删文件，之后不再出临时字', async () => {
    const streaming = fakeStreamingEngine();
    let unloaded = 0;
    streaming.unload = async () => {
      unloaded += 1;
    };
    const ctx = await bed.create({ localEngine: fakeEngine(), streamingEngine: streaming, modelsRoot: modelsWithBoth(), totalMemoryBytes: BIG_MEMORY });
    const status = await ctx.asr.deleteModel('zipformer-ctc-small-zh');
    expect(unloaded).toBe(1);
    expect(status.streaming.model.installed).toBe(false);
    expect(ctx.asr.streamBegin('x', new Uint8Array(4), () => undefined)).toBe(false);
  });
});

describe('recording × asr / 两遍式接线', () => {
  /** 100ms 有声块（≈ -12dBFS）与静音块。 */
  const loud = (): Uint8Array => new Uint8Array(new Int16Array(INPUT_SAMPLE_RATE / 10).fill(8_000).buffer.slice(0));
  const quiet = (): Uint8Array => new Uint8Array((INPUT_SAMPLE_RATE / 10) * 2);
  const CHUNK = (INPUT_SAMPLE_RATE / 10) * 2;

  async function harness(offlineTexts: string[]) {
    const streaming = fakeStreamingEngine();
    const ctx = await bed.create({ localEngine: fakeEngine(offlineTexts), streamingEngine: streaming, modelsRoot: modelsWithBoth(), totalMemoryBytes: BIG_MEMORY });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-stream-rec-'));
    extraDirs.push(root);
    ctx.plugin(recordingPlugin, { recordingsRoot: root });
    await tick();
    const partials: UserPartialEvent[] = [];
    const finals: UserTranscriptEvent[] = [];
    ctx.recording.onUserPartial((event) => partials.push(event));
    ctx.recording.onUserTranscript((event) => finals.push(event));
    return { ctx: ctx as Context, streaming, partials, finals };
  }

  it('开段 → streamBegin（带开段音频）、段内每块 streamAudio、收段 streamEnd；定稿带同一个录音段 id = utterances.id', async () => {
    const { ctx, streaming, partials, finals } = await harness(['帮我查一下北京天气']);
    for (let index = 0; index < 8; index += 1) ctx.recording.feedUserAudio('sess-s', loud()); // 第 5 块开段（500ms），后 3 块段内
    for (let index = 0; index < 8; index += 1) ctx.recording.feedUserAudio('sess-s', quiet()); // 第 8 块收段（800ms 静音）
    expect(streaming.began).toHaveLength(1);
    const uttId = streaming.began[0]!.id;
    expect(streaming.began[0]!.openingBytes).toBe(5 * CHUNK);
    // 段内：3 块有声 + 7 块静音尾（收段那块不喂）
    expect(streaming.fed.get(uttId)).toBe((5 + 3 + 7) * CHUNK);
    expect(streaming.ended).toEqual([uttId]);
    await waitFor(() => finals.length === 1);
    expect(finals[0]).toMatchObject({ sessionId: 'sess-s', text: '帮我查一下北京天气', utteranceId: uttId });
    const row = ctx.sqlite.db.prepare('SELECT id, text, text_source FROM utterances WHERE session_id = ?').get('sess-s') as { id: string; text: string; text_source: string };
    expect(row).toEqual({ id: uttId, text: '帮我查一下北京天气', text_source: 'asr' });
    expect(partials.map((event) => event.text)).toEqual([`临时${5 * CHUNK}`, ...Array.from({ length: 10 }, (_, index) => `临时${(6 + index) * CHUNK}`), '临时完']);
    expect(partials.every((event) => event.utteranceId === uttId && event.sessionId === 'sess-s' && event.discard !== true)).toBe(true);
  });

  it('离线定稿比流式收尾还快（真机实测 Paraformer 常见）：迟到的临时字丢弃；撤销之后的临时字也丢弃', async () => {
    const { ctx, streaming, partials, finals } = await harness(['定稿', '']);
    const callbacks: Array<(text: string) => void> = [];
    const begin = streaming.begin.bind(streaming);
    streaming.begin = (id, opening, onText) => {
      callbacks.push(onText);
      return begin(id, opening, onText);
    };
    const speak = (): void => {
      for (let index = 0; index < 6; index += 1) ctx.recording.feedUserAudio('sess-l', loud());
      for (let index = 0; index < 8; index += 1) ctx.recording.feedUserAudio('sess-l', quiet());
    };
    speak();
    await waitFor(() => finals.length === 1);
    const afterFinal = partials.length;
    callbacks[0]!('迟到的临时字');
    expect(partials).toHaveLength(afterFinal);
    speak();
    await waitFor(() => partials.some((event) => event.discard === true));
    const afterDiscard = partials.length;
    callbacks[1]!('撤销之后的临时字');
    expect(partials).toHaveLength(afterDiscard);
  });

  it('离线判无语音（空串）：发 discard 撤掉这一段的临时字；没出过临时字的段不发', async () => {
    const { ctx, streaming, partials, finals } = await harness(['']);
    for (let index = 0; index < 6; index += 1) ctx.recording.feedUserAudio('sess-d', loud());
    for (let index = 0; index < 8; index += 1) ctx.recording.feedUserAudio('sess-d', quiet());
    await waitFor(() => partials.some((event) => event.discard === true));
    const uttId = streaming.began[0]!.id;
    expect(partials.at(-1)).toEqual({ sessionId: 'sess-d', utteranceId: uttId, text: '', discard: true });
    expect(finals).toEqual([]);

    // 关掉流式后的一段：不出临时字，离线失败也不发 discard
    ctx.configCenter.set('asr', 'streaming', false);
    const before = partials.length;
    for (let index = 0; index < 6; index += 1) ctx.recording.feedUserAudio('sess-d', loud());
    for (let index = 0; index < 8; index += 1) ctx.recording.feedUserAudio('sess-d', quiet());
    await tick();
    await tick();
    expect(partials).toHaveLength(before);
    expect(streaming.began).toHaveLength(1);
  });
});
