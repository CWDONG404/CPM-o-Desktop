/**
 *
 */
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as ServerWs } from 'ws';
import {
  DIALECTS_WITHOUT_ACK,
  DIALECTS_WITH_QUEUE_GATE,
  createWireCodec,
} from '../src/plugins/o5-adapter/wire-dialect';
import {
  MOSS_AUDIO_FRAME_BYTES,
  MossLiveCodec,
  mossAudioFrames,
} from '../src/plugins/o5-adapter/moss-live';
import { O5WsClient } from '../src/plugins/o5-adapter/ws-client';
import { buildBackendUrl, withMossLiveQuery } from '../src/plugins/o5-adapter';

const INIT: SessionInitEvent = {
  type: 'session.init',
  protocol_version: '3',
  mode: 'full_duplex',
  fc_duplex: true,
  generate_audio: true,
  system: {
    segments: [
      { kind: 'text', text: '壳段\n' },
      { kind: 'text', text: '任务提示词' },
    ],
  },
};

/** base64(float32 LE 16kHz mono) 正弦/常量测试音频。 */
function float32AudioBase64(value: number, samples = 16_000): string {
  const buffer = Buffer.alloc(samples * 4);
  for (let index = 0; index < samples; index += 1) buffer.writeFloatLE(value, index * 4);
  return buffer.toString('base64');
}

