/**
 * 第三方前台模型 provider（gemini-live / qwen-omni-realtime）单测：
 * 配置切换（工厂 / 能力 / URL / 鉴权头）、会话初始化帧、音频上下行、工具调用与回填、打断 / 插话 / 回合收尾、错误语义。
 * 不连真实端点（codec 纯函数 + 内存帧）；真实冒烟见 docs/frontend-providers.md。
 */
import { describe, expect, it } from 'vitest';
import type { O5ServerEvent, SessionInitEvent, ToolDefinition } from '@cpmo/protocol';
import { PIPE_IGNORE_ACK } from '../src/plugins/brain/reply-routing';
import {
  PROVIDER_TOKEN_ENV,
  buildAuthHeaders,
  buildBackendUrl,
  o5ConfigSpec,
  resolveBackendToken,
} from '../src/plugins/o5-adapter';
import {
  DIALECT_CAPABILITIES,
  DIALECTS_HOLD_INPUT_UNTIL_CREATED,
  DIALECTS_WITH_QUEUE_GATE,
  DIALECTS_WITH_STANDALONE,
  DIALECTS_WITHOUT_ACK,
  THIRD_PARTY_REALTIME_DIALECTS,
  WIRE_DIALECTS,
  createWireCodec,
  dialectCapabilities,
} from '../src/plugins/o5-adapter/wire-dialect';
import {
  QwenOmniRealtimeCodec,
  REALTIME_IGNORE_MARKER,
  realtimeNoticeText,
  realtimeProgressText,
} from '../src/plugins/o5-adapter/wire-dialect-qwen-omni-realtime';
import {
  GEMINI_LIVE_DEFAULT_MODEL,
  GEMINI_LIVE_INPUT_MIME,
  GeminiLiveCodec,
  normalizeGeminiModel,
} from '../src/plugins/o5-adapter/wire-dialect-gemini-live';
import { SAVED_VOICE_ENDPOINT_DIALECTS } from '@cpmo/protocol';

const DELEGATE: ToolDefinition = {
  type: 'function',
  function: {
    name: 'delegate_task',
    description: '交给后台',
    strict: null,
    parameters: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
  },
};
const CALC: ToolDefinition = { type: 'function', function: { name: 'calculate', description: '算式' } };

const init = (tools: ToolDefinition[] = [DELEGATE, CALC]): SessionInitEvent => ({
  type: 'session.init',
  protocol_version: '3',
  mode: 'full_duplex',
  fc_duplex: true,
  generate_audio: true,
  system: {
    segments: [
      { kind: 'text', text: '你是助手。\n' },
      { kind: 'audio', audio: { source: 'path', file_path: '/ref.wav' } },
      { kind: 'text', text: '任务：帮用户订票。' },
    ],
    tools,
  },
  tts_prompt_audio: { source: 'path', file_path: '/ref.wav' },
});

/** PCM16 方波（ms 毫秒，rate 采样率）。 */
function pcm(ms: number, rate: number, amplitude = 1000): Buffer {
  const samples = (rate * ms) / 1000;
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2);
  return buf;
}
const events = (result: { events: O5ServerEvent[] }): O5ServerEvent[] => result.events;
const types = (result: { events: O5ServerEvent[] }): string[] => result.events.map((event) => event.type);

