/**
 * qwen-omni-realtime 方言：Qwen3.8 Omni Flash Realtime（DashScope Realtime API，带 function calling）。
 *
 * DashScope `wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3.8-omni-flash-realtime`：
 * - session.update 用 beta 形状：`modalities` / `voice` / `turn_detection` 平铺；
 * - 工具定义用嵌套 Chat 形状 `{type:'function',function:{…}}`，不发 tool_choice / parallel_tool_calls（Qwen-Omni Realtime 不支持）；
 * - 上行 16k PCM16 原样 `input_audio_buffer.append`，下行 24k PCM16：`response.audio.delta` / `response.audio_transcript.delta`。
 *
 * 与 O5 的差异（codec 抹平，bridge 只认内部 semantic 事件）：
 * - 上行不走 1 秒 unit：浏览器 16k 块到达即 `input_audio_buffer.append`（encodeAudioChunk）；input.append 编码为 null。
 * - 回合由服务端 VAD 决定：`response.done` → spoken.end(turn_eos)；口播中 `input_audio_buffer.speech_started` = 用户插话 →
 *   spoken.end(listen)，该 response 剩余音频丢弃（服务端 interrupt_response 会自行取消）。
 * - 工具调用：`response.function_call_arguments.done`（beta 不一定带 name → 从 output_item.added/done 补）→
 *   内部 response.tool_call.done（同一 call_id 只出一次）。
 * - 工具回填：`conversation.item.create(function_call_output)` + `response.create`（模型据结果开口）；
 *   回填是「【忽略】」时只闭合调用、不触发 response.create（不念）。有 response 在进行时 response.create 推迟到它 done 之后，
 *   避免 `conversation_already_has_active_response`。若旧工具调用之后服务端 VAD 已开始新一轮用户语音，
 *   旧 call_id 会被服务端判 `Unknown function call id`：此时改发 system 上下文消息（用户还在说话时不抢发 response.create，
 *   由 VAD 停顿后的自动回应带出结果）。
 * - 打断（input.interrupt，本方言没有 unit 级 force_listen）：进行中的 response 发 `response.cancel`，剩余音频本地丢弃；
 *   该 response 的 `response.done` 照常发 spoken.end（cancelled → listen），上层据此解除残留抑制。
 * - 会话建立：`session.created` 只记 id；`session.updated`（配置被接受）才上抛生命周期 created（ws-client 的 created 门控据此放行音频，
 *   配置被拒时绝不向错配置的会话推流）。created 之前的 error 帧 = 会话级失败（closed 上抛，原因原文不吞）；之后的 error 只落台账
 *   （Realtime API 的 error 帧多数是单条命令被拒，致命错误服务端会直接断开连接）。
 */
import type { O5ClientEvent, O5ServerEvent, ToolDefinition } from '@cpmo/protocol';
import { pcm16ToFloat32Base64 } from './pcm';
import { closedFromErrorFrame, type WireCodec, type WireDecodeResult } from './wire-dialect';
import { stripLongStrings } from './wire-dialect-gpt-live';

export const QWEN_OMNI_REALTIME_DIALECT = 'qwen-omni-realtime';

export const QWEN_OMNI_DEFAULT_MODEL = 'qwen3.8-omni-flash-realtime';
export const QWEN_OMNI_DEFAULT_VOICE = 'Tina';
export const QWEN_OMNI_DEFAULT_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime';
/** DashScope 输入转写模型（providerInputTranscription 打开时用）。 */
export const QWEN_OMNI_TRANSCRIPTION_MODEL = 'gummy-realtime-v1';
/** DashScope 下行默认 24k PCM16。 */
export const QWEN_OMNI_OUTPUT_SAMPLE_RATE = 24_000;

/** 回填「什么都不用说」（与 brain/reply-routing.ts 的 PIPE_IGNORE_ACK 同字面量；单测核对两者一致）。 */
export const REALTIME_IGNORE_MARKER = '【忽略】';

/** 用户在文本框键入（input.standalone origin=typed）→ 当作用户这句话。 */
export function realtimeTypedText(text: string): string {
  return text;
}
/** 后台提问 / 无管道通知（origin=prompt/notice）→ 要求转述。 */
export function realtimeNoticeText(text: string): string {
  return `（系统通知，请用一两句话转述给用户，不要逐字朗读）${text}`;
}
/** 后台进度（origin=progress）→ 只进上下文。 */
export function realtimeProgressText(text: string): string {
  return `（后台进度，仅供参考，不必念出）${text}`;
}

