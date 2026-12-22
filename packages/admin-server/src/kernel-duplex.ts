/**
 * kernel duplex 回路（v2 二期 B4：一段基础回路 + 二段 W7 接线）：InteractionDuplex 的 cpmrt serve 实现。
 *
 * 链路：浏览器 ⇄ admin-server session bridge ⇄ 本回路 ⇄（ACP over WebSocket）⇄ cpmrt serve
 * ⇄ duplex provider（`[model.duplex] provider = "o5-realtime"`，KF-01 真 v5 端点）。
 * 即「/ws/interaction 交互面 + O5 后端」两件的会话/模型调用整体改经 kernel，不再走本仓
 * @cpmo/core 的 fork → o5-adapter 进程内回路（core 回路仍是缺省，不经环境变量门不开）。
 *
 * 线协议（mint/crates/mint-core/src/serve/transport.rs：一条 WS text message = 一条 JSON-RPC）：
 * - 握手：`initialize`（protocolVersion 1）→ `session/new`（cwd）→ `_mint/duplex/start`
 *   （参数 camelCase：`mode` / `systemPrompt` / `voice` / `checkpointProfile`——cpmrt 0.1.47（W7）起支持）；
 * - 上行：`_mint/duplex/audio_in`（通知形，pcm16 = base64 16 kHz mono s16le，seq 对账）/
 *   `_mint/duplex/video_in`（通知形，jpeg = base64；`mode=video` 连接每 unit 一帧）/
 *   `_mint/duplex/text_in` / `_mint/duplex/barge_in` / `_mint/duplex/playback` / `_mint/duplex/end`；
 * - 下行：`_mint/duplex/audio_out`（pcm = base64 PCM16，rate 由 provider 定，MiniCPM-o 5.5 = 24 kHz）与
 *   `session/update`（`agent_message_chunk` 带 `_meta["mint/duplex"].origin = "provider"` = 小脑口播
 *   转写；`user_message_chunk` 带 `origin = "user_transcript"` = 用户侧转写（W7，`[duplex] user_transcript`
 *   缺省开；MiniCPM-o 5.5 不给，只影响会给的 provider）；`session_info_update` 带 `_meta["mint/duplex"]` =
 *   会话/回合相位与音频时钟，`phase = "queued"` 时带 `queue{position, eta_s}` 排队快照（W7））。
 *
 * 映射要点（kernel 相位 → 本仓交互帧（@cpmo/protocol）；反向见各 handle* 方法）：
 * - DuplexPhase：connecting → session.state{backendPhase:'preparing'}；queued → 'queued' +
 *   queuePosition / queueEstimatedWaitSeconds（快照变化也推——网关约每 3 秒一条 queue_update；
 *   kernel 的排队事件不带 queue_length / ticket_id，这两个字段不下发）；
 *   ready → 'ready'；closed / failed → session.state{active:false, errorKind:'closed'}（真实原因透出，不回落模拟档）；
 * - DuplexTurnPhase：listening→listen / thinking→think / speaking·draining_residual→speak（unit.tick.lane）；
 * - turn 事件：`interrupted` → session.state{interrupted, interruptedTurn}，下一拍 unit.tick.interrupted；
 * - `_meta["mint/duplex"].unit`（音频时钟走过的 unit 数）→ unit.tick.unitIndex。
 *
 * W7 二段接线（本文件）：
 * - video.frame → `_mint/duplex/video_in`（仅 `mode=video` 连接转发；`session.start` options.video
 *   决定 start 的 mode）。camera.on / camera.off 与 core 回路同语义——视频轨以 video.frame 到达与否
 *   为准，服务端无动作；media.video.on 需要会话切换（session-rotation），kernel duplex 面没有该面，仍丢弃计数；
 * - 排队相位（上）+ 用户转写（`user_message_chunk` → transcript.delta{role:'user', source:'asr'}）；
 * - 单通道红线：`_mint/duplex/start` 回 JSON-RPC `-32012`（data["mint/code"]="duplex/channel-busy"，
 *   message 带占用会话/代数/相位）→ session.state{active:false, errorKind:'busy'}；
 * - start 三参数（system_prompt / voice / checkpoint_profile）：服务端配置（KernelDuplexOptions 或
 *   CPM_KERNEL_DUPLEX_* 环境变量）——kernel 的 voice 是 cpmrt 宿主本机 WAV 路径，浏览器给不了，
 *   故不扩 session.start 协议。
 *
 * 边界（本段如实降级，不伪造）：
 * - 上行：image.input / card.event / prompt.response / client.location.result / client.open_url.result / client.photo.result
 *   丢弃并计数（debug 日志一次）；音频连接里的 video.frame 同样丢弃（O5 视频槽连接级，中途开摄像头不进模型）。
 * - 下行没有 transcript.partial / delegation 系与 prompt 系 / client 系 request 帧，浏览器不会收到。
 * - 授权桥：kernel duplex 面没有审批请求下行帧（mint-core duplex 泵不执行工具——工具循环是
 *   builtin-duplex-loop 包的域，其 tool.exec → operation.get 链路不设审批门；kernel 侧 NeedsHuman
 *   真人审批流接线留后续，由内核侧登记）。所以 prompt.response
 *   上行无落点；kernel → client 的请求（session/request_permission 等）仍如实回 -32601 不可用，
 *   不伪造批准。
 * 单 O5 通道归属（单会话红线）由 kernel 侧 duplex 状态机承担；本回路每浏览器连接一个 ACP 会话。
 */
