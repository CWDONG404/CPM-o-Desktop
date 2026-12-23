/**
 * O5 后端 wire 方言编解码层。
 *
 * o5-adapter 内部统一使用 semantic 事件模型（@cpmo/protocol o5-events），
 * 由 WireCodec 负责与具体后端方言互译（只对接真实部署）：
 * - semantic-v5：MiniCPM-o 5.5 实时协议（`/e/<端点>/v1/realtime` 部署；audio / omni 输入模式，
 *   init 音频走 ref_audio_lang、input.append 文档形、standalone_event 可用，见 SemanticV5Codec）；
 * - gpt-live：OpenAI GPT-Live（`/v1/live/sessions`，client 委派；见 wire-dialect-gpt-live.ts 的 GptLiveCodec）；
 * - moss-live：MOSS 实时语音（见 moss-live.ts）；
 * - qwen-omni-realtime：Qwen3.8 Omni Flash Realtime（DashScope Realtime API，function calling；见 wire-dialect-qwen-omni-realtime.ts）；
 * - gemini-live：Google Gemini Live API（BidiGenerateContent，function calling；见 wire-dialect-gemini-live.ts）。
 */
import { INPUT_SAMPLE_RATE, type O5ClientEvent, type O5ServerEvent, type SessionInitEvent } from '@cpmo/protocol';
import { wavBase64ToFloat32Base64 } from './init-audio';
// gpt-live 方言实现单独成文件（只在工厂里用到——运行期调用，循环引用无碍）
import { GptLiveCodec } from './wire-dialect-gpt-live';
import { MossLiveCodec, type MossLiveCodecOptions } from './moss-live';
import { QwenOmniRealtimeCodec } from './wire-dialect-qwen-omni-realtime';
import { GeminiLiveCodec } from './wire-dialect-gemini-live';

// ─────────────────────────────────────────────────────────────
// 编解码接口
// ─────────────────────────────────────────────────────────────

/** 方言侧生命周期事件（不属于 semantic 事件模型，单独通道上抛）。 */
export type WireLifecycleEvent =
  | { type: 'session.created'; sessionId: string; raw: Record<string, unknown> }
  | { type: 'session.closed'; reason: string; message?: string; raw: Record<string, unknown> }
  /** 网关排队帧（MiniCPM-o-Demo@cjp/o5-fc-dev gateway.py：session.queued /
   * session.queue_update / session.queue_done——worker 分配前先发排队进度，
   * 分配成功必发 queue_done）。phase='done' 前不应发 init（ws-client 门控）。
   * 进度字段见 decodeQueueFrame（网关给了、形状对才带）。 */
  | ({ type: 'session.queue'; phase: 'queued' | 'update' | 'done'; raw: Record<string, unknown> } & WireQueueProgress);

/** 网关排队进度（session.queued / queue_update 的有效字段；网关没给或形状不对的不带）。 */
export interface WireQueueProgress {
  /** 第几位（从 1 数；0 = 已分配）。 */
  position?: number;
  /** 网关估计还要等的秒数（0.1 秒精度；0 = 网关估不出）。 */
  estimatedWaitSeconds?: number;
  /** 队列里一共几个会话（含本会话）。 */
  queueLength?: number;
  /** 排队编号（只有 session.queued 带，queue_update 不带）。 */
  ticketId?: string;
}

/**
 * 网关排队帧 → 生命周期 session.queue（两种方言同口径）。字段照 gateway.py `_api_worker_passthrough_ws`：
 * - session.queued：`{position, estimated_wait_s, ticket_id, queue_length}`（入队且没有空闲 worker 时发一次）；
 * - session.queue_update：`{position, estimated_wait_s, queue_length}`（之后每 3 秒一条，不带 ticket_id）；
 * - session.queue_done：无字段（分配到 worker；有空闲 worker 时不发 queued，直接发它）。
 * position / queue_length 是非负整数、estimated_wait_s 是非负有限数、ticket_id 是非空字符串，形状不对的字段当没给。
 */
function decodeQueueFrame(frame: Record<string, unknown>): WireLifecycleEvent {
  const phase = frame.type === 'session.queued' ? 'queued' : frame.type === 'session.queue_update' ? 'update' : 'done';
  const count = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
  const seconds = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  const position = count(frame.position);
  const queueLength = count(frame.queue_length);
  const estimatedWaitSeconds = seconds(frame.estimated_wait_s);
  const ticketId = typeof frame.ticket_id === 'string' && frame.ticket_id.trim() !== '' ? frame.ticket_id.trim() : undefined;
  return {
    type: 'session.queue',
    phase,
    ...(position !== undefined ? { position } : {}),
    ...(estimatedWaitSeconds !== undefined ? { estimatedWaitSeconds } : {}),
    ...(queueLength !== undefined ? { queueLength } : {}),
    ...(ticketId !== undefined ? { ticketId } : {}),
    raw: frame,
  };
}

