/**
 * O5 后端 wire 方言编解码层。
 *
 * o5-adapter 内部统一使用 semantic v3 事件模型（@cpmo/protocol o5-events），
 * 由 WireCodec 负责与具体后端方言互译（只对接真实部署）：
 * - semantic-v3：真机/网关直连（`{type,payload}` init 信封 + `{type,input}` 容器，
 *   见 SemanticV3Codec 注释；下行摊平帧原样透传；会话级关工具调用时部署回的
 *   realtime-plain 下行帧委托 RealtimePlainCodec 解码）；
 * - semantic-v4：MiniCPM-o 5.5 Realtime API v4（`/e/<端点>/v1/realtime` 部署；init 音频 base64 WAV、append 改文档形、
 *   standalone_event 可用，见 SemanticV4Codec；下行与 v3 完全一致，解码继承 v3）；
 * - realtime-plain：MiniCPM-o-Demo examples/realtime 简单实时协议（见 RealtimePlainCodec）；
 * - gpt-live：OpenAI GPT-Live（`/v1/live/sessions`，client 委派；见 wire-dialect-gpt-live.ts 的 GptLiveCodec）；
 * - qwen-omni-realtime：Qwen3.8 Omni Flash Realtime（DashScope Realtime API，function calling；见 wire-dialect-qwen-omni-realtime.ts）；
 * - gemini-live：Google Gemini Live API（BidiGenerateContent，function calling；见 wire-dialect-gemini-live.ts）。
 *
 * 红线关联（§14.2）：realtime-plain 无 ACK 事件，选择该方言时 o5-adapter 必须旁路
 * one-in-flight（否则首 unit 之后全部滞留、永久卡死）。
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
  /** 翻译出的内部（semantic v3）事件，0..n 个。 */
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

/** semantic-v3 方言：真机/网关直连（训练平台 `/v1/realtime` → worker → backend）。
 *
 * 2026-08-31 对齐 MiniCPM-o-Demo 的 o5-fc-dev 分支真机 wire（此前按 Go 版服务端
 * 的 v3 文档原样透传内部事件，真端点报 `session.init must carry an object payload`）：
 *
 * - session.init：v3 字段必须全部嵌进 `payload` 信封
 *   （MiniCPM-o-Demo worker.py `_init_payload()`：只读 `message["payload"]`；
 *    docs/fc-duplex/semantic-realtime-api-v3.md 顶部示例同形；
 *    runtime/backend_client.py `init()` 亦以 `{type,payload}` 转发给 /backend）。
 * - input.append：只发 `{type, input}` 容器（worker.py `_input_payload()` 只读
 *   `message["input"]`；input_id 在容器内——内部事件顶层 input_id 是 ACK 队列
 *   自用字段，不上 wire）。
 * - input.tool_result：结果走 `content` 文本项数组
 *   （py_backend/fc_duplex_runtime.py `queue_tool_result()` 读
 *    `payload.get("content", payload.get("contents"))` 后 `_contents_to_text`
 *    拼接 text 项；直接发内部的 `result` 字符串字段会被丢弃）。
 * - input.tool_result.delta：`delta` 为纯字符串（`queue_tool_result_delta()`
 *   直接收集 delta，done 时 `_contents_to_text(deltas)` 逐项 str 拼接）。
 * - input.standalone：真机 worker 不支持（worker.py client_to_backend 对未知
 *   type 直接 raise "unsupported runtime message type"，会杀会话）——不发送。
 *
 * 服务端事件（response.*）由 worker `_event_payload()` 摊平为顶层帧下发；
 * 2026-08-31 二次对齐真机新形状（py_backend/fc_duplex_runtime.py，代码为准）：
 * - response.unit.started / response.non_spoken.end → 内部同名事件；
 * - response.tool_call.begin 无 name（不译）、delta 走 steps 批、done 带
 *   call:{name,arguments}（错误帧带 error 无 call，不产生内部 done）；
 * - response.spoken.delta 文本走 steps 批 → 归一化为内部 {text, audio?}；
 * - 工具调用被放弃的两种 wire 形态——`response.tool_call.abort`（协议 §4.4）与 done 错误帧
 *   （error='aborted' / 解析失败）——统一译成内部 `response.tool_call.aborted`（stage：args=参数流
 *   未闭合，executing=已检出完整调用之后），上层据此闭合台账、绝不回填；
 * - response.think.begin/delta/end（协议 §4.2）→ 内部同名事件（delta 兼容 steps 批）；
 * - session.queued/queue_update/queue_done（gateway.py 排队帧）→ 生命周期
 *   通道 session.queue（带位置 / 队列长度 / 预计等待 / 编号，见 decodeQueueFrame），
 *   ws-client 据此门控 init、进度帧续期门控计时；
 * - response.output.delta / response.done：会话级关工具调用（init fc_duplex=false）时同一部署
 *   下行的是 realtime-plain 形状（不再是 unit 四件套），委托内嵌的 RealtimePlainCodec 解码
 *   （见 plainOutput）；encode 不变（fc=false 的 init 仍是 v3 信封，部署接受）；
 * - 网关顶层 error 帧 → 生命周期 session.closed（reason=error.code，见 closedFromErrorFrame）；
 * 其余帧原样透传。session.created/closed 信封帧走生命周期通道（closed 带
 * reason + diagnostic.message 原样上抛——真机路径诊断：init 被拒时
 * diagnostic.message 会直说原因，绝不吞）。 */
