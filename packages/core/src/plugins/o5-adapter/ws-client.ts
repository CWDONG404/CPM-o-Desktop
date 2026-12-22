/**
 * O5 后端 WS 客户端（JSON 文本帧；moss-live 另有 tagged-v1 二进制帧）。
 *
 * - 经 WireCodec 与后端方言互译（semantic-v3 / semantic-v4 直连 / realtime-plain / gpt-live / moss-live）；
 * - 握手 headers 支持鉴权（token 优先配置中心 o5-adapter.backendToken，回退环境变量）；
 * - 未连接时 send 进 outbox，连接后按序冲刷；
 * - semantic-v3 / v4 方言默认带网关队列门控：连接后等 session.queue_done
 *   （直连 worker 兜底 session.created）才冲刷 outbox（init 不抢跑）；
 *   排队进度帧（session.queued / queue_update）每来一条就续期，进度停了超过
 *   queueDoneTimeoutMs（默认 30s）才以 session.closed(queue_gate_timeout) 上抛；
 * - 生命周期（session.created/closed）与连接关闭单独通道上抛。
 *
 * 暂不做自动重连：O5 会话与连接同生命周期，断连即会话终止，由上层决定重建
 * （对齐 Go 版服务端行为：generation 管理放在会话层）。
 */
import { INPUT_SAMPLE_RATE, PCM16_BYTES_PER_SAMPLE, QUEUE_HOLD_MAX_UNITS, type InputAppendEvent, type O5ClientEvent, type O5ServerEvent } from '@cpmo/protocol';
import { SemanticV3Codec, isSemanticDialect, type WireCodec, type WireDecodeResult, type WireLifecycleEvent, type WireUsageSnapshot } from './wire-dialect';

/** ws 的 message data → 字节。字符串和无法识别的形态返回 null。 */
function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (Array.isArray(data)) {
    const parts = data.filter((part): part is Uint8Array => part instanceof Uint8Array);
    if (parts.length !== data.length || parts.length === 0) return null;
    const merged = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    return merged;
  }
  return null;
}

export type ServerEventHandler = (event: O5ServerEvent) => void;
export type ClientEventHandler = (event: O5ClientEvent) => void;
export type LifecycleHandler = (event: WireLifecycleEvent) => void;
export type SpTokenHandler = (token: string) => void;
export type CloseHandler = (code: number, reason: string) => void;
/** 只落台账的下行控制帧（codec 已去媒体）。 */
export type DiagnosticHandler = (frame: Record<string, unknown>) => void;
export type UsageHandler = (usage: WireUsageSnapshot) => void;