/** 前台模型自报的累计用量快照（gpt-live session.usage.updated / session.closed.usage——累计值，后一条覆盖前一条，不要相加）。 */
export interface WireUsageSnapshot {
  /** 会话累计计费秒数。 */
  seconds: number;
  /** 上下文窗口占用率（0..1；网关给了才带）。 */
  contextUsageRatio?: number;
  /** 来自 session.closed（会话最终用量）。 */
  final?: boolean;
}

export interface WireDecodeResult {
  /** 翻译出的内部（semantic）事件，0..n 个。 */
  events: O5ServerEvent[];
  /** 会话生命周期（created/closed）。 */
  lifecycle?: WireLifecycleEvent;
  /** 本帧携带的 sp_token（只存不用——红线 §14.3）。 */
  spTokens?: string[];
  /**
   * 不进语义事件模型、但要落 wire 台账的下行控制帧（命令回执 / 用量 / 命令被拒的 error / 用户字幕…）。
   * codec 保证不含媒体 base64（台账的 sanitize 只认 audio/pcm 等键名，gpt-live 的音频在 `delta` 键里）。
   */
  diagnostics?: Array<Record<string, unknown>>;
  /** 用量快照（adapter 落指标 / 台账）。 */
  usage?: WireUsageSnapshot;
}

export interface WireCodec {
  readonly dialect: string;
  /** 内部客户端事件 → wire 帧；null 表示该方言不发送此事件。 */
  encode(event: O5ClientEvent): unknown | null;
  /** wire 帧（已 JSON.parse）→ 解码结果。 */
  decode(raw: unknown): WireDecodeResult;
  /**
   * 可选：方言自带实时音频通道（gpt-live / 第三方 provider / moss-live）——浏览器 16k PCM16 块到达即编码直发，不等 1 秒 unit；
   * 实现了它的方言 input.append 必须编码为 null（unit 照分帧，只服务 UI 时钟 / 录音 / unit.tick，不重复上 wire）。
   * 返回 null = 本块不发（空块）；返回数组 = 本块拆成多帧（moss-live 的 tagged-v1 20ms 帧，元素可为 Uint8Array 二进制帧）。
   */
  encodeAudioChunk?(pcm16: Uint8Array): unknown | null;
  /**
   * 可选：关闭握手帧（gpt-live session.close）。ws-client 主动关闭时若会话已建立就先发它，
   * 最多等 closeHandshakeTimeoutMs 收到生命周期 session.closed（拿最终用量）再断开 socket。
   */
  encodeClose?(): unknown | null;
  /**
   * 可选：同一事件的二进制上行（moss-live tagged-v1）。JSON encode 返回 null 时仍会发送这些帧；
   * 缺省方言没有二进制通道。
   */
  encodeBinary?(event: O5ClientEvent): Uint8Array[] | null;
  /** 可选：二进制下行（moss-live 的 48kHz PCM）。缺省方言忽略二进制帧。 */
  decodeBinary?(data: Uint8Array): WireDecodeResult;
  /** 可选：WS open 后、冲刷 outbox 之前发出的握手首帧（moss-live attach_session）。 */
  onOpen?(): unknown[] | null;
  /** 可选：取走状态机产出的回帧（moss-live 的 session.update / media.mode / 播放回执）。 */
  drainFrames?(): unknown[];
}

/** 参数流原文累计上限（只用于放弃时尽力解析工具名，不做执行依据）。 */
const ABORT_ARGS_TEXT_MAX_CHARS = 512;
/** 已检出完整调用的 id 记忆上限（判定 abort 发生在参数闭合之前还是之后）。 */
const COMPLETED_CALLS_MAX = 256;
/** v5 codec 记住的 started unit_index → input_id 上限（one-in-flight 下同时只有 1 条；留余量给服务端多报的 started）。 */
const STARTED_INPUT_IDS_MAX = 64;

/** 网关 error 帧没带 code 时的 closed 原因。 */
const ERROR_FRAME_DEFAULT_REASON = 'backend_error';

