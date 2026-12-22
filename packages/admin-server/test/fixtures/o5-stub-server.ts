/**
 * 桩 O5 服务器（e2e 夹具）：讲真实 semantic-v3 wire 协议的 WebSocket 服务端，
 * 让产品里真实的 o5-adapter（O5WsClient + SemanticV3Codec）连上来跑全链路。
 *
 * 帧形状照 packages/core/src/plugins/o5-adapter/wire-dialect.ts（SemanticV3Codec 注释 = 真机 wire）：
 * - 握手后下发网关排队帧：session.queued{position:1} 与 session.queue_done 默认紧跟着立即发
 *   （worker 空闲时的网关行为；queueDoneDelayMs 可模拟分配耗时；产品默认队列门控，queue_done 之前不发 init）；
 *   queueProgress 照 gateway.py 排队剧本发 queued（带位置 / 预计等待 / 编号 / 队列长度）+ 定时 queue_update，
 *   排队中（queue_done 之前）客户端断开记为网关取消排队（queueCancelledCount）；
 * - 上行 session.init{payload:{protocol_version, mode, fc_duplex, system:{segments, tools}, …}} → session.created；
 * - 上行 input.append{input:{input_id, audio, …}}（input_id 在 input 容器里）→ 每拍回 response.unit.started，
 *   按剧本插入工具调用 / 口播，最后回 ACK response.unit.committed（one-in-flight：不回 ACK 后续 unit 会排队）；
 * - 上行 input.tool_result{content:[{kind:'text', text}]}（或 .delta/.done 切片）→ 记下回填文本，
 *   从下一拍起口播 response.spoken.delta{steps:[{kind:'text'}], audio:<b64 f32le 24k>}，
 *   口播横跨 speakUnits 拍，末拍发 response.spoken.end{reason:'turn_eos'}；
 * - spokenScript：不等回填、按剧本逐拍口播——每拍一段文字 delta + 一条音频 delta + spoken.end{reason:'slot_eos'}，
 *   说完再来一拍只带音频 + spoken.end{reason:'turn_eos'}（照 10-04 真机台账形状：slot_eos 只是本 unit 的片段结束）；
 * - plainWhenFcOff：init 带 fc_duplex=false（会话级关工具调用）时改按 realtime-plain 形状回帧——不回 unit 四件套
 *   与 ACK，每拍一条 response.output.delta（kind=listen/text/audio），照 10-02 一次真实部署实抓形状；
 * - errorFrame：网关拒绝会话——顶层 error 帧（code / message）后紧接着关连接（一连上就拒 1013，或 init 时拒 1000）；
 * - closeSession() 模拟后端中途关闭：session.closed{reason, diagnostic:{message}}；
 * - handshakeDelayMs 压住 101 握手模拟「连接中」（upgradeCount / openConnectionCount 观测连接起落）；
 * - 冷启动追帧剧本：createdDelayMs + holdUnitsUntilCreated（created 之前不回在途那一拍，产品侧上行压在 ACK 冷启动缓冲）
 *   + unitProcessMs（created 之后每拍处理耗时，取小值 = 快速追帧）；
 * - URL 查询串 ?mode=video（产品 video 会话 / 中途启用视频后的新一代连接）照单全收并记在连接上（modeParamOf），
 *   unit 的 input 容器原样留痕（unitsOf，含 video_frames）——会话中途启用视频用例靠它们断言新连接是视频连接、每 unit 带帧。
 * - semantic-v4（v3 行为不变）：init 带 protocol_version '4' 时音频引用必须是
 *   `{source:'base64', format:'wav', data:<RIFF/WAVE>}`（带 path 引用照真机回 session.closed backend_error「server paths are
 *   not accepted」）；input.append 的 input 容器收文档形 audio_base64 + sample_rate；input.tool_result.content 收字符串；
 *   input.standalone_event{content, event_id} 记下（standaloneEventsOf），在下一拍 response.unit.started 带
 *   standalone_events:[{event_id}] 回执（没有待回执时不带该字段，v3 帧形不变）。requireProtocolVersion='4' 模拟只认 v4 的部署
 *   （v3 init 0.1s 即 closed，同实测 A）。每条连接的 init 协议版本见 protocolVersionOf。
 *   committedWithoutInputId 照 v4 真机形状回 ACK：response.unit.committed 只带 unit_index（+ resume），不带 input_id
 *   （10-13 实测 0/27 条带；unit.started 照带 input_id + unit_index）；unit_index 是本连接按到达计的序号（从 0 起）。
 *   上行 session.close（v4 结束会话）→ session.closed{reason:'client_closed'} 后关连接（v4 文档；共享 Worker 随即释放）。
 * 上行帧（frames）与下行帧（sent）逐条留痕，供断言。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';

/** 剧本里的工具调用（arguments 可给对象或 JSON 字符串——真机两种形状都出现过）。 */
export interface StubToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface O5StubOptions {
  /** 监听路径（缺省 /v1/realtime，与网关同形）。 */
  path?: string;
  /** 握手后是否下发网关排队帧（缺省 true）。 */
  queueFrames?: boolean;
  /** 握手到 session.queue_done 的间隔（毫秒，缺省 0 = 与 queued 同步立即发；>0 模拟网关分配 worker 的耗时）。 */
  queueDoneDelayMs?: number;
  /**
   * 网关排队剧本（照 MiniCPM-o-Demo gateway.py `_api_worker_passthrough_ws`）：给了就代替缺省的 session.queued{position:1}——
   * 握手后先发 session.queued{position, estimated_wait_s, ticket_id, queue_length}（frames[0]），此后每 updateIntervalMs
   * 发一条 session.queue_update{position, estimated_wait_s, queue_length}（不带 ticket_id；frames 用完就重复最后一项，
   * 同网关「排队期间每 3 秒一条」），直到 queue_done（queueDoneDelayMs）或连接关闭；stopAfter 条（含 queued）之后停发
   * ——模拟网关不再报进度。
   */
  queueProgress?: StubQueueProgress;
  /**
   * 收到 upgrade 请求后压多久才回 101 完成握手（毫秒，缺省 0 = 立即）——模拟「连接中」
   * （网关慢 / 冷启动），让用例能在握手完成前结束会话。
   */
  handshakeDelayMs?: number;
  /**
   * 让 101 握手响应与首批排队帧同一次 TCP 写出（cork 住 socket，下一拍 uncork）——
   * 确定性复现「首帧随握手同包到达」（真实网关 worker 空闲时立即发 queue_done 的情形）。
   */
  coalesceHandshake?: boolean;
  /**
   * 收到 session.init 后压多久才回 session.created（毫秒，缺省 0 = 立即）——模拟 worker 冷启动（真机 17–28s）：
   * 会话切换用例据此验证新一代连接就绪前麦克风帧不丢、就绪后才算切换完成。
   */
  createdDelayMs?: number;
  /**
   * session.created 发出之前收到的 input.append 先压着不处理（不回 unit 四件套、不回 ACK），created 后按序处理——照 v4 真机：
   * created 之前服务端不放行在途那一拍，产品侧上行全压在 ACK 冷启动缓冲里（台账 created 时积压 23–24 拍）。缺省 false（收到即处理）。
   */
  holdUnitsUntilCreated?: boolean;
  /**
   * 每拍处理耗时（毫秒，缺省 0 = 收到即回）：>0 时 input.append 逐条排队、每条过这么久才回 unit 四件套 + ACK——模拟服务端单拍往返
   * （v4 台账追帧时中位约 0.3 秒；测试取小值即「快速追帧」）。
   */
  unitProcessMs?: number;
  /**
   * 拒收无主 tool_result（缺省 true，照真机）：input.tool_result(.delta/.done) 的 tool_call_id 不是本连接下发过的调用 →
   * 回顶层 error 帧（code=orphan_tool_result）并关闭该连接（1008）。会话切换用例靠它证明上一代的结论没有回填给新连接。
   */
  rejectOrphanToolResult?: boolean;
  /** 剧本工具调用：在第 toolCallOnUnit 个 unit（从 1 数，缺省 2）的 unit.started 之后下发（缺省每条连接各发一次）。 */
  toolCall?: StubToolCall;
  toolCallOnUnit?: number;
  /** 只在第 N 条连接（从 1 数）下发剧本工具调用——会话切换用例要让新一代连接保持安静时用；缺省每条连接都发。 */
  toolCallOnConn?: number;
  /** 追加的剧本工具调用（各自在第 onUnit 个 unit 下发，每条连接各发一次）——多调用 / 委派路由用例。 */
  extraToolCalls?: Array<{ call: StubToolCall; onUnit: number }>;
  /** 收到回填后口播什么（入参 = 回填原文，可能被产品包在「回填口播指令」里）；缺省原样口播。 */
  speakText?: (toolResultText: string) => string;
  /** 一次口播横跨几拍（缺省 2：首拍文本 + 音频，续拍只带音频，末拍 turn_eos）——跨拍才有 lane=speak 的 tick。 */
  speakUnits?: number;
  /** 每个口播拍附带的音频时长（毫秒，24kHz f32le 静音；缺省 200）。 */
  speakAudioMs?: number;
  /**
   * 剧本口播（不等回填，每条连接说一次）：从第 onUnit 拍（从 1 数，缺省 2）起每拍口播 texts 的一段——
   * 文字 delta → 音频 delta（speakAudioMs）→ spoken.end(slot_eos)；texts 说完的下一拍只带音频 + spoken.end(turn_eos)。
   */
  spokenScript?: { texts: string[]; onUnit?: number };
  /**
   * 普通双工剧本（init 带 fc_duplex=false 时生效）：第 onUnit 拍（从 1 数，缺省 2）回 kind=text + kind=audio 两帧
   * （同 input_id / response_id），下一拍 kind=listen 带 response_id 收尾（responseDone 时再补一条 response.done），
   * 其余拍回不带 response_id 的 kind=listen。不给 = fc_duplex=false 也照 FC 剧本回帧（旧行为）。
   */
  plainWhenFcOff?: { text: string; onUnit?: number; responseDone?: boolean };
  /**
   * 网关拒绝会话：下发顶层 error 帧 `{type:'error', error:{code, message, type:'server_error'}}` 后紧接着以 closeCode 关连接
   * （真机 Gateway 1.0.0-alpha.2 形状）。on='connect'：一连上就发（代替排队帧，worker_busy / queue_full 的时机；
   * closeCode 缺省 1013）；on='init'：收到 session.init 时发（代替 session.created，session_failed 的时机；缺省 1000）。
   */
  errorFrame?: { on: 'connect' | 'init'; code: string; message: string; closeCode?: number };
  /** 只认这个协议版本的 init（'4' = v4 部署：protocol_version '3' 的 init 回 session.closed backend_error，同实测 A）；缺省两版都收。 */
  requireProtocolVersion?: '3' | '4';
  /**
   * v4 真机 ACK 形状：response.unit.committed 不带 input_id，只有 unit_index（本连接到达序号）+ resume（10-13 实测）；
   * 产品必须按 unit.started 的 input_id 对上 in-flight——丢帧 / 换代续号之后靠 unit_index 重建 id 必错。缺省 false（带 input_id）。
   */
  committedWithoutInputId?: boolean;
  /**
   * session.created 里带的 resume（v4 真机回报参考音频身份：tts_prompt_audio_sha256 / system_audio_sha256）。给函数则按本连接
   * init 里 tts_prompt_audio 的 base64 现算（如原样回显、或模拟网关把音色换回默认）。缺省不带 resume（= 服务端不回报）。
   */
  createdResume?: Record<string, unknown> | ((init: Record<string, unknown>) => Record<string, unknown>);
}