describe('provider 层：配置切换与能力', () => {
  it('三个第三方 provider 都在协议词表、配置 enum 与已保存端点词表里；缺省仍是 MiniCPM-o 5.5 自家协议（semantic-v5）', () => {
    for (const dialect of THIRD_PARTY_REALTIME_DIALECTS) {
      expect(WIRE_DIALECTS).toContain(dialect);
      expect(SAVED_VOICE_ENDPOINT_DIALECTS).toContain(dialect);
      expect(o5ConfigSpec.schema.shape.dialect.safeParse(dialect).success).toBe(true);
    }
    expect([...SAVED_VOICE_ENDPOINT_DIALECTS]).toEqual([...WIRE_DIALECTS]);
    // 缺省协议不是第三方 provider：切第三方要用户显式选（providerModel / providerVoice 留空 = 各家默认）
    expect(o5ConfigSpec.defaults.dialect).toBe('semantic-v5');
    expect(THIRD_PARTY_REALTIME_DIALECTS).not.toContain(o5ConfigSpec.defaults.dialect);
    expect(o5ConfigSpec.defaults.providerModel).toBe('');
    expect(o5ConfigSpec.defaults.providerVoice).toBe('');
    expect(o5ConfigSpec.defaults.geminiNonBlockingTools).toBe(true);
  });

  it('参数校验：VAD 时长范围、模型名长度', () => {
    const shape = o5ConfigSpec.schema.shape;
    expect(shape.providerVadSilenceMs.safeParse(-1).success).toBe(false);
    expect(shape.providerVadSilenceMs.safeParse(20_000).success).toBe(false);
    expect(shape.providerVadSilenceMs.safeParse(800).success).toBe(true);
    expect(shape.providerModel.safeParse('x'.repeat(201)).success).toBe(false);
  });

  it('能力：前台模型自己调工具；没有 unit 级 force_listen / ACK / 网关排队 / MiniCPM-o 5.5 配方；会话建立前不推流', () => {
    for (const dialect of THIRD_PARTY_REALTIME_DIALECTS) {
      expect(dialectCapabilities(dialect)).toEqual({
        foregroundTools: true,
        forceListen: false,
        narratesBackfill: false,
        // MOSS-Live 保留既有 tagged-v1 视频输入（camera/screen JPEG）；gemini/qwen 目前只接音频
        video: dialect === 'moss-live',
        rotation: false,
        o5Native: false,
      });
      expect(DIALECTS_WITHOUT_ACK).toContain(dialect);
      expect(DIALECTS_HOLD_INPUT_UNTIL_CREATED).toContain(dialect);
      expect(DIALECTS_WITH_QUEUE_GATE).not.toContain(dialect);
    }
    // MOSS-Live 没有独立文本通道，不进 DIALECTS_WITH_STANDALONE
    expect(DIALECTS_WITH_STANDALONE).not.toContain('moss-live');
    // O5 方言能力不变（回归）
    expect(DIALECT_CAPABILITIES['semantic-v5'].forceListen).toBe(true);
    expect(DIALECT_CAPABILITIES['semantic-v5'].o5Native).toBe(true);
  });

  it('工厂按方言出 codec', () => {
    expect(createWireCodec('gemini-live').dialect).toBe('gemini-live');
    expect(createWireCodec('qwen-omni-realtime').dialect).toBe('qwen-omni-realtime');
    expect(createWireCodec('moss-live').dialect).toBe('moss-live');
    expect(createWireCodec('semantic-v5').dialect).toBe('semantic-v5');
  });

  it('连接 URL：qwen 补 ?model=（地址已写则不覆盖）；gemini 原样；MiniCPM-o 5.5 不受影响', () => {
    const base = { mediaMode: 'audio' as const, mossModel: '', mossUser: '' };
    expect(buildBackendUrl({ ...base, url: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime', dialect: 'qwen-omni-realtime' }))
      .toBe('wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime');
    expect(buildBackendUrl({ ...base, url: 'wss://gw/v1/qwen/omni-realtime?model=qwen3.5-omni-flash-realtime', dialect: 'qwen-omni-realtime', providerModel: 'other' }))
      .toBe('wss://gw/v1/qwen/omni-realtime?model=qwen3.5-omni-flash-realtime');
    expect(buildBackendUrl({ ...base, url: 'wss://gw/v1/realtime', dialect: 'qwen-omni-realtime', providerModel: 'qwen-other' }))
      .toBe('wss://gw/v1/realtime?model=qwen-other');
    const gemini = 'wss://generativelanguage.googleapis.com/ws/x.BidiGenerateContent';
    expect(buildBackendUrl({ ...base, url: gemini, dialect: 'gemini-live', mediaMode: 'video' })).toBe(gemini);
    // moss-live 默认拼上 model=moss-live-1.0（已写 model= 则不覆盖）
    expect(buildBackendUrl({ ...base, url: 'wss://ruiyumaas.com/v1/realtime', dialect: 'moss-live' }))
      .toBe('wss://ruiyumaas.com/v1/realtime?model=moss-live-1.0');
    expect(buildBackendUrl({ ...base, url: 'wss://ruiyumaas.com/v1/realtime?model=moss-live-1.0', dialect: 'moss-live', mossModel: 'other' }))
      .toBe('wss://ruiyumaas.com/v1/realtime?model=moss-live-1.0');
    expect(buildBackendUrl({ ...base, url: 'ws://o5/ws', dialect: 'semantic-v5' })).toBe('ws://o5/ws?mode=audio');
  });

  it('鉴权：MiniCPM-o 5.5 口径不变（Bearer，O5_BACKEND_TOKEN 兜底）；gemini 用 x-goog-api-key；第三方再回退各家环境变量', () => {
    expect(buildAuthHeaders({}, 'k')).toEqual({ Authorization: 'Bearer k' });
    expect(buildAuthHeaders({ O5_BACKEND_TOKEN: 'env' }, '')).toEqual({ Authorization: 'Bearer env' });
    // 不传方言时绝不读第三方环境变量（O5 路径行为不变）
    expect(buildAuthHeaders({ DASHSCOPE_API_KEY: 'd' }, '')).toEqual({});
    expect(buildAuthHeaders({}, 'g', 'gemini-live')).toEqual({ 'x-goog-api-key': 'g' });
    expect(buildAuthHeaders({ GEMINI_API_KEY: 'ge' }, '', 'gemini-live')).toEqual({ 'x-goog-api-key': 'ge' });
    expect(buildAuthHeaders({ DASHSCOPE_API_KEY: 'd' }, '', 'qwen-omni-realtime')).toEqual({ Authorization: 'Bearer d' });
    // 配置中心 > O5_BACKEND_TOKEN > 各家环境变量
    expect(resolveBackendToken({ O5_BACKEND_TOKEN: 'o5', DASHSCOPE_API_KEY: 'd' }, '', 'qwen-omni-realtime')).toBe('o5');
    expect(resolveBackendToken({ DASHSCOPE_API_KEY: 'd' }, 'cfg', 'qwen-omni-realtime')).toBe('cfg');
    expect(resolveBackendToken({}, '', 'qwen-omni-realtime')).toBe('');
    // MOSS-Live：Bearer 鉴权，回退 MOSS_API_KEY
    expect(buildAuthHeaders({ MOSS_API_KEY: 'm' }, '', 'moss-live')).toEqual({ Authorization: 'Bearer m' });
    expect(resolveBackendToken({ O5_BACKEND_TOKEN: 'o5', MOSS_API_KEY: 'm' }, '', 'moss-live')).toBe('o5');
    expect(resolveBackendToken({ MOSS_API_KEY: 'm' }, 'cfg', 'moss-live')).toBe('cfg');
    expect(resolveBackendToken({}, '', 'moss-live')).toBe('');
    expect(Object.keys(PROVIDER_TOKEN_ENV).sort()).toEqual([...THIRD_PARTY_REALTIME_DIALECTS].sort());
    expect(PROVIDER_TOKEN_ENV['moss-live']).toEqual(['MOSS_API_KEY']);
  });

  it('「忽略」回填字面量与 brain 的 PIPE_IGNORE_ACK 一致', () => {
    expect(REALTIME_IGNORE_MARKER).toBe(PIPE_IGNORE_ACK);
  });
});

describe('qwen-omni-realtime codec', () => {
  const codec = (): QwenOmniRealtimeCodec => new QwenOmniRealtimeCodec();

  it('session.update 用 beta 形状 + 嵌套 Chat 工具；不发 tool_choice；默认音色 Tina', () => {
    const frame = codec().encode(init()) as Record<string, any>;
    expect(frame.session.modalities).toEqual(['text', 'audio']);
    expect(frame.session.voice).toBe('Tina');
    expect(frame.session.turn_detection).toEqual({ type: 'server_vad' });
    expect(frame.session.tools[0]).toEqual({
      type: 'function',
      function: { name: 'delegate_task', description: '交给后台', parameters: DELEGATE.function.parameters },
    });
    expect(frame.session.tool_choice).toBeUndefined();
    expect(frame.session.type).toBeUndefined();
    expect(new QwenOmniRealtimeCodec({ inputTranscription: true }).encode(init()) as Record<string, any>)
      .toMatchObject({ session: { input_audio_transcription: { model: 'gummy-realtime-v1' } } });
  });

  it('上行 16k PCM16 原样；beta 下行事件名（response.audio.delta / audio_transcript.delta）也收', () => {
    const c = codec();
    const chunk = pcm(100, 16_000);
    const frame = c.encodeAudioChunk(new Uint8Array(chunk)) as Record<string, string>;
    expect(Buffer.from(frame.audio!, 'base64').equals(chunk)).toBe(true);
    c.decode({ type: 'response.created' });
    expect(types(c.decode({ type: 'response.audio.delta', delta: pcm(40, 24_000).toString('base64') }))).toEqual(['response.spoken.delta']);
    expect(events(c.decode({ type: 'response.audio_transcript.delta', delta: '嗯' }))).toEqual([{ type: 'response.spoken.delta', text: '嗯' }]);
  });

  it('beta 形状的 arguments.done 不带 name：从 output_item.added 补', () => {
    const c = codec();
    c.decode({ type: 'response.output_item.added', item: { type: 'function_call', call_id: 'c9', name: 'calculate' } });
    expect(events(c.decode({ type: 'response.function_call_arguments.done', call_id: 'c9', arguments: '{"expression":"1+1"}' }))).toEqual([
      { type: 'response.tool_call.done', tool_call_id: 'c9', name: 'calculate', args_raw: '{"expression":"1+1"}' },
    ]);
    // 名字始终不知道：等 output_item.done 带全
    const d = codec();
    expect(events(d.decode({ type: 'response.function_call_arguments.done', call_id: 'c8', arguments: '{}' }))).toEqual([]);
    expect(events(d.decode({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'c8', name: 'delegate_task', arguments: '{"message":"x"}' } })))
      .toEqual([{ type: 'response.tool_call.done', tool_call_id: 'c8', name: 'delegate_task', args_raw: '{"message":"x"}' }]);
  });

  it('standalone 进度走 system 消息且不触发 response.create；键入 / 通知走 user 消息并触发', () => {
    const c = codec();
    expect(c.encode({ type: 'input.standalone', text: '第 1 步', origin: 'progress' })).toMatchObject({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: realtimeProgressText('第 1 步') }] },
    });
    expect(c.drainFrames()).toEqual([]);
    expect(c.encode({ type: 'input.standalone', text: '你好' })).toMatchObject({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '你好' }] },
    });
    expect(c.drainFrames()).toEqual([expect.objectContaining({ type: 'response.create' })]);
  });

  it('新用户语音回合后旧 call_id 回填改走 system 消息（不再发会被拒的 function_call_output）', () => {
    const call = (c: QwenOmniRealtimeCodec, id: string): void => {
      c.decode({ type: 'response.output_item.done', item: { type: 'function_call', call_id: id, name: 'delegate_task', arguments: '{"message":"查"}' } });
      c.decode({ type: 'response.done', response: { status: 'completed' } });
    };
    // 用户还在说话：回填是 system 上下文消息，不抢发 response.create（等服务端 VAD 停顿自动回应）
    const mid = codec();
    call(mid, 'c1');
    call(mid, 'c1'); // duplicate output_item.done 不会覆盖轮次记录
    mid.decode({ type: 'input_audio_buffer.speech_started' });
    expect(mid.encode({ type: 'input.tool_result', tool_call_id: 'c1', result: '北京明天晴' })).toMatchObject({
      type: 'conversation.item.create',
      item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: expect.stringContaining('北京明天晴') }] },
    });
    expect(mid.drainFrames()).toEqual([]);
    // 【忽略】：旧调用直接丢弃，不发帧
    expect(mid.encode({ type: 'input.tool_result', tool_call_id: 'c1', result: REALTIME_IGNORE_MARKER })).toBeNull();
    // 用户已说完（无进行中 response）：system 消息 + response.create
    const after = codec();
    call(after, 'c2');
    after.decode({ type: 'input_audio_buffer.speech_started' });
    after.decode({ type: 'input_audio_buffer.speech_stopped' });
    expect(after.encode({ type: 'input.tool_result', tool_call_id: 'c2', result: '结果' })).toMatchObject({
      item: { type: 'message', role: 'system' },
    });
    expect(after.drainFrames()).toEqual([expect.objectContaining({ type: 'response.create' })]);
    // 同一音频回合内仍走 function_call_output
    const same = codec();
    call(same, 'c3');
    expect(same.encode({ type: 'input.tool_result', tool_call_id: 'c3', result: 'ok' })).toMatchObject({
      item: { type: 'function_call_output', call_id: 'c3', output: 'ok' },
    });
    expect(same.drainFrames()).toEqual([expect.objectContaining({ type: 'response.create' })]);
  });

  it('打断：发 response.cancel、本地丢弃剩余音频，response.done(cancelled) 发 listen 解除残留抑制', () => {
    const c = codec();
    c.decode({ type: 'response.created' });
    expect(events(c.decode({ type: 'response.audio_transcript.delta', delta: '我' }))).toEqual([{ type: 'response.spoken.delta', text: '我' }]);
    expect(c.encode({ type: 'input.interrupt' })).toMatchObject({ type: 'response.cancel' });
    expect(events(c.decode({ type: 'response.audio_transcript.delta', delta: '还在说' }))).toEqual([]);
    expect(events(c.decode({ type: 'response.done', response: { status: 'cancelled' } }))).toEqual([
      { type: 'response.spoken.end', reason: 'listen' },
    ]);
    c.decode({ type: 'response.created' });
    expect(events(c.decode({ type: 'response.audio_transcript.delta', delta: '新回合' }))).toEqual([{ type: 'response.spoken.delta', text: '新回合' }]);
  });
});