/**
 * 网关顶层 error 帧 → 生命周期 session.closed。
 * 真机形状（modeling.o5 Gateway 1.0.0-alpha.2）：`{"type":"error","error":{"code":"session_failed"|"worker_busy"|
 * "queue_full","message":"…","type":"server_error"}}`，随后网关关连接（1000 / 1013）。reason=error.code，
 * message=error.message；旧形状（error 是字符串 / 顶层 message）也收，实在取不出原因就带整帧原文——绝不吞。
 */
export function closedFromErrorFrame(frame: Record<string, unknown>): WireLifecycleEvent {
  const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined);
  const detail = typeof frame.error === 'object' && frame.error !== null ? (frame.error as Record<string, unknown>) : {};
  const message = text(detail.message) ?? text(frame.error) ?? text(frame.message) ?? JSON.stringify(frame);
  return { type: 'session.closed', reason: text(detail.code) ?? ERROR_FRAME_DEFAULT_REASON, message, raw: frame };
}

/** 从参数流原文尽力解析工具名（真机 `<function name="x">…`；兼容 JSON {"name":"x"}）。 */
export function toolNameFromArgsText(text: string): string | undefined {
  const tagged = /<function\s+name="([^"]+)"/.exec(text);
  if (tagged?.[1] !== undefined) return tagged[1];
  const json = /"name"\s*:\s*"([^"]+)"/.exec(text);
  return json?.[1];
}

/**
 * semantic-v5 方言：MiniCPM-o 5.5 Realtime API v5（部署形如 `https://<主机>:<端口>/e/<端点>/v1/realtime?mode=audio`）。
 *
 * - session.init：`{type:'session.init', payload:{protocol_version:'5', input_mode:'audio'|'omni', …}}`
 *   （fields 由 buildInit 产出）。fc_duplex=false 时保持兼容垫片：额外带 `system_prompt` 与 `voice` 字段。
 * - input.append：文档形 `{input:{input_id, audio_base64, sample_rate:16000, force_listen?, video_frames?, max_slice_nums?}}`
 *   （内部 audio → wire audio_base64，其余可选字段原样）。audio 模式不带 video_frames，omni 模式每拍恰一帧（否则抛错）。
 * - input.tool_result：content 直接是字符串；delta / done / tool_definition 同文档形。
 * - input.standalone（内部）→ `{type:'input.standalone_event', content, event_id:'<origin>-<seq>'}`（origin 缺省 typed，
 *   seq 每连接从 1 递增）；回执在下一 unit 的 response.unit.started.standalone_events（解码时透出，不作控制依据）。
 *   **本连接 init 是 fc_duplex=false（或还没发 init）时编码为 null**。
 * - input.interrupt：null（打断走下一拍 force_listen）。
 * - 结束会话：encodeClose → `{type:'session.close'}`。
 *
 * 下行帧（unit 四件套 / think / tool_call / spoken / 排队帧 / error 帧）解码：
 * `response.unit.committed` 不带 input_id（真机形状）时按 unit_index 取 `response.unit.started` 报过的 id 补上；
 * `response.unit.started` 同时记录 unit_index → input_id 并透出 standalone_events 回执。
 *
 * codec 每连接一实例（buildTransport 重建）：fc 状态、standalone 序号与 unit 映射都是本连接的。
 */
export class SemanticV5Codec implements WireCodec {
  readonly dialect: string = 'semantic-v5';
  /** 本连接已发 init 的 fc_duplex（undefined = 还没发 init）。 */
  private initFcDuplex: boolean | undefined;
  /** 本连接已发出的 standalone_event 个数（event_id 序号）。 */
  private standaloneSeq = 0;
  /** 本连接输入模式（session.init 决定；audio 模式拒收 video_frames，omni 模式每拍恰一帧）。 */
  private inputMode: 'audio' | 'omni' | undefined;
  /** response.unit.started 报的 unit_index → input_id（committed 补 id 用；one-in-flight 下同时只有 1 条在用，上限防泄漏）。 */
  private readonly startedInputIds = new Map<number, string>();
  /** 每连接一实例：参数流原文（放弃时解析工具名）。 */
  private readonly argsText = new Map<string, string>();
  /** 已译出完整 done 的调用（id → 工具名）：之后再来 abort 即 stage=executing。 */
  private readonly completedCalls = new Map<string, string>();

