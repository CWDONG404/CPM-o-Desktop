/**
 * semantic-v4 方言单测（SemanticV4Codec ↔ 内部 semantic 事件模型）。
 *
 * wire 形状依据：O5 v4 规格 §3（实测 B/C/H/K2/K3：init base64 WAV、append 文档形、
 * tool_result.content 字符串、input.standalone_event、fc_duplex=false 兼容垫片），下行与 v3 完全一致。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { O5ClientEvent, SessionInitEvent } from '@cpmo/protocol';
import { encodePcm16Wav } from '../src/plugins/o5-adapter/init-audio';
import { O5WsClient } from '../src/plugins/o5-adapter/ws-client';
import {
  DIALECT_CAPABILITIES,
  DIALECTS_HOLD_INPUT_UNTIL_CREATED,
  DIALECTS_STANDALONE_NEEDS_FC,
  DIALECTS_WITH_QUEUE_GATE,
  DIALECTS_WITH_STANDALONE,
  DIALECTS_WITHOUT_ACK,
  SemanticV3Codec,
  SemanticV4Codec,
  createWireCodec,
  isSemanticDialect,
  typedStandaloneContent,
} from '../src/plugins/o5-adapter/wire-dialect';

/** 16k 单声道 PCM16 WAV（4 个采样）的 base64。 */
const SAMPLES = new Float32Array([0, 0.5, -0.5, 0.25]);
const WAV = encodePcm16Wav(SAMPLES, 16_000).toString('base64');
const TTS_WAV = encodePcm16Wav(new Float32Array([0.125, -0.125]), 16_000).toString('base64');

function v4Init(fc: boolean, overrides: Partial<SessionInitEvent> = {}): SessionInitEvent {
  return {
    type: 'session.init',
    protocol_version: '4',
    mode: 'full_duplex',
    fc_duplex: fc,
    generate_audio: true,
    system: {
      segments: [
        { kind: 'text', text: '壳段\n' },
        { kind: 'audio', audio: { source: 'base64', format: 'wav', data: WAV } },
        { kind: 'text', text: '任务段' },
      ],
      tools: fc ? [{ type: 'function', function: { name: 'calculate', parameters: { type: 'object' } } }] : [],
    },
    tts_prompt_audio: { source: 'base64', format: 'wav', data: TTS_WAV },
    ...(fc ? { config: { non_spoken_scheduling: 'quality', decoding_policy: 'constrained_decoding' } } : {}),
    ...overrides,
  };
}

/** base64 float32 LE → 数组（断言垫片 voice 字段用）。 */
function float32Of(b64: string): number[] {
  const bytes = Buffer.from(b64, 'base64');
  return Array.from(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4));
}