export interface O5WsClientOptions {
  /** 握手 headers（如 Authorization: Bearer <token>）。 */
  headers?: Record<string, string>;
  /** wire 方言编解码器（缺省 semantic-v3 直连）。 */
  codec?: WireCodec;
  /** 跳过 TLS 证书校验（自签/内网 CA 的 wss 端点用；仅限实验环境）。 */
  tlsInsecureSkipVerify?: boolean;
  /**
   * 网关队列门控（缺省：semantic-v3 / v4 方言开、其余方言关）。
   * MiniCPM-o-Demo gateway.py 连接后先发 session.queued/queue_update 排队进度，
   * worker 分配成功必发 session.queue_done——queue_done 前发 init 会打在还没
   * 就绪的代理链路上，因此 outbox 持续缓存直到 queue_done（或 session.created，
   * 直连 worker 无队列帧的兜底）。
   */
  queueGate?: boolean;
  /**
   * 队列门控的静默超时（毫秒，默认 30s）：从连上起计时，每收到一条排队进度（session.queued / queue_update，
   * 网关排队期间约每 3 秒一条）重新计时——排得再久，只要进度还在来就一直等；进度停了这么久还没等到 queue_done
   * 视为排队失败，以 session.closed(reason='queue_gate_timeout') 上抛并断开。
   */
  queueDoneTimeoutMs?: number;
  /**
   * session.created 前不推流（realtime-plain 方言用）：init 随 queue_done 放行，
   * 其余上行事件（音频 unit 等）继续缓存，直到 session.created 才冲刷——
   * 该协议在 created 前收到 input.append 有被踢风险（探针脚本同款时序）。
   * 超时沿用 queueDoneTimeoutMs（从 queue_done 起重新计时），超时以
   * session.closed(reason='created_gate_timeout') 上抛并断开。
   */
  holdInputUntilCreated?: boolean;
  /**
   * outbox 里 input.append（音频 unit）的缓存上限（缺省 OUTBOX_MAX_INPUT_UNITS）：连接 / 冷启动期间
   * 推流不停，超出丢最旧的音频 unit（init / tool_result 等非音频事件永不丢）。网关排队中另收紧到 QUEUE_HOLD_MAX_UNITS。
   */
  outboxMaxInputUnits?: number;
  /**
   * outbox 丢最旧音频 unit 时的回调（o5-adapter 据此记指标 / 流水；观测不改流）。
   * reason：outbox_overflow = 超过 outboxMaxInputUnits；queue_hold = 网关排队中只留最近 QUEUE_HOLD_MAX_UNITS 个。
   */
  onOutboxDropped?: (event: InputAppendEvent, reason: 'outbox_overflow' | 'queue_hold') => void;
  /** 实时音频块（codec.encodeAudioChunk）缓冲满丢最旧时的回调（参数 = 丢掉的时长 ms）。 */
  onAudioChunkDropped?: (durationMs: number) => void;
  /** 关闭握手（codec.encodeClose）等 session.closed 的上限（毫秒，缺省 CLOSE_HANDSHAKE_TIMEOUT_MS）。 */
  closeHandshakeTimeoutMs?: number;
}

/** 关闭握手默认上限：发 session.close 后最多等这么久收 session.closed（拿最终用量），到点直接断开。 */
export const CLOSE_HANDSHAKE_TIMEOUT_MS = 5_000;

/** 队列门控默认静默超时（网关排队进度约每 3 秒一条，30 秒 ≈ 连续丢 10 条才判失败）。 */
export const DEFAULT_QUEUE_DONE_TIMEOUT_MS = 30_000;

/**
 * outbox 里最多缓存多少个音频 unit（1 unit = 1 秒）：会话切换时新一代连接的冷启动最长约 28 秒，
 * 这期间麦克风帧全部进 outbox（FC 模式下 ACK 队列另有 30 unit 冷启动缓冲，outbox 只有 1 个在途 unit；
 * plain 模式 / 关 ACK 时音频直接进 outbox，才会真的靠这个上限）。超出丢最旧，保实时性。
 */
export const OUTBOX_MAX_INPUT_UNITS = 60;

/** 16k PCM16 每毫秒字节数（实时音频块的时长换算）。 */
const PCM16_16K_BYTES_PER_MS = (INPUT_SAMPLE_RATE * PCM16_BYTES_PER_SAMPLE) / 1000;