export interface QwenOmniRealtimeCodecOptions {
  /** 音色（'' / 缺省 = 默认 QWEN_OMNI_DEFAULT_VOICE）。 */
  voice?: string;
  /** 请求服务端输入转写（只落台账，委派原文由 bridge 自己的 ASR 提供）。 */
  inputTranscription?: boolean;
  /** 服务端 VAD 静音收尾时长（ms，0 / 缺省 = 服务端默认）。 */
  vadSilenceMs?: number;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** session.init 的文本段 → instructions（音频段 / MiniCPM-o 5.5 配方不上 wire）。 */
export function instructionsFromInit(event: Extract<O5ClientEvent, { type: 'session.init' }>): string {
  return event.system.segments
    .flatMap((segment) => (segment.kind === 'text' ? [segment.text.trim()] : []))
    .filter((segment) => segment !== '')
    .join('\n\n');
}

/** 内部工具定义 → DashScope 嵌套 Chat 形状（strict 不透传）。 */
export function toQwenRealtimeTool(tool: ToolDefinition): Record<string, unknown> {
  return {
    type: 'function',
    function: {
      name: tool.function.name,
      ...(tool.function.description !== undefined ? { description: tool.function.description } : {}),
      parameters: tool.function.parameters ?? { type: 'object', properties: {} },
    },
  };
}

export class QwenOmniRealtimeCodec implements WireCodec {
  readonly dialect = QWEN_OMNI_REALTIME_DIALECT;
  private readonly voice: string;
  private readonly inputTranscription: boolean;
  private readonly vadSilenceMs: number;
  private eventSeq = 0;
  private sessionId = '';
  /** session.updated 已到（配置被接受）。 */
  private configured = false;
  /** 有 response 在进行（response.created → response.done）。 */
  private responseActive = false;
  /** 当前 response 已被取消 / 被插话：剩余音频与字幕丢弃，直到它 done。 */
  private suppressing = false;
  /** 已向上层发过 spoken.delta、还没发 spoken.end。 */
  private turnOpen = false;
  /** 推迟的 response.create（有 response 在进行时回填 / 键入）。 */
  private pendingResponseCreate = false;
  /** call_id → 函数名（beta 形状的 arguments.done 不一定带 name）。 */
  private readonly callNames = new Map<string, string>();
  /** 已出过 tool_call.done 的 call_id（arguments.done 与 output_item.done 去重）。 */
  private readonly emittedCalls = new Set<string>();
  /** 用户音频回合序号：服务端 VAD 每次 speech_started 视为新一轮音频用户消息（旧 call_id 随之失效）。 */
  private audioTurnSeq = 0;
  /** 用户当前是否在说话（speech_started → speech_stopped）。 */
  private userSpeechActive = false;
  /** call_id → 发出该调用时的音频回合序号。 */
  private readonly callTurnSeq = new Map<string, number>();
  /** 大回填的 delta 切片缓冲。 */
  private readonly resultDeltas = new Map<string, string[]>();
  /** 待发的附加帧（ws-client drainFrames 取走）。 */
  private outbox: unknown[] = [];

  constructor(options: QwenOmniRealtimeCodecOptions = {}) {
    this.voice = options.voice?.trim() || QWEN_OMNI_DEFAULT_VOICE;
    this.inputTranscription = options.inputTranscription === true;
    this.vadSilenceMs = options.vadSilenceMs !== undefined && options.vadSilenceMs > 0 ? Math.round(options.vadSilenceMs) : 0;
  }

  private nextEventId(kind: string): string {
    this.eventSeq += 1;
    return `evt_${kind}_${this.eventSeq}`;
  }

  // ── 上行 ──

  encode(event: O5ClientEvent): unknown | null {
    switch (event.type) {
      case 'session.init':
        return this.sessionUpdate(instructionsFromInit(event), event.system.tools);
      case 'input.append':
        return null; // 音频走 encodeAudioChunk 实时直发
      case 'input.tool_result':
        return this.toolOutput(event.tool_call_id, event.result);
      case 'input.tool_result.delta': {
        const parts = this.resultDeltas.get(event.tool_call_id) ?? [];
        parts.push(event.delta);
        this.resultDeltas.set(event.tool_call_id, parts);
        return null;
      }
      case 'input.tool_result.done': {
        const parts = this.resultDeltas.get(event.tool_call_id) ?? [];
        this.resultDeltas.delete(event.tool_call_id);
        return this.toolOutput(event.tool_call_id, parts.join(''));
      }
      case 'input.standalone': {
        const origin = event.origin ?? 'typed';
        // 进度只进上下文：用 system 消息，别当成新的用户话轮（Qwen-Omni Realtime 在回填后的 response.create 会优先回应最近的 user 消息）
        if (origin === 'progress') return this.contextText(realtimeProgressText(event.text));
        return this.userText(origin === 'typed' ? realtimeTypedText(event.text) : realtimeNoticeText(event.text), true);
      }
      case 'input.interrupt': {
        // 本地先静音：剩余音频 / 字幕丢弃。保留 turnOpen：被取消的 response 收 done 时仍要发 spoken.end，
        // 上层 bridge 才能解除打断后的残留抑制（否则下一回合口播会一直被当成残留丢掉）
        if (!this.responseActive) {
          this.turnOpen = false;
          return null;
        }
        this.suppressing = true;
        return { type: 'response.cancel', event_id: this.nextEventId('cancel') };
      }
      default:
        return null; // input.tool_definition 等 O5 专属事件：本方言不支持会话内增量工具更新
    }
  }