describe('SemanticV4Codec.encode', () => {
  it('session.init（fc_duplex=true）：同 v3 的 {type,payload} 信封、payload 原样（base64 音频），绝不带垫片字段', () => {
    const init = v4Init(true);
    const { type: _type, ...payload } = init;
    const wire = new SemanticV4Codec().encode(init) as { type: string; payload: Record<string, unknown> };
    expect(wire).toEqual({ type: 'session.init', payload });
    expect(wire.payload.protocol_version).toBe('4');
    expect(wire.payload).not.toHaveProperty('system_prompt');
    expect(wire.payload).not.toHaveProperty('voice');
  });

  it('session.init（fc_duplex=false）：额外带 system_prompt（text 段拼接）与 voice（WAV → 16k float32 LE base64）', () => {
    const wire = new SemanticV4Codec().encode(v4Init(false)) as { payload: Record<string, unknown> };
    expect(wire.payload).toMatchObject({ protocol_version: '4', fc_duplex: false, system_prompt: '壳段\n任务段' });
    const voice = wire.payload.voice as { ref_audio_base64: string; tts_ref_audio_base64: string };
    expect(float32Of(voice.ref_audio_base64)).toEqual([0, 0.5, -0.5, 0.25]);
    expect(float32Of(voice.tts_ref_audio_base64)).toEqual([0.125, -0.125]);
    // 原有字段一个不少（system 段 / tts_prompt_audio 照发：服务端忽略也无害）
    expect(wire.payload.system).toEqual(v4Init(false).system);
    expect(wire.payload.tts_prompt_audio).toEqual({ source: 'base64', format: 'wav', data: TTS_WAV });
  });

  it('session.init（fc_duplex=false）没有音频段 / tts：只带 system_prompt，不带空 voice；WAV 坏了只丢对应键、不抛', () => {
    const bare = new SemanticV4Codec().encode(
      v4Init(false, { generate_audio: false, system: { segments: [{ kind: 'text', text: '只有任务段' }], tools: [] }, tts_prompt_audio: undefined }),
    ) as { payload: Record<string, unknown> };
    expect(bare.payload.system_prompt).toBe('只有任务段');
    expect(bare.payload).not.toHaveProperty('voice');
    const broken = new SemanticV4Codec().encode(
      v4Init(false, { tts_prompt_audio: { source: 'base64', format: 'wav', data: Buffer.from('not a wav').toString('base64') } }),
    ) as { payload: { voice: Record<string, string> } };
    expect(Object.keys(broken.payload.voice)).toEqual(['ref_audio_base64']);
  });

  it('input.append：文档形 {input_id, audio_base64, sample_rate:16000, …可选字段原样}；顶层 input_id 不上 wire', () => {
    const codec = new SemanticV4Codec();
    const wire = codec.encode({
      type: 'input.append',
      input_id: 'unit_007',
      input: { audio: 'QUJD', input_id: 'unit_007', force_listen: true, video_frames: ['/9j/'], max_slice_nums: 1 },
    });
    expect(wire).toEqual({
      type: 'input.append',
      input: { input_id: 'unit_007', audio_base64: 'QUJD', sample_rate: 16_000, force_listen: true, video_frames: ['/9j/'], max_slice_nums: 1 },
    });
    expect(Object.keys((wire as { input: object }).input).slice(0, 3)).toEqual(['input_id', 'audio_base64', 'sample_rate']);
    expect(codec.encode({ type: 'input.append', input_id: 'unit_008', input: { audio: 'QQ==', input_id: 'unit_008' } })).toEqual({
      type: 'input.append',
      input: { input_id: 'unit_008', audio_base64: 'QQ==', sample_rate: 16_000 },
    });
  });

  it('tool_result：content 是字符串（文档形）；delta / done / tool_definition 同 v3；interrupt 不上 wire', () => {
    const v4 = new SemanticV4Codec();
    const v3 = new SemanticV3Codec();
    expect(v4.encode({ type: 'input.tool_result', tool_call_id: 'tc_1', result: '晴，25°C' })).toEqual({
      type: 'input.tool_result',
      tool_call_id: 'tc_1',
      content: '晴，25°C',
    });
    const same: O5ClientEvent[] = [
      { type: 'input.tool_result.delta', tool_call_id: 'tc_1', delta: '第一段' },
      { type: 'input.tool_result.done', tool_call_id: 'tc_1' },
      { type: 'input.tool_definition', action: 'upsert', tool: { type: 'function', function: { name: 'live_echo' } } },
    ];
    for (const event of same) expect(v4.encode(event)).toEqual(v3.encode(event));
    expect(v4.encode({ type: 'input.interrupt' })).toBeNull();
  });

  it('standalone → input.standalone_event{content, event_id:<origin>-<seq>}：只在本连接 init 是 fc_duplex=true 之后', () => {
    const codec = new SemanticV4Codec();
    // 还没发 init：不知道会话形态，不发
    expect(codec.encode({ type: 'input.standalone', text: '抢跑' })).toBeNull();
    codec.encode(v4Init(true));
    // 键入文字（origin 缺省 typed）：content 带【用户文字输入】包装，原文整段进「」
    expect(codec.encode({ type: 'input.standalone', text: '帮我订明天的票' })).toEqual({
      type: 'input.standalone_event',
      content: typedStandaloneContent('帮我订明天的票'),
      event_id: 'typed-1',
    });
    expect(codec.encode({ type: 'input.standalone', text: '要授权', origin: 'prompt' })).toMatchObject({ event_id: 'prompt-2' });
    expect(codec.encode({ type: 'input.standalone', text: '第2轮', origin: 'progress' })).toMatchObject({ event_id: 'progress-3' });
    // 新连接（新 codec）序号从 1 重新数
    const next = new SemanticV4Codec();
    next.encode(v4Init(true));
    expect(next.encode({ type: 'input.standalone', text: '你好' })).toMatchObject({ event_id: 'typed-1' });
  });

  it('只有 origin=typed 的 content 被包装：后台提问 / 进度 / 通知原样上 wire（它们本来就是外部事件）', () => {
    const codec = new SemanticV4Codec();
    codec.encode(v4Init(true));
    expect(typedStandaloneContent('你好')).toBe('【用户文字输入】「你好」。请当作用户在跟你说话，立刻口头回应。');
    expect(codec.encode({ type: 'input.standalone', text: '你好', origin: 'typed' })).toMatchObject({
      content: '【用户文字输入】「你好」。请当作用户在跟你说话，立刻口头回应。',
      event_id: 'typed-1',
    });
    for (const origin of ['prompt', 'progress', 'notice'] as const) {
      expect(codec.encode({ type: 'input.standalone', text: `【后台…】${origin}`, origin })).toMatchObject({
        content: `【后台…】${origin}`,
      });
    }
  });

  it('本连接 init 是 fc_duplex=false（普通双工）：standalone 编码为 null（plain 通道没验证过）', () => {
    const codec = new SemanticV4Codec();
    codec.encode(v4Init(false));
    expect(codec.encode({ type: 'input.standalone', text: '你好' })).toBeNull();
  });
});