  encode(event: O5ClientEvent): unknown | null {
    switch (event.type) {
      case 'session.init': {
        this.initFcDuplex = event.fc_duplex;
        this.inputMode = event.input_mode ?? 'audio';
        const { type: _type, ...payload } = event;
        const init = { ...payload, protocol_version: '5', input_mode: this.inputMode };
        return { type: 'session.init', payload: event.fc_duplex ? init : { ...init, ...plainVoiceShim(event) } };
      }
      case 'input.append': {
        const frames = event.input.video_frames;
        if (this.inputMode === 'audio' && frames !== undefined) {
          throw new Error('semantic-v5 audio input must not include video frames');
        }
        if (this.inputMode === 'omni' && frames?.length !== 1) {
          throw new Error('semantic-v5 omni input requires exactly one video frame per unit');
        }
        // 文档形：audio → audio_base64 + sample_rate；顶层 input_id 仍是本地 ACK 字段，不上 wire
        const { audio, input_id: inputId, ...optional } = event.input;
        return { type: 'input.append', input: { input_id: inputId, audio_base64: audio, sample_rate: INPUT_SAMPLE_RATE, ...optional } };
      }
      case 'input.tool_result':
        return { type: 'input.tool_result', tool_call_id: event.tool_call_id, content: event.result };
      case 'input.tool_result.delta':
        return {
          type: 'input.tool_result.delta',
          tool_call_id: event.tool_call_id,
          delta: event.delta,
        };
      case 'input.tool_result.done':
        return { type: 'input.tool_result.done', tool_call_id: event.tool_call_id };
      case 'input.standalone': {
        if (this.initFcDuplex !== true) return null;
        this.standaloneSeq += 1;
        const origin = event.origin ?? 'typed';
        return { type: 'input.standalone_event', content: event.text, event_id: event.event_id ?? `${origin}-${this.standaloneSeq}` };
      }
      case 'input.tool_definition':
        return { type: event.type, action: event.action, tool: event.tool };
      case 'input.interrupt':
        return null;
      default:
        return event;
    }
  }

  /** 关闭握手（`{"type":"session.close"}` → 服务端回 session.closed 后关连接）。 */
  encodeClose(): unknown {
    return { type: 'session.close' };
  }

  decode(raw: unknown): WireDecodeResult {
    const result = this.decodeFrame(raw);
    const metrics = (raw as { metrics?: unknown } | null)?.metrics;
    if (metrics !== null && typeof metrics === 'object' && !Array.isArray(metrics) &&
        !result.events.some((event) => 'metrics' in event)) {
      if (result.events.length) {
        const index = result.events.length - 1;
        result.events[index] = { ...result.events[index]!, metrics } as O5ServerEvent;
      } else if (!result.lifecycle) {
        result.events.push({ type: 'response.context.usage', metrics: metrics as Record<string, unknown>, boundary: false });
      }
    }
    const frame = raw as { type?: unknown; input_id?: unknown; unit_index?: unknown } | null;
    const unitIndex = frame?.unit_index;
    const indexed = typeof unitIndex === 'number' && Number.isInteger(unitIndex) && unitIndex >= 0;
    if (frame?.type === 'response.unit.committed') {
      // committed 不带 input_id（真机形状）：按 unit_index 取 started 报过的 id 补上——ACK 队列据此释放 in-flight
      const hasId = typeof frame.input_id === 'string' && frame.input_id !== '';
      const inputId = indexed ? this.startedInputIds.get(unitIndex) : undefined;
      if (indexed) this.startedInputIds.delete(unitIndex);
      if (hasId || inputId === undefined) return result;
      result.events = result.events.map((event) => (event.type === 'response.unit.committed' ? { ...event, input_id: inputId } : event));
      return result;
    }
    if (frame?.type !== 'response.unit.started') return result;
    if (indexed && typeof frame.input_id === 'string' && frame.input_id !== '') {
      this.startedInputIds.set(unitIndex, frame.input_id);
      while (this.startedInputIds.size > STARTED_INPUT_IDS_MAX) {
        this.startedInputIds.delete(this.startedInputIds.keys().next().value as number);
      }
    }
    return result;
  }