/** 收到的一条 input.standalone_event（v4 文字通道）。 */
export interface StubStandaloneEvent {
  content: string;
  eventId: string;
}

/** 网关排队剧本（见 O5StubOptions.queueProgress）。 */
export interface StubQueueProgress {
  /** session.queued 的 ticket_id（缺省 q_stub<连接序号>）。 */
  ticketId?: string;
  /** 逐条进度：第 0 条随 session.queued，其后每条一个 queue_update。 */
  frames: Array<{ position: number; estimatedWaitS: number; queueLength: number }>;
  /** queue_update 间隔（毫秒；真网关 3000）。 */
  updateIntervalMs: number;
  /** 一共发几条进度（含 queued）后停发；缺省一直发。 */
  stopAfter?: number;
}

/** 一条上行帧留痕。 */
export interface StubUpFrame {
  /** 第几条连接（从 1 数）。 */
  conn: number;
  at: number;
  frame: Record<string, unknown>;
}

/** 一次完整回填（delta 切片已拼接）。 */
export interface StubToolResult {
  toolCallId: string;
  text: string;
}

export interface O5StubServer {
  /** 给产品配置的 backendWsUrl。 */
  readonly url: string;
  readonly port: number;
  /** 累计建立过的 WS 连接数（「未配置」用例断言为 0）。 */
  connectionCount(): number;
  /** 累计收到的 upgrade 请求数（握手被 handshakeDelayMs 压着时 connectionCount 还没涨）。 */
  upgradeCount(): number;
  /** 当前还开着的 WS 连接数（产品关掉连接后回落）。 */
  openConnectionCount(): number;
  readonly frames: StubUpFrame[];
  readonly sent: Array<Record<string, unknown>>;
  /** 收到的回填（input.tool_result 原子帧，或 delta + done 拼接）。 */
  readonly toolResults: StubToolResult[];
  framesOfType(type: string): Array<Record<string, unknown>>;
  /** 收到的 input.append 个数（给 conn 则只数第 conn 条连接的，从 1 数）。 */
  unitCount(conn?: number): number;
  /** 第 conn 条连接（从 1 数）收到的回填。 */
  toolResultsOf(conn: number): StubToolResult[];
  /** 第 conn 条连接因无主 tool_result 被拒的 tool_call_id（按到达顺序）。 */
  orphanToolResultsOf(conn: number): string[];
  /** 第 conn 条连接 URL 上的 ?mode= 查询串（null = 没带）；产品：video 会话带 mode=video，纯音频会话不带。 */
  modeParamOf(conn: number): string | null;
  /** 第 conn 条连接收到的 input.append 的 input 容器（input_id / audio / video_frames…），按到达顺序。 */
  unitsOf(conn: number): Array<Record<string, unknown>>;
  /** 第 conn 条连接 init 的 protocol_version（还没收到 init = undefined）。 */
  protocolVersionOf(conn: number): string | undefined;
  /** 第 conn 条连接收到的 input.standalone_event（v4），按到达顺序。 */
  standaloneEventsOf(conn: number): StubStandaloneEvent[];
  /** 模拟后端中途关闭会话（session.closed 信封帧）；给了 closeSocketAfterMs 就随后断开 WS。 */
  closeSession(reason: string, message?: string, closeSocketAfterMs?: number): void;
  /** 排队中（已发 session.queued、还没发 queue_done）客户端就断开的连接数——真网关此时取消该排队（worker_pool.cancel）。 */
  queueCancelledCount(): number;
  close(): Promise<void>;
}