describe('SemanticV4Codec.decode：完全继承 v3，另透出 unit.started.standalone_events', () => {
  it('下行与 v3 逐帧一致（unit 四件套 / 生命周期 / 排队帧 / error 帧 / fc=false 的 plain 下行）', () => {
    const frames: unknown[] = [
      { type: 'session.created', session_id: 'sess_1' },
      { type: 'session.queued', position: 2, estimated_wait_s: 3.5 },
      { type: 'session.closed', reason: 'backend_error', diagnostic: { message: "requires protocol_version='4'" } },
      { type: 'error', error: { code: 'worker_busy', message: '忙' } },
      { type: 'response.unit.started', input_id: 'unit_001', unit_index: 0, tool_events: [{ type: 'tool_result', tool_call_id: 'tc_1' }] },
      { type: 'response.spoken.delta', unit_index: 3, steps: [{ kind: 'text', text: '你好' }] },
      { type: 'response.tool_call.done', tool_call_id: 'tc_2', call: { name: 'calculate', arguments: { expression: '1+1' } } },
      { type: 'response.unit.committed', input_id: 'unit_001', unit_index: 0, metrics: { kv_cache_length: 3000 } },
      { type: 'response.output.delta', kind: 'text', text: '嗨', input_id: 'unit_002' },
    ];
    const v3 = new SemanticV3Codec();
    const v4 = new SemanticV4Codec();
    for (const frame of frames) expect(v4.decode(frame)).toEqual(v3.decode(frame));
  });

  it('unit.started 带 standalone_events 回执 → 内部事件同名字段（event_id 统一成字符串）', () => {
    const result = new SemanticV4Codec().decode({
      type: 'response.unit.started',
      input_id: 'unit_012',
      unit_index: 11,
      tool_events: [],
      standalone_events: [{ event_id: 'typed-1' }, { event_id: 7 }],
    });
    expect(result.events).toEqual([
      {
        type: 'response.unit.started',
        input_id: 'unit_012',
        unit_index: 11,
        tool_events: [],
        standalone_events: [{ event_id: 'typed-1' }, { event_id: '7' }],
      },
    ]);
  });
});