  private decodeFrame(raw: unknown): WireDecodeResult {
    const frame = raw as { type?: unknown; [key: string]: unknown };
    if (frame === null || typeof frame !== 'object') {
      return { events: [raw as O5ServerEvent] };
    }
    switch (frame.type) {
      case 'session.created':
        return {
          events: [],
          lifecycle: {
            type: 'session.created',
            sessionId: String(frame.session_id ?? ''),
            raw: frame as Record<string, unknown>,
          },
        };
      case 'session.closed': {
        const diagnostic = frame.diagnostic as { message?: unknown } | undefined;
        const message = typeof diagnostic?.message === 'string' ? diagnostic.message : undefined;
        return {
          events: [],
          lifecycle: {
            type: 'session.closed',
            reason: String(frame.reason ?? ''),
            ...(message !== undefined ? { message } : {}),
            raw: frame as Record<string, unknown>,
          },
        };
      }
      // 网关排队帧（gateway.py：分配 worker 前发 queued/queue_update 进度，分配成功必发 queue_done）
      case 'session.queued':
      case 'session.queue_update':
      case 'session.queue_done':
        return { events: [], lifecycle: decodeQueueFrame(frame as Record<string, unknown>) };
      case 'response.unit.started': {
        const toolEvents = Array.isArray(frame.tool_events) ? (frame.tool_events as Array<Record<string, unknown>>) : [];
        return {
          events: [
            {
              type: 'response.unit.started',
              input_id: typeof frame.input_id === 'string' ? frame.input_id : null,
              unit_index: Number(frame.unit_index ?? 0),
              tool_events: toolEvents.map((entry) => ({
                type: String(entry.type ?? ''),
                tool_call_id: String(entry.tool_call_id ?? ''),
              })),
              ...(Array.isArray(frame.standalone_events) ? { standalone_events: frame.standalone_events
                .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === 'object')
                .map((entry) => ({ event_id: String(entry.event_id ?? '') })) } : {}),
            },
          ],
        };
      }
      case 'response.non_spoken.end':
        return {
          events: [
            {
              type: 'response.non_spoken.end',
              unit_index: Number(frame.unit_index ?? 0),
              reason: String(frame.reason ?? 'eos') as 'eos' | 'no_action' | 'budget_reached',
            },
          ],
        };
      case 'response.tool_call.begin':
        return { events: [] };
      case 'response.tool_call.delta': {
        if (Array.isArray(frame.steps)) {
          const text = (frame.steps as Array<Record<string, unknown>>)
            .filter((step) => step.kind === 'text')
            .map((step) => String(step.text ?? ''))
            .join('');
          if (text === '') return { events: [] }; // 纯 pending 批：无增量文本
          this.noteArgsText(String(frame.tool_call_id ?? ''), text);
          return {
            events: [
              {
                type: 'response.tool_call.delta',
                tool_call_id: String(frame.tool_call_id ?? ''),
                args_delta: text,
              },
            ],
          };
        }
        if (typeof frame.args_delta === 'string') this.noteArgsText(String(frame.tool_call_id ?? ''), frame.args_delta);
        return { events: [raw as O5ServerEvent] };
      }
      case 'response.tool_call.abort':
        return { events: [this.abortedEvent(frame, 'abort', typeof frame.reason === 'string' ? frame.reason : 'aborted')] };
      case 'response.think.begin':
      case 'response.think.end':
        return {
          events: [
            {
              type: frame.type,
              ...(typeof frame.unit_index === 'number' ? { unit_index: frame.unit_index } : {}),
            },
          ],
        };
      case 'response.think.delta': {
        const delta = Array.isArray(frame.steps)
          ? (frame.steps as Array<Record<string, unknown>>)
              .filter((step) => step.kind === 'text')
              .map((step) => String(step.text ?? ''))
              .join('')
          : typeof frame.delta === 'string'
            ? frame.delta
            : typeof frame.text === 'string'
              ? frame.text
              : '';
        if (delta === '') return { events: [] };
        return {
          events: [
            {
              type: 'response.think.delta',
              delta,
              ...(typeof frame.unit_index === 'number' ? { unit_index: frame.unit_index } : {}),
            },
          ],
        };
      }
      case 'response.tool_call.done': {
        const call = frame.call as { name?: unknown; arguments?: unknown } | undefined;
        if (call !== undefined && frame.error === undefined) {
          const args = call.arguments;
          const toolCallId = String(frame.tool_call_id ?? '');
          this.noteCompleted(toolCallId, String(call.name ?? ''));
          return {
            events: [
              {
                type: 'response.tool_call.done',
                tool_call_id: toolCallId,
                name: String(call.name ?? ''),
                args_raw: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
              },
            ],
          };
        }
        if (frame.error !== undefined) return { events: [this.abortedEvent(frame, 'done_error', String(frame.error))] };
        return { events: [raw as O5ServerEvent] };
      }
      case 'response.spoken.delta': {
        if (Array.isArray(frame.steps) || typeof frame.audio === 'string') {
          const steps = Array.isArray(frame.steps) ? (frame.steps as Array<Record<string, unknown>>) : [];
          const text = steps
            .filter((step) => step.kind === 'text')
            .map((step) => String(step.text ?? ''))
            .join('');
          const audio = typeof frame.audio === 'string' ? frame.audio : undefined;
          if (text === '' && audio === undefined) return { events: [] };
          return {
            events: [
              {
                type: 'response.spoken.delta',
                text,
                ...(audio !== undefined ? { audio } : {}),
                ...(typeof frame.unit_index === 'number' ? { unit_index: frame.unit_index } : {}),
              },
            ],
          };
        }
        return { events: [raw as O5ServerEvent] };
      }
      case 'error':
        return { events: [], lifecycle: closedFromErrorFrame(frame) };
      default:
        return { events: [raw as O5ServerEvent] };
    }
  }

  /** 两种放弃形态 → 内部 aborted 事件（stage 按本连接是否已译出过该调用的完整 done 判定）。 */
  private abortedEvent(frame: Record<string, unknown>, source: 'abort' | 'done_error', reason: string): O5ServerEvent {
    const toolCallId = String(frame.tool_call_id ?? '');
    const completedName = this.completedCalls.get(toolCallId);
    const stage = completedName !== undefined && source === 'abort' ? 'executing' : 'args';
    const name = completedName ?? toolNameFromArgsText(this.argsText.get(toolCallId) ?? '');
    this.argsText.delete(toolCallId);
    return {
      type: 'response.tool_call.aborted',
      tool_call_id: toolCallId,
      stage,
      reason: reason.trim() === '' ? 'aborted' : reason,
      source,
      ...(name !== undefined && name !== '' ? { name } : {}),
      ...(typeof frame.unit_index === 'number' ? { unit_index: frame.unit_index } : {}),
    };
  }

  private noteArgsText(toolCallId: string, text: string): void {
    if (toolCallId === '') return;
    const previous = this.argsText.get(toolCallId) ?? '';
    if (previous.length >= ABORT_ARGS_TEXT_MAX_CHARS) return;
    this.argsText.set(toolCallId, `${previous}${text}`.slice(0, ABORT_ARGS_TEXT_MAX_CHARS));
  }

  private noteCompleted(toolCallId: string, name: string): void {
    this.argsText.delete(toolCallId);
    if (toolCallId === '') return;
    this.completedCalls.set(toolCallId, name);
    while (this.completedCalls.size > COMPLETED_CALLS_MAX) {
      const oldest = this.completedCalls.keys().next().value as string;
      this.completedCalls.delete(oldest);
    }
  }
}

