/**
 * 评测面纯单元：O5 v3 / GPT-Live 两个服务端 face 的帧编解码（用 protocols.md / 01-spec 的实测帧形状做样例）、unit 样本数补齐、
 * 100 ms 节拍器与下行缓冲、重采样、worker_busy 错误帧、协议 / 档位取值与 CLI 参数。不起网络与插件容器（真实链路见 eval-faces-tunnel.test.ts）。
 */
import { describe, expect, it, vi } from 'vitest';
import { METRIC_KIND, UNIT_PCM16_BYTES } from '@cpmo/protocol';
import { float32Base64ToPcm16 } from '../src/plugins/o5-adapter/pcm';
import {
  BridgeClock,
  BridgeV1Face,
  FrameTicker,
  GPT_LIVE_ALLOWED_RATES,
  GptLiveServerFace,
  O5V3ServerFace,
  OutputAudioBuffer,
  evalBridgeConfigSpec,
  gptLiveErrorFrame,
  o5ErrorFrame,
  parseEvalBridgeArgs,
  resolveEvalFaceOptions,
  unitPcm16Of,
  type FaceDeps,
  type FaceEnd,
  type RelayCoreStartOptions,
  type RelayEvent,
  type WireFrame,
} from '../src/plugins/eval-bridge';
import type { RelayCore } from '../src/plugins/eval-bridge';

/** 假中继核心：记下喂进来的音频块 / 文本 / 打断，并能由用例手动吐事件。 */
class FakeCore {
  readonly chunks: Uint8Array[] = [];
  readonly texts: string[] = [];
  interrupts = 0;
  started: RelayCoreStartOptions | undefined;
  stopped = false;
  private listener: ((event: RelayEvent) => void) | undefined;
  readonly sessionId = 'core-sess-1';
  onEvent(listener: (event: RelayEvent) => void): void {
    this.listener = listener;
  }
  start(options: RelayCoreStartOptions = {}): void {
    this.started = options;
  }
  feedPcm16(pcm16: Uint8Array): void {
    this.chunks.push(new Uint8Array(pcm16));
  }
  feedText(text: string): void {
    this.texts.push(text);
  }
  interrupt(): void {
    this.interrupts += 1;
  }
  stop(): void {
    this.stopped = true;
  }
  elapsedMs(): number {
    return 0;
  }
  usage() {
    return { input_frames: this.chunks.length, input_ms: this.chunks.length * 100, output_ms: 0, tool_calls: 0, user_texts: this.texts.length };
  }
  emit(event: RelayEvent): void {
    this.listener?.(event);
  }
}

interface Rig {
  deps: FaceDeps;
  core: FakeCore;
  sent: WireFrame[];
  audio: Array<{ frame: WireFrame; durationMs: number }>;
  ends: FaceEnd[];
  logs: string[];
  closes: Array<[number, string]>;
}

/** 可拨的桥时钟：span / t_ms 全部确定；指标 ts 直接当桥时钟毫秒用。 */
class FakeClock extends BridgeClock {
  t = 0;
  override nowMs(): number {
    return this.t;
  }
  override fromEpochMs(ts: number): number {
    return ts;
  }
}

function rig(options: { textChannel?: boolean; clock?: BridgeClock } = {}): Rig {
  const core = new FakeCore();
  const sent: WireFrame[] = [];
  const audio: Array<{ frame: WireFrame; durationMs: number }> = [];
  const ends: FaceEnd[] = [];
  const logs: string[] = [];
  const closes: Array<[number, string]> = [];
  const deps: FaceDeps = {
    transport: {
      sendControl: (frame) => sent.push(frame),
      sendAudio: (frame, durationMs) => audio.push({ frame, durationMs }),
      close: (code, reason) => closes.push([code, reason]),
      log: (line) => logs.push(line),
    },
    clock: options.clock ?? new BridgeClock(),
    harness: { name: 'cpm-harness', version: '0.0.0-test', profile: 'full', mode: 'full' },
    createCore: () => core as unknown as RelayCore,
    textChannel: options.textChannel ?? false,
    hostUsage: () => ({ harness_t_ms: 0 }),
    onEnd: (end) => ends.push(end),
  };
  return { deps, core, sent, audio, ends, logs, closes };
}

const types = (frames: WireFrame[]): string[] => frames.map((frame) => String(frame.type));
const f32Unit = (samples: number, value = 0.25): string => {
  const f32 = new Float32Array(samples).fill(value);
  return Buffer.from(f32.buffer).toString('base64');
};
/** protocols.md A.2.1 的 v3 init（sysalign 三段 + 工具）。 */
const V3_INIT: WireFrame = {
  type: 'session.init',
  payload: {
    protocol_version: '3',
    mode: 'full_duplex',
    fc_duplex: true,
    generate_audio: true,
    system: {
      segments: [
        { kind: 'text', text: '<训练壳文本>\n' },
        { kind: 'audio', audio: { source: 'path', file_path: '/abs/server/HTRef06.wav' } },
        { kind: 'text', text: '你是评测场景里的语音助手。' },
      ],
      tools: [{ type: 'function', function: { name: 'show_card', description: '…', parameters: { type: 'object', properties: {} } } }],
    },
    tts_prompt_audio: { source: 'path', file_path: '/abs/server/HTRef06.wav' },
    checkpoint_profile_id: 'p1',
  },
};