/** mono f32le 静音 → base64（Float32Array 的字节 base64，与产品 pcm.ts 同口径）。 */
export function silenceF32leBase64(ms: number, sampleRate = 24_000): string {
  const samples = Math.max(1, Math.round((sampleRate * ms) / 1000));
  return Buffer.from(new Float32Array(samples).buffer).toString('base64');
}

/** tool_result 的 content 项数组 → 文本（py_backend `_contents_to_text` 同口径）。 */
function contentsToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((item) => (typeof item === 'string' ? item : String((item as { text?: unknown }).text ?? '')))
    .join('');
}

/** 每条连接的剧本状态。 */
interface ConnState {
  conn: number;
  socket: WebSocket;
  units: number;
  toolCallSent: boolean;
  /** 已下发的追加剧本调用 id。 */
  extraSent: Set<string>;
  /** 已收到回填、待下一拍口播的文本。 */
  pendingSpeak: string | undefined;
  /** 口播进行中还剩几拍（0 = 不在口播）。 */
  speakUnitsLeft: number;
  /** delta 切片缓冲（tool_call_id → 已收 delta）。 */
  deltas: Map<string, string[]>;
  /** 本连接按普通双工（realtime-plain 形状）回帧：plainWhenFcOff 且 init 带 fc_duplex=false。 */
  plain: boolean;
  /** 普通双工剧本进度：none=还没开口，ending=已开口、下一拍收尾，done=说完了。 */
  plainStage: 'none' | 'ending' | 'done';
  /** 剧本口播已说到第几段（texts.length = 下一拍收尾 turn_eos；再往后 = 说完了）。 */
  scriptIndex: number;
  /** 本连接下发过的 tool_call_id（无主 tool_result 判定依据）。 */
  toolCallsSent: Set<string>;
  /** 本连接被拒的无主 tool_result 的 tool_call_id。 */
  orphanToolResults: string[];
  /** 本连接 URL 的 ?mode= 查询串（null = 没带）。 */
  modeParam: string | null;
  /** 已发 session.queued（进了网关队列）。 */
  queued: boolean;
  /** 已发 session.queue_done（分配到 worker）。 */
  queueDone: boolean;
  /** 本连接 init 的 protocol_version。 */
  protocolVersion: string | undefined;
  /** 本连接收到的 standalone_event（v4）。 */
  standaloneEvents: StubStandaloneEvent[];
  /** 待在下一拍 unit.started 回执的 standalone event_id。 */
  pendingStandaloneIds: string[];
  /** 已发 session.created（holdUnitsUntilCreated 据此放行压着的 unit）。 */
  createdSent: boolean;
  /** 还没处理的 input.append（holdUnitsUntilCreated / unitProcessMs 时按序处理）。 */
  pendingUnits: Array<Record<string, unknown>>;
  /** 正在「处理」一拍（unitProcessMs 计时中）。 */
  processingUnit: boolean;
}