/** Non-FC compatibility shim; invalid WAV only omits the corresponding voice field. */
function plainVoiceShim(event: SessionInitEvent): Record<string, unknown> {
  const systemPrompt = event.system.segments
    .filter((segment): segment is Extract<typeof segment, { kind: 'text' }> => segment.kind === 'text')
    .map((segment) => segment.text)
    .join('');
  const float32 = (data: string | undefined): string | undefined => {
    if (data === undefined) return undefined;
    try {
      return wavBase64ToFloat32Base64(data);
    } catch {
      return undefined;
    }
  };
  const refAudio = event.system.segments.find(
    (segment): segment is Extract<typeof segment, { kind: 'audio' }> => segment.kind === 'audio' && segment.audio.source === 'base64',
  );
  const ref = float32(refAudio?.audio.source === 'base64' ? refAudio.audio.data : undefined);
  const tts = float32(event.tts_prompt_audio?.source === 'base64' ? event.tts_prompt_audio.data : undefined);
  const voice = { ...(ref !== undefined ? { ref_audio_base64: ref } : {}), ...(tts !== undefined ? { tts_ref_audio_base64: tts } : {}) };
  return { system_prompt: systemPrompt, ...(Object.keys(voice).length > 0 ? { voice } : {}) };
}

/** 方言名 → codec 工厂（配置中心 o5-adapter.dialect 的取值域）。 */
export const WIRE_DIALECTS = [
  'semantic-v5',
  'gpt-live',
  'moss-live',
  'gemini-live',
  'qwen-omni-realtime',
] as const;
export type WireDialect = (typeof WIRE_DIALECTS)[number];