describe('eval-faces · MiniCPM-o 5.5 v3 服务端 face', () => {
  it('queue_done → init（最后一个 text 段作任务提示词、tools 记 warning）→ 就绪才发 created；unit 收到即 ACK 并整段一块喂回路（不切 100 ms 突发：forkHub 队列容量 8 会丢块）', () => {
    const r = rig();
    const face = new O5V3ServerFace(r.deps);
    face.open();
    expect(types(r.sent)).toEqual(['session.queue_done']);
    face.onInbound(V3_INIT);
    expect(r.core.started).toEqual({ taskPrompt: '你是评测场景里的语音助手。' });
    expect(types(r.sent)).toEqual(['session.queue_done']); // created 等就绪
    r.core.emit({ kind: 'ready', sessionId: 'core-sess-1' });
    expect(r.sent[1]).toMatchObject({ type: 'session.created', session_id: 'core-sess-1', mode: 'full_duplex', harness: { name: 'cpm-harness', profile: 'full', mode: 'full' } });
    expect(r.sent[2]).toMatchObject({ type: 'response.warning', code: 'tools_ignored', track: 'system' });
    // input.append：input_id 在 input 容器内（A.2.2），恰好 16000 样本 f32
    face.onInbound({ type: 'input.append', input: { audio: f32Unit(16_000), input_id: 'unit_001' } });
    expect(r.sent.at(-1)).toEqual({ type: 'response.unit.committed', input_id: 'unit_001', unit_index: 0 });
    expect(r.core.chunks).toHaveLength(1);
    expect(r.core.chunks[0]).toHaveLength(UNIT_PCM16_BYTES);
    expect(Buffer.from(r.core.chunks[0]!.buffer, r.core.chunks[0]!.byteOffset, 2).readInt16LE(0)).toBe(Math.round(0.25 * 32_768));
    // 样本数不对：补零 / 截断到 16000 并记一次日志
    face.onInbound({ type: 'input.append', input: { audio: f32Unit(8_000), input_id: 'unit_002' } });
    face.onInbound({ type: 'input.append', input: { audio: f32Unit(20_000), input_id: 'unit_003' } });
    expect(r.core.chunks).toHaveLength(3);
    expect(r.core.chunks.every((chunk) => chunk.length === UNIT_PCM16_BYTES)).toBe(true);
    expect(r.logs.filter((line) => line.includes('≠ 16000'))).toHaveLength(1);
    expect(r.sent.at(-1)).toEqual({ type: 'response.unit.committed', input_id: 'unit_003', unit_index: 2 });
    // 平台回填一律忽略；harness 自己的工具调用绝不下发 response.tool_call.*
    face.onInbound({ type: 'input.tool_result', tool_call_id: 'tc_x', content: '…' });
    r.core.emit({ kind: 'tool_call', callId: 'call_1', name: 'delegate_task', argsRaw: '{"message":"查天气"}' });
    r.core.emit({ kind: 'tool_done', callId: 'call_1', status: 'ok', latencyMs: 10 });
    expect(types(r.sent).some((type) => type.startsWith('response.tool_call'))).toBe(false);
    // 下行：音频 → spoken.delta{audio f32, sample_rate}；文字 → steps 批；turn_eos 补 full_text；unit.started 透传且 tool_events 清空
    r.core.emit({ kind: 'o5', event: { type: 'response.unit.started', input_id: 'unit_002', unit_index: 1, tool_events: [{ type: 'tool_result', tool_call_id: 'call_1' }] } });
    expect(r.sent.at(-1)).toEqual({ type: 'response.unit.started', input_id: 'unit_002', unit_index: 1, tool_events: [] });
    const pcm = new Uint8Array(4_800); // 100 ms @24k
    r.core.emit({ kind: 'audio', pcm16: pcm, turn: 1, durationMs: 100 });
    expect(r.audio[0]!.durationMs).toBe(100);
    expect(r.audio[0]!.frame).toMatchObject({ type: 'response.spoken.delta', unit_index: 1, sample_rate: 24_000 });
    expect(float32Base64ToPcm16(String(r.audio[0]!.frame.audio))).toHaveLength(4_800);
    r.core.emit({ kind: 'assistant_text', text: '明天', turn: 1 });
    r.core.emit({ kind: 'assistant_text', text: '晴。', turn: 1 });
    expect(r.sent.at(-1)).toEqual({ type: 'response.spoken.delta', unit_index: 1, steps: [{ kind: 'text', text: '晴。' }] });
    r.core.emit({ kind: 'o5', event: { type: 'response.spoken.end', reason: 'slot_eos', unit_index: 1 } });
    expect(r.sent.at(-1)).toEqual({ type: 'response.spoken.end', unit_index: 1, reason: 'slot_eos' });
    r.core.emit({ kind: 'o5', event: { type: 'response.spoken.end', reason: 'turn_eos', unit_index: 2 } });
    expect(r.sent.at(-1)).toEqual({ type: 'response.spoken.end', unit_index: 2, reason: 'turn_eos', full_text: '明天晴。' });
    r.core.emit({ kind: 'o5', event: { type: 'response.non_spoken.end', unit_index: 2, reason: 'no_action' } });
    expect(r.sent.at(-1)).toEqual({ type: 'response.non_spoken.end', unit_index: 2, reason: 'no_action' });
    // 让位：回合开着时 listen → 先 warning 再 spoken.end{listen}
    r.core.emit({ kind: 'assistant_text', text: '我来', turn: 2 });
    r.core.emit({ kind: 'o5', event: { type: 'response.spoken.end', reason: 'listen', unit_index: 3 } });
    expect(r.sent.slice(-2)).toEqual([
      expect.objectContaining({ type: 'response.warning', code: 'listen_without_spoken_turn_eos', track: 'spoken', reason: 'listen' }),
      { type: 'response.spoken.end', unit_index: 3, reason: 'listen' },
    ]);
    // 关闭：session.close → 停回路 → session.closed{client_close}，等对端先关 2 s
    face.onInbound({ type: 'session.close', reason: 'user_stop' });
    expect(r.core.stopped).toBe(true);
    expect(r.sent.at(-1)).toEqual({ type: 'session.closed', session_id: 'core-sess-1', reason: 'client_close' });
    expect(r.ends).toEqual([{ reason: 'platform_close', fatal: false, waitPeerCloseMs: 2_000 }]);
    expect(face.usage()).toMatchObject({ units: 3, session_id: 'core-sess-1' });
  });

  it('就绪超时 / 回路致命错误 → 顶层 error{code:session_failed,type:server_error}；错误帧形状与真机网关一致', () => {
    vi.useFakeTimers();
    try {
      const r = rig();
      const face = new O5V3ServerFace(r.deps);
      face.open();
      face.onInbound({ type: 'session.init', payload: { system: { segments: [] } } });
      expect(r.core.started).toEqual({});
      vi.advanceTimersByTime(60_000);
      expect(r.sent.at(-1)).toMatchObject({ type: 'error', error: { code: 'session_failed', type: 'server_error' } });
      expect(r.ends).toEqual([{ reason: 'fatal:session_failed', fatal: true, waitPeerCloseMs: 0 }]);
      expect(r.core.stopped).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    const r2 = rig();
    const face2 = new O5V3ServerFace(r2.deps);
    face2.open();
    face2.onInbound({ type: 'session.init', payload: {} });
    r2.core.emit({ kind: 'fatal', code: 'unconfigured', message: '语音模型未配置' });
    expect(r2.sent.at(-1)).toEqual({ type: 'error', error: { code: 'session_failed', type: 'server_error', message: 'unconfigured: 语音模型未配置' } });
    expect(o5ErrorFrame('worker_busy', 'x')).toEqual({ type: 'error', error: { code: 'worker_busy', type: 'server_error', message: 'x' } });
  });

  it('unitPcm16Of：恰好 16000 样本直通，少补零多截断，坏 base64 全零', () => {
    expect(unitPcm16Of(f32Unit(16_000)).samples).toBe(16_000);
    const short = unitPcm16Of(f32Unit(100, 1));
    expect(short.samples).toBe(100);
    expect(short.pcm16).toHaveLength(UNIT_PCM16_BYTES);
    expect(short.pcm16[0]).toBe(0xff); // 32767 LE 低字节
    expect(short.pcm16[UNIT_PCM16_BYTES - 1]).toBe(0);
    expect(unitPcm16Of(f32Unit(17_000)).pcm16).toHaveLength(UNIT_PCM16_BYTES);
    expect(unitPcm16Of('%%%').pcm16.every((byte) => byte === 0)).toBe(true);
  });
});

describe('eval-faces · bridge-v1 face · 工具调用去重', () => {
  const METRIC_REJECTED = 'foreground_tool_rejected';
  const toolFrames = (sent: WireFrame[]) => sent.filter((frame) => frame.type === 'tool.call' || frame.type === 'tool.done');

  it('frontend-only 硬拒：回路先报 tool_call，再来 foreground_tool_rejected 指标与 tool_done{error} → 平台只见一条 tool.call + 一条 tool.done{rejected}', () => {
    const r = rig();
    const face = new BridgeV1Face(r.deps, { outRate: 24_000 });
    face.open({ type: 'ready', context: {} });
    r.core.emit({ kind: 'tool_call', callId: 'call_1', name: 'delegate_task', argsRaw: '{"message":"查天气"}' });
    r.core.emit({ kind: 'metric', event: { kind: METRIC_REJECTED, ts: Date.now(), value: 1, refId: 'call_1', payload: { name: 'delegate_task', reason: 'backend_disabled' } } });
    r.core.emit({ kind: 'tool_done', callId: 'call_1', status: 'error', latencyMs: 3 });
    const frames = toolFrames(r.sent);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ type: 'tool.call', call_id: 'call_1', name: 'delegate_task', mode: 'self', arguments: { message: '查天气' } });
    expect(frames[1]).toMatchObject({ type: 'tool.done', call_id: 'call_1', status: 'rejected', latency_ms: 0 });
  });

  it('指标先到（回路没报过这个 call_id）→ 合成一对；随后同 id 的 tool_call / tool_done 不再重复', () => {
    const r = rig();
    const face = new BridgeV1Face(r.deps, { outRate: 24_000 });
    face.open({ type: 'ready', context: {} });
    r.core.emit({ kind: 'metric', event: { kind: METRIC_REJECTED, ts: Date.now(), value: 1, refId: 'call_2', payload: { name: 'web_search', reason: 'backend_disabled' } } });
    r.core.emit({ kind: 'tool_call', callId: 'call_2', name: 'web_search', argsRaw: '{}' });
    r.core.emit({ kind: 'tool_done', callId: 'call_2', status: 'error', latencyMs: 1 });
    const frames = toolFrames(r.sent);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ type: 'tool.call', call_id: 'call_2', name: 'web_search', arguments: { reason: 'backend_disabled' } });
    expect(frames[1]).toMatchObject({ type: 'tool.done', call_id: 'call_2', status: 'rejected' });
    // 正常（未硬拒）的调用仍是一对 call/done，状态照回路给的
    r.core.emit({ kind: 'tool_call', callId: 'call_3', name: 'calculate', argsRaw: '{"expr":"1+1"}' });
    r.core.emit({ kind: 'tool_done', callId: 'call_3', status: 'ok', latencyMs: 2 });
    expect(toolFrames(r.sent).slice(2)).toEqual([
      expect.objectContaining({ type: 'tool.call', call_id: 'call_3', name: 'calculate' }),
      expect.objectContaining({ type: 'tool.done', call_id: 'call_3', status: 'ok', latency_ms: 2 }),
    ]);
  });
});

