/**
 * recording（对话音频落库）单测：
 * - WAV 写头正确性：44 字节 RIFF 头逐字段断言（16k/24k）；
 * - VAD 分段状态机（合成信号）：开段阈值、短静音归还段体、收段裁尾、flush 强制收段；
 * - 插件落库：用户段（VAD）与助手段（spoken turn 聚合）各一行 utterances +
 *   recordings/<sessionId>/<uttId>.wav 落盘、unit_from/unit_to 归属、gateway 查询防穿越；
 * - ASR 未配降级：asr 缺席/未启用 text_source 保持 none；启用+stub 成功回填 asr；失败静默 none；
 * - 环形保留：总量超 maxTotalMb 删最旧会话目录 + utterances 行。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { INPUT_SAMPLE_RATE, OUTPUT_SAMPLE_RATE } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as asrPlugin from '../src/plugins/asr';
import * as recordingPlugin from '../src/plugins/recording';
import { VadSegmenter, pcm16WavBytes, createRecordingGateway } from '../src/plugins/recording';
import type { LocalAsrEngineLike } from '../src/plugins/asr/local-engine';

const contexts: Context[] = [];
const tmpRoots: string[] = [];

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface RecordingHarness {
  ctx: Context;
  root: string;
}

async function createHarness(options: { asr?: asrPlugin.AsrPluginConfig } = {}): Promise<RecordingHarness> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-recordings-'));
  tmpRoots.push(root);
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  if (options.asr !== undefined) {
    const modelsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-recording-asr-models-'));
    tmpRoots.push(modelsRoot);
    ctx.plugin(asrPlugin, { modelsRoot, ...options.asr });
  }
  ctx.plugin(recordingPlugin, { recordingsRoot: root });
  await tick();
  if (!ctx.recording) throw new Error('recording plugin failed to load');
  contexts.push(ctx);
  return { ctx, root };
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const root of tmpRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

// ─── 合成信号（chunk = 100ms） ──────────────────────────────

/** 100ms 有声片（16kHz PCM16，幅度 8000 ≈ -12 dBFS）。 */
function loudChunk(sampleRate = INPUT_SAMPLE_RATE): Uint8Array {
  const samples = new Int16Array(sampleRate / 10).fill(8_000);
  return new Uint8Array(samples.buffer.slice(0));
}

/** 100ms 静音片（全零 → RMS_DB_FLOOR）。 */
function silenceChunk(sampleRate = INPUT_SAMPLE_RATE): Uint8Array {
  return new Uint8Array((sampleRate / 10) * 2);
}

const CHUNK_BYTES = (INPUT_SAMPLE_RATE / 10) * 2; // 3200

interface UtteranceDbRow {
  id: string;
  session_id: string;
  role: string;
  started_at: number;
  duration_ms: number;
  audio_path: string;
  text: string;
  text_source: string;
  unit_from: number | null;
  unit_to: number | null;
}

const rowsOf = (ctx: Context, sessionId: string): UtteranceDbRow[] =>
  ctx.sqlite.db
    .prepare('SELECT * FROM utterances WHERE session_id = ? ORDER BY started_at ASC, id ASC')
    .all(sessionId) as UtteranceDbRow[];

// ─── WAV 写头 ────────────────────────────────────────────────

describe('recording / WAV util', () => {
  it('pcm16WavBytes：44 字节 RIFF 头逐字段正确（16kHz mono PCM16）', () => {
    const pcm = loudChunk();
    const wav = pcm16WavBytes(pcm, INPUT_SAMPLE_RATE);
    expect(wav.length).toBe(44 + pcm.length);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(36 + pcm.length); // ChunkSize
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.toString('ascii', 12, 16)).toBe('fmt ');
    expect(wav.readUInt32LE(16)).toBe(16); // Subchunk1Size
    expect(wav.readUInt16LE(20)).toBe(1); // PCM
    expect(wav.readUInt16LE(22)).toBe(1); // mono
    expect(wav.readUInt32LE(24)).toBe(INPUT_SAMPLE_RATE);
    expect(wav.readUInt32LE(28)).toBe(INPUT_SAMPLE_RATE * 2); // byteRate
    expect(wav.readUInt16LE(32)).toBe(2); // blockAlign
    expect(wav.readUInt16LE(34)).toBe(16); // bits
    expect(wav.toString('ascii', 36, 40)).toBe('data');
    expect(wav.readUInt32LE(40)).toBe(pcm.length);
    // 数据段原样
    expect(Buffer.compare(wav.subarray(44), Buffer.from(pcm))).toBe(0);
  });

  it('pcm16WavBytes：24kHz 采样率写入 byteRate=48000', () => {
    const wav = pcm16WavBytes(new Uint8Array(4800), OUTPUT_SAMPLE_RATE);
    expect(wav.readUInt32LE(24)).toBe(OUTPUT_SAMPLE_RATE);
    expect(wav.readUInt32LE(28)).toBe(OUTPUT_SAMPLE_RATE * 2);
  });
});

