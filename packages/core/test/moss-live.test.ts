/**
 * moss-live 方言单测（MOSS 实时语音 API，直连 ruiyu 官方接口 wss://ruiyumaas.com/v1/realtime，
 * 上游 api.mosi.cn）。
 *
 * wire 形状依据 2026-11-02 接口参考 + 2026-12-17 ruiyu 实测：attach_session → session.update
 * （persona/instructions/tools）→ session.updated → media.mode + media.configure → media.configured
 * 才 created；tagged-v1 音视频、response.audio.context 与二进制音频配对、工具调用/回填、播放回执、
 * 手动打断本地抑制、全文转写增量。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as ServerWs } from 'ws';
import type { O5ClientEvent, SessionInitEvent, ToolDefinition } from '@cpmo/protocol';
import {
  DIALECTS_WITHOUT_ACK,
  DIALECTS_WITH_QUEUE_GATE,
  createWireCodec,
} from '../src/plugins/o5-adapter/wire-dialect';
import {
  MOSS_AUDIO_FRAME_BYTES,
  MOSS_MAX_TOOLS,
  MossLiveCodec,
  mossAudioFrames,
  mossToolPlan,
} from '../src/plugins/o5-adapter/moss-live';
import { O5WsClient } from '../src/plugins/o5-adapter/ws-client';
import { buildBackendUrl, withMossLiveQuery } from '../src/plugins/o5-adapter';

const DELEGATE_TOOL: ToolDefinition = {
  type: 'function',
  function: { name: 'delegate_task', description: '交给后台', parameters: { type: 'object' } },
};
const EXPECTED_DELEGATE_TOOL = {
  type: 'function',
  name: 'delegate_task',
  description: '交给后台',
  parameters: { type: 'object' },
};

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
    tools: [DELEGATE_TOOL],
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

/** 上行浏览器音频块：16k PCM16 mono。 */
function pcm16Chunk(bytes: number, value = 8192): Uint8Array {
  const buffer = Buffer.alloc(bytes);
  for (let offset = 0; offset + 1 < bytes; offset += 2) buffer.writeInt16LE(value, offset);
  return new Uint8Array(buffer);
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
        url: 'wss://ruiyumaas.com/v1/realtime',
        dialect: 'moss-live',
        mediaMode: 'video',
        mossModel: 'moss-live-1.0',
        mossUser: 'customer 001',
      }),
    ).toBe('wss://ruiyumaas.com/v1/realtime?model=moss-live-1.0&user=customer%20001');
    // user 可选
    expect(
      buildBackendUrl({
        url: 'wss://ruiyumaas.com/v1/realtime',
        dialect: 'moss-live',
        mediaMode: 'audio',
        mossModel: 'moss-live-1.0',
        mossUser: '',
      }),
    ).toBe('wss://ruiyumaas.com/v1/realtime?model=moss-live-1.0');
    // 地址里已经写了 model 查询参数：原样使用，不重复追加
    expect(
      buildBackendUrl({
        url: 'wss://ruiyumaas.com/v1/realtime?model=moss-live-1.0',
        dialect: 'moss-live',
        mediaMode: 'audio',
        mossModel: 'other',
        mossUser: '',
      }),
    ).toBe('wss://ruiyumaas.com/v1/realtime?model=moss-live-1.0');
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
  it('attach_session → session.update（含 tools）→ session.updated → media.mode/configure → media.configured 才 created + mic', () => {
    const codec = new MossLiveCodec({ personaName: '小安', instructions: '请用一句简短回答' });
    expect(codec.onOpen()).toEqual([{ action: 'attach_session' }]);
    expect(codec.encode(INIT)).toBeNull(); // init 不上 wire，只缓存
    expect(codec.drainFrames()).toEqual([]); // attach 前不发 session.update

    const attached = codec.decode({
      action: 'session_attached',
      data: { session_id: 'sess_1', memory_scope: 'session', delegation: 'none' },
    });
    // created 要等 session.updated + media.configured 成功，不是 session_attached
    expect(attached.lifecycle).toBeUndefined();
    expect(codec.drainFrames()).toEqual([
      {
        action: 'session.update',
        session: {
          persona: { name: '小安', prompt: '壳段\n任务提示词' },
          instructions: '请用一句简短回答',
          tools: [EXPECTED_DELEGATE_TOOL],
        },
      },
    ]);

    const updated = codec.decode({ action: 'session.updated', data: { error: '' } });
    expect(updated.lifecycle).toBeUndefined();
    expect(codec.drainFrames()).toEqual([
      { action: 'media.mode', binary_protocol: 'tagged-v1' },
      { action: 'media.configure', playback: 'server' },
    ]);

    const configured = codec.decode({ action: 'media.configured', data: { error: '', playback: 'server' } });
    expect(configured.lifecycle).toMatchObject({ type: 'session.created', sessionId: 'sess_1' });
    expect(codec.drainFrames()).toEqual([{ action: 'mic_state', enabled: true }]);
    // 重复 session.updated / media.configured 不重复启用/不重复 created
    expect(codec.decode({ action: 'session.updated', data: { error: '' } }).lifecycle).toBeUndefined();
    expect(codec.decode({ action: 'media.configured', data: { error: '' } }).lifecycle).toBeUndefined();
    expect(codec.drainFrames()).toEqual([]);
  });

  it('memory_scope=user 随 attach_session 上 wire；video 模式在 media.configured 后追加 video.state', () => {
    const codec = new MossLiveCodec({ memoryScope: 'user', mediaMode: 'video', videoSource: 'screen' });
    expect(codec.onOpen()).toEqual([{ action: 'attach_session', memory_scope: 'user' }]);
    codec.encode(INIT);
    codec.decode({ action: 'session_attached', data: { session_id: 'sess_2' } });
    codec.drainFrames();
    codec.decode({ action: 'session.updated', data: { error: '' } });
    expect(codec.drainFrames()).toEqual([
      { action: 'media.mode', binary_protocol: 'tagged-v1' },
      { action: 'media.configure', playback: 'server' },
    ]);
    const configured = codec.decode({ action: 'media.configured', data: { error: '' } });
    expect(configured.lifecycle).toMatchObject({ type: 'session.created', sessionId: 'sess_2' });
    expect(codec.drainFrames()).toEqual([
      { action: 'video.state', source: 'screen', enabled: true },
      { action: 'mic_state', enabled: true },
    ]);
  });

  it('没有 session_attached、直接 session.updated：补发 session.update，下一次确认 + media.configured 才 created', () => {
    const codec = new MossLiveCodec({ personaName: '小安' });
    codec.onOpen();
    codec.encode(INIT);
    const early = codec.decode({ action: 'session.updated', data: { error: '', tools: [] } });
    expect(early.lifecycle).toBeUndefined();
    expect(codec.drainFrames()).toEqual([
      {
        action: 'session.update',
        session: { persona: { name: '小安', prompt: '壳段\n任务提示词' }, tools: [EXPECTED_DELEGATE_TOOL] },
      },
    ]);
    const confirmed = codec.decode({ action: 'session.updated', data: { error: '' } });
    expect(confirmed.lifecycle).toBeUndefined();
    expect(codec.drainFrames()).toEqual([
      { action: 'media.mode', binary_protocol: 'tagged-v1' },
      { action: 'media.configure', playback: 'server' },
    ]);
    const configured = codec.decode({ action: 'media.configured', data: { error: '' } });
    expect(configured.lifecycle).toMatchObject({ type: 'session.created', sessionId: '' });
    expect(codec.drainFrames()).toEqual([{ action: 'mic_state', enabled: true }]);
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

  it('media.configured 非空 error → session.closed(media_configure_failed)，不开麦不 created', () => {
    const codec = new MossLiveCodec();
    codec.onOpen();
    codec.encode(INIT);
    codec.decode({ action: 'session_attached', data: { session_id: 'sess_m' } });
    codec.decode({ action: 'session.updated', data: { error: '' } });
    codec.drainFrames();
    const failed = codec.decode({ action: 'media.configured', data: { error: 'unsupported_playback' } });
    expect(failed.lifecycle).toMatchObject({
      type: 'session.closed',
      reason: 'media_configure_failed',
      message: 'unsupported_playback',
    });
    expect(codec.drainFrames()).toEqual([]);
  });

  it('error 帧 → session.closed(backend_error) 带 code/message 或字符串原文', () => {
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
    const asString = new MossLiveCodec().decode({ action: 'error', data: { error: 'invalid_public_request' } });
    expect(asString.lifecycle).toMatchObject({
      type: 'session.closed',
      reason: 'backend_error',
      message: 'invalid_public_request',
    });
  });

  it('session.closing → session.closed（reason 照传）', () => {
    const codec = new MossLiveCodec();
    const closing = codec.decode({ action: 'session.closing', data: { reason: 'connection_duration_limit' } });
    expect(closing.lifecycle).toMatchObject({
      type: 'session.closed',
      reason: 'connection_duration_limit',
    });
    const noReason = new MossLiveCodec().decode({ action: 'session.closing', data: {} });
    expect(noReason.lifecycle).toMatchObject({ type: 'session.closed', reason: 'session_closing' });
  });
});