import WebSocket from 'ws';
import type {
  InteractionClientMessage,
  InteractionDuplex,
  InteractionServerMessage,
  InteractionStopOptions,
} from '@cpmo/protocol';

/** cpmrt serve 的 ACP 线方法名（mint-protocol acp.rs `method` 常量的字面值）。 */
const METHOD_INITIALIZE = 'initialize';
const METHOD_SESSION_NEW = 'session/new';
const METHOD_DUPLEX_START = '_mint/duplex/start';
const METHOD_DUPLEX_AUDIO_IN = '_mint/duplex/audio_in';
const METHOD_DUPLEX_VIDEO_IN = '_mint/duplex/video_in';
const METHOD_DUPLEX_TEXT_IN = '_mint/duplex/text_in';
const METHOD_DUPLEX_BARGE_IN = '_mint/duplex/barge_in';
const METHOD_DUPLEX_PLAYBACK = '_mint/duplex/playback';
const METHOD_DUPLEX_END = '_mint/duplex/end';
/** agent → client 的通知（出向音频）。 */
const NOTIFY_DUPLEX_AUDIO_OUT = '_mint/duplex/audio_out';
/** 运行时 → 界面的会话事件通知。 */
const NOTIFY_SESSION_UPDATE = 'session/update';

/** mint-protocol rpc.rs 的双工忙错误码（DuplexBusy / DuplexChannelBusy / one-per-session 三形同码）。 */
const RPC_DUPLEX_BUSY = -32012;

/** `_mint/duplex/start` 连接覆盖的环境变量名（服务端配置；kernel-serve.ts 不感知，本回路内消化）。 */
const ENV_DUPLEX_SYSTEM_PROMPT = 'CPM_KERNEL_DUPLEX_SYSTEM_PROMPT';
const ENV_DUPLEX_VOICE = 'CPM_KERNEL_DUPLEX_VOICE';
const ENV_DUPLEX_CHECKPOINT_PROFILE = 'CPM_KERNEL_DUPLEX_CHECKPOINT_PROFILE';

/** kernel JSON-RPC 错误（保留 code / data 供错误映射——-32012 双工忙 → errorKind:'busy'）。 */
class KernelRpcError extends Error {
  constructor(
    readonly code: number | undefined,
    readonly data: unknown,
    message: string,
  ) {
    super(message);
  }
}

/** `session/update._meta["mint/duplex"]` 的最小投影（mint-protocol duplex.rs DuplexPhaseInfo；W7 起 queued 带.queue）。 */
interface KernelDuplexMeta {
  generation?: number;
  phase?: string;
  turn?: number;
  turn_phase?: string;
  unit?: number;
  audio_clock_ms?: number;
  in_flight?: boolean;
  turn_event?: string;
  /** 网关排队快照（`phase = "queued"` 时非空；`position` 从 1 数、`eta_s` 秒，字段缺省 = 服务端没给）。 */
  queue?: { position?: number; eta_s?: number };
}

