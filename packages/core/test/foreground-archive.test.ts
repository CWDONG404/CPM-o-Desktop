import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Context } from 'cordis';
import { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import * as archivePlugin from '../src/plugins/foreground-archive';
import { ForegroundArchive, restoreArchivePayload, type ArchiveRecord } from '../src/plugins/foreground-archive';
import * as configCenter from '../src/plugins/config-center';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { O5WsClient } from '../src/plugins/o5-adapter/ws-client';

const contexts: Context[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function setup(maxPendingBytes?: number) {
  const root = await mkdtemp(path.join(tmpdir(), 'foreground-l0-'));
  dirs.push(root);
  const ctx = new Context();
  contexts.push(ctx);
  const archive = new ForegroundArchive(ctx, { root, maxPendingBytes });
  await ctx.start();
  return { archive, root };
}
async function rows(root: string, session = 's1'): Promise<ArchiveRecord[]> {
  return (await readFile(path.join(root, session, 'events.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
}

describe('foreground L0 archive', () => {
  it('preserves silence, audio, every video frame, images and complete event payloads byte for byte', async () => {
    const { archive, root } = await setup();
    const frames = [
      { type: 'audio.chunk', pcm16: Buffer.alloc(320).toString('base64'), ts: 1 },
      { type: 'video.frame', jpeg: Buffer.from([255, 216, 10, 255, 217]).toString('base64'), ts: 2 },
      { type: 'video.frame', jpeg: Buffer.from([255, 216, 20, 255, 217]).toString('base64'), ts: 3 },
      { type: 'image.input', mimeType: 'image/png', data: Buffer.from('png-bytes').toString('base64') },
      { type: 'audio.out', pcm: Buffer.from([0, 1, 2, 3]).toString('base64') },
      { type: 'tool.result', content: '完整工具结果', nested: { future_field: ['kept'] } },
      { type: 'input.append', input: { audio: Buffer.from('audio').toString('base64'), video_frames: [Buffer.from('frame').toString('base64')] } },
      { type: 'unknown', payload_b64: 'not canonical base64!', extra: 'preserved' },
    ];
    for (const [i, frame] of frames.entries()) archive.record('s1', i < 6 ? 'interaction' : 'model', i < 4 ? 'in' : 'out', frame, i < 6 ? 0 : 2);
    await archive.flush('s1');
    const records = await rows(root);
    expect(records).toHaveLength(frames.length);
    expect(new Set(records.map((r) => r.id)).size).toBe(frames.length);
    for (const [i, record] of records.entries()) expect(await restoreArchivePayload(path.join(root, 's1'), record)).toEqual(frames[i]);
    expect(records[0]!.media[0]!.length).toBe(320);
    expect(records[2]!.media[0]!.offset).toBe(325);
    expect(records[6]!.generation).toBe(2);
    expect(archive.status('s1')).toEqual({ pendingBytes: 0 });
  });

  it('semantic-v4 媒体（append 的 audio_base64、init 的 {source:base64, data} WAV、fc=false 垫片 voice.*_base64）进 media.bin，events.jsonl 不内联', async () => {
    const { archive, root } = await setup();
    const b64 = (text: string): string => Buffer.from(text).toString('base64');
    const wav = b64('RIFF....WAVEfmt v4-ref-wav-bytes');
    const tts = b64('RIFF....WAVEfmt v4-tts-wav-bytes');
    const frames = [
      { type: 'input.append', input: { input_id: 'unit_001', audio_base64: b64('pcm-f32le-unit'), sample_rate: 16_000 } },
      {
        type: 'session.init',
        payload: {
          protocol_version: '4',
          system: { segments: [{ kind: 'text', text: '壳段' }, { kind: 'audio', audio: { source: 'base64', format: 'wav', data: wav } }] },
          tts_prompt_audio: { source: 'base64', format: 'wav', data: tts },
          system_prompt: '壳段',
          voice: { ref_audio_base64: b64('ref-float32'), tts_ref_audio_base64: b64('tts-float32') },
        },
      },
      // 非媒体的 data 键（没有 source:'base64'）照旧内联
      { type: 'response.unit.started', data: b64('not-media'), input_id: 'unit_001', unit_index: 0 },
    ];
    for (const frame of frames) archive.record('s1', 'model', 'in', frame, 1);
    await archive.flush('s1');
    const records = await rows(root);
    const journal = await readFile(path.join(root, 's1', 'events.jsonl'), 'utf8');
    for (const media of [b64('pcm-f32le-unit'), wav, tts, b64('ref-float32'), b64('tts-float32')]) expect(journal).not.toContain(media);
    expect(journal).toContain(b64('not-media'));
    expect(records[0]!.media.map((ref) => ref.path)).toEqual([['input', 'audio_base64']]);
    expect(records[1]!.media.map((ref) => ref.path)).toEqual([
      ['payload', 'system', 'segments', 1, 'audio', 'data'],
      ['payload', 'tts_prompt_audio', 'data'],
      ['payload', 'voice', 'ref_audio_base64'],
      ['payload', 'voice', 'tts_ref_audio_base64'],
    ]);
    expect(records[2]!.media).toEqual([]);
    for (const [i, record] of records.entries()) expect(await restoreArchivePayload(path.join(root, 's1'), record)).toEqual(frames[i]);
  });

  it('snapshots payloads, isolates sessions and appends safely after a recorder restart', async () => {
    const { archive, root } = await setup();
    const payload = { type: 'audio.chunk', pcm16: Buffer.from('first').toString('base64') };
    archive.record('s1', 'interaction', 'in', payload);
    payload.pcm16 = Buffer.from('mutated').toString('base64');
    archive.record('s2', 'interaction', 'in', { text: 'other session' });
    await archive.flush();
    const second = new ForegroundArchive(contexts[0]!, { root });
    second.record('s1', 'interaction', 'in', payload);
    await second.flush();
    const records = await rows(root);
    expect(records[1]!.media[0]!.offset).toBe(5);
    expect(await restoreArchivePayload(path.join(root, 's1'), records[0]!)).toMatchObject({ pcm16: Buffer.from('first').toString('base64') });
    expect(await restoreArchivePayload(path.join(root, 's1'), records[1]!)).toEqual(payload);
    expect(await rows(root, 's2')).toHaveLength(1);
  });

  it('marks incomplete archives explicitly when the writer cannot keep up', async () => {
    const { archive, root } = await setup(16);
    archive.record('s1', 'interaction', 'in', { text: 'larger than queue capacity' });
    await archive.flush();
    expect(archive.status('s1').error).toBe('archive_queue_overflow');
    expect(JSON.parse(await readFile(path.join(root, 's1', 'ERROR.json'), 'utf8')).code).toBe('archive_queue_overflow');
  });

  it('reports write failure and flush completes even when the archive path is unavailable', async () => {
    const { archive, root } = await setup();
    await writeFile(path.join(root, 's1'), 'not a directory');
    archive.record('s1', 'interaction', 'in', { text: 'cannot persist' });
    await archive.flush();
    expect(archive.status('s1')).toEqual({ pendingBytes: 0, error: 'archive_write_failed' });
  });

  it('captures actual model wire frames before decoding, including unknown outputs and media', async () => {
    const { archive, root } = await setup();
    const server = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing server address');
    const received = new Promise<void>((resolve) => server.on('connection', (socket) => {
      socket.on('message', () => {
        socket.send(JSON.stringify({ type: 'new_worker_output', pcm: Buffer.from('raw-output').toString('base64'), extra: 123 }));
        resolve();
      });
    }));
    const client = new O5WsClient(`ws://127.0.0.1:${address.port}`, { queueGate: false });
    const output = new Promise<void>((resolve) => client.onRawFrame((direction, payload) => {
      archive.record('s1', 'model', direction, payload, 3);
      if (direction === 'out') resolve();
    }));
    try {
      await client.connect();
      client.send({ type: 'session.init', model: 'test', system: { segments: [{ kind: 'text', text: 'raw-input' }] } } as never);
      await received;
      await output;
      await archive.flush();
      const records = await rows(root);
      expect(records.map((r) => r.direction)).toEqual(['in', 'out']);
      expect(await restoreArchivePayload(path.join(root, 's1'), records[1]!)).toEqual({ type: 'new_worker_output', pcm: Buffer.from('raw-output').toString('base64'), extra: 123 });
    } finally {
      client.close();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('as a plugin it is on by default, stores only model frames unless channels=all, and follows enabled live', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'foreground-l0-'));
    dirs.push(root);
    const ctx = new Context();
    contexts.push(ctx);
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(configCenter);
    ctx.plugin(archivePlugin, { root });
    await ctx.start();
    for (let i = 0; i < 200 && ctx.get('foregroundArchive') === undefined; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ctx.configCenter.get('foreground-archive', 'enabled', false)).toBe(true);
    expect(ctx.configCenter.get('foreground-archive', 'channels', 'all')).toBe('model');
    ctx.foregroundArchive.record('s1', 'interaction', 'in', { text: 'browser side skipped' });
    ctx.foregroundArchive.record('s1', 'model', 'in', { text: 'model input' });
    await ctx.foregroundArchive.flush();
    ctx.configCenter.set('foreground-archive', 'channels', 'all');
    ctx.foregroundArchive.record('s1', 'interaction', 'in', { text: 'browser side kept' });
    await ctx.foregroundArchive.flush();
    ctx.configCenter.set('foreground-archive', 'enabled', false);
    ctx.foregroundArchive.record('s1', 'model', 'in', { text: 'off' });
    await ctx.foregroundArchive.flush();
    expect((await rows(root)).map((r) => (r.payload as { text: string }).text)).toEqual(['model input', 'browser side kept']);
  });

  it('upgrades the untouched old default (enabled=false, version 1) to on, but keeps a user choice', async () => {
    const ctx = new Context();
    contexts.push(ctx);
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(configCenter);
    await ctx.start();
    ctx.configCenter.seedDefaults('foreground-archive', { enabled: false }); // 旧版种子
    archivePlugin.migrateForegroundArchiveDefaults(ctx.configCenter);
    expect(ctx.configCenter.get('foreground-archive', 'enabled', false)).toBe(true);
    ctx.configCenter.set('foreground-archive', 'enabled', false); // 用户主动关
    archivePlugin.migrateForegroundArchiveDefaults(ctx.configCenter);
    expect(ctx.configCenter.get('foreground-archive', 'enabled', true)).toBe(false);
  });

  it('segments the journal and evicts the oldest segments once the total exceeds the cap, never the one being written', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'foreground-l0-'));
    dirs.push(root);
    const ctx = new Context();
    contexts.push(ctx);
    const archive = new ForegroundArchive(ctx, { root, segmentBytes: 4096, maxTotalBytes: () => 12 * 1024 });
    await ctx.start();
    const chunk = (n: number) => ({ type: 'input.append', input: { audio_base64: Buffer.alloc(3000, n).toString('base64') } });
    for (let i = 0; i < 4; i++) archive.record('old', 'model', 'in', chunk(i));
    await archive.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (let i = 0; i < 6; i++) archive.record('new', 'model', 'in', chunk(10 + i));
    await archive.flush();
    const usage = await archive.usage();
    expect(usage.totalBytes).toBeLessThanOrEqual(12 * 1024);
    // 最旧会话的分段先删光（目录随之删除）；新会话最近的分段还在，且能还原
    await expect(readFile(path.join(root, 'old', 'events.jsonl'), 'utf8')).rejects.toThrow();
    const { readdir } = await import('node:fs/promises');
    const files = await readdir(path.join(root, 'new'));
    expect(files.some((file) => /^media-\d{6}\.bin$/.test(file))).toBe(true);
    const latest = files.filter((file) => /^events/.test(file)).sort().at(-1)!;
    const records = (await readFile(path.join(root, 'new', latest), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as ArchiveRecord);
    const restored = await restoreArchivePayload(path.join(root, 'new'), records.at(-1)!);
    expect(restored).toEqual(chunk(15));
    // 写入器当前分段被删后照常续写
    archive.record('new', 'model', 'in', chunk(99));
    await archive.flush();
    expect(archive.status('new').error).toBeUndefined();
  });

  it('readFrames returns image frames from model input in a time window, evenly sampled and in order', async () => {
    const { archive } = await setup();
    const jpeg = (n: number) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, n, 0xff, 0xd9]).toString('base64');
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString('base64');
    const from = Date.now();
    archive.record('s1', 'model', 'in', { type: 'input.append', input: { audio_base64: Buffer.alloc(32).toString('base64'), video_frames: [jpeg(1)] } });
    archive.record('s1', 'model', 'in', { type: 'input.append', input: { video_frames: [jpeg(2), jpeg(3)] } });
    archive.record('s1', 'model', 'out', { type: 'out', jpeg: jpeg(9) }); // 输出方向不算
    archive.record('s1', 'model', 'in', { type: 'image.input', data: png });
    archive.record('s1', 'model', 'in', { type: 'input.append', input: { video_frames: [jpeg(4)] } });
    await archive.flush();
    const all = await archive.readFrames('s1', { from, to: Date.now() + 1000, limit: 10 });
    expect(all.map((frame) => frame.mime)).toEqual(['image/jpeg', 'image/jpeg', 'image/jpeg', 'image/png', 'image/jpeg']);
    expect(all.map((frame) => frame.bytes[4])).toEqual([1, 2, 3, 0x0d, 4]);
    const two = await archive.readFrames('s1', { from, to: Date.now() + 1000, limit: 2 });
    expect(two.map((frame) => frame.bytes[4])).toEqual([1, 4]);
    expect(await archive.readFrames('s1', { from: Date.now() + 60_000, to: Date.now() + 120_000, limit: 2 })).toEqual([]);
    expect(await archive.readFrames('missing', { from, to: Date.now(), limit: 2 })).toEqual([]);
  });

  it('remove() waits for pending writes, deletes only that session and ignores illegal ids', async () => {
    const { archive, root } = await setup();
    archive.record('s1', 'interaction', 'in', { type: 'audio.chunk', pcm16: Buffer.alloc(64).toString('base64') });
    archive.record('s2', 'interaction', 'in', { text: 'keep' });
    await archive.remove('s1');
    await expect(readFile(path.join(root, 's1', 'events.jsonl'), 'utf8')).rejects.toThrow();
    expect(archive.status('s1')).toEqual({ pendingBytes: 0 });
    await archive.remove('../s2');
    expect(await rows(root, 's2')).toHaveLength(1);
  });
});