export class O5WsClient {
  private ws: import('ws').WebSocket | null = null;
  private readonly diagnosticHandlers: DiagnosticHandler[] = [];
  private readonly usageHandlers: UsageHandler[] = [];
  /** 实时音频块缓冲（已编码的 wire 文本 + 时长）：连接 / created 门控期间到达的块，就绪后保序冲刷。 */
  private readonly audioOutbox: Array<{ frames: unknown[]; durationMs: number }> = [];
  private audioOutboxMs = 0;
  private readonly onAudioChunkDropped: ((durationMs: number) => void) | undefined;
  private readonly closeHandshakeTimeoutMs: number;
  /** 关闭握手中的 socket（已发 session.close、等 session.closed）：此间只认最终用量 / 诊断帧，其余一律丢弃。 */
  private draining: import('ws').WebSocket | null = null;
  private drainTimer: NodeJS.Timeout | null = null;
  private readonly handlers: ServerEventHandler[] = [];
  private readonly outboundHandlers: ClientEventHandler[] = [];
  private readonly rawHandlers: Array<(direction: 'in' | 'out', payload: unknown) => void> = [];
  private readonly lifecycleHandlers: LifecycleHandler[] = [];
  private readonly spTokenHandlers: SpTokenHandler[] = [];
  private readonly closeHandlers: CloseHandler[] = [];
  private readonly outbox: O5ClientEvent[] = [];
  private readonly codec: WireCodec;
  private readonly headers: Record<string, string>;
  private readonly tlsInsecureSkipVerify: boolean;
  private readonly queueGateEnabled: boolean;
  private readonly queueDoneTimeoutMs: number;
  private readonly holdInputUntilCreated: boolean;
  private readonly outboxMaxInputUnits: number;
  private readonly onOutboxDropped: ((event: InputAppendEvent, reason: 'outbox_overflow' | 'queue_hold') => void) | undefined;
  /** 队列门控中：连接已开但 queue_done 未到，send 继续进 outbox。 */
  private gated = false;
  /** 门控期间收到过排队进度（超时说明据此区分「网关没回帧」与「排队进度停了」）。 */
  private queueProgressSeen = false;
  /** 最近一条排队进度报的位置（超时说明用）。 */
  private lastQueuePosition: number | undefined;
  /**
   * 已主动 close()：此后到达的下行帧一律忽略——会话切换时旧连接关闭后的迟到帧（committed / spoken 残留）
   * 不能再进共享的 o5-adapter（否则会把新连接的 ACK 队列误判为已暖、把 bridge 的准备阶段误置为就绪）。
   */
  private closed = false;
  /** created 门控（holdInputUntilCreated）：session.created 已到，推流放行。 */
  private createdSeen = false;
  private gateTimer: NodeJS.Timeout | null = null;
  private createdTimer: NodeJS.Timeout | null = null;

  constructor(private readonly url?: string, options: O5WsClientOptions = {}) {
    this.codec = options.codec ?? new SemanticV3Codec();
    this.headers = options.headers ?? {};
    this.tlsInsecureSkipVerify = options.tlsInsecureSkipVerify ?? false;
    // 队列门控缺省只对 semantic-v3 / v4（网关）生效；其余方言由 o5-adapter 按配置显式传入
    this.queueGateEnabled = options.queueGate ?? isSemanticDialect(this.codec.dialect);
    this.queueDoneTimeoutMs = options.queueDoneTimeoutMs ?? DEFAULT_QUEUE_DONE_TIMEOUT_MS;
    this.holdInputUntilCreated = options.holdInputUntilCreated ?? false;
    this.outboxMaxInputUnits = Math.max(1, options.outboxMaxInputUnits ?? OUTBOX_MAX_INPUT_UNITS);
    this.onOutboxDropped = options.onOutboxDropped;
    this.onAudioChunkDropped = options.onAudioChunkDropped;
    this.closeHandshakeTimeoutMs = options.closeHandshakeTimeoutMs ?? CLOSE_HANDSHAKE_TIMEOUT_MS;
  }

  /** 方言自带实时音频通道（codec.encodeAudioChunk）：浏览器块到达即直发，unit 不上 wire。 */
  get supportsAudioChunks(): boolean {
    return typeof this.codec.encodeAudioChunk === 'function';
  }

  /** 实时音频缓冲里待发的时长（ms，观测 / 测试用）。 */
  get queuedAudioMs(): number {
    return this.audioOutboxMs;
  }

  /** 关闭握手进行中（已发 session.close、socket 还开着等 session.closed）。 */
  get isDraining(): boolean {
    return this.draining !== null;
  }

  /** 已被 close()（会话切换关掉的上一代连接 / 会话结束）。 */
  get isClosed(): boolean {
    return this.closed;
  }