/** `_mint/duplex/audio_out` 通知参数（mint-protocol acp.rs DuplexAudioOutParams，camelCase）。 */
interface KernelAudioOutParams {
  sessionId?: string;
  turn?: number;
  pcm?: string;
  rate?: number;
}

/** `session/update` 通知参数（mint-protocol acp.rs SessionUpdateParams，camelCase）。 */
interface KernelSessionUpdateParams {
  sessionId?: string;
  update?: {
    sessionUpdate?: string;
    content?: { type?: string; text?: string };
  };
  _meta?: Record<string, unknown>;
}

/** JSON-RPC 帧的窄类型（只取本回路关心的字段）。 */
interface RpcFrame {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface KernelDuplexOptions {
  /** cpmrt serve 的 WS 地址（`ws://127.0.0.1:8090`；wss 面 = `wss://…`）。 */
  url: string;
  /**
   * `session/new` 的 cwd。ACP 面**只认与 serve 工作区相同的目录**（不同即 -32602「请用目标目录重新
   * 拉起内核」）；空串 = 内核根目录（官方兼容入口）。缺省空串——会话本来就属于 cpmrt 的工作区。
   */
  cwd?: string;
  /** 请求超时（ms，缺省 20 s——`_mint/duplex/start` 在 provider 排队时可能十几秒）。 */
  requestTimeoutMs?: number;
  /** 握手 headers（serve 的 mTLS 面之外自定义鉴权用；Node ws 客户端可设）。 */
  headers?: Record<string, string>;
  /**
   * `_mint/duplex/start` 的连接覆盖（cpmrt 0.1.47 / W7 起 additive 可选），服务端配置——
   * kernel 的 voice 是 cpmrt 宿主本机 WAV 路径（O5 = tts_prompt_audio 音色参考），浏览器给不了，
   * 故不扩 session.start 协议，走 KernelDuplexOptions 或 CPM_KERNEL_DUPLEX_* 环境变量（缺省不带 = 方言/服务端默认）。
   */
  systemPrompt?: string;
  /** 同上：覆盖这通连接的音色（本机 WAV 路径）。 */
  voice?: string;
  /** 同上：覆盖 provider 配置里的 checkpoint profile。 */
  checkpointProfile?: string;
  /** 日志（缺省 no-op；kernel-serve 模式接 console）。 */
  log?: (line: string) => void;
}

/**
 * 起始握手期间上行音频的缓冲上限（块）：浏览器约 0.25–1 s 一块；超出丢最旧（对齐 kernel
 * provider 侧 outbox 丢最旧音频 unit 的口径——init / 控制帧永不丢，只丢可再生的音频）。
 */
const AUDIO_OUTBOX_MAX_CHUNKS = 120;

/** 回路内部相位（对 kernel DuplexPhase 的跟踪；只用于决定上行是否可发）。 */
type LinkPhase = 'idle' | 'starting' | 'ready' | 'closed';

/** turn_phase → 交互端 lane（draining_residual 归 speak：残留口播仍在播）。 */
function laneOfTurnPhase(turnPhase: string | undefined, muted: boolean): 'listen' | 'speak' | 'think' | 'muted' {
  switch (turnPhase) {
    case 'thinking':
      return 'think';
    case 'speaking':
    case 'draining_residual':
      return 'speak';
    default:
      // idle / listening / 未知：听众位；本地静音时标 muted（静音≠停表，时钟照走）
      return muted ? 'muted' : 'listen';
  }
}

/**
 * kernel duplex 回路。每个浏览器连接一个实例（session bridge 的 createDuplex 工厂产出）；
 * 连接时序：bridge 先 start()（本回路此时只挂监听）→ 浏览器 session.start 才握手建链
 * （握手需要知道会话选项；真实 core 回路同样在 session.start 时才建 O5 连接）。
 */
class KernelDuplex implements InteractionDuplex {
  private readonly options: Required<Pick<KernelDuplexOptions, 'url'>> & KernelDuplexOptions;
  private listener: ((message: InteractionServerMessage) => void) | undefined;
  private ws: WebSocket | undefined;
  private phase: LinkPhase = 'idle';
  private stopped = false;
  private muted = false;
  private nextRpcId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** kernel 会话号（session/new 回报；duplex 面全部方法以它为地址）。 */
  private sessionId: string | undefined;
  /** 上行音频缓冲（握手完成前）：满则丢最旧。 */
  private readonly audioOutbox: Array<{ pcm16: string; seq: number }> = [];
  /** 本代连接的媒体模式（session.start options.video 意图；start 成功即生效——mode 是连接级、kernel 侧定死）。 */
  private mediaMode: 'audio' | 'video' = 'audio';
  /** `_mint/duplex/start` 的连接覆盖（options > 环境变量；空值视为未设）。 */
  private readonly startOverrides: { systemPrompt?: string; voice?: string; checkpointProfile?: string };
  /** 最近一次 phase 信息（unit 去重与 turn 跟踪）。 */
  private lastMeta: KernelDuplexMeta | undefined;
  /** 最近一次排队快照（queued 相位不变但进度变时也要推 session.state——网关约每 3 秒一条 queue_update）。 */
  private lastQueueKey: string | undefined;
  private lastTurn = 0;
  /** 打断后下一拍 unit.tick 标 interrupted（时间轴打标记）。 */
  private pendingInterruptUnit = false;
  /** 不支持的上行帧类型 → 次数（debug 观测用）。 */
  private readonly dropped = new Map<string, number>();
  private readonly droppedLogged = new Set<string>();