describe('gemini-live codec', () => {
  const codec = (options: ConstructorParameters<typeof GeminiLiveCodec>[0] = {}): GeminiLiveCodec => new GeminiLiveCodec(options);

  it('模型名补 models/ 前缀，默认 models/gemini-4-live', () => {
    expect(normalizeGeminiModel('')).toBe(GEMINI_LIVE_DEFAULT_MODEL);
    expect(normalizeGeminiModel('gemini-4-live')).toBe('models/gemini-4-live');
    expect(normalizeGeminiModel('models/gemini-3.8-live')).toBe('models/gemini-3.8-live');
  });

  it('session.init → setup：模型 / 音色 / systemInstruction / functionDeclarations（NON_BLOCKING）/ 口播字幕', () => {
    const frame = codec().encode(init()) as Record<string, any>;
    expect(frame.setup.model).toBe('models/gemini-4-live');
    expect(frame.setup.generationConfig).toEqual({
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Zephyr' } } },
    });
    expect(frame.setup.systemInstruction).toEqual({ parts: [{ text: '你是助手。\n\n任务：帮用户订票。' }] });
    expect(frame.setup.tools[0].functionDeclarations[0]).toEqual({
      name: 'delegate_task',
      description: '交给后台',
      parametersJsonSchema: DELEGATE.function.parameters,
      behavior: 'NON_BLOCKING',
    });
    expect(frame.setup.outputAudioTranscription).toEqual({});
    expect(frame.setup.inputAudioTranscription).toBeUndefined();
    expect(frame.setup.realtimeInputConfig).toBeUndefined();
  });

  it('可选参数：阻塞式工具、输入转写、VAD、模型 / 音色', () => {
    const frame = codec({ nonBlockingTools: false, inputTranscription: true, vadSilenceMs: 700, model: 'gemini-3.8-live', voice: 'Puck' })
      .encode(init()) as Record<string, any>;
    expect(frame.setup.tools[0].functionDeclarations[0].behavior).toBeUndefined();
    expect(frame.setup.inputAudioTranscription).toEqual({});
    expect(frame.setup.realtimeInputConfig).toEqual({ automaticActivityDetection: { silenceDurationMs: 700 } });
    expect(frame.setup.model).toBe('models/gemini-3.8-live');
    expect(frame.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe('Puck');
  });

  it('setupComplete（二进制 JSON 帧）→ created；上行音频 16k 原样', () => {
    const c = codec();
    const result = c.decodeBinary(new Uint8Array(Buffer.from(JSON.stringify({ setupComplete: {} }))));
    expect(result.lifecycle).toMatchObject({ type: 'session.created' });
    const chunk = pcm(100, 16_000);
    expect(c.encodeAudioChunk(new Uint8Array(chunk))).toEqual({
      realtimeInput: { audio: { data: chunk.toString('base64'), mimeType: GEMINI_LIVE_INPUT_MIME } },
    });
    expect(c.decodeBinary(new Uint8Array(Buffer.from('not json')))).toEqual({ events: [] });
  });

  it('serverContent：音频 / 字幕 → spoken.delta；turnComplete → turn_eos；interrupted → listen', () => {
    const c = codec();
    const audio = events(c.decode({
      serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm(100, 24_000).toString('base64') } }] } },
    }));
    expect(audio).toHaveLength(1);
    expect(Buffer.from((audio[0] as { audio: string }).audio, 'base64').length).toBe(2400 * 4);
    expect(events(c.decode({ serverContent: { outputTranscription: { text: '您好' } } }))).toEqual([
      { type: 'response.spoken.delta', text: '您好' },
    ]);
    expect(events(c.decode({ serverContent: { turnComplete: true } }))).toEqual([{ type: 'response.spoken.end', reason: 'turn_eos' }]);
    // 没开口的回合收尾不发
    expect(events(c.decode({ serverContent: { turnComplete: true } }))).toEqual([]);
    c.decode({ serverContent: { outputTranscription: { text: '我' } } });
    expect(events(c.decode({ serverContent: { interrupted: true } }))).toEqual([{ type: 'response.spoken.end', reason: 'listen' }]);
  });

  it('16k 下行插值到 24k', () => {
    const audio = events(codec().decode({
      serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=16000', data: pcm(100, 16_000).toString('base64') } }] } },
    }));
    const samples = Buffer.from((audio[0] as { audio: string }).audio, 'base64').length / 4;
    expect(Math.abs(samples - 2400)).toBeLessThanOrEqual(2);
  });

  it('toolCall → tool_call.done（多个）；回填 toolResponse 带 name 与 scheduling；取消 → aborted', () => {
    const c = codec();
    expect(events(c.decode({
      toolCall: { functionCalls: [
        { id: 'fc_1', name: 'delegate_task', args: { message: '订票' } },
        { id: 'fc_2', name: 'calculate', args: { expression: '1+1' } },
      ] },
    }))).toEqual([
      { type: 'response.tool_call.done', tool_call_id: 'fc_1', name: 'delegate_task', args_raw: '{"message":"订票"}' },
      { type: 'response.tool_call.done', tool_call_id: 'fc_2', name: 'calculate', args_raw: '{"expression":"1+1"}' },
    ]);
    expect(c.encode({ type: 'input.tool_result', tool_call_id: 'fc_2', result: '2' })).toEqual({
      toolResponse: { functionResponses: [{ id: 'fc_2', name: 'calculate', response: { result: '2' }, scheduling: 'WHEN_IDLE' }] },
    });
    expect(c.encode({ type: 'input.tool_result', tool_call_id: 'fc_1', result: PIPE_IGNORE_ACK })).toMatchObject({
      toolResponse: { functionResponses: [{ id: 'fc_1', name: 'delegate_task', scheduling: 'SILENT' }] },
    });
    expect(events(c.decode({ toolCallCancellation: { ids: ['fc_1'] } }))).toEqual([
      { type: 'response.tool_call.aborted', tool_call_id: 'fc_1', stage: 'executing', reason: 'cancelled', source: 'abort', name: 'delegate_task' },
    ]);
    // 阻塞式不带 scheduling
    const blocking = codec({ nonBlockingTools: false });
    blocking.decode({ toolCall: { functionCalls: [{ id: 'x', name: 'calculate', args: {} }] } });
    expect(blocking.encode({ type: 'input.tool_result', tool_call_id: 'x', result: '1' })).toEqual({
      toolResponse: { functionResponses: [{ id: 'x', name: 'calculate', response: { result: '1' } }] },
    });
  });

  it('打断：不发帧，本地丢弃本回合剩余音频，turnComplete / interrupted 收束后解除', () => {
    const c = codec();
    c.decode({ serverContent: { outputTranscription: { text: '我' } } });
    expect(c.encode({ type: 'input.interrupt' })).toBeNull();
    expect(events(c.decode({ serverContent: { outputTranscription: { text: '还在说' } } }))).toEqual([]);
    // 被本地打断的回合收束时必须发 spoken.end，上层才能清掉残留抑制
    expect(events(c.decode({ serverContent: { turnComplete: true } }))).toEqual([{ type: 'response.spoken.end', reason: 'turn_eos' }]);
    expect(events(c.decode({ serverContent: { outputTranscription: { text: '新回合' } } }))).toHaveLength(1);
    // 服务端以 interrupted 收束同样发 listen
    expect(c.encode({ type: 'input.interrupt' })).toBeNull();
    expect(events(c.decode({ serverContent: { interrupted: true } }))).toEqual([{ type: 'response.spoken.end', reason: 'listen' }]);
    // 没开口时打断不产生多余事件
    expect(c.encode({ type: 'input.interrupt' })).toBeNull();
    expect(events(c.decode({ serverContent: { interrupted: true } }))).toEqual([]);
  });

  it('standalone：键入 / 通知走 realtimeInput.text，进度走 clientContent(turnComplete=false)', () => {
    const c = codec();
    expect(c.encode({ type: 'input.standalone', text: '你好' })).toEqual({ realtimeInput: { text: '你好' } });
    expect(c.encode({ type: 'input.standalone', text: '好了', origin: 'notice' })).toEqual({ realtimeInput: { text: realtimeNoticeText('好了') } });
    expect(c.encode({ type: 'input.standalone', text: '第 1 步', origin: 'progress' })).toMatchObject({ clientContent: { turnComplete: false } });
  });

  it('错误帧 → closed；goAway / usageMetadata 只落台账', () => {
    const c = codec();
    expect(c.decode({ error: { code: 'PERMISSION_DENIED', message: 'API key not valid' } }).lifecycle).toMatchObject({
      type: 'session.closed',
      reason: 'PERMISSION_DENIED',
      message: 'API key not valid',
    });
    expect(c.decode({ goAway: { timeLeft: '10s' } })).toMatchObject({ events: [], diagnostics: [{ goAway: { timeLeft: '10s' } }] });
    expect(c.decode({ usageMetadata: { totalTokenCount: 3 } }).diagnostics).toHaveLength(1);
  });
});