/** base64(float32 LE) → DataView（音频断言用）。 */
function float32View(encoded: string): DataView {
  const buffer = Buffer.from(encoded, 'base64');
  return new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

/** 下行音频帧：整帧就是 48kHz PCM S16LE，没有 tagged-v1 前缀。 */
function audioFrame(values: number[]): Uint8Array {
  const frame = new Uint8Array(values.length * 2);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  values.forEach((value, index) => view.setInt16(index * 2, value, true));
  return frame;
}

const UNIT: O5ClientEvent = {
  type: 'input.append',
  input_id: 'unit_001',
  input: { audio: float32AudioBase64(0.5), input_id: 'unit_001' },
};

describe('moss-live 方言开关与 URL', () => {
  it('无 ACK、无网关队列门控；codec 工厂返回 MossLiveCodec', () => {
    expect(DIALECTS_WITHOUT_ACK).toContain('moss-live');
    expect(DIALECTS_WITH_QUEUE_GATE).not.toContain('moss-live');
    expect(createWireCodec('moss-live')).toBeInstanceOf(MossLiveCodec);
  });

  it('moss-live + video 只补 model/user，绝不追加 mode=video', () => {
    expect(
      buildBackendUrl({
        dialect: 'moss-live',
        mediaMode: 'video',
        mossModel: 'moss-live-1.0',
        mossUser: 'customer 001',
      }),
    // user 可选
    expect(
      buildBackendUrl({
        dialect: 'moss-live',
        mediaMode: 'audio',
        mossModel: 'moss-live-1.0',
        mossUser: '',
      }),
    expect(withMossLiveQuery('wss://x/v1/realtime?model=other&user=u1', 'moss-live-1.0', 'u2')).toBe(
      'wss://x/v1/realtime?model=other&user=u1',
    );
    // 其余方言 video 语义不变
    expect(
      buildBackendUrl({
        url: 'ws://127.0.0.1:9000/ws',
        dialect: 'semantic-v3',
        mediaMode: 'video',
        mossModel: 'moss-live-1.0',
        mossUser: 'u1',
      }),
    ).toBe('ws://127.0.0.1:9000/ws?mode=video');
  });
});

describe('MossLiveCodec 握手状态机', () => {
    const codec = new MossLiveCodec({ personaName: '小安', instructions: '请用一句简短回答' });
    expect(codec.onOpen()).toEqual([{ action: 'attach_session' }]);
    expect(codec.encode(INIT)).toBeNull(); // init 不上 wire，只缓存
    expect(codec.drainFrames()).toEqual([]); // attach 前不发 session.update

    const attached = codec.decode({
      action: 'session_attached',
      data: { session_id: 'sess_1', memory_scope: 'session', delegation: 'none' },
    });
    expect(attached.lifecycle).toBeUndefined();
    expect(codec.drainFrames()).toEqual([
      {
        action: 'session.update',
      },
    ]);

    const updated = codec.decode({ action: 'session.updated', data: { error: '' } });
    expect(codec.drainFrames()).toEqual([
      { action: 'media.mode', binary_protocol: 'tagged-v1' },
    ]);
    expect(codec.decode({ action: 'session.updated', data: { error: '' } }).lifecycle).toBeUndefined();
    expect(codec.drainFrames()).toEqual([]);
  });

    const codec = new MossLiveCodec({ memoryScope: 'user', mediaMode: 'video', videoSource: 'screen' });
    expect(codec.onOpen()).toEqual([{ action: 'attach_session', memory_scope: 'user' }]);
    codec.encode(INIT);
    codec.decode({ action: 'session_attached', data: { session_id: 'sess_2' } });
    codec.drainFrames();
    codec.decode({ action: 'session.updated', data: { error: '' } });
    expect(codec.drainFrames()).toEqual([
      { action: 'media.mode', binary_protocol: 'tagged-v1' },
      { action: 'video.state', source: 'screen', enabled: true },
      { action: 'mic_state', enabled: true },
    ]);
  });

    const codec = new MossLiveCodec({ personaName: '小安' });
    codec.onOpen();
    codec.encode(INIT);
    const early = codec.decode({ action: 'session.updated', data: { error: '', tools: [] } });
    expect(early.lifecycle).toBeUndefined();
    expect(codec.drainFrames()).toEqual([
    ]);
    const confirmed = codec.decode({ action: 'session.updated', data: { error: '' } });
    expect(codec.drainFrames()).toEqual([
      { action: 'media.mode', binary_protocol: 'tagged-v1' },
    ]);
  });

  it('session.updated 非空 error → session.closed(session_update_failed)，不启用媒体', () => {
    const codec = new MossLiveCodec();
    codec.onOpen();
    codec.encode(INIT);
    codec.decode({ action: 'session_attached', data: { session_id: 'sess_3' } });
    codec.drainFrames();
    const failed = codec.decode({ action: 'session.updated', data: { error: 'invalid_memory_scope' } });
    expect(failed.lifecycle).toMatchObject({
      type: 'session.closed',
      reason: 'session_update_failed',
      message: 'invalid_memory_scope',
    });
    expect(codec.drainFrames()).toEqual([]); // 媒体/麦克风不启用
  });

    const codec = new MossLiveCodec();
    const decoded = codec.decode({
      action: 'error',
      data: { type: 'error', error: { code: 'memory_scope_requires_user', message: 'user is required' } },
    });
    expect(decoded.lifecycle).toMatchObject({
      type: 'session.closed',
      reason: 'backend_error',
      message: 'memory_scope_requires_user: user is required',
    });
  });
});

  it('base64 f32le 16kHz → 0x00 + PCM S16LE，20ms 一帧共 50 帧，样本顺序不变', () => {
    const frames = mossAudioFrames(float32AudioBase64(0.5));
    expect(frames).toHaveLength(50);
    for (const frame of frames) {
      expect(frame).toHaveLength(1 + MOSS_AUDIO_FRAME_BYTES);
      expect(frame[0]).toBe(0x00);
    }
    const view = new DataView(frames[0]!.buffer, frames[0]!.byteOffset, frames[0]!.byteLength);
    expect(view.getInt16(1, true)).toBe(16_384); // 0.5 * 32768
    const last = new DataView(frames[49]!.buffer, frames[49]!.byteOffset, frames[49]!.byteLength);
    expect(last.getInt16(1 + (MOSS_AUDIO_FRAME_BYTES - 2), true)).toBe(16_384);
    // 非法 f32 字节长度：丢帧不抛错（绝不把坏帧发上 wire）
    expect(mossAudioFrames(Buffer.from([1, 2, 3]).toString('base64'))).toEqual([]);
  });

    const camera = new MossLiveCodec({ videoSource: 'camera' });
    const cameraFrames = camera.encodeBinary({
      ...UNIT,
      input: { ...UNIT.input, video_frames: [Buffer.from('ABC').toString('base64')] },
    })!;

    const screen = new MossLiveCodec({ videoSource: 'screen' });
    const screenFrames = screen.encodeBinary({
      ...UNIT,
      input: { ...UNIT.input, video_frames: [Buffer.from('DEF').toString('base64')] },
    })!;
  });

  it('工具/文本事件没有二进制帧', () => {
    const codec = new MossLiveCodec();
    expect(codec.encodeBinary({ type: 'input.standalone', text: '你好' })).toBeNull();
  });
});