  constructor(options: KernelDuplexOptions) {
    this.options = { cwd: '', requestTimeoutMs: 20_000, ...options };
    const override = (value: string | undefined, envName: string): string | undefined => {
      const fromOptions = value?.trim();
      if (fromOptions !== undefined && fromOptions !== '') return fromOptions;
      const fromEnv = process.env[envName]?.trim();
      return fromEnv !== undefined && fromEnv !== '' ? fromEnv : undefined;
    };
    const systemPrompt = override(options.systemPrompt, ENV_DUPLEX_SYSTEM_PROMPT);
    const voice = override(options.voice, ENV_DUPLEX_VOICE);
    const checkpointProfile = override(options.checkpointProfile, ENV_DUPLEX_CHECKPOINT_PROFILE);
    this.startOverrides = {
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      ...(voice !== undefined ? { voice } : {}),
      ...(checkpointProfile !== undefined ? { checkpointProfile } : {}),
    };
  }

  onMessage(listener: (message: InteractionServerMessage) => void): void {
    this.listener = listener;
  }

  start(): void {
    // 真实链路在 session.start 才建（见类注释）；这里只保证幂等位：stop 过的回路不再复活。
  }

  stop(options?: InteractionStopOptions): void {
    if (this.stopped) return;
    this.stopped = true;
    const keepBackground = options?.keepBackground ?? false;
    const ws = this.ws;
    const sessionId = this.sessionId;
    if (ws !== undefined && sessionId !== undefined && this.phase === 'ready') {
      // 尽力收尾（不等回执）：断连也会触发 kernel 侧会话收尾（serve 会话不随连接销毁，duplex_end 关 provider）
      try {
        this.send({ jsonrpc: '2.0', id: this.takeId(), method: METHOD_DUPLEX_END, params: { sessionId, keepBackground } });
      } catch {
        // 已断开：交给下面的 close
      }
    }
    this.phase = 'closed';
    this.rejectAllPending(new Error('kernel duplex stopped'));
    this.audioOutbox.length = 0;
    try {
      ws?.close();
    } catch {
      // 忽略重复关闭
    }
  }

  handleClientMessage(message: InteractionClientMessage): void {
    if (this.stopped) return;
    switch (message.type) {
      case 'session.start':
        this.muted = message.options.muteOnConnect;
        // MiniCPM-o 5.5 视频槽是连接级的（start 时 mode 定死）：options.video = true → start 带 mode:'video'。
        this.mediaMode = message.options.video === true ? 'video' : 'audio';
        void this.beginSession();
        return;
      case 'audio.chunk':
        this.enqueueAudio(message.pcm16, message.seq);
        return;
      case 'video.frame':
        this.handleVideoFrame(message.jpeg);
        return;
      case 'text.input':
        this.requestDuplex(METHOD_DUPLEX_TEXT_IN, { sessionId: this.requireSession(), text: message.text }).catch(() => undefined);
        return;
      case 'control':
        this.handleControl(message.action);
        return;
      case 'session.end':
        this.endSession(message.keepBackground ?? false);
        return;
      default:
        // image.input / card.event / prompt.response / client.location.result / client.open_url.result / client.photo.result：
        // ACP duplex 面没有对应上行方法（授权桥边界见文件头注释）——如实丢弃 + 计数，不伪造回执。
        this.noteDropped(message.type);
        return;
    }
  }

