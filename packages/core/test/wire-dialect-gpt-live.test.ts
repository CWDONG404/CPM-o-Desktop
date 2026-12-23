/**
 * gpt-live 方言编解码单测（GptLiveCodec ↔ 内部 semantic 事件模型）。
 *
 * 帧形状依据 GPT-Live 规格 §1（2026-10-12 经真实兼容网关付费实连的日志原样摘录）。
 */
import { describe, expect, it } from 'vitest';
import type { O5ServerEvent, SessionInitEvent } from '@cpmo/protocol';
import { PIPE_IGNORE_ACK } from '../src/plugins/brain/reply-routing';
import { Pcm16Upsampler16kTo24k } from '../src/plugins/o5-adapter/pcm';
import {
  GPT_LIVE_DELEGATION_INSTRUCTION,
  GPT_LIVE_IGNORE_MARKER,
  GPT_LIVE_INSTRUCTIONS_MAX_CHARS,
  GPT_LIVE_INTERRUPT_INSTRUCTION,
  GPT_LIVE_TRUNCATED_SUFFIX,
  GPT_LIVE_UNTRANSCRIBED_MESSAGE,
  GptLiveCodec,
  estimateLiveTokens,
} from '../src/plugins/o5-adapter/wire-dialect-gpt-live';
import { DIALECT_CAPABILITIES, DIALECTS_WITHOUT_ACK, DIALECTS_WITH_STANDALONE } from '../src/plugins/o5-adapter/wire-dialect';

const init = (texts: string[]): SessionInitEvent => ({
  type: 'session.init',
  protocol_version: '3',
  mode: 'full_duplex',
  fc_duplex: true,
  generate_audio: true,
  system: {
    segments: [
      ...texts.map((text) => ({ kind: 'text' as const, text })),
      { kind: 'audio' as const, audio: { source: 'path' as const, file_path: '/ref.wav' } },
    ],
    tools: [{ type: 'function', function: { name: 'delegate_task', description: 'x' } }],
  },
  tts_prompt_audio: { source: 'path', file_path: '/ref.wav' },
  unit_policy: { a: 1 },
});

/** 24k PCM16 一帧（100ms）：amplitude=0 是网关空闲静音帧，否则方波。 */
function pcmFrame(amplitude: number, ms = 100, rate = 24_000): string {
  const samples = (rate * ms) / 1000;
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2);
  return buf.toString('base64');
}
const audioDelta = (amplitude: number, ms = 100) => ({ type: 'session.output_audio.delta', delta: pcmFrame(amplitude, ms) });
const userDelta = (delta: string, start: number) => ({
  type: 'session.input_transcript.delta',
  start_ms: start,
  end_ms: start + 200,
  delta,
  event_id: `event_${start}`,
});
const STARTED = {
  event_id: 'event_EY1N2p85kNtwXwQyhTHku',
  type: 'session.started',
  client_event_id: 'evt_start',
  session: {
    id: 'live_u7_EY1N0p3oMpYLa2Zf1qVLdJKdGuCqmtxK',
    expires_at: 1791784327,
    model: 'gpt-live-1',
    instructions: '你是一个中文语音助手',
    audio: { output: { voice: 'marin' }, format: { type: 'audio/pcm', rate: 24000 } },
    delegation: { type: 'client' },
    status: 'active',
    input: [],
  },
};

/** 连续喂一串帧，摊平所有内部事件。 */
function feed(codec: GptLiveCodec, frames: unknown[]): O5ServerEvent[] {
  return frames.flatMap((frame) => codec.decode(frame).events);
}