  private sessionUpdate(instructions: string, tools: ToolDefinition[]): Record<string, unknown> {
    const turnDetection = {
      type: 'server_vad',
      ...(this.vadSilenceMs > 0 ? { silence_duration_ms: this.vadSilenceMs } : {}),
    };
    return {
      type: 'session.update',
      event_id: this.nextEventId('session'),
      session: {
        modalities: ['text', 'audio'],
        voice: this.voice,
        ...(instructions !== '' ? { instructions } : {}),
        turn_detection: turnDetection,
        ...(this.inputTranscription ? { input_audio_transcription: { model: QWEN_OMNI_TRANSCRIPTION_MODEL } } : {}),
        // tool_choice / parallel_tool_calls：Qwen-Omni Realtime 不支持，不发
        ...(tools.length > 0 ? { tools: tools.map(toQwenRealtimeTool) } : {}),
      },
    };
  }

  /** 回填 → function_call_output；非【忽略】再要一个 response（有 response 在进行时推迟到它 done）。 */
  private toolOutput(callId: string, result: string): Record<string, unknown> | null {
    const callTurn = this.callTurnSeq.get(callId);
    const ignored = result.trim() === REALTIME_IGNORE_MARKER;
    // 新用户音频回合开始后，旧 call_id 在服务端已不可回填（function_call_output 会被拒 Unknown function call id）：
    // 结果改走 system 上下文消息；用户仍在说话时由 VAD 停顿后的自动回应带出，不抢发 response.create。
    if (callTurn !== undefined && callTurn < this.audioTurnSeq) {
      if (ignored) return null;
      if (!this.userSpeechActive) this.requestResponse();
      const name = this.callNames.get(callId) ?? 'tool';
      return this.contextText(`（后台工具 ${name} 的结果，请尽快用一两句话转述给用户，不要逐字朗读）${result}`);
    }
    const frame = {
      type: 'conversation.item.create',
      event_id: this.nextEventId('tool'),
      item: { type: 'function_call_output', call_id: callId, output: result },
    };
    if (!ignored) this.requestResponse();
    return frame;
  }

  private userText(content: string, respond: boolean): Record<string, unknown> {
    const frame = {
      type: 'conversation.item.create',
      event_id: this.nextEventId('text'),
      item: { type: 'message', role: 'user', content: [{ type: 'input_text', text: content }] },
    };
    if (respond) this.requestResponse();
    return frame;
  }

  /** 进度等只进上下文的文本：用 system 消息，不触发回应。 */
  private contextText(content: string): Record<string, unknown> {
    return {
      type: 'conversation.item.create',
      event_id: this.nextEventId('context'),
      item: { type: 'message', role: 'system', content: [{ type: 'input_text', text: content }] },
    };
  }

  private requestResponse(): void {
    if (this.responseActive) {
      this.pendingResponseCreate = true;
      return;
    }
    this.outbox.push({ type: 'response.create', event_id: this.nextEventId('response') });
  }

  encodeAudioChunk(pcm16: Uint8Array): unknown | null {
    if (pcm16.length === 0) return null;
    return { type: 'input_audio_buffer.append', audio: Buffer.from(pcm16).toString('base64') };
  }

  drainFrames(): unknown[] {
    const frames = this.outbox;
    this.outbox = [];
    return frames;
  }

  // ── 下行 ──