// ─── VAD 状态机 ──────────────────────────────────────────────

describe('recording / VAD 分段状态机', () => {
  const options = { thresholdDb: -45, openMs: 500, closeMs: 800, sampleRate: INPUT_SAMPLE_RATE };

  function run(chunks: Uint8Array[], flush = false) {
    const segments: Buffer[] = [];
    let opens = 0;
    const vad = new VadSegmenter(options, {
      onOpen: () => {
        opens += 1;
      },
      onSegment: (segment) => segments.push(segment.pcm),
    });
    for (const chunk of chunks) vad.push(chunk);
    if (flush) vad.flush();
    return { segments, opens };
  }

  it('有声不足 openMs（400ms）→ 不开段', () => {
    const { segments, opens } = run(
      [...Array.from({ length: 4 }, () => loudChunk()), ...Array.from({ length: 10 }, () => silenceChunk())],
      true,
    );
    expect(opens).toBe(0);
    expect(segments).toHaveLength(0);
  });

  it('600ms 有声 + 800ms 静音 → 一段收束，尾部静音裁掉', () => {
    const { segments, opens } = run([
      ...Array.from({ length: 6 }, () => loudChunk()),
      ...Array.from({ length: 8 }, () => silenceChunk()),
    ]);
    expect(opens).toBe(1);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.length).toBe(6 * CHUNK_BYTES); // 尾部静音不进段体
  });

  it('段内短静音（400ms < closeMs）后又有声 → 静音归还段体，仍是一段', () => {
    const { segments } = run([
      ...Array.from({ length: 6 }, () => loudChunk()),
      ...Array.from({ length: 4 }, () => silenceChunk()),
      ...Array.from({ length: 3 }, () => loudChunk()),
      ...Array.from({ length: 8 }, () => silenceChunk()),
    ]);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.length).toBe((6 + 4 + 3) * CHUNK_BYTES);
  });

  it('flush：开段未收 → 强制收段', () => {
    const { segments } = run(Array.from({ length: 7 }, () => loudChunk()), true);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.length).toBe(7 * CHUNK_BYTES);
  });

  /**
   * 浏览器上行块 = 2048 样本（128ms，apps/admin-web utils/audio.ts MIC_CHUNK_SAMPLES）：开段要 4 块（512ms ≥ 500），
   * 收段要连续 7 块静音（896ms ≥ 800）。2026-10-04 真人样本里 3 段都是 1.408s = 11 块，是块量化的巧合、不是上限。
   * 浏览器降噪把字间隙压到 -90 dB 以下也不会切段——字间隙远短于 7 块；只有 ≥ 896ms 的停顿才收段。
   */
  describe('浏览器 128ms 块（降噪压低字间隙）', () => {
    const BROWSER_CHUNK_SAMPLES = 2_048;
    const BROWSER_CHUNK_BYTES = BROWSER_CHUNK_SAMPLES * 2;
    const chunk = (amplitude: number): Uint8Array => new Uint8Array(new Int16Array(BROWSER_CHUNK_SAMPLES).fill(amplitude).buffer.slice(0));
    const voiced = (n: number) => Array.from({ length: n }, () => chunk(1_500)); // ≈ -27 dBFS
    const gap = (n: number) => Array.from({ length: n }, () => chunk(1)); // ≈ -90 dBFS（降噪压低后的字间隙）

    it('字间隙被压到 -90 dB（3 块 = 384ms）不切段；段长按 128ms 量化（11 块 = 1.408s）', () => {
      const { segments, opens } = run([...voiced(4), ...gap(3), ...voiced(4), ...gap(7)]);
      expect(opens).toBe(1);
      expect(segments).toHaveLength(1);
      expect(segments[0]?.length).toBe(11 * BROWSER_CHUNK_BYTES);
      expect((segments[0]!.length / 2 / INPUT_SAMPLE_RATE).toFixed(3)).toBe('1.408');
    });

    it('6 块（768ms）停顿仍是一段；7 块（896ms）停顿才收段——一句话不会被字间隙切碎', () => {
      expect(run([...voiced(4), ...gap(6), ...voiced(4), ...gap(7)]).segments).toHaveLength(1);
      const split = run([...voiced(4), ...gap(7), ...voiced(4), ...gap(7)]);
      expect(split.segments.map((segment) => segment.length / BROWSER_CHUNK_BYTES)).toEqual([4, 4]);
    });
  });
});