describe('eval-faces · bridge-v1 face · 逐回合前台首响（D25）', () => {
  /** 100 ms @16k 的入站帧：恒 8000 ≈ −12 dBFS（有声）/ 全零（静音）。 */
  const frame = (voiced: boolean): string => {
    const buf = Buffer.alloc(3_200);
    if (voiced) for (let i = 0; i < 1_600; i += 1) buf.writeInt16LE(8_000, i * 2);
    return buf.toString('base64');
  };
  const firstResponses = (sent: WireFrame[]) =>
    sent.filter((item) => item.type === 'span' && (item.attrs as { kind?: string }).kind === 'first_response');
  const spansOf = (sent: WireFrame[], name: string) => sent.filter((item) => item.type === 'span' && item.name === name);

  function setup() {
    const clock = new FakeClock();
    const r = rig({ clock });
    const face = new BridgeV1Face(r.deps, { outRate: 24_000 });
    face.open({ type: 'ready', context: {} });
    /** 用户从 from 说到 to（含），之后静音帧一直推到 until（每 100 ms 一帧）。 */
    const speak = (from: number, to: number, until: number): void => {
      for (let t = from; t <= until; t += 100) {
        clock.t = t;
        face.onInbound({ type: 'audio.frame', seq: t / 100, pcm: frame(t <= to) });
      }
    };
    const at = (t: number, event: RelayEvent): void => {
      clock.t = t;
      r.core.emit(event);
    };
    return { clock, r, face, speak, at };
  }

  it('每个有用户锚的助手回合恰好一条 model_call{surface:frontend,kind:first_response,turn,segment_id}：起点 = 用户最后一个有声帧、终点 = speech.start；无用户说话的回合不报', () => {
    const { r, face, speak, at } = setup();
    // 回合 1：用户 0–900 ms 说话，静音到 1500（1400 时静音满 500 ms 判说完）；模型 2100 开口
    speak(0, 900, 1_500);
    expect(r.sent.filter((item) => item.type === 'span')).toHaveLength(0); // 说完本身不发帧
    at(2_100, { kind: 'audio', pcm16: new Uint8Array(4_800), turn: 1, durationMs: 100 });
    const start1 = r.sent.find((item) => item.type === 'speech.start')!;
    expect(start1).toEqual({ type: 'speech.start', segment_id: 'seg_1', t_ms: 2_100 });
    expect(firstResponses(r.sent)).toEqual([
      { type: 'span', name: 'model_call', start_ms: 900, end_ms: 2_100, attrs: { surface: 'frontend', kind: 'first_response', turn: 1, segment_id: 'seg_1' } },
    ]);
    // 同回合后续音频 / 文字不再报
    at(2_200, { kind: 'audio', pcm16: new Uint8Array(4_800), turn: 1, durationMs: 100 });
    at(2_300, { kind: 'assistant_text', text: '明天晴。', turn: 1 });
    expect(firstResponses(r.sent)).toHaveLength(1);
    at(3_000, { kind: 'o5', event: { type: 'response.spoken.end', reason: 'turn_eos', unit_index: 3 } });
    // 回合 2：没有用户说话就开口（回填触发 / 主动口播）→ 有 speech.start 但没有 first_response
    at(3_100, { kind: 'audio', pcm16: new Uint8Array(4_800), turn: 2, durationMs: 100 });
    expect(r.sent.filter((item) => item.type === 'speech.start')).toHaveLength(2);
    expect(firstResponses(r.sent)).toHaveLength(1);
    expect(r.logs.some((line) => line.includes('seg_2') && line.includes('不报 first_response'))).toBe(true);
    at(3_500, { kind: 'o5', event: { type: 'response.spoken.end', reason: 'turn_eos', unit_index: 4 } });
    // 回合 3：用户 4000–4500 再说一句，静音到 5100；模型 5800 先出口播文字（文字先于音频同样是首个 spoken delta）
    speak(4_000, 4_500, 5_100);
    at(5_800, { kind: 'assistant_text', text: '好的', turn: 3 });
    at(5_900, { kind: 'audio', pcm16: new Uint8Array(4_800), turn: 3, durationMs: 100 });
    expect(firstResponses(r.sent).at(-1)).toEqual({
      type: 'span',
      name: 'model_call',
      start_ms: 4_500,
      end_ms: 5_800,
      attrs: { surface: 'frontend', kind: 'first_response', turn: 3, segment_id: 'seg_3' },
    });
    expect(firstResponses(r.sent)).toHaveLength(2);
    // 回合 4：用户还在说（最后有声帧 7000，模型 7200 就开口，静音没满挂起）→ 不报；用户说完后真正的回答（回合 5）才报
    speak(6_500, 7_000, 7_100);
    at(7_200, { kind: 'audio', pcm16: new Uint8Array(4_800), turn: 4, durationMs: 100 });
    expect(firstResponses(r.sent)).toHaveLength(2);
    expect(r.logs.some((line) => line.includes('seg_4') && line.includes('用户仍在说'))).toBe(true);
    at(7_300, { kind: 'interrupted', turn: 4 });
    speak(7_300, 7_300, 8_000); // 用户 7300 又说了一帧，然后静音满挂起
    at(8_600, { kind: 'audio', pcm16: new Uint8Array(4_800), turn: 5, durationMs: 100 });
    expect(firstResponses(r.sent).at(-1)).toMatchObject({ start_ms: 7_300, end_ms: 8_600, attrs: { turn: 5, segment_id: 'seg_5' } });
    expect(firstResponses(r.sent)).toHaveLength(3);
    expect(spansOf(r.sent, 'model_call')).toHaveLength(3);
    // 用户语音段 3 段：7000→7300 的 300 ms 间隙不到挂起，7300 那帧归入同一段
    expect(face.usage()).toMatchObject({ first_responses: 3, user_speech_segments: 3, turns: 5 });
  });

  it('usage 带 first_responses / user_speech_segments；旧 first_response_ms 指标映成 planning{backfill_to_speech}、不再是 model_call；unit_rtt 映射不变', () => {
    const { r, face, speak, at } = setup();
    speak(0, 900, 1_500);
    at(2_000, { kind: 'audio', pcm16: new Uint8Array(4_800), turn: 1, durationMs: 100 });
    at(2_500, { kind: 'metric', event: { kind: METRIC_KIND.UNIT_RTT, ts: 2_500, value: 300, refId: 'unit_003' } });
    at(2_900, { kind: 'metric', event: { kind: METRIC_KIND.FIRST_RESPONSE, ts: 2_900, value: 800, payload: { trigger: 'tool_result' } } });
    expect(spansOf(r.sent, 'model_call').map((item) => (item.attrs as { kind: string }).kind)).toEqual(['first_response', 'unit_rtt']);
    expect(spansOf(r.sent, 'planning')).toEqual([{ type: 'span', name: 'planning', start_ms: 2_100, end_ms: 2_900, attrs: { phase: 'backfill_to_speech', trigger: 'tool_result' } }]);
    expect(face.usage()).toMatchObject({ spans: 3, first_responses: 1, user_speech_segments: 1, turns: 1 });
  });

  it('模型对这句话的首个反应是 tool_call：锚被它消费 → 报 model_call{kind:first_tool_call}（说完 → 检出），回填后的口播不再报 first_response（与 tool_exec 首尾相接、不重叠）', () => {
    const { r, speak, at } = setup();
    speak(0, 900, 1_500);
    at(2_000, { kind: 'tool_call', callId: 'call_1', name: 'delegate_task', argsRaw: '{"message":"查天气"}' });
    expect(spansOf(r.sent, 'model_call')).toEqual([
      { type: 'span', name: 'model_call', start_ms: 900, end_ms: 2_000, attrs: { surface: 'frontend', kind: 'first_tool_call', call_id: 'call_1', name: 'delegate_task' } },
    ]);
    expect(r.sent.find((item) => item.type === 'tool.call')).toMatchObject({ call_id: 'call_1', t_ms: 2_000 });
    at(4_000, { kind: 'tool_done', callId: 'call_1', status: 'ok', latencyMs: 2_000 });
    at(4_300, { kind: 'audio', pcm16: new Uint8Array(4_800), turn: 1, durationMs: 100 });
    expect(r.sent.filter((item) => item.type === 'speech.start')).toHaveLength(1);
    expect(firstResponses(r.sent)).toHaveLength(0);
    // 回合 2：用户再说一句，模型直接开口 → 正常报 first_response
    at(5_000, { kind: 'o5', event: { type: 'response.spoken.end', reason: 'turn_eos', unit_index: 5 } });
    speak(5_000, 5_500, 6_100);
    at(6_800, { kind: 'audio', pcm16: new Uint8Array(4_800), turn: 2, durationMs: 100 });
    expect(firstResponses(r.sent)).toEqual([expect.objectContaining({ start_ms: 5_500, end_ms: 6_800, attrs: expect.objectContaining({ turn: 2, segment_id: 'seg_2' }) })]);
  });

  it('用户还没说完就被抢先调工具（VAD 段仍开着）：不报 first_tool_call，这段结束也不成为锚——回填后的口播不报 first_response；frontend-only 硬拒合成路径同样消费锚', () => {
    const { r, speak, at } = setup();
    speak(0, 900, 1_000); // 最后有声 900，只推到 1000：段还开着
    at(1_100, { kind: 'tool_call', callId: 'call_1', name: 'delegate_task', argsRaw: '{}' });
    expect(spansOf(r.sent, 'model_call')).toHaveLength(0);
    speak(1_100, 1_000, 1_700); // 1100–1700 全静音 → 1400 判说完，但这段已被 tool_call 认领
    at(1_800, { kind: 'tool_done', callId: 'call_1', status: 'ok', latencyMs: 700 });
    at(2_000, { kind: 'audio', pcm16: new Uint8Array(4_800), turn: 1, durationMs: 100 });
    expect(firstResponses(r.sent)).toHaveLength(0);
    // 硬拒路径：指标先到、回路没报过这个 call_id → 合成 tool.call 时同样消费锚
    at(2_500, { kind: 'o5', event: { type: 'response.spoken.end', reason: 'turn_eos', unit_index: 2 } });
    speak(3_000, 3_400, 4_000);
    at(4_200, { kind: 'metric', event: { kind: 'foreground_tool_rejected', ts: 4_200, value: 1, refId: 'call_2', payload: { name: 'web_search', reason: 'backend_disabled' } } });
    expect(spansOf(r.sent, 'model_call')).toEqual([
      { type: 'span', name: 'model_call', start_ms: 3_400, end_ms: 4_200, attrs: { surface: 'frontend', kind: 'first_tool_call', call_id: 'call_2', name: 'web_search' } },
    ]);
    at(4_900, { kind: 'audio', pcm16: new Uint8Array(4_800), turn: 2, durationMs: 100 });
    expect(firstResponses(r.sent)).toHaveLength(0);
  });
});