  // ── 上行处理 ─────────────────────────────────────────────

  private handleControl(action: string): void {
    switch (action) {
      case 'mute':
        this.muted = true;
        return;
      case 'unmute':
        this.muted = false;
        return;
      case 'camera.on':
      case 'camera.off':
        // 与 core 回路同语义：视频轨以 video.frame 到达与否为准，服务端无动作
        // （kernel duplex 面也没有对应方法——浏览器侧开关采集，帧走 video_in）。
        return;
      case 'interrupt': {
        // 本地先报（浏览器立刻清播放队列），kernel 的 interrupted turn_event 到达再对账一次
        this.emit({ type: 'session.state', active: true, muted: this.muted, interrupted: true, interruptedTurn: this.lastTurn });
        const sessionId = this.sessionId;
        if (sessionId !== undefined && this.phase === 'ready') {
          this.requestDuplex(METHOD_DUPLEX_BARGE_IN, { sessionId, turn: this.lastTurn }).catch(() => undefined);
        }
        this.pendingInterruptUnit = true;
        return;
      }
      default:
        // media.video.on：O5 视频槽连接级，kernel duplex 面没有会话切换面（session-rotation 是 core 回路的能力）
        this.noteDropped(`control.${action}`);
        return;
    }
  }

  /** video.frame → `_mint/duplex/video_in`（通知形，高频单向）。仅 mode=video 连接转发（W7）。 */
  private handleVideoFrame(jpeg: string): void {
    if (this.mediaMode !== 'video' || this.phase !== 'ready' || this.sessionId === undefined) {
      // 音频连接：帧不进模型（O5 视频槽连接级，中途开摄像头要走会话切换——kernel 面没有）；
      // 握手中：不缓冲（provider 对没帧的拍补黑帧，旧帧没有价值）——都如实丢弃计数。
      this.noteDropped('video.frame');
      return;
    }
    this.send({ jsonrpc: '2.0', method: METHOD_DUPLEX_VIDEO_IN, params: { sessionId: this.sessionId, jpeg } });
  }

  private endSession(keepBackground: boolean): void {
    const finish = (): void => {
      this.emit({ type: 'session.state', active: false, muted: this.muted });
      this.closeLink();
    };
    const sessionId = this.sessionId;
    if (sessionId === undefined || this.phase !== 'ready') {
      finish();
      return;
    }
    this.requestDuplex(METHOD_DUPLEX_END, { sessionId, keepBackground })
      .then(() => finish(), () => finish());
  }

  private enqueueAudio(pcm16: string, seq: number): void {
    if (this.phase === 'ready' && this.sessionId !== undefined) {
      this.sendAudio(pcm16, seq);
      return;
    }
    if (this.phase === 'closed' || this.stopped) return;
    // 握手中：缓冲（时钟红线——静音也照发；满则丢最旧）
    this.audioOutbox.push({ pcm16, seq });
    if (this.audioOutbox.length > AUDIO_OUTBOX_MAX_CHUNKS) this.audioOutbox.shift();
  }

  private sendAudio(pcm16: string, seq: number): void {
    // 通知形（高频单向，不回包）：与 kernel audio_in 的「请求与通知两形都收」契约对齐
    this.send({ jsonrpc: '2.0', method: METHOD_DUPLEX_AUDIO_IN, params: { sessionId: this.sessionId, pcm16, seq } });
  }

  // ── 握手与下行泵 ─────────────────────────────────────────