// ─── 插件落库 ────────────────────────────────────────────────

describe('recording / 插件落库', () => {
  it('用户段：VAD 收段 → utterances 行 + WAV 落盘 + unit 归属；gateway 查询一致', async () => {
    const { ctx, root } = await createHarness();
    const sessionId = 'sess-user-1';
    ctx.recording.noteUnit(sessionId, 3);
    for (let i = 0; i < 6; i++) ctx.recording.feedUserAudio(sessionId, loudChunk());
    ctx.recording.noteUnit(sessionId, 5);
    for (let i = 0; i < 8; i++) ctx.recording.feedUserAudio(sessionId, silenceChunk());
    const rows = rowsOf(ctx, sessionId);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.role).toBe('user');
    expect(row.duration_ms).toBe(600);
    expect(row.text).toBe('');
    expect(row.text_source).toBe('none'); // asr 插件缺席：静默保持 none
    expect(row.unit_from).toBe(3);
    expect(row.unit_to).toBe(5);
    expect(row.audio_path).toBe(path.join(sessionId, `${row.id}.wav`));
    const wav = fs.readFileSync(path.join(root, row.audio_path));
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(INPUT_SAMPLE_RATE);
    expect(wav.length).toBe(44 + 6 * CHUNK_BYTES);

    const gateway = createRecordingGateway(ctx.recording);
    const items = gateway.listUtterances(sessionId);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      role: 'user',
      durationMs: 600,
      textSource: 'none',
      hasAudio: true,
      sampleRate: INPUT_SAMPLE_RATE,
      unitFrom: 3,
      unitTo: 5,
    });
    expect(gateway.audioFilePath(row.id)).toBe(path.join(root, row.audio_path));
    // 防穿越：伪造 id/越界路径均回 undefined
    expect(gateway.audioFilePath('../../etc/passwd')).toBeUndefined();
    ctx.sqlite.db
      .prepare(
        `INSERT INTO utterances (id, session_id, role, started_at, duration_ms, audio_path, text, text_source, created_at)
         VALUES ('evil', 's', 'user', 0, 0, '../outside.wav', '', 'none', 0)`,
      )
      .run();
    expect(gateway.audioFilePath('evil')).toBeUndefined();
  });

  it('助手段：spoken turn 聚合（audio.out 起 → eos 收），text=transcript 拼接（text_source=model）', async () => {
    const { ctx, root } = await createHarness();
    const sessionId = 'sess-assistant-1';
    ctx.recording.noteUnit(sessionId, 7);
    ctx.recording.feedAssistantAudio(sessionId, new Uint8Array((OUTPUT_SAMPLE_RATE / 10) * 2)); // 100ms @24k
    ctx.recording.feedAssistantText(sessionId, '今天');
    ctx.recording.feedAssistantAudio(sessionId, new Uint8Array((OUTPUT_SAMPLE_RATE / 10) * 2));
    ctx.recording.feedAssistantText(sessionId, '晴。');
    ctx.recording.noteUnit(sessionId, 8);
    ctx.recording.endAssistantTurn(sessionId);
    const rows = rowsOf(ctx, sessionId);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.role).toBe('assistant');
    expect(row.text).toBe('今天晴。');
    expect(row.text_source).toBe('model');
    expect(row.duration_ms).toBe(200);
    expect(row.unit_from).toBe(7);
    expect(row.unit_to).toBe(8);
    const wav = fs.readFileSync(path.join(root, row.audio_path));
    expect(wav.readUInt32LE(24)).toBe(OUTPUT_SAMPLE_RATE);
    // 空 turn（无音频无文字）不落行
    ctx.recording.endAssistantTurn(sessionId);
    expect(rowsOf(ctx, sessionId)).toHaveLength(1);
  });

  it('endSession：VAD 开段未收 → flush 强制收段落库', async () => {
    const { ctx } = await createHarness();
    const sessionId = 'sess-flush-1';
    for (let i = 0; i < 7; i++) ctx.recording.feedUserAudio(sessionId, loudChunk());
    expect(rowsOf(ctx, sessionId)).toHaveLength(0); // 未静音收段
    ctx.recording.endSession(sessionId);
    const rows = rowsOf(ctx, sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.duration_ms).toBe(700);
  });
});

// ─── ASR 回填/降级 ───────────────────────────────────────────