/**
 * 第三方前台模型 provider（带 function calling 的实时语音 API）：O5 以外的前台模型统一走这层——
 * 工具面随 init 下发、回填走 function_call_output / toolResponse，音频块直发（encodeAudioChunk），没有 ACK / 网关排队 / MiniCPM-o 5.5 配方。
 * 各 provider 的参数与差异见 docs/frontend-providers.md。
 */
export const THIRD_PARTY_REALTIME_DIALECTS = ['gemini-live', 'qwen-omni-realtime', 'moss-live'] as const;
export type ThirdPartyRealtimeDialect = (typeof THIRD_PARTY_REALTIME_DIALECTS)[number];

export function isThirdPartyRealtimeDialect(dialect: string): dialect is ThirdPartyRealtimeDialect {
  return (THIRD_PARTY_REALTIME_DIALECTS as readonly string[]).includes(dialect);
}

/** O5 semantic 方言（MiniCPM-o 5.5 实时协议）。 */
export const SEMANTIC_DIALECTS = ['semantic-v5'] as const;
export type SemanticDialect = (typeof SEMANTIC_DIALECTS)[number];

/** 方言判断收口：MiniCPM-o 5.5 前台协议。 */
export function isSemanticDialect(dialect: string): dialect is SemanticDialect {
  return dialect === 'semantic-v5';
}

/** 无 ACK 帧的方言（选择时必须旁路 one-in-flight——红线 §14.2）。 */
export const DIALECTS_WITHOUT_ACK: readonly WireDialect[] = ['gpt-live', 'moss-live', ...THIRD_PARTY_REALTIME_DIALECTS];

/** 走网关排队帧（session.queued/queue_done）的方言（队列门控默认开启）。 */
export const DIALECTS_WITH_QUEUE_GATE: readonly WireDialect[] = ['semantic-v5'];

/**
 * 支持 input.standalone（键入文字直达语音模型）的方言：
 * semantic-v5 编码成 input.standalone_event（只在 fc_duplex=true 的会话——见 DIALECTS_STANDALONE_NEEDS_FC）；
 * gpt-live 按 origin 译成 instructions / commentary / thinking.append；
 * gemini-live / qwen-omni-realtime 译成用户文本帧；moss-live 没有独立文本通道（不发）。
 * 这里只是「方言能不能」；要不要发另由总开关 `o5-adapter.standaloneEnabled`（默认开）决定——adapter.textChannelSupported = 开关 × 方言。
 */
export const DIALECTS_WITH_STANDALONE: readonly WireDialect[] = ['semantic-v5', 'gpt-live', 'gemini-live', 'qwen-omni-realtime'];

/** standalone 只在工具调用开着（init fc_duplex=true）的会话可用的方言。 */
export const DIALECTS_STANDALONE_NEEDS_FC: readonly WireDialect[] = ['semantic-v5'];

/** 会话建立（session.created / gpt-live session.started）之前不推流的方言（ws-client holdInputUntilCreated）。 */
export const DIALECTS_HOLD_INPUT_UNTIL_CREATED: readonly WireDialect[] = [
  'semantic-v5',
  'gpt-live',
  'moss-live',
  ...THIRD_PARTY_REALTIME_DIALECTS,
];

/**
 * 方言能力（bridge / 体检据此分支，别在调用方散落方言名比较）。
 */
export interface DialectCapabilities {
  /**
   * 前台模型自己调前台工具（function calling 工具面随 init 下发）。false = 前台模型没有工具：委派走方言自带通道
   * （gpt-live client 委派 → 内部 delegate_task），init 不带工具、任务段不拼工具提示 / 委派协议。
   */
  foregroundTools: boolean;
  /** 有 unit 级 force_listen（bridge 打断 / 回填后开口兜底依赖）。false = 打断改发 input.interrupt。 */
  forceListen: boolean;
  /** 回填会被前台模型自动转述（gpt-live commentary）：bridge 不加回填口播指令包装、不起开口兜底。 */
  narratesBackfill: boolean;
  /** 支持视频输入（video 媒体模式）。 */
  video: boolean;
  /** 支持会话切换（session-rotation 换代续聊）。 */
  rotation: boolean;
  /** MiniCPM-o 5.5 专属配置（训练壳 / checkpoint profile / unit 策略…）对该方言有意义。 */
  o5Native: boolean;
}

const O5_CAPABILITIES: DialectCapabilities = {
  foregroundTools: true,
  forceListen: true,
  narratesBackfill: false,
  video: true,
  rotation: true,
  o5Native: true,
};