/** v4 init 的音频引用校验（照真机：path 引用一律拒；base64 必须解出 RIFF/WAVE）。返回拒绝原因，合规返回 undefined。 */
function v4AudioProblem(payload: Record<string, unknown>): string | undefined {
  const system = (payload.system ?? {}) as { segments?: Array<Record<string, unknown>> };
  const refs: unknown[] = [
    ...(system.segments ?? []).filter((segment) => segment.kind === 'audio').map((segment) => segment.audio),
    ...(payload.tts_prompt_audio !== undefined ? [payload.tts_prompt_audio] : []),
  ];
  for (const ref of refs) {
    const audio = (ref ?? {}) as { source?: unknown; format?: unknown; data?: unknown };
    if (audio.source === 'path') return "protocol_version='4' requires audio as base64 WAV; server paths are not accepted";
    const bytes = typeof audio.data === 'string' ? Buffer.from(audio.data, 'base64') : Buffer.alloc(0);
    if (audio.source !== 'base64' || audio.format !== 'wav' || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
      return 'invalid audio reference: expected {source:"base64", format:"wav", data:<base64 WAV>}';
    }
  }
  return undefined;
}

export async function startO5Stub(options: O5StubOptions = {}): Promise<O5StubServer> {
  const pathName = options.path ?? '/v1/realtime';
  const queueDoneDelayMs = options.queueDoneDelayMs ?? 0;
  const handshakeDelayMs = options.handshakeDelayMs ?? 0;
  const toolCallOnUnit = options.toolCallOnUnit ?? 2;
  const speakUnits = Math.max(1, options.speakUnits ?? 2);
  const speakAudioMs = options.speakAudioMs ?? 200;
  const createdDelayMs = options.createdDelayMs ?? 0;
  const holdUnitsUntilCreated = options.holdUnitsUntilCreated ?? false;
  const unitProcessMs = Math.max(0, options.unitProcessMs ?? 0);
  const rejectOrphan = options.rejectOrphanToolResult ?? true;
  const frames: StubUpFrame[] = [];
  const sent: Array<Record<string, unknown>> = [];
  const toolResults: StubToolResult[] = [];
  /** 与 toolResults 同序：每条回填来自第几条连接。 */
  const toolResultConns: number[] = [];
  const conns = new Set<ConnState>();
  /** 已关闭的连接（只为事后按 conn 查无主回填记录）。 */
  const closedConns: ConnState[] = [];
  const timers = new Set<NodeJS.Timeout>();
  /** 握手被压着、还没回 101 的 upgrade socket（桩关闭时一并销毁）。 */
  const pendingUpgrades = new Set<Duplex>();
  let connections = 0;
  let upgrades = 0;
  /** 排队中客户端就断开的连接数（queueCancelledCount）。 */
  let queueCancelled = 0;

  const later = (ms: number, fn: () => void): void => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  };

  const send = (state: ConnState, frame: Record<string, unknown>): void => {
    if (state.socket.readyState !== state.socket.OPEN) return;
    sent.push(frame);
    state.socket.send(JSON.stringify(frame));
  };

  /** 网关顶层 error 帧 + 随即关连接（同一次写出，关闭帧紧跟 error 帧）。 */
  const rejectWithError = (state: ConnState, defaultCloseCode: number): void => {
    const plan = options.errorFrame!;
    send(state, { type: 'error', error: { code: plan.code, message: plan.message, type: 'server_error' } });
    state.socket.close(plan.closeCode ?? defaultCloseCode);
  };

  const onToolResult = (state: ConnState, toolCallId: string, text: string): void => {
    toolResults.push({ toolCallId, text });
    toolResultConns.push(state.conn);
    state.pendingSpeak = options.speakText ? options.speakText(text) : text;
  };

  /**
   * 无主 tool_result（本连接没下发过这个 tool_call_id）：照真机——顶层 error 帧后关连接。
   * 返回 true 表示已拒收（调用方不再处理这帧）。
   */
  const rejectIfOrphan = (state: ConnState, toolCallId: string): boolean => {
    if (!rejectOrphan || state.toolCallsSent.has(toolCallId)) return false;
    state.orphanToolResults.push(toolCallId);
    send(state, {
      type: 'error',
      error: {
        code: 'orphan_tool_result',
        message: `tool_call_id ${toolCallId} 不是本连接下发的调用`,
        type: 'invalid_request_error',
      },
    });
    state.socket.close(1008, 'orphan_tool_result');
    return true;
  };

  /** 口播一拍：首拍带文本，续拍只带音频（steps 空批），末拍收尾 turn_eos。 */
  const speakOneUnit = (state: ConnState, unitIndex: number, text: string | undefined): void => {
    send(state, {
      type: 'response.spoken.delta',
      unit_index: unitIndex,
      steps: text !== undefined ? [{ kind: 'text', text }] : [],
      audio: silenceF32leBase64(speakAudioMs),
      sample_rate: 24_000,
    });
    if (state.speakUnitsLeft === 0) send(state, { type: 'response.spoken.end', unit_index: unitIndex, reason: 'turn_eos' });
  };

  /** 普通双工一拍（realtime-plain 形状，无 unit 四件套、无 ACK）：开口拍 text + audio 分帧，下一拍 listen 收尾。 */
  const onPlainUnit = (state: ConnState, inputId: string | null): void => {
    const plan = options.plainWhenFcOff!;
    const sessionId = `stub-sess-${state.conn}`;
    const responseId = `resp_stub_${state.conn}`;
    const common = { session_id: sessionId, input_id: inputId, metrics: { backend: 'stub', n_tokens: 0 } };
    if (state.plainStage === 'none' && state.units >= (plan.onUnit ?? 2)) {
      state.plainStage = 'ending';
      send(state, { type: 'response.output.delta', kind: 'text', ...common, response_id: responseId, text: plan.text });
      send(state, { type: 'response.output.delta', kind: 'audio', ...common, response_id: responseId, audio: silenceF32leBase64(speakAudioMs) });
      return;
    }
    if (state.plainStage === 'ending') {
      state.plainStage = 'done';
      send(state, { type: 'response.output.delta', kind: 'listen', ...common, response_id: responseId });
      if (plan.responseDone) send(state, { type: 'response.done', session_id: sessionId, response_id: responseId, text: plan.text });
      return;
    }
    send(state, { type: 'response.output.delta', kind: 'listen', ...common });
  };

  const onInputAppend = (state: ConnState, frame: Record<string, unknown>): void => {
    const input = (frame.input ?? {}) as Record<string, unknown>;
    const inputId = typeof input.input_id === 'string' ? input.input_id : null;
    state.units += 1;
    if (state.plain) {
      onPlainUnit(state, inputId);
      return;
    }
    const unitIndex = state.units - 1;
    // v4：上一拍之后收到的 standalone_event 在这一拍回执（没有就不带字段，v3 帧形不变）
    const receipts = state.pendingStandaloneIds.splice(0).map((eventId) => ({ event_id: eventId }));
    send(state, {
      type: 'response.unit.started',
      input_id: inputId,
      unit_index: unitIndex,
      tool_events: [],
      ...(receipts.length > 0 ? { standalone_events: receipts } : {}),
    });
    const emitCall = (call: StubToolCall): void => {
      state.toolCallsSent.add(call.id);
      // 真机 begin 不带工具名（产品不译，只等 done）；done 带完整 call
      send(state, { type: 'response.tool_call.begin', tool_call_id: call.id, unit_index: unitIndex });
      send(state, {
        type: 'response.tool_call.done',
        tool_call_id: call.id,
        unit_index: unitIndex,
        call: { name: call.name, arguments: call.arguments },
        full_text: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
      });
      send(state, { type: 'response.non_spoken.end', unit_index: unitIndex, reason: 'eos' });
    };
    const call = options.toolCall;
    const callAllowedHere = options.toolCallOnConn === undefined || options.toolCallOnConn === state.conn;
    if (call !== undefined && callAllowedHere && !state.toolCallSent && state.units >= toolCallOnUnit) {
      state.toolCallSent = true;
      emitCall(call);
    }
    for (const extra of options.extraToolCalls ?? []) {
      if (state.extraSent.has(extra.call.id) || state.units < extra.onUnit) continue;
      state.extraSent.add(extra.call.id);
      emitCall(extra.call);
    }
    const script = options.spokenScript;
    if (script !== undefined && state.units >= (script.onUnit ?? 2) && state.scriptIndex <= script.texts.length) {
      const text = script.texts[state.scriptIndex];
      state.scriptIndex += 1;
      if (text !== undefined) send(state, { type: 'response.spoken.delta', unit_index: unitIndex, steps: [{ kind: 'text', text }] });
      send(state, { type: 'response.spoken.delta', unit_index: unitIndex, steps: [], audio: silenceF32leBase64(speakAudioMs), sample_rate: 24_000 });
      send(state, { type: 'response.spoken.end', unit_index: unitIndex, reason: text !== undefined ? 'slot_eos' : 'turn_eos' });
    }
    if (state.speakUnitsLeft > 0) {
      state.speakUnitsLeft -= 1;
      speakOneUnit(state, unitIndex, undefined);
    } else if (state.pendingSpeak !== undefined) {
      const text = state.pendingSpeak;
      state.pendingSpeak = undefined;
      state.speakUnitsLeft = speakUnits - 1;
      speakOneUnit(state, unitIndex, text);
    }
    // ACK：释放产品侧 one-in-flight 队列（v4 真机形状不带 input_id）
    send(
      state,
      options.committedWithoutInputId
        ? { type: 'response.unit.committed', unit_index: unitIndex, resume: { status: 'unavailable', reason: 'resume_not_supported' } }
        : { type: 'response.unit.committed', input_id: inputId, unit_index: unitIndex },
    );
  };

  /** 按序处理压着的 input.append：created 之前不动（holdUnitsUntilCreated），之后一拍一拍、每拍过 unitProcessMs。 */
  const drainUnits = (state: ConnState): void => {
    if (state.processingUnit || state.pendingUnits.length === 0) return;
    if (holdUnitsUntilCreated && !state.createdSent) return;
    state.processingUnit = true;
    const run = (): void => {
      state.processingUnit = false;
      const next = state.pendingUnits.shift();
      if (next !== undefined && state.socket.readyState === state.socket.OPEN) onInputAppend(state, next);
      drainUnits(state);
    };
    if (unitProcessMs === 0) run();
    else later(unitProcessMs, run);
  };

  const onMessage = (state: ConnState, frame: Record<string, unknown>): void => {
    frames.push({ conn: state.conn, at: Date.now(), frame });
    const id = String(frame.tool_call_id ?? '');
    switch (frame.type) {
      case 'session.init': {
        if (options.errorFrame?.on === 'init') {
          rejectWithError(state, 1000);
          break;
        }
        const payload = (frame.payload ?? {}) as Record<string, unknown>;
        state.protocolVersion = typeof payload.protocol_version === 'string' ? payload.protocol_version : undefined;
        // 协议版本 / v4 音频引用不合规：照真机回 session.closed（backend_error + diagnostic.message），不建会话
        const rejected =
          options.requireProtocolVersion !== undefined && state.protocolVersion !== options.requireProtocolVersion
            ? `session.init requires protocol_version='${options.requireProtocolVersion}' (audio as base64 WAV; server paths are not accepted)`
            : state.protocolVersion === '4'
              ? v4AudioProblem(payload)
              : undefined;
        if (rejected !== undefined) {
          send(state, { type: 'session.closed', reason: 'backend_error', diagnostic: { message: rejected } });
          break;
        }
        state.plain = options.plainWhenFcOff !== undefined && payload.fc_duplex === false;
        const resume = typeof options.createdResume === 'function' ? options.createdResume(payload) : options.createdResume;
        const created = (): void => {
          send(state, { type: 'session.created', session_id: `stub-sess-${state.conn}`, ...(resume !== undefined ? { resume } : {}) });
          state.createdSent = true;
          drainUnits(state);
        };
        if (createdDelayMs <= 0) created();
        else later(createdDelayMs, created);
        break;
      }
      case 'input.append':
        if (!holdUnitsUntilCreated && unitProcessMs === 0) {
          onInputAppend(state, frame);
          break;
        }
        // 冷启动 / 单拍耗时剧本：按序排队，created 之前压着，之后每拍过 unitProcessMs 才回
        state.pendingUnits.push(frame);
        drainUnits(state);
        break;
      case 'input.standalone_event': {
        // v4 文字通道：记下，下一拍 unit.started 回执 event_id
        const eventId = String(frame.event_id ?? '');
        state.standaloneEvents.push({ content: String(frame.content ?? ''), eventId });
        if (eventId !== '') state.pendingStandaloneIds.push(eventId);
        break;
      }
      case 'input.tool_result':
        if (rejectIfOrphan(state, id)) break;
        onToolResult(state, id, contentsToText(frame.content ?? frame.contents));
        break;
      case 'input.tool_result.delta':
        if (rejectIfOrphan(state, id)) break;
        state.deltas.set(id, [...(state.deltas.get(id) ?? []), contentsToText(frame.delta)]);
        break;
      case 'input.tool_result.done':
        if (rejectIfOrphan(state, id)) break;
        onToolResult(state, id, (state.deltas.get(id) ?? []).join(''));
        state.deltas.delete(id);
        break;
      case 'session.close':
        // v4 结束会话：回 session.closed(client_closed) 后关连接
        send(state, { type: 'session.closed', session_id: `stub-sess-${state.conn}`, reason: 'client_closed' });
        state.socket.close(1000, 'client_closed');
        break;
      default:
        break;
    }
  };

  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (socket: WebSocket, req?: http.IncomingMessage) => {
    connections += 1;
    const modeParam = req !== undefined ? new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('mode') : null;
    const state: ConnState = {
      conn: connections,
      socket,
      units: 0,
      toolCallSent: false,
      extraSent: new Set(),
      pendingSpeak: undefined,
      speakUnitsLeft: 0,
      deltas: new Map(),
      plain: false,
      plainStage: 'none',
      scriptIndex: 0,
      toolCallsSent: new Set(),
      orphanToolResults: [],
      modeParam,
      queued: false,
      queueDone: false,
      protocolVersion: undefined,
      standaloneEvents: [],
      pendingStandaloneIds: [],
      createdSent: false,
      pendingUnits: [],
      processingUnit: false,
    };
    conns.add(state);
    socket.on('close', () => {
      // 排队中客户端断开：真网关在下一次发 queue_update 失败时取消该排队（gateway.py worker_pool.cancel）
      if (state.queued && !state.queueDone) queueCancelled += 1;
      if (conns.delete(state)) closedConns.push(state);
    });
    socket.on('error', () => {
      if (conns.delete(state)) closedConns.push(state);
    });
    socket.on('message', (data) => {
      try {
        onMessage(state, JSON.parse(String(data)) as Record<string, unknown>);
      } catch {
        // 非 JSON 帧忽略
      }
    });
    if (options.errorFrame?.on === 'connect') {
      rejectWithError(state, 1013); // 网关忙：不排队，直接拒
    } else if (options.queueFrames ?? true) {
      // 网关排队帧：分配 worker 前的进度 + 分配成功必发的 queue_done
      if (options.queueProgress !== undefined) startQueueProgress(state, options.queueProgress);
      else send(state, { type: 'session.queued', position: 1 });
      state.queued = true;
      const queueDone = (): void => {
        state.queueDone = true;
        send(state, { type: 'session.queue_done' });
      };
      if (queueDoneDelayMs <= 0) queueDone();
      else later(queueDoneDelayMs, queueDone);
    }
  });

  /** 排队剧本：queued（frames[0]，带编号）→ 每 updateIntervalMs 一条 queue_update，到 queue_done / 断开 / stopAfter 为止。 */
  function startQueueProgress(state: ConnState, plan: StubQueueProgress): void {
    const frameAt = (index: number) => plan.frames[Math.min(index, plan.frames.length - 1)]!;
    const first = frameAt(0);
    send(state, {
      type: 'session.queued',
      position: first.position,
      estimated_wait_s: first.estimatedWaitS,
      ticket_id: plan.ticketId ?? `q_stub${state.conn}`,
      queue_length: first.queueLength,
    });
    let sentCount = 1;
    const update = (): void => {
      if (state.queueDone || state.socket.readyState !== state.socket.OPEN) return;
      if (plan.stopAfter !== undefined && sentCount >= plan.stopAfter) return;
      const frame = frameAt(sentCount);
      send(state, { type: 'session.queue_update', position: frame.position, estimated_wait_s: frame.estimatedWaitS, queue_length: frame.queueLength });
      sentCount += 1;
      later(plan.updateIntervalMs, update);
    };
    later(plan.updateIntervalMs, update);
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', 'http://127.0.0.1').pathname !== pathName) {
      socket.destroy();
      return;
    }
    upgrades += 1;
    const accept = (): void => {
      pendingUpgrades.delete(socket);
      if (options.coalesceHandshake) socket.cork();
      wss.handleUpgrade(req, socket, head, (client) => {
        wss.emit('connection', client, req);
        if (options.coalesceHandshake) process.nextTick(() => socket.uncork());
      });
    };
    if (handshakeDelayMs <= 0) {
      accept();
      return;
    }
    pendingUpgrades.add(socket);
    later(handshakeDelayMs, accept);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: `ws://127.0.0.1:${port}${pathName}`,
    port,
    connectionCount: () => connections,
    upgradeCount: () => upgrades,
    openConnectionCount: () => conns.size,
    frames,
    sent,
    toolResults,
    framesOfType: (type) => frames.filter((entry) => entry.frame.type === type).map((entry) => entry.frame),
    unitCount: (conn) =>
      frames.filter((entry) => entry.frame.type === 'input.append' && (conn === undefined || entry.conn === conn)).length,
    toolResultsOf: (conn) => toolResults.filter((_result, index) => toolResultConns[index] === conn),
    orphanToolResultsOf: (conn) => [...conns, ...closedConns].find((state) => state.conn === conn)?.orphanToolResults ?? [],
    modeParamOf: (conn) => [...conns, ...closedConns].find((state) => state.conn === conn)?.modeParam ?? null,
    unitsOf: (conn) =>
      frames
        .filter((entry) => entry.conn === conn && entry.frame.type === 'input.append')
        .map((entry) => (entry.frame.input ?? {}) as Record<string, unknown>),
    protocolVersionOf: (conn) => [...conns, ...closedConns].find((state) => state.conn === conn)?.protocolVersion,
    standaloneEventsOf: (conn) => [...conns, ...closedConns].find((state) => state.conn === conn)?.standaloneEvents ?? [],
    closeSession(reason, message, closeSocketAfterMs) {
      for (const state of conns) {
        send(state, { type: 'session.closed', reason, ...(message !== undefined ? { diagnostic: { message } } : {}) });
        if (closeSocketAfterMs !== undefined) later(closeSocketAfterMs, () => state.socket.close(1000, reason));
      }
    },
    queueCancelledCount: () => queueCancelled,
    close: () =>
      new Promise<void>((resolve) => {
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        for (const state of conns) state.socket.terminate();
        conns.clear();
        for (const socket of pendingUpgrades) socket.destroy();
        pendingUpgrades.clear();
        wss.close();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