describe('MossLiveCodec 转写与音频下行', () => {
  it('output.transcript 全文 → 只发新增后缀（updated/done 不重复）', () => {
    const codec = new MossLiveCodec();
    expect(codec.decode({ action: 'output.transcript.updated', data: { text: '你好', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([{ type: 'response.spoken.delta', text: '你好' }]);
    expect(codec.decode({ action: 'output.transcript.updated', data: { text: '你好世界', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([{ type: 'response.spoken.delta', text: '世界' }]);
    // 同一全文重复推送：无增量
    expect(codec.decode({ action: 'output.transcript.updated', data: { text: '你好世界', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([]);
    // done 补齐剩余后缀，且只补一次
    expect(codec.decode({ action: 'output.transcript.done', data: { text: '你好世界。', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([{ type: 'response.spoken.delta', text: '。' }]);
    expect(codec.decode({ action: 'output.transcript.done', data: { text: '你好世界。', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([]);
    // 服务端改写全文（非前缀）：不回滚已展示文本，之后只发新后缀
    expect(codec.decode({ action: 'output.transcript.updated', data: { text: '您好世界。', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([]);
    expect(codec.decode({ action: 'output.transcript.updated', data: { text: '您好世界。！', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([{ type: 'response.spoken.delta', text: '！' }]);
  });

  it('用户转写 / 未知帧不污染内部语义事件', () => {
    const codec = new MossLiveCodec();
    expect(codec.decode({ action: 'input.transcript.updated', data: { text: '画面里有什么？' } }).events).toEqual([]);
    expect(codec.decode({ action: 'input.transcript.done', data: { text: '画面里有什么？' } }).events).toEqual([]);
    expect(codec.decode({ action: 'some.future.event', data: {} }).events).toEqual([]);
  });

  it('audio.context + 二进制音频 → spoken.delta audio（48k 降到 24k）+ chunk 回执', () => {
    const codec = new MossLiveCodec();
    expect(codec.decode({ action: 'response.audio.context', data: { chunk_id: 'c1', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([]);
    // 10ms @ 48kHz：交替 +0.5/-0.5（S16LE）→ 24kHz 平均后为 0
    const frame = audioFrame(Array.from({ length: 480 }, (_, index) => (index % 2 === 0 ? 16_384 : -16_384)));
    const decoded = codec.decodeBinary(frame);
    expect(decoded.events).toHaveLength(1);
    const delta = decoded.events[0] as { type: string; text: string; audio?: string };
    expect(delta.type).toBe('response.spoken.delta');
    expect(delta.text).toBe('');
    const view = float32View(delta.audio!);
    expect(view.byteLength).toBe(240 * 4); // 10ms @ 24kHz f32le
    expect(view.getFloat32(0, true)).toBeCloseTo(0, 6);
    expect(codec.drainFrames()).toEqual([
      { action: 'playback.chunk.completed', chunk_id: 'c1', run_id: 'r1', turn_id: 't1' },
    ]);
    // 同一 context 的后续帧继续归属这一段，不要求再来一条 context
    const more = codec.decodeBinary(audioFrame(Array.from({ length: 96 }, () => 16_384)));
    expect(more.events).toHaveLength(1);
    expect((more.events[0] as { type: string }).type).toBe('response.spoken.delta');
    expect(codec.drainFrames()).toEqual([
      { action: 'playback.chunk.completed', chunk_id: 'c1', run_id: 'r1', turn_id: 't1' },
    ]);
    // 无 context 的二进制帧无法归属：忽略
    codec.decode({ action: 'response.audio.done', data: { run_id: 'r1', turn_id: 't1' } });
    expect(codec.decodeBinary(frame).events).toEqual([]);
  });

  it('48k S16LE 样本按 2 倍平均降采样（+0.5 常量保持 +0.5）', () => {
    const codec = new MossLiveCodec();
    codec.decode({ action: 'response.audio.context', data: { chunk_id: 'c2', run_id: 'r2', turn_id: 't2' } });
    const decoded = codec.decodeBinary(audioFrame(Array.from({ length: 96 }, () => 16_384)));
    const delta = decoded.events[0] as { audio?: string };
    const view = float32View(delta.audio!);
    expect(view.byteLength).toBe(48 * 4);
    expect(view.getFloat32(0, true)).toBeCloseTo(0.5, 4);
  });
});

  function startTurn(codec: MossLiveCodec): void {
    codec.decode({ action: 'output.transcript.updated', data: { text: '答案', run_id: 'r1', turn_id: 't1' } });
    codec.decode({ action: 'response.audio.context', data: { chunk_id: 'c1', run_id: 'r1', turn_id: 't1' } });
    codec.decodeBinary(audioFrame(Array.from({ length: 480 }, () => 0)));
    codec.drainFrames();
  }

  it('audio.done + ended(completed) → spoken.end(turn_eos) + playback.completed', () => {
    const codec = new MossLiveCodec();
    startTurn(codec);
    codec.decode({ action: 'response.audio.done', data: { run_id: 'r1', turn_id: 't1' } });
    const ended = codec.decode({ action: 'response.ended', data: { status: 'completed', run_id: 'r1', turn_id: 't1' } });
    expect(ended.events).toEqual([{ type: 'response.spoken.end', reason: 'turn_eos' }]);
    expect(codec.drainFrames()).toEqual([{ action: 'playback.completed', run_id: 'r1', turn_id: 't1' }]);
    // 重复 ended：不重复收尾/回执
    expect(codec.decode({ action: 'response.ended', data: { status: 'completed', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([]);
    expect(codec.drainFrames()).toEqual([]);
  });

  it('ended(aborted/failed) → spoken.end(listen)，不发 playback.completed', () => {
    for (const status of ['aborted', 'failed']) {
      const codec = new MossLiveCodec();
      startTurn(codec);
      codec.decode({ action: 'response.audio.done', data: { run_id: 'r1', turn_id: 't1' } });
      const ended = codec.decode({ action: 'response.ended', data: { status, run_id: 'r1', turn_id: 't1' } });
      expect(ended.events).toEqual([{ type: 'response.spoken.end', reason: 'listen' }]);
      expect(codec.drainFrames()).toEqual([]);
    }
  });

  it('interrupted → spoken.end(listen)，之后 ended(completed) 也不确认播放完成', () => {
    const codec = new MossLiveCodec();
    startTurn(codec);
    expect(codec.decode({ action: 'response.interrupted', data: { text: '答案', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([{ type: 'response.spoken.end', reason: 'listen' }]);
    expect(codec.drainFrames()).toEqual([]);
    // 迟到音频不再下发
    expect(codec.decode({ action: 'response.audio.context', data: { chunk_id: 'c9', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([]);
    expect(codec.decodeBinary(audioFrame([1, 2])).events).toEqual([]);
    // 即使 ended 报 completed 也不发 playback.completed（回合已被本地打断）
    expect(codec.decode({ action: 'response.ended', data: { status: 'completed', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([]);
    expect(codec.drainFrames()).toEqual([]);
  });

  it('audio.stop → playback.stopped(played_audio_ms=已下发时长)；spoken.end(listen)', () => {
    const codec = new MossLiveCodec();
    startTurn(codec); // 10ms
    codec.decode({ action: 'response.audio.context', data: { chunk_id: 'c2', run_id: 'r1', turn_id: 't1' } });
    codec.decodeBinary(audioFrame(Array.from({ length: 480 }, () => 0))); // 再 10ms
    codec.drainFrames();
    const stopped = codec.decode({ action: 'response.audio.stop', data: { run_id: 'r1', turn_id: 't1' } });
    expect(stopped.events).toEqual([{ type: 'response.spoken.end', reason: 'listen' }]);
    expect(codec.drainFrames()).toEqual([
      { action: 'playback.stopped', run_id: 'r1', turn_id: 't1', played_audio_ms: 20 },
    ]);
    // 再次 stop：本回合已无未确认播放量
    const again = codec.decode({ action: 'response.audio.stop', data: { run_id: 'r1', turn_id: 't1' } });
    expect(again.events).toEqual([]);
    expect(codec.drainFrames()).toEqual([
      { action: 'playback.stopped', run_id: 'r1', turn_id: 't1', played_audio_ms: 0 },
    ]);
  });
});

// ─────────────────────────────────────────────────────────────
// ws-client 二进制通道 + 握手门控（真本地 WS 服务）
// ─────────────────────────────────────────────────────────────

interface FrameLog {
  json?: Record<string, unknown>;
  binary?: Buffer;
}

interface Harness {
  url: string;
  frames: FrameLog[];
  socket: () => ServerWs;
  close: () => void;
}

async function startServer(): Promise<Harness> {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const frames: FrameLog[] = [];
  let current: ServerWs | undefined;
  wss.on('connection', (ws) => {
    current = ws;
    ws.on('message', (data, isBinary) => {
      if (isBinary) frames.push({ binary: Buffer.from(data as Buffer) });
      else frames.push({ json: JSON.parse(String(data)) as Record<string, unknown> });
    });
  });
  const { port } = wss.address() as { port: number };
  return {
    url: `ws://127.0.0.1:${port}`,
    frames,
    socket: () => {
      if (!current) throw new Error('no connection yet');
      return current;
    },
    close: () => wss.close(),
  };
}

function waitConnection(harness: Harness): Promise<void> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      try {
        harness.socket();
        clearInterval(timer);
        resolve();
      } catch {
        /* 等连接 */
      }
    }, 5);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timeout waiting for frames');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const settle = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

describe('O5WsClient moss-live 二进制与握手门控', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
  });

    const harness = await startServer();
    cleanups.push(harness.close);
    const codec = new MossLiveCodec();
    const client = new O5WsClient(harness.url, {
      codec,
      queueGate: false,
      holdInputUntilCreated: true,
    });
    cleanups.push(() => client.close());
    const events: Array<{ type: string; audio?: string }> = [];
    client.onEvent((event) => events.push(event));

    client.send(INIT);
    client.send(UNIT);
    await client.connect();
    await waitConnection(harness);
    await waitFor(() => harness.frames.length >= 1);
    expect(harness.frames[0]?.json).toEqual({ action: 'attach_session' });
    expect(harness.frames.filter((frame) => frame.binary !== undefined)).toHaveLength(0);

    harness.socket().send(JSON.stringify({ action: 'session_attached', data: { session_id: 'sess_ws' } }));
    await waitFor(() => harness.frames.length >= 2);
    expect(harness.frames[1]?.json).toEqual({
      action: 'session.update',
    });
    await settle();
    expect(harness.frames.filter((frame) => frame.binary !== undefined)).toHaveLength(0);

    harness.socket().send(JSON.stringify({ action: 'session.updated', data: { error: '' } }));
    const jsonTypes = harness.frames
      .filter((frame) => frame.json !== undefined)
      .map((frame) => String(frame.json?.action));
    const audioFrames = harness.frames.filter((frame) => frame.binary !== undefined);
    for (const frame of audioFrames) {
      expect(frame.binary).toHaveLength(1 + MOSS_AUDIO_FRAME_BYTES);
      expect(frame.binary![0]).toBe(0x00);
    }

    // 下行：context + 二进制音频 → spoken.delta audio，并回 playback.chunk.completed
    harness.socket().send(JSON.stringify({
      action: 'response.audio.context',
      data: { chunk_id: 'c1', run_id: 'r1', turn_id: 't1' },
    }));
    harness.socket().send(Buffer.from(audioFrame(Array.from({ length: 480 }, () => 0))));
    await waitFor(() => events.some((event) => event.type === 'response.spoken.delta' && event.audio !== undefined));
    await waitFor(() => harness.frames.some((frame) => frame.json?.action === 'playback.chunk.completed'));
    expect(harness.frames.find((frame) => frame.json?.action === 'playback.chunk.completed')?.json).toEqual({
      action: 'playback.chunk.completed',
      chunk_id: 'c1',
      run_id: 'r1',
      turn_id: 't1',
    });
  }, 10_000);

  it('session.updated 失败：不上抛 created（audio 不会被放行），worker 侧零二进制帧', async () => {
    const harness = await startServer();
    cleanups.push(harness.close);
    const client = new O5WsClient(harness.url, {
      codec: new MossLiveCodec(),
      queueGate: false,
      holdInputUntilCreated: true,
    });
    cleanups.push(() => client.close());
    const lifecycles: Array<{ type: string; reason?: string }> = [];
    client.onLifecycle((event) => lifecycles.push(event));
    client.send(INIT);
    client.send(UNIT);
    await client.connect();
    await waitConnection(harness);
    harness.socket().send(JSON.stringify({ action: 'session_attached', data: { session_id: 'sess_bad' } }));
    harness.socket().send(JSON.stringify({ action: 'session.updated', data: { error: 'invalid_memory_scope' } }));
    await settle(120);
    expect(lifecycles.some((event) => event.type === 'session.created')).toBe(false);
    expect(lifecycles.find((event) => event.type === 'session.closed')).toMatchObject({
      type: 'session.closed',
      reason: 'session_update_failed',
    });
    expect(harness.frames.filter((frame) => frame.binary !== undefined)).toHaveLength(0);
  }, 10_000);
});