describe('MossLiveCodec 工具面与回填', () => {
  it('mossToolPlan：过滤不合规名字、web_search 改名、别名撞名跳过、description/parameters 兜底、上限 128', () => {
    const plan = mossToolPlan([
      { type: 'function', function: { name: 'web_search' } },
      { type: 'function', function: { name: 'search_web', description: 'real' } },
      { type: 'function', function: { name: 'bad-name' } },
      { type: 'function', function: { name: 'ok_tool', description: '描述', parameters: { type: 'object', properties: { a: { type: 'string' } } } } },
    ]);
    // web_search 先出现改名成 search_web，但场上已有真实 search_web → 被改名的 web_search 跳过
    expect(plan.tools.map((tool) => tool.name)).toEqual(['search_web', 'ok_tool']);
    expect(plan.aliases.size).toBe(0);
    expect(plan.tools[0]).toEqual({ type: 'function', name: 'search_web', description: 'real', parameters: { type: 'object', properties: {} } });
    expect(plan.tools[1]).toEqual({
      type: 'function',
      name: 'ok_tool',
      description: '描述',
      parameters: { type: 'object', properties: { a: { type: 'string' } } },
    });

    const renamed = mossToolPlan([{ type: 'function', function: { name: 'web_search' } }]);
    expect(renamed.tools).toEqual([
      { type: 'function', name: 'search_web', description: 'web_search', parameters: { type: 'object', properties: {} } },
    ]);
    expect(renamed.aliases.get('search_web')).toBe('web_search');

    const many: ToolDefinition[] = Array.from({ length: MOSS_MAX_TOOLS + 5 }, (_, index) => ({
      type: 'function',
      function: { name: `tool_${index}` },
    }));
    expect(mossToolPlan(many).tools).toHaveLength(MOSS_MAX_TOOLS);
  });

  it('session.update 下发扁平 tools；调用名换回原名，response.done 重报去重，非法参数带 parse_error', () => {
    const codec = new MossLiveCodec();
    codec.encode({
      ...INIT,
      system: {
        segments: [{ kind: 'text', text: '任务' }],
        tools: [
          { type: 'function', function: { name: 'web_search' } },
          { type: 'function', function: { name: 'check_weather', description: '天气', parameters: { type: 'object' } } },
        ],
      },
    });
    codec.decode({ action: 'session_attached', data: { session_id: 's_tools' } });
    expect(codec.drainFrames()[0]).toEqual({
      action: 'session.update',
      session: {
        persona: { prompt: '任务' },
        tools: [
          { type: 'function', name: 'search_web', description: 'web_search', parameters: { type: 'object', properties: {} } },
          { type: 'function', name: 'check_weather', description: '天气', parameters: { type: 'object' } },
        ],
      },
    });

    const called = codec.decode({
      action: 'response.function_call_arguments.done',
      data: { call_id: 'call_1', name: 'search_web', arguments: '{"query":"北京天气"}' },
    });
    expect(called.events).toEqual([
      { type: 'response.tool_call.done', tool_call_id: 'call_1', name: 'web_search', args_raw: '{"query":"北京天气"}' },
    ]);
    // response.done 会再报同一调用：按 call_id 去重
    expect(codec.decode({
      action: 'response.done',
      data: { response: { output: [{ type: 'function_call', call_id: 'call_1', name: 'search_web', arguments: '{"query":"北京天气"}' }] } },
    }).events).toEqual([]);
    // 新调用 + 非法 JSON 参数：仍译出，带 parse_error
    expect(codec.decode({
      action: 'response.done',
      data: { response: { output: [{ type: 'function_call', call_id: 'call_2', name: 'check_weather', arguments: '{bad' }] } },
    }).events).toEqual([
      { type: 'response.tool_call.done', tool_call_id: 'call_2', name: 'check_weather', args_raw: '{bad', metrics: { parse_error: true } },
    ]);
    // response.done 没有函数调用 = 普通完成事件，不产生工具事件
    expect(codec.decode({ action: 'response.done', data: { response: { output: [{ type: 'message' }] } } }).events).toEqual([]);
  });

  it('回填：conversation.item.create + response.create（call_ids 嵌在 response，不带 event_id）；delta/done 拼整段', () => {
    const codec = new MossLiveCodec();
    const wire = codec.encode({ type: 'input.tool_result', tool_call_id: 'call_1', result: '晴，22度' });
    expect(wire).toEqual({
      action: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: 'call_1', output: '晴，22度' },
    });
    expect(Object.keys(wire as Record<string, unknown>)).not.toContain('event_id');
    expect(codec.drainFrames()).toEqual([
      { action: 'response.create', response: { call_ids: ['call_1'] } },
    ]);

    expect(codec.encode({ type: 'input.tool_result.delta', tool_call_id: 'call_2', delta: '第一段' })).toBeNull();
    expect(codec.encode({ type: 'input.tool_result.delta', tool_call_id: 'call_2', delta: '第二段' })).toBeNull();
    expect(codec.drainFrames()).toEqual([]);
    expect(codec.encode({ type: 'input.tool_result.done', tool_call_id: 'call_2' })).toEqual({
      action: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: 'call_2', output: '第一段第二段' },
    });
    expect(codec.drainFrames()).toEqual([
      { action: 'response.create', response: { call_ids: ['call_2'] } },
    ]);
    // 空 call_id 不回填
    expect(codec.encode({ type: 'input.tool_result', tool_call_id: '', result: 'x' })).toBeNull();
    expect(codec.drainFrames()).toEqual([]);
  });

  it('tool_definition / standalone 不下发', () => {
    const codec = new MossLiveCodec();
    expect(codec.encode({ type: 'input.standalone', text: '你好' })).toBeNull();
    expect(codec.encode({ type: 'input.tool_definition', action: 'upsert', tool: DELEGATE_TOOL })).toBeNull();
  });
});