  decode(raw: unknown): WireDecodeResult {
    if (raw === null || typeof raw !== 'object') return { events: [] };
    const frame = raw as Record<string, unknown>;
    const type = text(frame.type);
    switch (type) {
      case 'session.created':
        this.sessionId = text(record(frame.session).id) || this.sessionId;
        return { events: [], diagnostics: [stripLongStrings(frame) as Record<string, unknown>] };
      case 'session.updated': {
        if (this.configured) return { events: [], diagnostics: [stripLongStrings(frame) as Record<string, unknown>] };
        this.configured = true;
        this.sessionId = text(record(frame.session).id) || this.sessionId;
        return { events: [], lifecycle: { type: 'session.created', sessionId: this.sessionId, raw: stripLongStrings(frame) as Record<string, unknown> } };
      }
      case 'response.created':
        this.responseActive = true;
        this.suppressing = false;
        return { events: [] };
      case 'response.audio.delta':
        return { events: this.onAudio(text(frame.delta)) };
      case 'response.audio_transcript.delta':
      case 'response.output_text.delta':
      case 'response.text.delta': {
        const delta = text(frame.delta);
        if (delta === '' || this.suppressing) return { events: [] };
        this.turnOpen = true;
        return { events: [{ type: 'response.spoken.delta', text: delta }] };
      }
      case 'response.output_item.added':
      case 'response.output_item.done': {
        const item = record(frame.item);
        if (text(item.type) !== 'function_call') return { events: [] };
        const callId = text(item.call_id);
        const name = text(item.name);
        if (callId !== '' && name !== '') this.callNames.set(callId, name);
        if (type === 'response.output_item.done' && typeof item.arguments === 'string') {
          return { events: this.toolCall(callId, name, item.arguments) };
        }
        return { events: [] };
      }
      case 'response.function_call_arguments.done': {
        const callId = text(frame.call_id);
        const name = text(frame.name) || this.callNames.get(callId) || '';
        // 名字还不知道（极端乱序）：等 output_item.done 再出
        if (name === '') return { events: [], diagnostics: [stripLongStrings(frame) as Record<string, unknown>] };
        return { events: this.toolCall(callId, name, text(frame.arguments)) };
      }
      case 'input_audio_buffer.speech_started': {
        // 新一轮用户音频消息开始：此前的 pending 工具调用 call_id 失效；同时口播中用户开口 = 插话让位收尾
        this.userSpeechActive = true;
        this.audioTurnSeq += 1;
        if (!this.turnOpen) return { events: [], diagnostics: [frame] };
        this.turnOpen = false;
        if (this.responseActive) this.suppressing = true;
        return { events: [{ type: 'response.spoken.end', reason: 'listen' }], diagnostics: [frame] };
      }
      case 'conversation.item.input_audio_transcription.completed':
      case 'conversation.item.input_audio_transcription.delta':
      case 'input_audio_buffer.committed':
        return { events: [], diagnostics: [stripLongStrings(frame) as Record<string, unknown>] };
      case 'input_audio_buffer.speech_stopped':
        this.userSpeechActive = false;
        return { events: [], diagnostics: [stripLongStrings(frame) as Record<string, unknown>] };
      case 'response.done': {
        const status = text(record(frame.response).status);
        this.responseActive = false;
        const events: O5ServerEvent[] = [];
        if (this.turnOpen) {
          events.push({ type: 'response.spoken.end', reason: status === 'cancelled' ? 'listen' : 'turn_eos' });
          this.turnOpen = false;
        }
        this.suppressing = false;
        if (this.pendingResponseCreate) {
          this.pendingResponseCreate = false;
          this.outbox.push({ type: 'response.create', event_id: this.nextEventId('response') });
        }
        return { events, diagnostics: [stripLongStrings(frame) as Record<string, unknown>] };
      }
      case 'error': {
        const stripped = stripLongStrings(frame) as Record<string, unknown>;
        // 配置被接受之前的 error = 会话级失败（鉴权 / 模型名 / 配置不合法）：closed 上抛，原因原文不吞
        if (!this.configured) return { events: [], lifecycle: closedFromErrorFrame(stripped) };
        return { events: [], diagnostics: [stripped] };
      }
      default:
        // 回执（content_part / audio.done / rate_limits…）与未知帧：只落台账（去媒体）
        return { events: [], diagnostics: [stripLongStrings(frame) as Record<string, unknown>] };
    }
  }

  private toolCall(callId: string, name: string, args: string): O5ServerEvent[] {
    if (callId === '' || name === '' || this.emittedCalls.has(callId)) return [];
    this.emittedCalls.add(callId);
    this.callNames.set(callId, name);
    this.callTurnSeq.set(callId, this.audioTurnSeq);
    return [{ type: 'response.tool_call.done', tool_call_id: callId, name, args_raw: args.trim() === '' ? '{}' : args }];
  }

  private onAudio(encoded: string): O5ServerEvent[] {
    if (encoded === '' || this.suppressing) return [];
    let pcm16 = new Uint8Array(Buffer.from(encoded, 'base64'));
    if (pcm16.length % 2 !== 0) pcm16 = pcm16.subarray(0, pcm16.length - 1);
    if (pcm16.length === 0) return [];
    this.turnOpen = true;
    // DashScope 下行 24k PCM16 = 内部口径，只换成 f32le
    return [{ type: 'response.spoken.delta', text: '', audio: pcm16ToFloat32Base64(pcm16) }];
  }
}