  /** outbox 里待发的音频 unit 数（观测 / 测试用）。 */
  get queuedInputUnits(): number {
    return this.outbox.filter((event) => event.type === 'input.append').length;
  }

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === this.ws.OPEN;
  }

  /** 队列门控是否仍在等 queue_done（联调观测用）。 */
  get isQueueGated(): boolean {
    return this.gated;
  }

  /**
   * 网关正在排队：门控中且已收到排队进度（queued / queue_update）。有空闲 worker 时网关直接 queue_done、不会进这个态。
   * 排队中上行音频只留最近 QUEUE_HOLD_MAX_UNITS 个（outbox 这里；FC 的 ACK 队列由 o5-adapter 按此收紧）。
   */
  get isQueued(): boolean {
    return this.gated && this.queueProgressSeen;
  }

  get dialect(): string {
    return this.codec.dialect;
  }

  /** 连接目标 URL（观测/测试用；video 模式会带 ?mode=video 查询串）。 */
  get endpoint(): string | undefined {
    return this.url;
  }

  onEvent(handler: ServerEventHandler): () => void {
    this.handlers.push(handler);
    return () => {
      const index = this.handlers.indexOf(handler);
      if (index >= 0) this.handlers.splice(index, 1);
    };
  }

  /** 上行事件观测口（语义事件层，encode 前；wire 台账落账用——观测不改流）。 */
  onOutbound(handler: ClientEventHandler): () => void {
    this.outboundHandlers.push(handler);
    return () => {
      const index = this.outboundHandlers.indexOf(handler);
      if (index >= 0) this.outboundHandlers.splice(index, 1);
    };
  }

  /** Actual encoded model input and undecoded model output, including otherwise ignored fields. */
  onRawFrame(handler: (direction: 'in' | 'out', payload: unknown) => void): () => void {
    this.rawHandlers.push(handler);
    return () => { const index = this.rawHandlers.indexOf(handler); if (index >= 0) this.rawHandlers.splice(index, 1); };
  }

  /** 会话生命周期（session.created / session.closed，方言侧信封事件）。 */
  onLifecycle(handler: LifecycleHandler): () => void {
    this.lifecycleHandlers.push(handler);
    return () => {
      const index = this.lifecycleHandlers.indexOf(handler);
      if (index >= 0) this.lifecycleHandlers.splice(index, 1);
    };
  }

  /** sp_token 流（只存不用——红线 §14.3，供审计落库/联调观测）。 */
  onSpToken(handler: SpTokenHandler): () => void {
    this.spTokenHandlers.push(handler);
    return () => {
      const index = this.spTokenHandlers.indexOf(handler);
      if (index >= 0) this.spTokenHandlers.splice(index, 1);
    };
  }

  /** 只落台账的下行控制帧（命令回执 / 命令被拒 / 用户字幕…，codec 已去媒体）；关闭握手期间的最终帧也走这里。 */
  onDiagnostic(handler: DiagnosticHandler): () => void {
    this.diagnosticHandlers.push(handler);
    return () => {
      const index = this.diagnosticHandlers.indexOf(handler);
      if (index >= 0) this.diagnosticHandlers.splice(index, 1);
    };
  }

  /** 前台模型自报的累计用量快照（含关闭握手拿到的最终用量）。 */
  onUsage(handler: UsageHandler): () => void {
    this.usageHandlers.push(handler);
    return () => {
      const index = this.usageHandlers.indexOf(handler);
      if (index >= 0) this.usageHandlers.splice(index, 1);
    };
  }

  onClose(handler: CloseHandler): () => void {
    this.closeHandlers.push(handler);
    return () => {
      const index = this.closeHandlers.indexOf(handler);
      if (index >= 0) this.closeHandlers.splice(index, 1);
    };
  }

  async connect(): Promise<void> {
    if (!this.url) {
      throw new Error('语音模型未配置：o5-adapter.backendWsUrl 为空');
    }
    const { WebSocket } = await import('ws');
    const ws = new WebSocket(this.url, {
      headers: this.headers,
      // 自签/内网 CA 的 wss 端点（仅实验环境；配置项 o5-adapter.tlsInsecureSkipVerify）
      ...(this.tlsInsecureSkipVerify ? { rejectUnauthorized: false } : {}),
    });
    this.ws = ws;
    // 监听与门控必须在 'open' 回调里同步就位，不能等 await 回来再挂：网关 worker 空闲时 queue_done 会随
    // 握手响应同包到达，ws 在 open 之后（先于 await 的续体）就派发这些 message——晚挂即丢帧，
    // init 永远不发，30s 后才以 queue_gate_timeout 报错（e2e「queue_done 随握手同包到达」用例锁住）。
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.observeRaw('out', { type: 'transport.binary', payload_b64: Buffer.from(data as Buffer).toString('base64') });
        const bytes = toBytes(data);
        if (bytes !== null && this.codec.decodeBinary !== undefined && this.draining !== ws && !this.closed) {
          this.dispatchResult(this.codec.decodeBinary(bytes));
        }
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(data));
      } catch {
        this.observeRaw('out', { type: 'transport.non_json', text: String(data) });
        return; // 非 JSON 帧忽略
      }
      if (this.draining === ws) {
        if (!isBinary) this.observeRaw('out', parsed);
        this.drainFrame(parsed);
        return;
      }
      this.dispatch(parsed, isBinary);
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => {
        this.onOpen(ws);
        resolve();
      });
      ws.once('error', (error) => reject(error));
    });
  }

  /** 握手完成（同步执行，先于任何下行 message 派发）：方言首帧、挂 close 监听、布置队列门控或直接冲刷 outbox。 */
  private onOpen(ws: import('ws').WebSocket): void {
    ws.on('close', (code, reason) => {
      this.clearGateTimer();
      this.clearCreatedTimer();
      if (this.draining === ws) this.finishDrain();
      this.gated = false;
      for (const handler of this.closeHandlers) handler(code, String(reason));
    });
    // 方言握手首帧（moss-live attach_session）必须先于 outbox 里的 session.init。
    for (const frame of this.codec.onOpen?.() ?? []) this.writeFrame(ws, frame);
    if (this.queueGateEnabled) {
      // 网关队列门控：queue_done（或 session.created 兜底）前不冲刷 outbox；
      // 排队进度每来一条续期，静默超时以 session.closed(queue_gate_timeout) 上抛清晰错误并断开。
      this.gated = true;
      this.armGateTimer();
    } else {
      this.flushOutbox(ws);
      // 无队列门控（直连 worker）：init 已随冲刷放行，created 门控立即起表
      this.armCreatedTimer();
    }
  }

  /** 当前门控下该事件能否立发（created 门控只放行 session.init）。 */
  private canSendNow(event: O5ClientEvent): boolean {
    if (!this.isConnected || this.gated) return false;
    if (!this.holdInputUntilCreated || this.createdSeen) return true;
    return event.type === 'session.init';
  }

  /** 冲刷 outbox：只发当前门控放行的事件，其余保序留在缓存；实时音频块排在事件之后（init 必须先上 wire）。 */
  private flushOutbox(ws: import('ws').WebSocket): void {
    const pending = this.outbox.splice(0);
    for (const event of pending) {
      if (this.canSendNow(event)) {
        this.sendNow(ws, event);
      } else {
        this.outbox.push(event);
      }
    }
    if (this.canSendAudioNow()) {
      for (const chunk of this.audioOutbox.splice(0)) {
        for (const frame of chunk.frames) this.writeFrame(ws, frame);
      }
      this.audioOutboxMs = 0;
    }
  }

  /** 实时音频块能否立发：与音频 unit 同一套门控（连上、出了队列门、created 门控已放行）。 */
  private canSendAudioNow(): boolean {
    return this.isConnected && !this.gated && (!this.holdInputUntilCreated || this.createdSeen);
  }

  /**
   * 实时音频块（16k PCM16，浏览器块原样）：codec 编码成一帧或一组帧（moss-live 会一拆多，返回 Uint8Array[]），
   * 就绪即发，否则进音频缓冲（上限 = outboxMaxInputUnits 秒，超出丢最旧并回调）。
   * 不经 onOutbound / wire 台账——每秒 8 帧，台账里有 unit 级的 input.append 留痕。
   */
  sendAudioChunk(pcm16: Uint8Array): void {
    if (this.closed || this.codec.encodeAudioChunk === undefined) return;
    const encoded = this.codec.encodeAudioChunk(pcm16);
    if (encoded === null || encoded === undefined) return;
    const frames = Array.isArray(encoded) ? encoded : [encoded];
    if (frames.length === 0) return;
    if (this.ws && this.canSendAudioNow()) {
      for (const frame of frames) this.writeFrame(this.ws, frame);
      return;
    }
    const durationMs = pcm16.length / PCM16_16K_BYTES_PER_MS;
    this.audioOutbox.push({ frames, durationMs });
    this.audioOutboxMs += durationMs;
    const capMs = this.outboxMaxInputUnits * 1000;
    while (this.audioOutboxMs > capMs && this.audioOutbox.length > 1) {
      const dropped = this.audioOutbox.shift()!;
      this.audioOutboxMs -= dropped.durationMs;
      this.onAudioChunkDropped?.(dropped.durationMs);
    }
  }

  /**
   * （重新）起队列门控的静默计时：连上时起表，之后每条排队进度重起——超时 = 这么久既没有进度也没有 queue_done。
   * 说明按是否收到过进度区分：一条都没有 = 端点多半不是网关；有过 = 排队进度停了（网关无响应 / 排队被丢弃）。
   */
  private armGateTimer(): void {
    this.clearGateTimer();
    this.gateTimer = setTimeout(() => {
      if (!this.gated) return;
      this.gated = false;
      const silence = `${this.queueDoneTimeoutMs}ms`;
      // 说明会被 bridge 包进「语音模型关闭了会话：<reason>（<message>）」——这里不再套括号
      const position =
        this.lastQueuePosition !== undefined && this.lastQueuePosition > 0 ? `，最后一次报第 ${this.lastQueuePosition} 位` : '';
      const closed: WireLifecycleEvent = {
        type: 'session.closed',
        reason: 'queue_gate_timeout',
        message: this.queueProgressSeen
          ? `等待网关 session.queue_done 期间排队进度已 ${silence} 没有更新${position}：网关可能已无响应或排队被丢弃，init 未发送。`
          : `连接后 ${silence} 内没收到网关的排队进度或 session.queue_done：端点可能不是网关且未回任何帧，` +
            '直连 worker 请关闭「网关队列门控」；init 未发送。',
        raw: {},
      };
      for (const handler of this.lifecycleHandlers) handler(closed);
      this.close();
    }, this.queueDoneTimeoutMs);
    this.gateTimer.unref?.();
  }

  /** 门控期间的排队进度（queued / update）：记下位置并续期静默计时；门已开（迟到的进度帧）不再动计时。 */
  private noteQueueProgress(progress: { position?: number }): void {
    if (!this.gated) return;
    this.queueProgressSeen = true;
    if (progress.position !== undefined) this.lastQueuePosition = progress.position;
    // 进入排队：连上到第一条进度之间已攒下的音频也按排队口径收紧
    this.trimQueuedInputs(QUEUE_HOLD_MAX_UNITS, 'queue_hold');
    this.armGateTimer();
  }

  private clearGateTimer(): void {
    if (this.gateTimer !== null) {
      clearTimeout(this.gateTimer);
      this.gateTimer = null;
    }
  }

  private clearCreatedTimer(): void {
    if (this.createdTimer !== null) {
      clearTimeout(this.createdTimer);
      this.createdTimer = null;
    }
  }

  /** 打开队列门并冲刷缓存（queue_done / session.created 触发）。 */
  private openGate(): void {
    if (!this.gated) return;
    this.gated = false;
    this.clearGateTimer();
    if (this.isConnected && this.ws) this.flushOutbox(this.ws);
    // created 门控：init 已随本次冲刷放行，从现在起限时等 session.created
    this.armCreatedTimer();
  }

  /** created 门控计时（openGate 后 / 无队列门控的 connect 后启动）。 */
  private armCreatedTimer(): void {
    if (!this.holdInputUntilCreated || this.createdSeen || this.createdTimer !== null) return;
    this.createdTimer = setTimeout(() => {
      if (this.createdSeen) return;
      const closed: WireLifecycleEvent = {
        type: 'session.closed',
        reason: 'created_gate_timeout',
        message:
          `等待后端 session.created 超时（${this.queueDoneTimeoutMs}ms）：` +
          'init 已发送但会话未建立（init 被拒或 worker 未就绪），推流未开始。',
        raw: {},
      };
      for (const handler of this.lifecycleHandlers) handler(closed);
      this.close();
    }, this.queueDoneTimeoutMs);
    this.createdTimer.unref?.();
  }

  /** 未连接或门控中缓存，就绪后冲刷。 */
  send(event: O5ClientEvent): void {
    for (const handler of this.outboundHandlers) handler(event);
    if (this.ws && this.canSendNow(event)) {
      this.sendNow(this.ws, event);
    } else {
      this.enqueueOutbox(event);
    }
  }

  /** 进 outbox；音频 unit 超过上限丢最旧的音频 unit（非音频事件保序不丢），每丢一个上报一次。网关排队中上限收紧到 QUEUE_HOLD_MAX_UNITS。 */
  private enqueueOutbox(event: O5ClientEvent): void {
    if (event.type === 'input.append') {
      const hold = this.isQueued && QUEUE_HOLD_MAX_UNITS < this.outboxMaxInputUnits;
      this.trimQueuedInputs((hold ? QUEUE_HOLD_MAX_UNITS : this.outboxMaxInputUnits) - 1, hold ? 'queue_hold' : 'outbox_overflow');
    }
    this.outbox.push(event);
  }

  /** outbox 里的音频 unit 修剪到最多 keep 个（丢最旧，非音频事件保序不动）。 */
  private trimQueuedInputs(keep: number, reason: 'outbox_overflow' | 'queue_hold'): void {
    let excess = this.queuedInputUnits - Math.max(0, keep);
    while (excess > 0) {
      const index = this.outbox.findIndex((item) => item.type === 'input.append');
      if (index < 0) break;
      const [dropped] = this.outbox.splice(index, 1);
      if (dropped !== undefined && dropped.type === 'input.append') this.onOutboxDropped?.(dropped, reason);
      excess -= 1;
    }
  }

  /** 下行帧分发（WS message 回调调用；测试也经此注入一帧 wire 数据）。已 close() 的连接忽略一切迟到帧。 */
  dispatch(rawFrame: unknown, rawObserved = false): void {
    if (!rawObserved) this.observeRaw('out', rawFrame);
    if (this.closed) return;
    this.dispatchResult(this.codec.decode(rawFrame));
  }

  /** 下行二进制帧分发（测试注入用；真实连接走 connect 里的 isBinary 分支）。 */
  dispatchBinary(data: Uint8Array): void {
    if (this.closed || this.codec.decodeBinary === undefined) return;
    this.dispatchResult(this.codec.decodeBinary(data));
  }

  private dispatchResult(result: WireDecodeResult): void {
    if (result.lifecycle) {
      const lifecycle = result.lifecycle;
      // 排队还在推进（queued / update）：门控静默计时续期——排得久不算失败，进度停了才算
      if (lifecycle.type === 'session.queue' && lifecycle.phase !== 'done') this.noteQueueProgress(lifecycle);
      if (lifecycle.type === 'session.created') {
        // created 门控放行：缓存的音频 unit 从此冲刷
        this.createdSeen = true;
        this.clearCreatedTimer();
      }
      // 门控放行点：queue_done 为正门；session.created 为直连 worker 兜底
      //（真机网关 queue_done 必发——gateway.py assign_worker span 内无条件发送）
      if (
        (lifecycle.type === 'session.queue' && lifecycle.phase === 'done') ||
        lifecycle.type === 'session.created'
      ) {
        this.openGate();
      }
      if (lifecycle.type === 'session.created' && !this.gated && this.isConnected && this.ws) {
        // 队列门早已打开（常规 realtime-plain 时序：queue_done → init → created）：
        // openGate 已因 !gated 短路，这里补冲刷 created 门控攒下的音频 unit。
        this.flushOutbox(this.ws);
      }
      for (const handler of this.lifecycleHandlers) handler(lifecycle);
    }
    for (const token of result.spTokens ?? []) {
      for (const handler of this.spTokenHandlers) handler(token);
    }
    for (const frame of result.diagnostics ?? []) {
      for (const handler of this.diagnosticHandlers) handler(frame);
    }
    if (result.usage !== undefined) {
      for (const handler of this.usageHandlers) handler(result.usage);
    }
    for (const event of result.events) {
      for (const handler of this.handlers) handler(event);
    }
    // 方言回帧（moss-live session.update / 播放回执）在语义事件之后发，保证音频先交给上层。
    this.flushReplies();
  }

  /** 发送 codec 状态机攒下的回帧。未连接时留在 codec 里，下次再取。 */
  private flushReplies(): void {
    if (this.codec.drainFrames === undefined || this.ws === null || !this.isConnected) return;
    for (const frame of this.codec.drainFrames()) this.writeFrame(this.ws, frame);
  }

  /**
   * 主动关闭。方言有关闭握手（codec.encodeClose，gpt-live）且会话已建立时：先发 session.close，socket 留着最多
   * closeHandshakeTimeoutMs 等 session.closed（拿最终用量、避免网关记「未确认用量」），收到即断开；此间到达的下行帧
   * 只把用量 / 诊断（含最终 closed 帧原文）交给 onUsage / onDiagnostic，不再进语义事件与生命周期（上层已收尾）。
   */
  close(): void {
    const ws = this.ws;
    this.closed = true;
    this.clearGateTimer();
    this.clearCreatedTimer();
    this.gated = false;
    this.ws = null;
    this.outbox.length = 0;
    this.audioOutbox.length = 0;
    this.audioOutboxMs = 0;
    if (ws === null || this.draining === ws) return;
    const closeFrame =
      this.createdSeen && ws.readyState === ws.OPEN && this.codec.encodeClose !== undefined ? this.codec.encodeClose() : null;
    if (closeFrame === null || closeFrame === undefined) {
      ws.close();
      return;
    }
    try {
      ws.send(JSON.stringify(closeFrame));
    } catch {
      ws.close();
      return;
    }
    this.draining = ws;
    this.drainTimer = setTimeout(() => this.finishDrain(), this.closeHandshakeTimeoutMs);
    this.drainTimer.unref?.();
  }

  /** 关闭握手期间的下行帧：用量 / 诊断照收（最终 closed 帧原文也进诊断），收到 closed 即断开。 */
  private drainFrame(rawFrame: unknown): void {
    const result = this.codec.decode(rawFrame);
    for (const frame of result.diagnostics ?? []) {
      for (const handler of this.diagnosticHandlers) handler(frame);
    }
    if (result.usage !== undefined) {
      for (const handler of this.usageHandlers) handler(result.usage);
    }
    if (result.lifecycle?.type === 'session.closed') {
      for (const handler of this.diagnosticHandlers) handler(result.lifecycle.raw);
      this.finishDrain();
    }
  }

  private finishDrain(): void {
    if (this.drainTimer !== null) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    const ws = this.draining;
    this.draining = null;
    ws?.close();
  }

  private sendNow(ws: import('ws').WebSocket, event: O5ClientEvent): void {
    const wire = this.codec.encode(event);
    if (wire !== null) {
      this.writeFrame(ws, wire);
      this.observeRaw('in', wire);
    }
    const binary = this.codec.encodeBinary?.(event);
    if (binary !== undefined && binary !== null) {
      for (const frame of binary) this.writeFrame(ws, frame);
    }
    this.flushReplies();
  }

  /** JSON 文本帧，或 moss-live 的 Uint8Array 二进制帧。 */
  private writeFrame(ws: import('ws').WebSocket, frame: unknown): void {
    if (frame instanceof Uint8Array) {
      ws.send(frame);
      return;
    }
    ws.send(JSON.stringify(frame));
  }

  private observeRaw(direction: 'in' | 'out', payload: unknown): void {
    for (const handler of this.rawHandlers) {
      try { handler(direction, payload); } catch { /* Observability cannot break the transport. */ }
    }
  }
}