/** 参数流原文累计上限（只用于放弃时尽力解析工具名，不做执行依据）。 */
const ABORT_ARGS_TEXT_MAX_CHARS = 512;
/** 已检出完整调用的 id 记忆上限（判定 abort 发生在参数闭合之前还是之后）。 */
const COMPLETED_CALLS_MAX = 256;

/** 网关 error 帧没带 code 时的 closed 原因（与 realtime-plain 方言此前的口径一致）。 */
const ERROR_FRAME_DEFAULT_REASON = 'backend_error';

/**
 * 网关顶层 error 帧 → 生命周期 session.closed（两种方言同口径）。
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

export class SemanticV3Codec implements WireCodec {
  /** 方言名（类型放宽成 string：SemanticV4Codec 继承后改名）。 */
  readonly dialect: string = 'semantic-v3';
  /** 每连接一实例（buildTransport 重建）：参数流原文（放弃时解析工具名）。 */
  private readonly argsText = new Map<string, string>();
  /** 已译出完整 done 的调用（id → 工具名）：之后再来 abort 即 stage=executing。 */
  private readonly completedCalls = new Map<string, string>();
  /**
   * 普通双工下行解码器（与本实例同生命周期 = 每连接一份 speaking 去重状态）：session.start.fc=false 时
   * init 带 fc_duplex=false，部署（实测 Gateway 1.0.0-alpha.2）改发 realtime-plain 形状的
   * `response.output.delta`（kind=listen/text/audio，audio 为 24k f32le）与 `response.done`。这两种帧
   * 委托它解码（复用 listen/done 双收尾去重、listen→spoken.end），不另抄一份；此前走 default 原样透传、
   * 上层不认识，整场收不到口播文字和音频。
   */
  private readonly plainOutput = new RealtimePlainCodec();

  encode(event: O5ClientEvent): unknown | null {
    switch (event.type) {
      case 'session.init': {
        // v3 init 信封：type 外提，其余字段全部进 payload
        //（含 protocol_version/mode/fc_duplex/generate_audio/system/
        //  tts_prompt_audio/config/unit_policy）。
        const { type: _type, ...payload } = event;
        return { type: 'session.init', payload };
      }
      case 'input.append':
        // worker 只读 input 容器；顶层 input_id 为本地 ACK 队列字段，不上 wire。
        return { type: 'input.append', input: event.input };
      case 'input.tool_result':
        return {
          type: 'input.tool_result',
          tool_call_id: event.tool_call_id,
          content: [{ kind: 'text', text: event.result }],
        };
      case 'input.tool_result.delta':
        return {
          type: 'input.tool_result.delta',
          tool_call_id: event.tool_call_id,
          delta: event.delta,
        };
      case 'input.tool_result.done':
        return { type: 'input.tool_result.done', tool_call_id: event.tool_call_id };
      case 'input.standalone':
        // 真机 worker 无此帧型，发送会被 raise 杀会话——静默丢弃。
        return null;
      case 'input.tool_definition':
        // 会话内工具更新扩展：支持该能力的 worker 更新 definition 索引并注入 input_event_slot。
        return { type: event.type, action: event.action, tool: event.tool };
      case 'input.interrupt':
        // O5 的打断走下一拍 unit 的 force_listen（bridge 置位），这条内部事件不上 wire
        return null;
      default:
        return event;
    }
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
      // 网关排队帧（gateway.py：分配 worker 前发 queued/queue_update 进度，
      // 分配成功必发 queue_done）→ 生命周期通道，供 ws-client 门控 init（进度帧顺带续期门控计时）。
      case 'session.queued':
      case 'session.queue_update':
      case 'session.queue_done':
        return { events: [], lifecycle: decodeQueueFrame(frame as Record<string, unknown>) };
      // ── 真机下行新形状 → 内部事件（依据 fc_duplex_runtime.py，代码为准） ──
      case 'response.unit.started': {
        // `_emit_unit_input_events()`：{input_id, unit_index, tool_events:[{type,tool_call_id}]}
        // tool_events 里 type='tool_result' / 'tool_started'（工具握手归属台账）。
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
                .filter((entry): entry is { event_id: string } => entry !== null && typeof entry === 'object' && typeof entry.event_id === 'string')
                .map((entry) => ({ event_id: entry.event_id })) } : {}),
            },
          ],
        };
      }
      case 'response.non_spoken.end':
        // `_emit_non_spoken_end()`：{unit_index, reason: eos|no_action|budget_reached}
        // —— non-spoken lane（think/tool_call 轨）终止，每 unit 唯一一条。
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
        // `_begin_block('tool_call')`：真机 begin 只带 {tool_call_id, unit_index}，
        // 无工具名——内部 begin 需要 name，不译，等 done 一次性取完整 raw。
        return { events: [] };
      case 'response.tool_call.delta': {
        // 新形状：`_flush_generation_batch()` 发 {tool_call_id, unit_index,
        // steps:[{kind:'pending'}|{kind:'text',text}]}；旧形状（args_delta 字符串）兼容透传。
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
        // 协议 §4.4：参数闭合前放弃 → MUST NOT 执行；闭合后到达 = 取消请求（能否取消由工具决定）。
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
        // 协议形状 {delta}；兼容真机 steps 批（与 spoken/tool_call delta 同款）与 text 字段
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
        // 新形状：`_emit_close_for_span()` 成功帧带 call:{name, arguments}（arguments
        // 可能已被 json.loads 为对象）+ full_text（wire 原文）；错误帧带 error
        //（aborted / incomplete_bpe_at_stream_end / 解析错误），无 call——错误帧
        // 不产生内部 done（内部 done 语义 = 完整可执行调用，上层直接执行）。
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
        // 错误帧：不是可执行调用（内部 done 语义 = 完整可执行调用），译成「被放弃」——
        // 上层不执行、不回填，但台账与 wire 都要留痕（此前直接吞掉，连 wire 台账都没有）。
        if (frame.error !== undefined) return { events: [this.abortedEvent(frame, 'done_error', String(frame.error))] };
        // 旧形状（顶层 name/args_raw）兼容透传
        return { events: [raw as O5ServerEvent] };
      }
      case 'response.spoken.delta': {
        // 新形状文本走 steps 批（`_record_generation_steps()`）；音频帧仍为
        // {audio, sample_rate}。归一化为内部 {text, audio?}，其余原样透传。
        if (Array.isArray(frame.steps) || typeof frame.audio === 'string') {
          const steps = Array.isArray(frame.steps) ? (frame.steps as Array<Record<string, unknown>>) : [];
          const text = steps
            .filter((step) => step.kind === 'text')
            .map((step) => String(step.text ?? ''))
            .join('');
          const audio = typeof frame.audio === 'string' ? frame.audio : undefined;
          if (text === '' && audio === undefined) return { events: [] }; // 纯 pending/空批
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
      // 普通双工（fc_duplex=false）的下行形状：委托 realtime-plain 解码（见 plainOutput）
      case 'response.output.delta':
      case 'response.done':
        return this.plainOutput.decode(frame);
      // 网关顶层 error 帧（排队满 / worker 忙 / 建会话失败，随后关连接）：上抛 closed，原因原文透出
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

/** v4 codec 记住的 started unit_index → input_id 上限（one-in-flight 下同时只有 1 条；留余量给服务端多报的 started）。 */
const STARTED_INPUT_IDS_MAX = 64;

/**
 * 键入文字（origin=typed）上 v4 wire 前的包装。
 *
 * v4 的 `input.standalone_event` 语义是「不关联工具调用的外部事件」（文档举的例子是后台进度汇报），模型自己决定要不要
 * 开口：真机实测发裸文本时只有「直接问句」会被回答，寒暄 / 发链接一律沉默（用户侧看起来就是"模型收不到我打的字"）。
 * 往 system 任务段加「文字要当用户说话」的纪律也没用（模型一声不出）。包成【用户文字输入】+ 原文 + 「当作用户在跟你说话，
 * 立刻口头回应」之后，寒暄 / 链接 / 要算的题（照常走 calculate）都稳定出声，模型不会把标记和这句要求念出来，原文里含
 * 嵌套「」也不乱（2026-10-13 真机探针 T1–T5，内部有证据记录）。
 *
 * 其余 origin（prompt / progress / notice）本身就是外部事件，各自文案已带【…】标记与口播要求，不在这里包装。
 */
export function typedStandaloneContent(text: string): string {
  return `【用户文字输入】「${text}」。请当作用户在跟你说话，立刻口头回应。`;
}

/**
 * semantic-v4 方言：MiniCPM-o 5.5 Realtime API v4（部署形如 `https://<主机>:<端口>/e/<端点>/v1/realtime?mode=audio`；
 * 规格见 O5 v4 spec §3，口径由真端点实测固化）。
 * 下行帧（unit 四件套 / think / tool_call / spoken / 排队帧 / error 帧）与 v3 完全一致——解码整个继承 v3；
 * 上行在 v3 基础上改这几处：
 *
 * - session.init：同 v3 的 `{type,payload}` 信封，payload 由 buildInit 产出（protocol_version '4'、音频
 *   `{source:'base64', format:'wav', data}`；v4 拒收服务器路径）。**fc_duplex=false 兼容垫片**（实测 K2/K3）：
 *   同一信封下发 fc_duplex=false 时服务端忽略 system 段、也不出音频帧，要额外带老 realtime 字段
 *   `system_prompt`（全部 text 段按 RealtimePlainCodec 同口径拼接）与 `voice:{ref_audio_base64?, tts_ref_audio_base64?}`
 *   （system audio 段 / tts_prompt_audio 的 WAV 解成 16k 单声道 float32 LE 再 base64）；fc_duplex=true 绝不带这两个字段。
 * - input.append：文档形 `{input:{input_id, audio_base64, sample_rate:16000, force_listen?, video_frames?, max_slice_nums?}}`
 *   （内部 audio → wire audio_base64，其余可选字段原样；实测 v3 的 audio 键也收，但按文档发）。
 * - input.tool_result：content 直接是字符串（文档形；v3 的文本项数组 v4 也收）。delta / done / tool_definition 同 v3。
 * - input.standalone（内部）→ `{type:'input.standalone_event', content, event_id:'<origin>-<seq>'}`（origin 缺省 typed，
 *   seq 每连接从 1 递增）；**origin=typed 的 content 过 typedStandaloneContent 包装**（裸文本模型多半不回，见该函数注释），
 *   其余 origin 原样；回执在下一 unit 的 response.unit.started.standalone_events（解码时透出，不作控制依据）。
 *   **本连接 init 是 fc_duplex=false（或还没发 init）时编码为 null**——plain 通道没验证过 standalone。
 * - input.interrupt：null（同 v3：打断走下一拍 force_listen；实测 force_listen 打不断口播中的 unit，与 v3 一致）。
 * - 结束会话：encodeClose → `{type:'session.close'}`（v4 文档：服务端回 session.closed 后关连接，共享 Worker 随即释放；
 *   ws-client 只在 session.created 之后发，最多等 closeHandshakeTimeoutMs）。
 *
 * 下行唯一的补丁：v4 的 `response.unit.committed` 不带 input_id（真机 B/C/E/F/G/H/I/J/J2 全部 0 条带），只有
 * unit_index；`response.unit.started` 每条都带 input_id + unit_index。按 unit_index 重建 id（AckQueue 旧回退）
 * 只在无丢帧时成立——排队期丢帧、队列满丢最旧、换代续号（startUnitSeq）之后 in-flight 永不释放、整场失聪。
 * 所以解码时记下 started 的 unit_index → input_id（有上限），committed 缺 input_id 时按 unit_index 补上。
 *
 * codec 每连接一实例（buildTransport 重建）：fc 状态、standalone 序号与 unit 映射都是本连接的。
 */
export class SemanticV4Codec extends SemanticV3Codec {
  override readonly dialect: string = 'semantic-v4';
  /** 本连接已发 init 的 fc_duplex（undefined = 还没发 init）。 */
  private initFcDuplex: boolean | undefined;
  /** 本连接已发出的 standalone_event 个数（event_id 序号）。 */
  private standaloneSeq = 0;
  /** response.unit.started 报的 unit_index → input_id（committed 补 id 用；one-in-flight 下同时只有 1 条在用，上限防泄漏）。 */
  private readonly startedInputIds = new Map<number, string>();

  override encode(event: O5ClientEvent): unknown | null {
    switch (event.type) {
      case 'session.init': {
        this.initFcDuplex = event.fc_duplex;
        const { type: _type, ...payload } = event;
        return { type: 'session.init', payload: event.fc_duplex ? payload : { ...payload, ...plainVoiceShim(event) } };
      }
      case 'input.append': {
        // 文档形：audio → audio_base64 + sample_rate；顶层 input_id 仍是本地 ACK 字段，不上 wire
        const { audio, input_id: inputId, ...optional } = event.input;
        return { type: 'input.append', input: { input_id: inputId, audio_base64: audio, sample_rate: INPUT_SAMPLE_RATE, ...optional } };
      }
      case 'input.tool_result':
        return { type: 'input.tool_result', tool_call_id: event.tool_call_id, content: event.result };
      case 'input.standalone': {
        if (this.initFcDuplex !== true) return null;
        this.standaloneSeq += 1;
        const origin = event.origin ?? 'typed';
        const content = this.standaloneContent(event.text, origin);
        return { type: 'input.standalone_event', content, event_id: event.event_id ?? `${origin}-${this.standaloneSeq}` };
      }
      default:
        return super.encode(event);
    }
  }

  protected standaloneContent(text: string, origin: string): string {
    return origin === 'typed' ? typedStandaloneContent(text) : text;
  }

  /** 关闭握手（v4 文档 `{"type":"session.close"}` → 服务端回 session.closed 后关连接）；v3 无此帧。 */
  encodeClose(): unknown {
    return { type: 'session.close' };
  }

  override decode(raw: unknown): WireDecodeResult {
    const result = super.decode(raw);
    const frame = raw as { type?: unknown; input_id?: unknown; unit_index?: unknown; standalone_events?: unknown } | null;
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
    if (!Array.isArray(frame.standalone_events)) return result;
    // standalone_event 回执原样透出（event_id 统一成字符串）；只给消费者看，不作控制依据
    const receipts = (frame.standalone_events as Array<Record<string, unknown> | null>).map((entry) => ({
      event_id: String(entry?.event_id ?? ''),
    }));
    result.events = result.events.map((event) =>
      event.type === 'response.unit.started' ? { ...event, standalone_events: receipts } : event,
    );
    return result;
  }
}

/** v5 keeps v4 event shapes and makes the per-session media contract explicit. */
export class SemanticV5Codec extends SemanticV4Codec {
  override readonly dialect: string = 'semantic-v5';
  private inputMode: 'audio' | 'omni' | undefined;

  protected override standaloneContent(text: string): string {
    return text;
  }

  override encode(event: O5ClientEvent): unknown | null {
    if (event.type === 'session.init') {
      this.inputMode = event.input_mode ?? 'audio';
      return super.encode({ ...event, protocol_version: '5', input_mode: this.inputMode });
    }
    if (event.type === 'input.append') {
      const frames = event.input.video_frames;
      if (this.inputMode === 'audio' && frames !== undefined) {
        throw new Error('semantic-v5 audio input must not include video frames');
      }
      if (this.inputMode === 'omni' && frames?.length !== 1) {
        throw new Error('semantic-v5 omni input requires exactly one video frame per unit');
      }
    }
    return super.encode(event);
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

/** 下行 wire 帧（已 JSON.parse 的宽松对象）。 */
interface WireFrame {
  type?: string;
  [key: string]: unknown;
}

// ─────────────────────────────────────────────────────────────
// realtime-plain 方言（MiniCPM-o-Demo examples/realtime 探针协议）
// ─────────────────────────────────────────────────────────────

/**
 * realtime-plain：某些分支部署的 simple realtime 协议。
 * 2026-09-02 定案：该部署对 v3 fc_duplex init 也回 unit 四件套但永不开口，
 * 真正可用的是仓库自带探针 examples/realtime/audio_probe.py / video_probe.py
 * 所实现的最小协议：
 *
 * - 收 session.queue_done → 发 `{type:'session.init', payload:{system_prompt}}`
 *   ——payload 只带 system_prompt；多余字段有被踢风险（实测 1×1 测试图即收
 *   session.closed/backend_error），故 v3 init 的 segments 音频段/tools/
 *   tts_prompt_audio/protocol_version 等一律不上 wire（该协议无工具通道，
 *   参考音频/音色由部署侧固定）。
 * - 收 session.created → 才开始推流（ws-client holdInputUntilCreated 门控）：
 *   `{type:'input.append', input:{audio:<b64 f32le 16k>, force_listen:false}}`
 *   （video 模式加 video_frames:[<b64 JPEG>] 与 max_slice_nums:1）。
 * - 下行：response.output.delta（kind=text/audio/listen；audio 为 24k f32le）、
 *   response.done（附整段 text）、session.closed。
 * - 无 ACK 帧：选择该方言必须旁路 one-in-flight（红线 §14.2）。
 * - 会话上限：video 20 分钟 / audio 40 分钟（部署侧强制，超时 session.closed）。
 *
 * kind=listen / response.done 都表示模型说完回到倾听——二者可能都出现，
 * codec 以 speaking 状态去重，只译出一条 spoken.end(turn_eos)。
 */
export class RealtimePlainCodec implements WireCodec {
  readonly dialect = 'realtime-plain';
  /** 模型是否处于口播中（listen/done 双收尾去重用；codec 每连接一实例）。 */
  private speaking = false;

  encode(event: O5ClientEvent): unknown | null {
    switch (event.type) {
      case 'session.init': {
        // 全部文本段（壳 + 任务提示词）拼为 system_prompt；音频段不上 wire。
        const systemPrompt = event.system.segments
          .filter((segment): segment is Extract<typeof segment, { kind: 'text' }> => segment.kind === 'text')
          .map((segment) => segment.text)
          .join('');
        return { type: 'session.init', payload: { system_prompt: systemPrompt } };
      }
      case 'input.append': {
        // 无 input_id/ACK；force_listen 显式给默认值（探针脚本同款）。
        const input: Record<string, unknown> = {
          audio: event.input.audio,
          force_listen: event.input.force_listen ?? false,
        };
        if (event.input.video_frames !== undefined) {
          input.video_frames = event.input.video_frames;
          input.max_slice_nums = event.input.max_slice_nums ?? 1;
        } else if (event.input.max_slice_nums !== undefined) {
          input.max_slice_nums = event.input.max_slice_nums;
        }
        return { type: 'input.append', input };
      }
      // 该协议无工具/独立文本通道——发送会有被踢风险，一律不发。
      case 'input.standalone':
      case 'input.tool_definition':
      case 'input.tool_result':
      case 'input.tool_result.delta':
      case 'input.tool_result.done':
        return null;
      default:
        return null;
    }
  }

  decode(raw: unknown): WireDecodeResult {
    const result = this.decodeFrame(raw);
    const frame = raw as WireFrame;
    const metrics = frame?.metrics;
    if ((frame?.type === 'response.output.delta' || frame?.type === 'response.done') &&
        (frame.kind === 'listen' || frame.type === 'response.done' ||
          (metrics !== null && typeof metrics === 'object' && !Array.isArray(metrics)))) {
      result.events.push({ type: 'response.context.usage', metrics: metrics !== null && typeof metrics === 'object' && !Array.isArray(metrics)
        ? metrics as Record<string, unknown> : {},
        ...(typeof frame.input_id === 'string' ? { input_id: frame.input_id } : {}),
        boundary: frame.kind === 'listen' || frame.type === 'response.done' });
    }
    return result;
  }

  private decodeFrame(raw: unknown): WireDecodeResult {
    const frame = raw as WireFrame;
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
      // 网关排队帧（与 semantic-v3 同一网关、同一形状）：queue_done 前不发 init。
      case 'session.queued':
      case 'session.queue_update':
      case 'session.queue_done':
        return { events: [], lifecycle: decodeQueueFrame(frame as Record<string, unknown>) };
      case 'response.output.delta': {
        const kind = String(frame.kind ?? '');
        if (kind === 'text') {
          const text = String(frame.text ?? '');
          if (text === '') return { events: [] };
          this.speaking = true;
          return { events: [{ type: 'response.spoken.delta', text }] };
        }
        if (kind === 'audio' && typeof frame.audio === 'string' && frame.audio !== '') {
          this.speaking = true;
          return { events: [{ type: 'response.spoken.delta', text: '', audio: frame.audio }] };
        }
        if (kind === 'listen') {
          // 模型说完回到倾听 = 回合结束（与 response.done 双收尾去重）
          if (!this.speaking) return { events: [] };
          this.speaking = false;
          return { events: [{ type: 'response.spoken.end', reason: 'turn_eos' }] };
        }
        return { events: [] };
      }
      case 'response.done': {
        // done 附整段 text（文本增量已流式译出，此处只做回合收尾去重）
        if (!this.speaking) return { events: [] };
        this.speaking = false;
        return { events: [{ type: 'response.spoken.end', reason: 'turn_eos' }] };
      }
      case 'error':
        // 探针脚本对 error 帧按致命处理；与 semantic-v3 同口径上抛为 closed（reason=error.code，原因原文绝不吞）
        return { events: [], lifecycle: closedFromErrorFrame(frame) };
      default:
        // 未知帧不进内部事件模型（该协议帧汇小，透传易污染语义层）
        return { events: [] };
    }
  }
}

/** 方言名 → codec 工厂（配置中心 o5-adapter.dialect 的取值域）。 */
export const WIRE_DIALECTS = [
  'semantic-v3',
  'semantic-v4',
  'semantic-v5',
  'realtime-plain',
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

/** O5 semantic 方言（FC duplex 部署：unit 四件套 + ACK + 网关排队帧；v4 只是 init 音频 / 上行形状不同）。 */
export const SEMANTIC_DIALECTS = ['semantic-v3', 'semantic-v4', 'semantic-v5'] as const;
export type SemanticDialect = (typeof SEMANTIC_DIALECTS)[number];

/** 方言判断收口（v3 | v4）：调用方别散落字符串比较。 */
export function isSemanticDialect(dialect: string): dialect is SemanticDialect {
  return (SEMANTIC_DIALECTS as readonly string[]).includes(dialect);
}

export function isBase64SemanticDialect(dialect: string): boolean {
  return dialect === 'semantic-v4' || dialect === 'semantic-v5';
}

/** 无 ACK 帧的方言（选择时必须旁路 one-in-flight——红线 §14.2）。 */
export const DIALECTS_WITHOUT_ACK: readonly WireDialect[] = ['realtime-plain', 'gpt-live', 'moss-live', ...THIRD_PARTY_REALTIME_DIALECTS];

/** 走网关排队帧（session.queued/queue_done）的方言（队列门控默认开启）。 */
export const DIALECTS_WITH_QUEUE_GATE: readonly WireDialect[] = ['semantic-v3', 'semantic-v4', 'semantic-v5', 'realtime-plain'];

/**
 * 支持 input.standalone（键入文字直达语音模型）的方言：semantic-v3 / realtime-plain 真实部署都不支持；
 * semantic-v4 编码成 input.standalone_event（只在 fc_duplex=true 的会话——见 DIALECTS_STANDALONE_NEEDS_FC）；
 * gpt-live 按 origin 译成 instructions / commentary / thinking.append；
 * gemini-live / qwen-omni-realtime 译成用户文本帧；moss-live 没有独立文本通道（不发）。
 * 这里只是「方言能不能」；要不要发另由总开关 `o5-adapter.standaloneEnabled`（默认关）决定——adapter.textChannelSupported = 开关 × 方言。
 */
export const DIALECTS_WITH_STANDALONE: readonly WireDialect[] = ['semantic-v4', 'semantic-v5', 'gpt-live', 'gemini-live', 'qwen-omni-realtime'];

/** standalone 只在工具调用开着（init fc_duplex=true）的会话可用的方言：v4 普通双工（plain 下行）没验证过 standalone。 */
export const DIALECTS_STANDALONE_NEEDS_FC: readonly WireDialect[] = ['semantic-v4', 'semantic-v5'];

/** 会话建立（session.created / gpt-live session.started）之前不推流的方言（ws-client holdInputUntilCreated）。 */
export const DIALECTS_HOLD_INPUT_UNTIL_CREATED: readonly WireDialect[] = [
  'semantic-v5',
  'realtime-plain',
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
  /** O5 专属配置（训练壳 / 参考音频 / checkpoint profile / 原生配方…）对该方言有意义。 */
  o5Recipe: boolean;
}

const O5_CAPABILITIES: DialectCapabilities = {
  foregroundTools: true,
  forceListen: true,
  narratesBackfill: false,
  video: true,
  rotation: true,
  o5Recipe: true,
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
  o5Recipe: false,
};

export const DIALECT_CAPABILITIES: Readonly<Record<WireDialect, DialectCapabilities>> = {
  'semantic-v3': O5_CAPABILITIES,
  // 视频保持 true：?mode=video + video_frames 传输层可用（实测读图答错是服务端 / 模型侧问题，另报不修）
  'semantic-v4': O5_CAPABILITIES,
  'semantic-v5': O5_CAPABILITIES,
  'realtime-plain': O5_CAPABILITIES,
  'gpt-live': {
    foregroundTools: false,
    forceListen: false,
    narratesBackfill: true,
    video: false,
    rotation: false,
    o5Recipe: false,
  },
  // 直连 ruiyu MOSS-Live：前台模型自己调工具（session.tools 扁平声明 + function_call_output 回填）；
  // 视频由 media.mode / video.state 切换，连接 URL 不能追加 mode=video。
  'moss-live': {
    foregroundTools: true,
    forceListen: false,
    narratesBackfill: false,
    video: true,
    rotation: false,
    o5Recipe: false,
  },
  'gemini-live': THIRD_PARTY_REALTIME_CAPABILITIES,
  'qwen-omni-realtime': THIRD_PARTY_REALTIME_CAPABILITIES,
};

/** 方言能力（未知方言名按 semantic-v3 口径）。 */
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
  if (dialect === 'semantic-v4') return new SemanticV4Codec();
  if (dialect === 'realtime-plain') return new RealtimePlainCodec();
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
  if (dialect === 'gemini-live') {
    return new GeminiLiveCodec({
      ...(options.providerModel !== undefined ? { model: options.providerModel } : {}),
      ...(options.providerVoice !== undefined ? { voice: options.providerVoice } : {}),
      ...(options.providerInputTranscription !== undefined ? { inputTranscription: options.providerInputTranscription } : {}),
      ...(options.providerVadSilenceMs !== undefined ? { vadSilenceMs: options.providerVadSilenceMs } : {}),
      ...(options.geminiNonBlockingTools !== undefined ? { nonBlockingTools: options.geminiNonBlockingTools } : {}),
    });
  }
  return new SemanticV3Codec();
}