describe('eval-faces · GPT-Live 服务端 face', () => {
  it('session.start → 就绪才 started；100 ms 节拍连续下行（无音频全零）；字幕 / 委派 / 回执 / usage / close', () => {
    vi.useFakeTimers();
    try {
      const r = rig({ textChannel: false });
      const face = new GptLiveServerFace(r.deps);
      face.open();
      expect(r.sent).toHaveLength(0);
      face.onInbound({
        type: 'session.start',
        event_id: 'evt_start',
        session: { model: 'gpt-live-1', instructions: '只用一句话回答。', audio: { format: { type: 'audio/pcm', rate: 16_000 }, output: { voice: 'marin' } }, delegation: { type: 'client' } },
      });
      expect(r.core.started).toEqual({ taskPrompt: '只用一句话回答。' });
      expect(r.sent).toHaveLength(0);
      r.core.emit({ kind: 'ready', sessionId: 'core-sess-1' });
      expect(r.sent[0]).toMatchObject({
        type: 'session.started',
        client_event_id: 'evt_start',
        session: { id: 'live_core-sess-1', model: 'gpt-live-1', instructions: '只用一句话回答。', audio: { output: { voice: 'marin' }, format: { type: 'audio/pcm', rate: 16_000 } }, delegation: { type: 'client' }, status: 'active', input: [] },
      });
      expect(typeof (r.sent[0]!.session as { expires_at: number }).expires_at).toBe('number');
      // 上行 16k pcm16：150 ms → 一块 100 ms 喂回路，余 50 ms 攒着
      face.onInbound({ type: 'session.input_audio.append', audio: Buffer.alloc(4_800).toString('base64') });
      expect(r.core.chunks).toHaveLength(1);
      face.onInbound({ type: 'session.input_audio.append', audio: Buffer.alloc(1_600).toString('base64') });
      expect(r.core.chunks).toHaveLength(2);
      // 节拍：300 ms 无模型音频 → 3 帧全零（16k 时 3200 B）
      vi.advanceTimersByTime(300);
      expect(r.audio).toHaveLength(3);
      expect(r.audio[0]!.frame.type).toBe('session.output_audio.delta');
      expect(Buffer.from(String(r.audio[0]!.frame.delta), 'base64')).toEqual(Buffer.alloc(3_200));
      // 模型音频 24k 200 ms → 重采样到 16k 后按序取 100 ms 一帧
      const pcm = new Uint8Array(9_600);
      for (let i = 0; i < 4_800; i += 1) pcm[i * 2 + 1] = 0x10;
      r.core.emit({ kind: 'audio', pcm16: pcm, turn: 1, durationMs: 200 });
      r.core.emit({ kind: 'assistant_text', text: '明天晴', turn: 1 });
      const transcript = r.sent.find((frame) => frame.type === 'session.output_transcript.delta')!;
      expect(transcript).toMatchObject({ delta: '明天晴', start_ms: 300 + 200, end_ms: 300 + 200 + 200 });
      vi.advanceTimersByTime(300);
      expect(r.audio).toHaveLength(6);
      const voiced = r.audio.slice(3).map((item) => Buffer.from(String(item.frame.delta), 'base64').some((byte) => byte !== 0));
      expect(voiced).toEqual([true, true, false]);
      expect(face.clockMs).toBe(600);
      // 用户字幕 / 委派 / 回执
      r.core.emit({ kind: 'user_text', text: '明天北京天气', source: 'asr' });
      expect(r.sent.at(-1)).toMatchObject({ type: 'session.input_transcript.delta', delta: '明天北京天气' });
      r.core.emit({ kind: 'tool_call', callId: 'tc_000001', name: 'delegate_task', argsRaw: '{"message":"查天气"}' });
      expect(r.sent.at(-1)).toMatchObject({ type: 'session.delegation.created', offset_ms: 600, delegation: { id: 'tc_000001', type: 'delegation', target: 'client' } });
      face.onInbound({ type: 'session.commentary.append', event_id: 'evt_result', delegation_id: 'tc_000001', content: '查询结果：晴' });
      expect(r.sent.at(-1)).toMatchObject({ type: 'session.commentary.appended', client_event_id: 'evt_result', start_ms: 600, end_ms: 600 });
      expect(r.core.texts).toEqual([]); // 方言不支持文本通道：只记日志
      face.onInbound({ type: 'session.instructions.append', event_id: 'evt_i', content: '停下' });
      expect(r.core.interrupts).toBe(1);
      vi.advanceTimersByTime(10_000);
      expect(r.sent.some((frame) => frame.type === 'session.usage.updated')).toBe(true);
      face.onInbound({ type: 'session.close', event_id: 'evt_close' });
      expect(r.sent.at(-1)).toMatchObject({ type: 'session.closed', client_event_id: 'evt_close', reason: 'close_requested', usage: { seconds: 10 } });
      expect(r.ends).toEqual([{ reason: 'platform_close', fatal: false, waitPeerCloseMs: 2_000 }]);
      const before = r.audio.length;
      vi.advanceTimersByTime(500);
      expect(r.audio).toHaveLength(before); // 节拍已停
    } finally {
      vi.useRealTimers();
    }
  });

  it('采样率只收 16000 / 24000；错误帧形状 error{error:{type,code,message},client_event_id}；文本通道可用时 commentary 进模型', () => {
    const r = rig({ textChannel: true });
    const face = new GptLiveServerFace(r.deps);
    face.onInbound({ type: 'session.start', event_id: 'evt_bad', session: { model: 'gpt-live-1', audio: { format: { type: 'audio/pcm', rate: 8_000 } } } });
    expect(r.sent.at(-1)).toEqual({ type: 'error', error: { type: 'invalid_request_error', code: 'invalid_audio_format', message: expect.stringContaining('16000 / 24000') }, client_event_id: 'evt_bad' });
    expect(r.ends[0]).toMatchObject({ fatal: true, waitPeerCloseMs: 0 });
    expect(GPT_LIVE_ALLOWED_RATES).toEqual([16_000, 24_000]);
    expect(gptLiveErrorFrame('server_error', 'worker_busy', 'busy')).toEqual({ type: 'error', error: { type: 'server_error', code: 'worker_busy', message: 'busy' } });
    const r2 = rig({ textChannel: true });
    const face2 = new GptLiveServerFace(r2.deps);
    face2.onInbound({ type: 'session.start', event_id: 'e', session: { audio: { format: { type: 'audio/pcm', rate: 24_000 } } } });
    r2.core.emit({ kind: 'ready', sessionId: undefined });
    face2.onInbound({ type: 'session.thinking.append', event_id: 'evt_t', delegation_id: null, content: '正在查询…' });
    expect(r2.core.texts).toEqual(['正在查询…']);
    face2.stop('signal');
    expect(r2.sent.at(-1)).toMatchObject({ type: 'session.closed', reason: 'server_shutdown' });
  });
});