describe('SemanticV4Codec.decode：committed 不带 input_id（真机形状）按 started 补上', () => {
  it('真机 committed 只有 unit_index：取同 unit_index 的 started.input_id 补上；ACK 队列据此释放（丢帧 / 换代续号后也对）', () => {
    const codec = new SemanticV4Codec();
    codec.decode({ type: 'response.unit.started', input_id: 'unit_031', unit_index: 0, tool_events: [], standalone_events: [] });
    const committed = codec.decode({
      type: 'response.unit.committed',
      unit_index: 0,
      resume: { status: 'unavailable', reason: 'resume_not_supported' },
      server_send_ts: 1791864114.16,
    });
    expect(committed.events).toEqual([
      {
        type: 'response.unit.committed',
        input_id: 'unit_031',
        unit_index: 0,
        resume: { status: 'unavailable', reason: 'resume_not_supported' },
        server_send_ts: 1791864114.16,
      },
    ]);
    // 补过即忘：同 unit_index 的迟到 committed 不再补（避免误放下一条 in-flight）
    expect(codec.decode({ type: 'response.unit.committed', unit_index: 0 }).events).toEqual([{ type: 'response.unit.committed', unit_index: 0 }]);
  });

  it('committed 自带 input_id 原样不动；没报过 started / unit_index 不合法不补；v3 codec 不补（v3 行为不变）', () => {
    const codec = new SemanticV4Codec();
    codec.decode({ type: 'response.unit.started', input_id: 'unit_005', unit_index: 4, tool_events: [] });
    expect(codec.decode({ type: 'response.unit.committed', input_id: 'unit_777', unit_index: 4 }).events[0]).toMatchObject({ input_id: 'unit_777' });
    expect(codec.decode({ type: 'response.unit.committed', unit_index: 9 }).events[0]).not.toHaveProperty('input_id');
    expect(codec.decode({ type: 'response.unit.committed', unit_index: -1 }).events[0]).not.toHaveProperty('input_id');
    const v3 = new SemanticV3Codec();
    v3.decode({ type: 'response.unit.started', input_id: 'unit_005', unit_index: 4, tool_events: [] });
    expect(v3.decode({ type: 'response.unit.committed', unit_index: 4 }).events[0]).not.toHaveProperty('input_id');
  });

  it('映射有上限（服务端只报 started 不报 committed 也不会无限涨）：最旧的先忘', () => {
    const codec = new SemanticV4Codec();
    for (let index = 0; index < 100; index += 1) {
      codec.decode({ type: 'response.unit.started', input_id: `unit_${String(index + 1).padStart(3, '0')}`, unit_index: index, tool_events: [] });
    }
    expect(codec.decode({ type: 'response.unit.committed', unit_index: 0 }).events[0]).not.toHaveProperty('input_id');
    expect(codec.decode({ type: 'response.unit.committed', unit_index: 99 }).events[0]).toMatchObject({ input_id: 'unit_100' });
  });
});

describe('SemanticV4Codec 关闭握手（session.close）', () => {
  it('encodeClose → {type:session.close}；v3 没有关闭握手', () => {
    expect(new SemanticV4Codec().encodeClose()).toEqual({ type: 'session.close' });
    expect((new SemanticV3Codec() as { encodeClose?: unknown }).encodeClose).toBeUndefined();
  });
});

describe('semantic-v4 方言表', () => {
  it('工厂 / 能力 / 队列门控 / standalone（要求 fc）/ 不旁路 ACK、不等 created 才推流', () => {
    expect(createWireCodec('semantic-v4')).toBeInstanceOf(SemanticV4Codec);
    expect(createWireCodec('semantic-v4').dialect).toBe('semantic-v4');
    expect(DIALECT_CAPABILITIES['semantic-v4']).toEqual(DIALECT_CAPABILITIES['semantic-v3']);
    expect(DIALECT_CAPABILITIES['semantic-v4'].video).toBe(true);
    expect(DIALECTS_WITH_QUEUE_GATE).toContain('semantic-v4');
    expect(DIALECTS_WITH_STANDALONE).toEqual(['semantic-v4', 'semantic-v5', 'gpt-live', 'gemini-live', 'qwen-omni-realtime']);
    expect(DIALECTS_STANDALONE_NEEDS_FC).toEqual(['semantic-v4', 'semantic-v5']);
    expect(DIALECTS_WITHOUT_ACK).not.toContain('semantic-v4');
    expect(DIALECTS_HOLD_INPUT_UNTIL_CREATED).not.toContain('semantic-v4');
    expect(['semantic-v3', 'semantic-v4', 'realtime-plain', 'gpt-live', ''].map(isSemanticDialect)).toEqual([true, true, false, false, false]);
  });
});