/**
 * 第三方实时语音 provider：前台模型自己调工具（function calling），回填由 bridge 包口播指令后交给模型转述；
 * 打断走 input.interrupt（codec 译成 response.cancel / 本地丢弃）；视频与会话切换暂不支持（先只接音频）。
 * MOSS-Live 复用同一框架，但保留既有 tagged-v1 视频输入（camera/screen JPEG），单独声明能力。
 */
const THIRD_PARTY_REALTIME_CAPABILITIES: DialectCapabilities = {
  foregroundTools: true,
  forceListen: false,
  narratesBackfill: false,
  video: false,
  rotation: false,
  o5Native: false,
};

export const DIALECT_CAPABILITIES: Readonly<Record<WireDialect, DialectCapabilities>> = {
  'semantic-v5': O5_CAPABILITIES,
  'gpt-live': {
    foregroundTools: false,
    forceListen: false,
    narratesBackfill: true,
    video: false,
    rotation: false,
    o5Native: false,
  },
  // 直连 ruiyu MOSS-Live：前台模型自己调工具（session.tools 扁平声明 + function_call_output 回填）；
  // 视频由 media.mode / video.state 切换，连接 URL 不能追加 mode=video。
  'moss-live': {
    foregroundTools: true,
    forceListen: false,
    narratesBackfill: false,
    video: true,
    rotation: false,
    o5Native: false,
  },
  'gemini-live': THIRD_PARTY_REALTIME_CAPABILITIES,
  'qwen-omni-realtime': THIRD_PARTY_REALTIME_CAPABILITIES,
};

/** 方言能力（未知方言名按 MiniCPM-o 口径）。 */
export function dialectCapabilities(dialect: string): DialectCapabilities {
  return DIALECT_CAPABILITIES[dialect as WireDialect] ?? O5_CAPABILITIES;
}

/** codec 构造参数（只对用得上的方言生效）。 */
export interface WireCodecOptions extends MossLiveCodecOptions {
  /** gpt-live：session.start.session.model（o5-adapter.liveModel）。 */
  liveModel?: string;
  /** gpt-live：音色（o5-adapter.liveVoice）。 */
  liveVoice?: string;
  /** 第三方 provider（gemini-live / qwen-omni-realtime）：模型名（o5-adapter.providerModel，'' = 各家默认）。 */
  providerModel?: string;
  /** 第三方 provider：音色（o5-adapter.providerVoice，'' = 各家默认）。 */
  providerVoice?: string;
  /** 第三方 provider：请求服务端输入转写（o5-adapter.providerInputTranscription）。 */
  providerInputTranscription?: boolean;
  /** 第三方 provider：服务端 VAD 静音收尾时长 ms（o5-adapter.providerVadSilenceMs，0 = 服务端默认）。 */
  providerVadSilenceMs?: number;
  /** gemini-live：工具声明成 NON_BLOCKING（o5-adapter.geminiNonBlockingTools）。 */
  geminiNonBlockingTools?: boolean;
}

export function createWireCodec(dialect: WireDialect, options: WireCodecOptions = {}): WireCodec {
  if (dialect === 'semantic-v5') return new SemanticV5Codec();
  if (dialect === 'gpt-live') {
    return new GptLiveCodec({
      ...(options.liveModel !== undefined ? { model: options.liveModel } : {}),
      ...(options.liveVoice !== undefined ? { voice: options.liveVoice } : {}),
    });
  }
  if (dialect === 'moss-live') return new MossLiveCodec(options);
  if (dialect === 'qwen-omni-realtime') {
    return new QwenOmniRealtimeCodec({
      ...(options.providerVoice !== undefined ? { voice: options.providerVoice } : {}),
      ...(options.providerInputTranscription !== undefined ? { inputTranscription: options.providerInputTranscription } : {}),
      ...(options.providerVadSilenceMs !== undefined ? { vadSilenceMs: options.providerVadSilenceMs } : {}),
    });
  }
  return new GeminiLiveCodec({
    ...(options.providerModel !== undefined ? { model: options.providerModel } : {}),
    ...(options.providerVoice !== undefined ? { voice: options.providerVoice } : {}),
    ...(options.providerInputTranscription !== undefined ? { inputTranscription: options.providerInputTranscription } : {}),
    ...(options.providerVadSilenceMs !== undefined ? { vadSilenceMs: options.providerVadSilenceMs } : {}),
    ...(options.geminiNonBlockingTools !== undefined ? { nonBlockingTools: options.geminiNonBlockingTools } : {}),
  });
}