describe('eval-faces · 节拍器与缓冲', () => {
  it('OutputAudioBuffer：跨块按序取、不够补零、clear 丢弃', () => {
    const buffer = new OutputAudioBuffer(16_000);
    buffer.push(new Uint8Array([1, 2, 3]));
    buffer.push(new Uint8Array([4, 5]));
    expect(buffer.bufferedBytes).toBe(5);
    expect(buffer.pull(4)).toEqual({ frame: new Uint8Array([1, 2, 3, 4]), voicedBytes: 4 });
    expect(buffer.pull(4)).toEqual({ frame: new Uint8Array([5, 0, 0, 0]), voicedBytes: 1 });
    buffer.push(new Uint8Array(3_200));
    expect(buffer.bufferedMs).toBe(100);
    expect(buffer.clear()).toBe(3_200);
    expect(buffer.bufferedBytes).toBe(0);
  });

  it('FrameTicker：按绝对时刻调度不漂移；迟到只补一拍', () => {
    let now = 0;
    const timers: Array<{ fn: () => void; at: number }> = [];
    const ticks: number[] = [];
    const ticker = new FrameTicker({
      intervalMs: 100,
      onTick: (index) => ticks.push(index),
      now: () => now,
      setTimer: (fn, ms) => {
        const timer = { fn, at: now + ms };
        timers.push(timer);
        return timer as unknown as NodeJS.Timeout;
      },
      clearTimer: (timer) => {
        const index = timers.indexOf(timer as unknown as { fn: () => void; at: number });
        if (index >= 0) timers.splice(index, 1);
      },
    });
    const run = (until: number): void => {
      while (timers.length > 0 && timers[0]!.at <= until) {
        const timer = timers.shift()!;
        now = Math.max(now, timer.at);
        timer.fn();
      }
      now = until;
    };
    ticker.start();
    run(350);
    expect(ticks).toEqual([0, 1, 2]);
    expect(timers[0]!.at).toBe(400);
    // 事件循环卡 1 秒：只补一拍，然后按新起点继续
    now = 1_400;
    timers.shift()!.fn();
    expect(ticks).toHaveLength(4);
    expect(timers[0]!.at).toBe(1_500);
    ticker.stop();
    expect(timers).toHaveLength(0);
  });
});