describe('GptLiveCodec 上行编码', () => {
  it('session.init → session.start：模型 / 音色 / 24k PCM / client 委派；只取文本段，工具与 MiniCPM-o 5.5 配方不上 wire', () => {
    const wire = new GptLiveCodec().encode(init(['你是语音助手。'])) as Record<string, any>;
    expect(wire.type).toBe('session.start');
    expect(typeof wire.event_id).toBe('string');
    expect(wire.session).toEqual({
      model: 'gpt-live-1',
      instructions: `你是语音助手。\n${GPT_LIVE_DELEGATION_INSTRUCTION}`,
      audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'marin' } },
      delegation: { type: 'client' },
    });
    expect(JSON.stringify(wire)).not.toContain('ref.wav');
    expect(JSON.stringify(wire)).not.toContain('unit_policy');
    const custom = new GptLiveCodec({ model: 'gpt-live-2', voice: 'cedar' }).encode(init([])) as Record<string, any>;
    expect(custom.session.model).toBe('gpt-live-2');
    expect(custom.session.audio.output.voice).toBe('cedar');
    expect(custom.session.instructions).toBe(GPT_LIVE_DELEGATION_INSTRUCTION);
  });

  it('instructions 正文截到 1500 字，委派口径始终保留在末尾', () => {
    const wire = new GptLiveCodec().encode(init(['长'.repeat(5000)])) as Record<string, any>;
    const instructions = wire.session.instructions as string;
    expect(instructions.endsWith(GPT_LIVE_DELEGATION_INSTRUCTION)).toBe(true);
    const body = instructions.slice(0, instructions.length - GPT_LIVE_DELEGATION_INSTRUCTION.length - 1);
    expect(Array.from(body).length).toBeLessThanOrEqual(GPT_LIVE_INSTRUCTIONS_MAX_CHARS + 1);
    expect(body.endsWith('…')).toBe(true);
  });

  it('input.append 编码为 null（音频走实时直发，unit 不重复上 wire）；工具定义更新不透传', () => {
    const codec = new GptLiveCodec();
    expect(codec.encode({ type: 'input.append', input_id: 'unit_001', input: { audio: 'AAAA', input_id: 'unit_001' } })).toBeNull();
    expect(
      codec.encode({ type: 'input.tool_definition', action: 'upsert', tool: { type: 'function', function: { name: 'x' } } }),
    ).toBeNull();
  });

  it('encodeAudioChunk：16k 128ms 块 → 24k PCM16（3:2 样本数、偶数字节）session.input_audio.append', () => {
    const codec = new GptLiveCodec();
    const pcm = new Uint8Array(2048 * 2); // 128ms @16k
    const wire = codec.encodeAudioChunk(pcm) as { type: string; audio: string };
    expect(wire.type).toBe('session.input_audio.append');
    const bytes = Buffer.from(wire.audio, 'base64');
    expect(bytes.length % 2).toBe(0);
    // 首块末尾那个需要下一块首样本的插值点留到下一块：3072 - 1
    expect(bytes.length / 2).toBe(3071);
    expect(codec.encodeAudioChunk(new Uint8Array(0))).toBeNull();
  });

  it('16k→24k 线性插值：数值正确，且分块与整块结果一致（块边界连续）', () => {
    const input = new Int16Array([0, 300, 600, 900, 1200, 1500]);
    const bytes = new Uint8Array(input.buffer);
    const whole = new Int16Array(new Pcm16Upsampler16kTo24k().push(bytes).buffer.slice(0));
    // t = k·2/3：0, 200, 400, 600, 800, 1000, 1200, 1400（最后一个 t=5⅓ 等下一块）
    expect(Array.from(whole)).toEqual([0, 200, 400, 600, 800, 1000, 1200, 1400]);
    const split = new Pcm16Upsampler16kTo24k();
    const parts = [split.push(bytes.subarray(0, 4)), split.push(bytes.subarray(4, 10)), split.push(bytes.subarray(10))];
    const merged = parts.flatMap((part) => Array.from(new Int16Array(part.buffer.slice(0))));
    expect(merged).toEqual(Array.from(whole));
  });

  it('回填 → session.commentary.append（delegation_id = 委派 id）；【忽略】与空结果不发；delta+done 拼成一条', () => {
    const codec = new GptLiveCodec();
    expect(GPT_LIVE_IGNORE_MARKER).toBe(PIPE_IGNORE_ACK);
    const wire = codec.encode({ type: 'input.tool_result', tool_call_id: 'item_EY1N7uI74DaMf89JZ1oL2', result: '北京明天晴转多云。' }) as Record<string, unknown>;
    expect(wire).toMatchObject({ type: 'session.commentary.append', delegation_id: 'item_EY1N7uI74DaMf89JZ1oL2', content: '北京明天晴转多云。' });
    expect(typeof wire.event_id).toBe('string');
    expect(codec.encode({ type: 'input.tool_result', tool_call_id: 'item_x', result: PIPE_IGNORE_ACK })).toBeNull();
    expect(codec.encode({ type: 'input.tool_result', tool_call_id: 'item_x', result: '  ' })).toBeNull();
    expect(codec.encode({ type: 'input.tool_result.delta', tool_call_id: 'item_y', delta: '前半，' })).toBeNull();
    expect(codec.encode({ type: 'input.tool_result.delta', tool_call_id: 'item_y', delta: '后半。' })).toBeNull();
    expect(codec.encode({ type: 'input.tool_result.done', tool_call_id: 'item_y' })).toMatchObject({
      type: 'session.commentary.append',
      delegation_id: 'item_y',
      content: '前半，后半。',
    });
  });

  it('超长回填截断到单条上限内并加尾注；内部标记【后台现状】去掉标签留正文', () => {
    const codec = new GptLiveCodec();
    const long = codec.encode({ type: 'input.tool_result', tool_call_id: 'item_z', result: '结论'.repeat(1000) }) as { content: string };
    expect(long.content.endsWith(GPT_LIVE_TRUNCATED_SUFFIX)).toBe(true);
    expect(estimateLiveTokens(long.content)).toBeLessThanOrEqual(480);
    expect(Array.from(long.content).length).toBeGreaterThan(400);
    const marked = codec.encode({
      type: 'input.tool_result',
      tool_call_id: 'item_m',
      result: '已经停了。\n【后台现状】『查天气』已停止；现在没有进行中的后台任务。',
    }) as { content: string };
    expect(marked.content).toBe('已经停了。\n『查天气』已停止；现在没有进行中的后台任务。');
  });

  it('standalone：键入文字 → instructions.append；后台提问 → commentary（一般上下文）；进度 → thinking；打断 → instructions', () => {
    const codec = new GptLiveCodec();
    const typed = codec.encode({ type: 'input.standalone', text: '帮我订明天的会议室' }) as Record<string, unknown>;
    expect(typed.type).toBe('session.instructions.append');
    expect(typed.content).toContain('用户在文本框里输入了：「帮我订明天的会议室」');
    expect(typed).not.toHaveProperty('delegation_id');
    expect(codec.encode({ type: 'input.standalone', text: '后台想确认：哪个城市？', origin: 'prompt' })).toMatchObject({
      type: 'session.commentary.append',
      delegation_id: null,
      content: '后台想确认：哪个城市？',
    });
    expect(codec.encode({ type: 'input.standalone', text: '正在查第 2 个网页', origin: 'progress' })).toMatchObject({
      type: 'session.thinking.append',
      delegation_id: null,
    });
    expect(codec.encode({ type: 'input.interrupt' })).toMatchObject({
      type: 'session.instructions.append',
      content: GPT_LIVE_INTERRUPT_INSTRUCTION,
    });
  });

  it('关闭握手帧 session.close；方言登记：无 ACK、支持 standalone、能力表关掉前台工具 / 视频 / 会话切换', () => {
    expect(new GptLiveCodec().encodeClose()).toMatchObject({ type: 'session.close' });
    expect(DIALECTS_WITHOUT_ACK).toContain('gpt-live');
    expect(DIALECTS_WITH_STANDALONE).toContain('gpt-live');
    expect(DIALECT_CAPABILITIES['gpt-live']).toEqual({
      foregroundTools: false,
      forceListen: false,
      narratesBackfill: true,
      video: false,
      rotation: false,
      o5Native: false,
    });
    expect(DIALECT_CAPABILITIES['semantic-v5'].foregroundTools).toBe(true);
  });
});