describe('O5WsClient + SemanticV4Codec：队列门控缺省开（同 v3）', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
  });

  it('queue_done 之前 init 留在 outbox；放行后按 v4 信封上 wire', async () => {
    const wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    cleanups.push(() => wss.close());
    const received: Array<Record<string, unknown>> = [];
    let server: import('ws').WebSocket | undefined;
    wss.on('connection', (socket) => {
      server = socket;
      socket.on('message', (data) => received.push(JSON.parse(String(data)) as Record<string, unknown>));
    });
    const { port } = wss.address() as { port: number };
    const client = new O5WsClient(`ws://127.0.0.1:${port}/e/demo/v1/realtime?mode=audio`, { codec: new SemanticV4Codec() });
    cleanups.push(() => client.close());
    client.send(v4Init(true));
    await client.connect();
    expect(client.isQueueGated).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(received).toEqual([]);
    server!.send(JSON.stringify({ type: 'session.queue_done' }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: 'session.init', payload: { protocol_version: '4', fc_duplex: true } });
  });

  it('结束会话：created 之后 close() 先发 session.close，收到 session.closed(client_closed) 即断开；created 之前直接断开', async () => {
    const wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    cleanups.push(() => wss.close());
    const received: Array<{ conn: number; frame: Record<string, unknown> }> = [];
    const sockets: import('ws').WebSocket[] = [];
    const socketClosed: Array<Promise<void>> = [];
    wss.on('connection', (socket) => {
      const conn = sockets.push(socket);
      socketClosed.push(new Promise((resolve) => socket.once('close', () => resolve())));
      socket.send(JSON.stringify({ type: 'session.queue_done' }));
      socket.on('message', (data) => {
        const frame = JSON.parse(String(data)) as Record<string, unknown>;
        received.push({ conn, frame });
        if (frame.type === 'session.init') socket.send(JSON.stringify({ type: 'session.created', session_id: `sess_${conn}` }));
        // v4 文档：session.close → session.closed（reason=client_closed）后服务端关连接；这里故意只回帧不关，看客户端自己断
        if (frame.type === 'session.close') socket.send(JSON.stringify({ type: 'session.closed', reason: 'client_closed' }));
      });
    });
    const { port } = wss.address() as { port: number };
    const url = `ws://127.0.0.1:${port}/e/demo/v1/realtime?mode=audio`;
    const client = new O5WsClient(url, { codec: new SemanticV4Codec(), closeHandshakeTimeoutMs: 5_000 });
    const diagnostics: Array<Record<string, unknown>> = [];
    client.onDiagnostic((frame) => diagnostics.push(frame));
    client.send(v4Init(true));
    await client.connect();
    await vi.waitFor(() => expect(received.some((entry) => entry.frame.type === 'session.init')).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 30)); // created 已到
    const startedAt = Date.now();
    client.close();
    expect(client.isDraining).toBe(true);
    await socketClosed[0];
    expect(Date.now() - startedAt).toBeLessThan(2_000); // 收到 closed 即断，不等握手超时
    expect(received.filter((entry) => entry.conn === 1).map((entry) => entry.frame.type)).toEqual(['session.init', 'session.close']);
    expect(diagnostics).toContainEqual({ type: 'session.closed', reason: 'client_closed' });

    // created 之前（排队 / 冷启动中）结束：没有会话可关，直接断开、不发 session.close
    const early = new O5WsClient(url, { codec: new SemanticV4Codec(), queueGate: false });
    await early.connect();
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    early.close();
    await socketClosed[1];
    expect(received.filter((entry) => entry.conn === 2)).toEqual([]);
  });
});