describe('MossLiveCodec 上行二进制（tagged-v1）与实时音频块', () => {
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

  it('encodeAudioChunk：16k PCM16 块切成 tagged-v1 20ms 帧，跨块残余补齐、不足 20ms 返回 null', () => {
    const codec = new MossLiveCodec();
    // 1280B = 2 帧整
    const twoFrames = codec.encodeAudioChunk(pcm16Chunk(1280, 1000));
    expect(twoFrames).toHaveLength(2);
    for (const frame of twoFrames!) {
      expect(frame).toHaveLength(1 + MOSS_AUDIO_FRAME_BYTES);
      expect(frame[0]).toBe(0x00);
    }
    const view = new DataView(twoFrames![0]!.buffer, twoFrames![0]!.byteOffset, twoFrames![0]!.byteLength);
    expect(view.getInt16(1, true)).toBe(1000);
    // 320B 残块：凑不出 20ms，不发半帧
    expect(codec.encodeAudioChunk(pcm16Chunk(320, 2000))).toBeNull();
    // 再补 1000B（1300B = 2 帧 + 20B 残）：前 320B 与后段拼成完整帧
    const more = codec.encodeAudioChunk(pcm16Chunk(1000, 2000));
    expect(more).toHaveLength(2);
    const view2 = new DataView(more![0]!.buffer, more![0]!.byteOffset, more![0]!.byteLength);
    expect(view2.getInt16(1, true)).toBe(2000);
    // 空块不发
    expect(codec.encodeAudioChunk(new Uint8Array(0))).toBeNull();
  });

  it('encodeBinary 只为视频帧打 0x01/0x02 前缀；音频由 encodeAudioChunk 直发，不重复上 wire', () => {
    expect(new MossLiveCodec().encodeBinary(UNIT)).toBeNull();
    const camera = new MossLiveCodec({ videoSource: 'camera' });
    const cameraFrames = camera.encodeBinary({
      ...UNIT,
      input: { ...UNIT.input, video_frames: [Buffer.from('ABC').toString('base64')] },
    })!;
    expect(cameraFrames).toHaveLength(1);
    expect(cameraFrames[0]![0]).toBe(0x01);
    expect(Buffer.from(cameraFrames[0]!.subarray(1)).toString()).toBe('ABC');

    const screen = new MossLiveCodec({ videoSource: 'screen' });
    const screenFrames = screen.encodeBinary({
      ...UNIT,
      input: { ...UNIT.input, video_frames: [Buffer.from('DEF').toString('base64')] },
    })!;
    expect(screenFrames).toHaveLength(1);
    expect(screenFrames[0]![0]).toBe(0x02);
    expect(Buffer.from(screenFrames[0]!.subarray(1)).toString()).toBe('DEF');
  });

  it('工具/文本事件没有二进制帧', () => {
    const codec = new MossLiveCodec();
    expect(codec.encodeBinary({ type: 'input.standalone', text: '你好' })).toBeNull();
    expect(codec.encodeBinary({ type: 'input.tool_result', tool_call_id: 't1', result: 'ok' })).toBeNull();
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

describe('MossLiveCodec 回合收尾（ended/interrupted/stop/手动打断）', () => {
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

  it('手动 input.interrupt：不发 wire 帧，本地丢弃残留音频/转写直到 ended，再发 spoken.end(listen) 且不确认播放完成', () => {
    const codec = new MossLiveCodec();
    startTurn(codec);
    expect(codec.encode({ type: 'input.interrupt' })).toBeNull();
    expect(codec.drainFrames()).toEqual([]);
    // 残留转写、音频 context 与二进制帧都被抑制，也不回 chunk 回执
    expect(codec.decode({ action: 'output.transcript.updated', data: { text: '答案还有更多', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([]);
    expect(codec.decode({ action: 'response.audio.context', data: { chunk_id: 'c2', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([]);
    expect(codec.decodeBinary(audioFrame(Array.from({ length: 480 }, () => 0))).events).toEqual([]);
    expect(codec.drainFrames()).toEqual([]);
    // 服务端最终发 ended(completed)：因本地已打断，按 listen 收尾且不发 playback.completed
    expect(codec.decode({ action: 'response.ended', data: { status: 'completed', run_id: 'r1', turn_id: 't1' } }).events)
      .toEqual([{ type: 'response.spoken.end', reason: 'listen' }]);
    expect(codec.drainFrames()).toEqual([]);
  });

  it('手动打断后用户立刻问新问题（新 run）：旧回合按 listen 收口，新 run 正常出声', () => {
    const codec = new MossLiveCodec();
    startTurn(codec);
    codec.encode({ type: 'input.interrupt' });
    codec.decode({ action: 'output.transcript.updated', data: { text: '新回答', run_id: 'r2', turn_id: 't2' } });
    expect(codec.drainFrames()).toEqual([]);
    expect(codec.decode({
      action: 'output.transcript.updated',
      data: { text: '新回答', run_id: 'r2', turn_id: 't2' },
    }).events).toEqual([]);
    // 新 run 的转写已在上一步被旧回合收口事件 + 新 turn 创建消费；重新来一条新 run 前缀验证正常
    const fresh = new MossLiveCodec();
    startTurn(fresh);
    fresh.encode({ type: 'input.interrupt' });
    const next = fresh.decode({ action: 'output.transcript.updated', data: { text: '现在四点', run_id: 'r2', turn_id: 't2' } });
    expect(next.events).toEqual([
      { type: 'response.spoken.end', reason: 'listen' },
      { type: 'response.spoken.delta', text: '现在四点' },
    ]);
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

  it('attach_session 首帧；media.configured 前不推流；实时音频块直发；工具回填顺序正确', async () => {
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
    const lifecycles: Array<{ type: string }> = [];
    client.onLifecycle((event) => lifecycles.push(event));

    // interaction-bridge 时序：init 先入 outbox，再 connect；音频块在 created 前到达先进音频缓冲
    client.send(INIT);
    client.send(UNIT);
    client.sendAudioChunk(pcm16Chunk(1280, 1000));
    await client.connect();
    await waitConnection(harness);
    await waitFor(() => harness.frames.length >= 1);
    expect(harness.frames[0]?.json).toEqual({ action: 'attach_session' });
    // init 不上 wire；音频被 created 门控缓存，没有二进制帧
    await settle();
    expect(harness.frames.filter((frame) => frame.binary !== undefined)).toHaveLength(0);

    // attach 回帧：发 session.update（含 tools），但仍不能推流（等 session.updated + media.configured）
    harness.socket().send(JSON.stringify({ action: 'session_attached', data: { session_id: 'sess_ws' } }));
    await waitFor(() => harness.frames.length >= 2);
    expect(harness.frames[1]?.json).toEqual({
      action: 'session.update',
      session: { persona: { prompt: '壳段\n任务提示词' }, tools: [EXPECTED_DELEGATE_TOOL] },
    });
    await settle();
    expect(harness.frames.filter((frame) => frame.binary !== undefined)).toHaveLength(0);

    // session.updated 成功：只发 media.mode + media.configure，仍不开麦 / 不放行音频 / 不 created
    harness.socket().send(JSON.stringify({ action: 'session.updated', data: { error: '' } }));
    await waitFor(() => harness.frames.some((frame) => frame.json?.action === 'media.configure'));
    await settle();
    expect(lifecycles.some((event) => event.type === 'session.created')).toBe(false);
    expect(harness.frames.filter((frame) => frame.binary !== undefined)).toHaveLength(0);

    // media.configured 成功：开麦 → created → 缓冲的两帧 tagged-v1 音频放行
    harness.socket().send(JSON.stringify({ action: 'media.configured', data: { error: '', playback: 'server' } }));
    await waitFor(() => harness.frames.filter((frame) => frame.binary !== undefined).length >= 2);
    expect(lifecycles.some((event) => event.type === 'session.created')).toBe(true);
    const jsonTypes = harness.frames
      .filter((frame) => frame.json !== undefined)
      .map((frame) => String(frame.json?.action));
    expect(jsonTypes).toEqual(['attach_session', 'session.update', 'media.mode', 'media.configure', 'mic_state']);
    const audioFrames = harness.frames.filter((frame) => frame.binary !== undefined);
    expect(audioFrames).toHaveLength(2);
    for (const frame of audioFrames) {
      expect(frame.binary).toHaveLength(1 + MOSS_AUDIO_FRAME_BYTES);
      expect(frame.binary![0]).toBe(0x00);
    }

    // 工具回填：conversation.item.create 紧跟 response.create（不带 event_id，call_ids 在 response 里）
    client.send({ type: 'input.tool_result', tool_call_id: 'call_ws', result: '晴，22度' });
    await waitFor(() => jsonTypesReady(harness, ['conversation.item.create', 'response.create']));
    const backfill = harness.frames
      .filter((frame) => frame.json?.action === 'conversation.item.create' || frame.json?.action === 'response.create')
      .map((frame) => frame.json);
    expect(backfill).toEqual([
      { action: 'conversation.item.create', item: { type: 'function_call_output', call_id: 'call_ws', output: '晴，22度' } },
      { action: 'response.create', response: { call_ids: ['call_ws'] } },
    ]);
    expect(JSON.stringify(backfill)).not.toContain('event_id');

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
    client.sendAudioChunk(pcm16Chunk(1280, 1000));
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

function jsonTypesReady(harness: Harness, actions: string[]): boolean {
  const seen = new Set(harness.frames.map((frame) => String(frame.json?.action ?? '')));
  return actions.every((action) => seen.has(action));
}