describe('GptLiveCodec 下行解码', () => {
  it('session.started → 生命周期 session.created（sessionId = live_…）', () => {
    const result = new GptLiveCodec().decode(STARTED);
    expect(result.events).toEqual([]);
    expect(result.lifecycle).toMatchObject({ type: 'session.created', sessionId: 'live_u7_EY1N0p3oMpYLa2Zf1qVLdJKdGuCqmtxK' });
  });

  it('连续音频流：空闲静音帧丢弃；有声帧 → spoken.delta(24k f32le)；句内短停顿照发；连续静音 ≥700ms → turn_eos', () => {
    const codec = new GptLiveCodec();
    codec.decode(STARTED);
    expect(feed(codec, [audioDelta(0), audioDelta(0), audioDelta(0)])).toEqual([]);
    const voiced = feed(codec, [audioDelta(8000)]);
    expect(voiced).toHaveLength(1);
    const first = voiced[0] as Extract<O5ServerEvent, { type: 'response.spoken.delta' }>;
    expect(first.text).toBe('');
    expect(Buffer.from(first.audio!, 'base64').length).toBe(2400 * 4); // 100ms@24k 的 f32le
    expect(Buffer.from(first.audio!, 'base64').readFloatLE(0)).toBeCloseTo(8000 / 32768, 5);
    // 300ms 句内停顿 → 3 帧静音照发；再说一帧；然后 700ms 静音 → 6 帧照发 + 第 7 帧收尾
    expect(feed(codec, [audioDelta(0), audioDelta(0), audioDelta(0)]).map((event) => event.type)).toEqual([
      'response.spoken.delta',
      'response.spoken.delta',
      'response.spoken.delta',
    ]);
    feed(codec, [audioDelta(6000)]);
    const tail = feed(codec, Array.from({ length: 8 }, () => audioDelta(0)));
    expect(tail.filter((event) => event.type === 'response.spoken.delta')).toHaveLength(6);
    expect(tail.filter((event) => event.type === 'response.spoken.end')).toEqual([{ type: 'response.spoken.end', reason: 'turn_eos' }]);
    expect(tail.at(-1)).toEqual({ type: 'response.spoken.end', reason: 'turn_eos' }); // 回合已闭：之后的静音帧丢弃
    expect(feed(codec, [audioDelta(0)])).toEqual([]);
  });

  it('口播期间出现用户字幕（被插话）且随后转静音 → spoken.end(listen)（bridge 让位）', () => {
    const codec = new GptLiveCodec();
    feed(codec, [audioDelta(8000), userDelta('等一下', 3000)]);
    const tail = feed(codec, Array.from({ length: 7 }, () => audioDelta(0)));
    expect(tail.at(-1)).toEqual({ type: 'response.spoken.end', reason: 'listen' });
    // 下一回合不受上一回合插话影响
    feed(codec, [audioDelta(8000)]);
    expect(feed(codec, Array.from({ length: 7 }, () => audioDelta(0))).at(-1)).toEqual({ type: 'response.spoken.end', reason: 'turn_eos' });
  });

  it('AI 字幕 → spoken.delta 文字；先于音频到达照发并并入随后的有声回合；音频一直不来时 700ms 后收尾不悬空', () => {
    const codec = new GptLiveCodec();
    expect(feed(codec, [{ type: 'session.output_transcript.delta', start_ms: 5000, end_ms: 5200, delta: '等我' }])).toEqual([
      { type: 'response.spoken.delta', text: '等我' },
    ]);
    // 字幕后 200ms 有声音频到达：同一回合（不收尾）
    expect(feed(codec, [audioDelta(0), audioDelta(0), audioDelta(9000)]).map((event) => event.type)).toEqual(['response.spoken.delta']);
    expect(feed(codec, Array.from({ length: 7 }, () => audioDelta(0))).at(-1)).toEqual({ type: 'response.spoken.end', reason: 'turn_eos' });
    // 只有字幕的回合：静音帧不发，满 700ms 收尾
    feed(codec, [{ type: 'session.output_transcript.delta', start_ms: 9000, end_ms: 9200, delta: '。' }]);
    const tail = feed(codec, Array.from({ length: 7 }, () => audioDelta(0)));
    expect(tail).toEqual([{ type: 'response.spoken.end', reason: 'turn_eos' }]);
  });

  it('session.delegation.created → tool_call.done(delegate_task, {message})：message = 上次委派以来的用户字幕（§1 实测帧）', () => {
    const codec = new GptLiveCodec();
    const words: Array<[string, number]> = [
      ['你好', 1400], [',帮我', 2000], ['查', 2200], ['一下', 2800], ['明', 3000], ['天', 3200], ['北京', 3600], ['的', 4000], ['天气', 4400], ['怎么样', 4800],
    ];
    const transcriptResults = words.map(([delta, start]) => codec.decode(userDelta(delta, start)));
    expect(transcriptResults.every((result) => result.events.length === 0 && result.diagnostics?.length === 1)).toBe(true);
    const created = {
      type: 'session.delegation.created',
      offset_ms: 4800,
      delegation: { id: 'item_EY1N7uI74DaMf89JZ1oL2', type: 'delegation', target: 'client' },
      event_id: 'event_EY1N7nmN1cFSVghUSKreo',
    };
    expect(codec.decode(created).events).toEqual([
      {
        type: 'response.tool_call.done',
        tool_call_id: 'item_EY1N7uI74DaMf89JZ1oL2',
        name: 'delegate_task',
        args_raw: JSON.stringify({ message: '你好,帮我查一下明天北京的天气怎么样' }),
      },
    ]);
    // 紧接着又一次委派、没有新字幕：退到最近 30 秒内的用户字幕
    const again = codec.decode({ ...created, offset_ms: 9000, delegation: { id: 'item_2' } }).events[0] as { args_raw: string };
    expect(JSON.parse(again.args_raw)).toEqual({ message: '你好,帮我查一下明天北京的天气怎么样' });
    // 30 秒之外：占位句
    const late = codec.decode({ ...created, offset_ms: 60_000, delegation: { id: 'item_3' } }).events[0] as { args_raw: string };
    expect(JSON.parse(late.args_raw)).toEqual({ message: GPT_LIVE_UNTRANSCRIBED_MESSAGE });
    expect(codec.decode({ type: 'session.delegation.created', delegation: {} }).events).toEqual([]);
  });

  it('用量：usage.updated 与 session.closed 都给累计快照（closed 标 final）；closed → 生命周期 closed', () => {
    const codec = new GptLiveCodec();
    const updated = codec.decode({
      type: 'session.usage.updated',
      usage: { seconds: 15 },
      context_window: { usage_ratio: 0.01084375 },
      event_id: 'event_EY1NH8dfsqkyvgvJrL5Dh',
    });
    expect(updated.usage).toEqual({ seconds: 15, contextUsageRatio: 0.01084375 });
    expect(updated.diagnostics).toHaveLength(1);
    const closed = codec.decode({
      event_id: 'event_EY1NTyIiF2F6NdIR57BlO',
      type: 'session.closed',
      reason: 'close_requested',
      session: STARTED.session,
      usage: { seconds: 27 },
      client_event_id: 'evt_close',
    });
    expect(closed.lifecycle).toMatchObject({ type: 'session.closed', reason: 'close_requested' });
    expect(closed.usage).toEqual({ seconds: 27, final: true });
  });

  it('error：带 client_event_id = 命令被拒，只落台账；不带 = 会话级错误 → closed(reason=error.code)，原文不吞', () => {
    const codec = new GptLiveCodec();
    const rejected = codec.decode({ type: 'error', error: { code: 'invalid_delegation', message: 'unknown delegation' }, client_event_id: 'evt_commentary_3' });
    expect(rejected.lifecycle).toBeUndefined();
    expect(rejected.diagnostics).toHaveLength(1);
    const fatal = codec.decode({ type: 'error', error: { code: 'session_expired', message: '会话已过期' } });
    expect(fatal.lifecycle).toMatchObject({ type: 'session.closed', reason: 'session_expired', message: '会话已过期' });
  });

  it('回执 / 未知帧只进诊断，超长字符串（疑似 base64）替换成长度占位', () => {
    const codec = new GptLiveCodec();
    expect(codec.decode({ type: 'session.commentary.appended', start_ms: 8400, end_ms: 8600, client_event_id: 'evt_result' })).toEqual({
      events: [],
      diagnostics: [{ type: 'session.commentary.appended', start_ms: 8400, end_ms: 8600, client_event_id: 'evt_result' }],
    });
    const unknown = codec.decode({ type: 'session.mystery', blob: 'A'.repeat(4000) });
    expect(unknown.diagnostics?.[0]).toEqual({ type: 'session.mystery', blob: '[省略 4000 字符]' });
  });

  it('网关若按 16k 回下行（session.started 回显 rate=16000）：有声帧插值到 24k 再交给 bridge', () => {
    const codec = new GptLiveCodec();
    codec.decode({ ...STARTED, session: { ...STARTED.session, audio: { format: { type: 'audio/pcm', rate: 16000 } } } });
    const [event] = feed(codec, [{ type: 'session.output_audio.delta', delta: pcmFrame(8000, 100, 16_000) }]);
    const samples = Buffer.from((event as { audio: string }).audio, 'base64').length / 4;
    expect(samples).toBeGreaterThanOrEqual(2399);
    expect(samples).toBeLessThanOrEqual(2400);
  });
});