describe('recording / ASR 回填与降级', () => {
  const feedSegment = (ctx: Context, sessionId: string) => {
    for (let i = 0; i < 6; i++) ctx.recording.feedUserAudio(sessionId, loudChunk());
    for (let i = 0; i < 8; i++) ctx.recording.feedUserAudio(sessionId, silenceChunk());
  };

  it('asr 关掉（enabled=false）→ text_source 保持 none', async () => {
    const fetchStub = (async () => new Response(JSON.stringify({ text: '不该被调用' }))) as unknown as typeof fetch;
    const { ctx } = await createHarness({ asr: { fetchImpl: fetchStub } });
    ctx.configCenter.set('asr', 'enabled', false);
    feedSegment(ctx, 'sess-asr-off');
    await tick();
    await tick();
    const rows = rowsOf(ctx, 'sess-asr-off');
    expect(rows[0]?.text).toBe('');
    expect(rows[0]?.text_source).toBe('none');
  });

  it('asr 默认开、本机模型还没下载（测试环境不自动下载）→ 静默保持 none，不调外部服务', async () => {
    const fetchStub = vi.fn(async () => new Response(JSON.stringify({ text: '不该被调用' }))) as unknown as typeof fetch;
    const { ctx } = await createHarness({ asr: { fetchImpl: fetchStub } });
    expect(ctx.asr.enabled).toBe(true);
    feedSegment(ctx, 'sess-asr-nomodel');
    await tick();
    await tick();
    const rows = rowsOf(ctx, 'sess-asr-nomodel');
    expect(rows[0]?.text_source).toBe('none');
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('asr 启用 + stub 成功 → 异步回填 text（text_source=asr）', async () => {
    const fetchStub = (async () =>
      new Response(JSON.stringify({ text: '明天天气怎么样' }), { status: 200 })) as unknown as typeof fetch;
    const { ctx } = await createHarness({ asr: { fetchImpl: fetchStub } });
    ctx.configCenter.setMany('asr', { enabled: true, provider: 'remote', endpoint: 'http://asr.local/v1' });
    feedSegment(ctx, 'sess-asr-ok');
    await waitFor(() => rowsOf(ctx, 'sess-asr-ok')[0]?.text_source === 'asr');
    expect(rowsOf(ctx, 'sess-asr-ok')[0]?.text).toBe('明天天气怎么样');
  });

  it('模型 session 切换收束 VAD 并等待转写，之后同一逻辑会话仍可继续录音', async () => {
    let release!: (response: Response) => void;
    const fetchStub = vi.fn(() => new Promise<Response>((resolve) => { release = resolve; }));
    const { ctx } = await createHarness({ asr: { fetchImpl: fetchStub as typeof fetch } });
    ctx.configCenter.setMany('asr', { enabled: true, provider: 'remote', endpoint: 'http://asr.local/v1' });
    const texts: string[] = [];
    ctx.recording.onUserTranscript((event) => texts.push(event.text));
    for (let i = 0; i < 6; i++) ctx.recording.feedUserAudio('rotating', loudChunk());
    let completed = false;
    const flush = ctx.recording.flushForHandoff('rotating').then(() => { completed = true; });
    await waitFor(() => fetchStub.mock.calls.length === 1);
    expect(completed).toBe(false);
    release(new Response(JSON.stringify({ text: '切换前最后一句' }), { status: 200 }));
    await flush;
    expect(texts).toEqual(['切换前最后一句']);
    ctx.recording.feedAssistantText('rotating', '继续对话', 2);
    ctx.recording.endAssistantTurn('rotating');
    expect(rowsOf(ctx, 'rotating').map((row) => row.text)).toContain('继续对话');
  });

  it('asr 启用但请求失败 → 静默降级 text_source=none（音频行保留）', async () => {
    const fetchStub = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const { ctx } = await createHarness({ asr: { fetchImpl: fetchStub } });
    ctx.configCenter.setMany('asr', { enabled: true, provider: 'remote', endpoint: 'http://asr.local/v1' });
    feedSegment(ctx, 'sess-asr-fail');
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const rows = rowsOf(ctx, 'sess-asr-fail');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.text_source).toBe('none');
    expect(rows[0]?.audio_path).not.toBe('');
  });

  it('本机自启（provider=local）：建会话态即预热、会话结束放手；连续几段按说话顺序回填 text_source=asr', async () => {
    const pins: string[] = [];
    const unpins: string[] = [];
    const transcribed: string[] = [];
    // 引擎替身：第一段故意最慢——回填顺序只看投递顺序，由真实引擎的单飞 FIFO 保证（见 asr-local-engine.test.ts），这里替身也按投递顺序兑现
    let chain = Promise.resolve();
    const texts = ['第一句。', '第二句。', '第三句。'];
    const localEngine: LocalAsrEngineLike = {
      configure: () => undefined,
      setIdleRelease: () => undefined,
      transcribe: (wavPath) => {
        transcribed.push(wavPath);
        const text = texts[transcribed.length - 1] ?? '';
        const delay = transcribed.length === 1 ? 40 : 5;
        const result = chain.then(() => new Promise<{ text: string; audioMs: number; decodeMs: number }>((resolve) => setTimeout(() => resolve({ text, audioMs: 600, decodeMs: delay }), delay)));
        chain = result.then(() => undefined);
        return result;
      },
      pin: (id) => void pins.push(id),
      unpin: (id) => void unpins.push(id),
      status: () => ({ state: 'ready', queueLength: 0 }),
      resetFailure: () => undefined,
      unload: async () => undefined,
      stop: async () => undefined,
    };
    const { ctx } = await createHarness({ asr: { localEngine } });
    ctx.configCenter.set('asr', 'enabled', true);
    const order: string[] = [];
    ctx.recording.onUserTranscript((event) => order.push(event.text));
    for (let index = 0; index < 3; index++) feedSegment(ctx, 'sess-local');
    expect(pins).toEqual(['sess-local']);
    await waitFor(() => rowsOf(ctx, 'sess-local').filter((row) => row.text_source === 'asr').length === 3);
    expect(rowsOf(ctx, 'sess-local').map((row) => row.text)).toEqual(texts);
    expect(order).toEqual(texts);
    ctx.recording.endSession('sess-local');
    expect(unpins).toEqual(['sess-local']);
  });
});

// ─── 环形保留 ────────────────────────────────────────────────

describe('recording / 环形保留', () => {
  it('pinned 会话豁免容量清理（sessions.pinned=1）：删下一个最旧未保留会话', async () => {
    const { ctx, root } = await createHarness();
    ctx.configCenter.set('recording', 'maxTotalMb', 0.02);
    const now = Date.now();
    ctx.sqlite.db
      .prepare('INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at, pinned) VALUES (?, ?, ?, ?, ?, ?, 1)')
      .run('sess-keep', '0', null, 'closed', now, now);
    const feedSegment = (sessionId: string) => {
      for (let i = 0; i < 6; i++) ctx.recording.feedUserAudio(sessionId, loudChunk());
      for (let i = 0; i < 8; i++) ctx.recording.feedUserAudio(sessionId, silenceChunk());
    };
    feedSegment('sess-keep');
    await new Promise((resolve) => setTimeout(resolve, 15));
    feedSegment('sess-mid');
    await new Promise((resolve) => setTimeout(resolve, 15));
    feedSegment('sess-new');
    // 最旧的 sess-keep 被保留豁免；候选中最旧的未保留会话 sess-mid 被清；最新会话不动
    expect(fs.existsSync(path.join(root, 'sess-keep'))).toBe(true);
    expect(rowsOf(ctx, 'sess-keep')).toHaveLength(1);
    expect(fs.existsSync(path.join(root, 'sess-mid'))).toBe(false);
    expect(rowsOf(ctx, 'sess-mid')).toHaveLength(0);
    expect(rowsOf(ctx, 'sess-new')).toHaveLength(1);
  });

  it('总量超 maxTotalMb → 删最旧会话目录 + utterances 行，最新会话保留', async () => {
    const { ctx, root } = await createHarness();
    // 单段 ≈ 6*3200+44 ≈ 19KB；上限 0.02MB ≈ 21KB：第二段落盘后必超限
    ctx.configCenter.set('recording', 'maxTotalMb', 0.02);
    const feedSegment = (sessionId: string) => {
      for (let i = 0; i < 6; i++) ctx.recording.feedUserAudio(sessionId, loudChunk());
      for (let i = 0; i < 8; i++) ctx.recording.feedUserAudio(sessionId, silenceChunk());
    };
    feedSegment('sess-old');
    expect(rowsOf(ctx, 'sess-old')).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 15)); // started_at 拉开次序
    feedSegment('sess-new');
    // 最旧会话目录 + 行被清；最新会话完好
    expect(fs.existsSync(path.join(root, 'sess-old'))).toBe(false);
    expect(rowsOf(ctx, 'sess-old')).toHaveLength(0);
    const kept = rowsOf(ctx, 'sess-new');
    expect(kept).toHaveLength(1);
    expect(fs.existsSync(path.join(root, kept[0]!.audio_path))).toBe(true);
  });
});