  private async beginSession(): Promise<void> {
    if (this.phase !== 'idle' || this.stopped) return;
    this.phase = 'starting';
    this.emit({
      type: 'session.state',
      active: true,
      muted: this.muted,
      backendPhase: 'preparing',
      startedAt: Date.now(),
      mediaMode: this.mediaMode,
      agentMode: 'duplex-only',
    });
    try {
      await this.connect();
      await this.requestDuplex(METHOD_INITIALIZE, { protocolVersion: 1, clientCapabilities: {} });
      const created = (await this.requestDuplex(METHOD_SESSION_NEW, { cwd: this.options.cwd })) as { sessionId?: string };
      const sessionId = created?.sessionId;
      if (typeof sessionId !== 'string' || sessionId === '') {
        throw new Error('session/new 没有回报 sessionId');
      }
      this.sessionId = sessionId;
      // start 覆盖（W7，additive 可选）：mode（video 连接开视频槽）+ 三参数（服务端配置）。mode=video 而
      // kernel 侧 caps.video=false 时 start 回 -32010（不静默降级——如实失败，真实原因透出）。
      const started = (await this.requestDuplex(METHOD_DUPLEX_START, {
        sessionId,
        ...(this.mediaMode === 'video' ? { mode: 'video' } : {}),
        ...this.startOverrides,
      })) as {
        generation?: number;
        codec?: string;
        caps?: { standalone?: boolean; video?: boolean };
      };
      this.phase = 'ready';
      // 缓冲的音频按序冲刷（音频时钟已走过的部分照发——kernel 侧 unit 分帧自行补拍）
      while (this.audioOutbox.length > 0 && this.phase === 'ready') {
        const chunk = this.audioOutbox.shift();
        if (chunk !== undefined) this.sendAudio(chunk.pcm16, chunk.seq);
      }
      this.emit({
        type: 'session.state',
        active: true,
        muted: this.muted,
        backendPhase: 'ready',
        sessionId,
        ...(started?.generation !== undefined ? { modelGeneration: started.generation } : {}),
        ...(started?.caps !== undefined ? { textChannel: started.caps.standalone === true } : {}),
        mediaMode: this.mediaMode,
        agentMode: 'duplex-only',
      });
    } catch (error) {
      // 连不上 / 握手失败：如实报错（不回落任何模拟回路）；本回路不再可用（浏览器重连会拿新实例）。
      // 单通道红线（W7）：start 回 -32012（duplex/channel-busy / one-per-session 同码）→ errorKind:'busy'，
      // kernel 的 message 带占用会话/代数/相位，原样透出。
      const busy = error instanceof KernelRpcError && error.code === RPC_DUPLEX_BUSY;
      this.phase = 'closed';
      this.emit({
        type: 'session.state',
        active: false,
        muted: this.muted,
        error: `${busy ? 'kernel duplex 通道被占用' : 'kernel duplex 握手失败'}：${error instanceof Error ? error.message : String(error)}`,
        errorKind: busy ? 'busy' : 'unreachable',
      });
      this.closeLink();
    }
  }

  private connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.options.url, { headers: this.options.headers });
      this.ws = ws;
      const timer = setTimeout(() => {
        reject(new Error(`连接 ${this.options.url} 超时（${this.options.requestTimeoutMs}ms）`));
        try {
          ws.terminate();
        } catch {
          // 已断
        }
      }, this.options.requestTimeoutMs);
      ws.once('open', () => {
        clearTimeout(timer);
        ws.on('message', (raw) => this.handleFrame(String(raw)));
        ws.once('close', () => this.onLinkClosed());
        ws.once('error', () => this.onLinkClosed());
        resolve();
      });
      ws.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  private onLinkClosed(): void {
    if (this.phase === 'closed' || this.stopped) return;
    this.phase = 'closed';
    this.rejectAllPending(new Error('kernel duplex 连接断开'));
    this.emit({
      type: 'session.state',
      active: false,
      muted: this.muted,
      error: 'kernel duplex 连接断开（MiniCPM-o 5.5 会话与连接同生命周期；请重新开始会话）',
      errorKind: 'closed',
    });
  }

  /** kernel → 浏览器：一条 WS text message = 一条 JSON-RPC。 */
  private handleFrame(raw: string): void {
    let frame: RpcFrame;
    try {
      frame = JSON.parse(raw) as RpcFrame;
    } catch {
      return; // 脏帧忽略（与 session bridge 对浏览器脏帧的纪律一致）
    }
    if (frame.method !== undefined) {
      this.handleNotification(frame);
      return;
    }
    const id = typeof frame.id === 'number' ? frame.id : undefined;
    if (id === undefined) return;
    const entry = this.pending.get(id);
    if (entry === undefined) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (frame.error !== undefined) {
      entry.reject(
        new KernelRpcError(
          frame.error.code,
          frame.error.data,
          frame.error.message ?? `JSON-RPC ${frame.error.code ?? 'error'}`,
        ),
      );
    } else {
      entry.resolve(frame.result);
    }
  }