describe('eval-faces · 协议 / 档位取值与 CLI', () => {
  it('命令行 > 环境变量 > 配置 > 默认；未知协议 / 非法档位名报错', () => {
    const config = { protocol: 'gpt_live' as const, profile: 'frontend-only' };
    expect(resolveEvalFaceOptions(evalBridgeConfigSpec.defaults, {})).toEqual({ ok: true, options: { protocol: 'eval_bridge_v1', profile: 'full' } });
    expect(resolveEvalFaceOptions(config, {})).toEqual({ ok: true, options: { protocol: 'gpt_live', profile: 'frontend-only' } });
    expect(resolveEvalFaceOptions(config, { CPM_EVAL_PROTOCOL: 'o5_semantic_v3', CPM_EVAL_PROFILE: 'duplex-only' })).toEqual({
      ok: true,
      options: { protocol: 'o5_semantic_v3', profile: 'duplex-only' },
    });
    expect(resolveEvalFaceOptions(config, { CPM_EVAL_PROTOCOL: 'o5_semantic_v3' }, { protocol: 'eval_bridge_v1', profile: 'custom.1' })).toEqual({
      ok: true,
      options: { protocol: 'eval_bridge_v1', profile: 'custom.1' },
    });
    expect(resolveEvalFaceOptions(config, {}, { protocol: 'bogus' })).toMatchObject({ ok: false, error: expect.stringContaining('bogus') });
    expect(resolveEvalFaceOptions(config, {}, { profile: 'Bad Name' })).toMatchObject({ ok: false, error: expect.stringContaining('不合法') });
  });

  it('CLI 解析 --protocol / --profile', () => {
    const args = parseEvalBridgeArgs(['--url', 'wss://h/bridge/v1/sessions/t', '--protocol', 'o5_semantic_v3', '--profile=duplex-only']);
    expect(args).toMatchObject({ protocol: 'o5_semantic_v3', profile: 'duplex-only', errors: [] });
    expect(parseEvalBridgeArgs(['--protocol']).errors).toEqual(['--protocol 缺少取值']);
  });
});