  private handleNotification(frame: RpcFrame): void {
    if (frame.method === NOTIFY_DUPLEX_AUDIO_OUT) {
      const params = (frame.params ?? {}) as KernelAudioOutParams;
      if (typeof params.pcm !== 'string' || params.pcm === '') return;
      this.emit({
        type: 'audio.out',
        pcm: params.pcm,
        ...(params.rate !== undefined ? { sampleRate: params.rate } : {}),
        ...(params.turn !== undefined ? { turn: params.turn } : {}),
      });
      return;
    }
    if (frame.method !== NOTIFY_SESSION_UPDATE) {
      // kernel → client 的请求（session/request_permission 等）：授权桥边界——kernel duplex 面没有审批
      // 下行帧（工具循环在 builtin-duplex-loop 域、不经审批门；NeedsHuman 真人审批接线在 kernel 侧留后续，
      // 内核侧已登记）。这里不伪造批准，如实回不可用。
      if (frame.id !== undefined) {
        this.send({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'kernel-serve 模式未接入该请求面' } });
      }
      return;
    }
    const params = (frame.params ?? {}) as KernelSessionUpdateParams;
    const kind = params.update?.sessionUpdate;
    const duplexMeta = params._meta?.['mint/duplex'];
    if (kind === 'agent_message_chunk') {
      const meta = (duplexMeta ?? {}) as { origin?: string; turn?: number; final?: boolean };
      if (meta.origin !== 'provider') return; // 非小脑口播（骨架文本回合等）：本段只转写 provider 口播
      const text = params.update?.content?.type === 'text' ? params.update.content.text ?? '' : '';
      if (text === '') return;
      this.emit({
        type: 'transcript.delta',
        role: 'assistant',
        text,
        ...(meta.turn !== undefined ? { turn: meta.turn } : {}),
      });
      return;
    }
    if (kind === 'user_message_chunk') {
      // 用户侧转写（W7）：provider 给的 role=user 转写（`[duplex] user_transcript` 缺省开；MiniCPM-o 5.5 不给，
      // 只影响会给的 provider）。纯投影 → transcript.delta{role:'user', source:'asr'}（无 utteranceId——
      // kernel 面不带录音段 id，前端按旧规则并进尾条目）。
      const meta = (duplexMeta ?? {}) as { origin?: string; turn?: number; final?: boolean };
      if (meta.origin !== 'user_transcript') return; // 非 duplex 用户转写（session/prompt 文本等）：不在此路
      const text = params.update?.content?.type === 'text' ? params.update.content.text ?? '' : '';
      if (text === '') return;
      this.emit({ type: 'transcript.delta', role: 'user', text, source: 'asr' });
      return;
    }
    if (kind === 'agent_thought_chunk') {
      const text = params.update?.content?.type === 'text' ? params.update.content.text ?? '' : '';
      if (text === '') return;
      this.emit({ type: 'transcript.think', phase: 'delta', text });
      return;
    }
    if (kind === 'session_info_update' && duplexMeta !== undefined && typeof duplexMeta === 'object') {
      this.applyPhaseInfo(duplexMeta as KernelDuplexMeta);
    }
  }

  /** `_meta["mint/duplex"]` 相位投影：session.state / unit.tick / 打断对账。 */
  private applyPhaseInfo(meta: KernelDuplexMeta): void {
    const previous = this.lastMeta;
    this.lastMeta = meta;
    if (meta.turn !== undefined) this.lastTurn = meta.turn;
    // 会话层相位 + 排队快照（queued 期间相位不变但 queue{position, eta_s} 会变——网关约每 3 秒一条
    // queue_update，每个新快照都要推 session.state；kernel 的排队事件不带 queue_length / ticket_id）
    const queue = meta.phase === 'queued' ? meta.queue : undefined;
    const queueKey = queue !== undefined ? `${queue.position ?? '?'}/${queue.eta_s ?? '?'}` : undefined;
    if (meta.phase !== undefined && (meta.phase !== previous?.phase || queueKey !== this.lastQueueKey)) {
      if (meta.phase === 'closed' || meta.phase === 'failed') {
        this.emit({
          type: 'session.state',
          active: false,
          muted: this.muted,
          error: meta.phase === 'failed' ? 'kernel duplex 会话失败' : 'kernel duplex 会话已关闭',
          errorKind: 'closed',
        });
        this.phase = 'closed';
        return;
      }
      const sessionId = this.sessionId;
      if (meta.phase === 'ready') {
        this.emit({
          type: 'session.state',
          active: true,
          muted: this.muted,
          backendPhase: 'ready',
          mediaMode: this.mediaMode,
          ...(sessionId !== undefined ? { sessionId } : {}),
        });
      } else if (meta.phase === 'connecting' || meta.phase === 'preparing' || meta.phase === 'queued') {
        this.emit({
          type: 'session.state',
          active: true,
          muted: this.muted,
          backendPhase: meta.phase === 'queued' ? 'queued' : 'preparing',
          mediaMode: this.mediaMode,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(queue?.position !== undefined ? { queuePosition: queue.position } : {}),
          ...(queue?.eta_s !== undefined ? { queueEstimatedWaitSeconds: queue.eta_s } : {}),
        });
      }
    }
    this.lastQueueKey = queueKey;
    // 打断对账（kernel 判定的 interrupted：模型被插话让位 / barge_in 落账）
    if (meta.turn_event === 'interrupted') {
      this.emit({ type: 'session.state', active: true, muted: this.muted, interrupted: true, interruptedTurn: meta.turn ?? this.lastTurn });
      this.pendingInterruptUnit = true;
    }
    // 音频时钟推进 → unit.tick（每个 unit 一拍；unit 缺省不推——只推有 unit 号的相位帧）
    const unit = meta.unit;
    if (unit !== undefined && (unit !== previous?.unit || meta.turn_phase !== previous?.turn_phase)) {
      this.emit({
        type: 'unit.tick',
        unitIndex: unit,
        lane: laneOfTurnPhase(meta.turn_phase, this.muted),
        ...(this.pendingInterruptUnit ? { interrupted: true } : {}),
        ts: Date.now(),
      });
      this.pendingInterruptUnit = false;
    }
  }

  // ── 基础件 ─────────────────────────────────────────────

  private requireSession(): string {
    const sessionId = this.sessionId;
    if (sessionId === undefined) throw new Error('kernel duplex 会话尚未建立');
    return sessionId;
  }

  private takeId(): number {
    const id = this.nextRpcId;
    this.nextRpcId += 1;
    return id;
  }

  private requestDuplex(method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.takeId();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`请求超时（${this.options.requestTimeoutMs}ms）：${method}`));
      }, this.options.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  private send(frame: RpcFrame): void {
    const ws = this.ws;
    if (ws === undefined || ws.readyState !== WebSocket.OPEN) {
      throw new Error('kernel duplex 连接未就绪');
    }
    ws.send(JSON.stringify(frame));
  }

  private rejectAllPending(error: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  private closeLink(): void {
    this.phase = 'closed';
    this.rejectAllPending(new Error('kernel duplex closed'));
    this.audioOutbox.length = 0;
    const ws = this.ws;
    this.ws = undefined;
    try {
      ws?.close();
    } catch {
      // 忽略
    }
  }

  private noteDropped(kind: string): void {
    this.dropped.set(kind, (this.dropped.get(kind) ?? 0) + 1);
    if (!this.droppedLogged.has(kind)) {
      this.droppedLogged.add(kind);
      this.options.log?.(`kernel duplex 丢弃不支持的上行帧（后续静默计数）：${kind}`);
    }
  }

  private emit(message: InteractionServerMessage): void {
    try {
      this.listener?.(message);
    } catch {
      // 监听方异常不影响回路（bridge 侧同样纪律）
    }
  }
}

export function createKernelDuplex(options: KernelDuplexOptions): InteractionDuplex {
  return new KernelDuplex(options);
}

/** 工厂（session bridge 的 createDuplex 注入口）：每个浏览器连接一条 kernel 回路。 */
export function createKernelDuplexFactory(options: KernelDuplexOptions): () => InteractionDuplex {
  return () => new KernelDuplex(options);
}
