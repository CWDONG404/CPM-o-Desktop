/**
 * 评测桥连接层：harness 主动反连评测平台的 WebSocket（eval_bridge_v1），管握手、心跳、重连与下行有界队列。
 *
 * - 连上即发 hello，首帧必须是 ready（30 s 内），之后上行帧逐条交给 events.onFrame；
 * - 20 s 一次 ping（平台侧同样 20 s ping、60 s 读超时）；连续两个 ping 周期没有任何入站活动（pong / 帧）判死，terminate
 *   （按周期计数而非墙钟差值，宿主机休眠醒来不会误判，见 heartbeat.ts）；
 * - 非我方关闭：reconnect=true 时隔 1 s 再连一次（再发 hello / 等 ready），仍失败或 reconnect=false → onClosed(byUs=false)；
 * - 我方关闭（close()）：先把排队的控制帧（含 bye）写出，再发 close 帧，等对端回 close，超时 terminate；
 * - 出帧一律经 OutQueue：控制帧优先，音频按时长限额（默认 5 s）丢最旧。
 * 只管连接，不懂会话语义（会话翻译在 session-relay.ts）。
 */
import WebSocket from 'ws';
import { encodeFrame, parseInboundFrame, type AudioOutFrame, type HelloFrame, type InboundFrame, type ReadyFrame } from './frames';
import { HeartbeatMonitor } from './heartbeat';
import { OutQueue, type OutQueueSink, type QueuedFrame } from './out-queue';

export const DEFAULT_PING_INTERVAL_MS = 20_000;
export const DEFAULT_READY_TIMEOUT_MS = 30_000;
export const DEFAULT_RECONNECT_DELAY_MS = 1_000;
/** 关闭握手等对端 close 帧的上限，到点 terminate。 */
export const CLOSE_HANDSHAKE_TIMEOUT_MS = 2_000;
/** reconnect=true 时总共允许的连接次数（首连 + 重连一次）。 */
export const MAX_ATTEMPTS_WITH_RECONNECT = 2;

export interface BridgeConnectionOptions {
  url: string;
  hello: HelloFrame;
  /** 非我方断开后重连一次。 */
  reconnect: boolean;
  pingIntervalMs?: number;
  readyTimeoutMs?: number;
  reconnectDelayMs?: number;
  maxAudioQueueMs?: number;
  headers?: Record<string, string>;
  log: (line: string) => void;
}

export interface ConnectionClosed {
  /** 由我方 close() 发起的正常关闭。 */
  byUs: boolean;
  code: number;
  reason: string;
  /** 累计连接次数（含重连）。 */
  attempts: number;
}

export interface BridgeConnectionEvents {
  /** 收到 ready（每次连接成功一次；attempt 从 1 数）。 */
  onReady(ready: ReadyFrame, attempt: number): void;
  /**
   * ready 之前收到顶层 error 帧（平台拒绝握手：如 protocol_mismatch，随后以 1008 关闭）：连接已就地销毁、不重连，
   * 之后不再回调 onClosed——调用方按致命错误收尾。
   */
  onRejected?(frame: InboundFrame): void;
  onFrame(frame: InboundFrame): void;
  /** 终态：不会再重连。 */
  onClosed(info: ConnectionClosed): void;
  onAudioDropped?(droppedMs: number, queuedMs: number): void;
}

export class BridgeConnection {
  readonly queue: OutQueue;
  private ws: WebSocket | undefined;
  private attempt = 0;
  private ready = false;
  private closing = false;
  private finished = false;
  private readonly heartbeat = new HeartbeatMonitor();
  private pingTimer: NodeJS.Timeout | undefined;
  private readyTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private closeTimer: NodeJS.Timeout | undefined;
  private readonly unparsableLogged = new Set<string>();

  constructor(
    private readonly options: BridgeConnectionOptions,
    private readonly events: BridgeConnectionEvents,
  ) {
    this.queue = new OutQueue({
      ...(options.maxAudioQueueMs !== undefined ? { maxAudioMs: options.maxAudioQueueMs } : {}),
      ...(events.onAudioDropped !== undefined ? { onAudioDropped: events.onAudioDropped } : {}),
    });
  }

  get isReady(): boolean {
    return this.ready;
  }

  get isOpen(): boolean {
    return this.ws !== undefined && this.ws.readyState === WebSocket.OPEN;
  }

  get attempts(): number {
    return this.attempt;
  }

  /** 发起连接（重连由本类内部调度，调用方只需调一次）。 */
  connect(): void {
    if (this.finished || this.ws !== undefined) return;
    this.attempt += 1;
    const readyTimeoutMs = this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    const ws = new WebSocket(this.options.url, {
      ...(this.options.headers !== undefined ? { headers: this.options.headers } : {}),
      handshakeTimeout: readyTimeoutMs,
    });
    this.ws = ws;
    this.options.log(`连接评测平台（第 ${this.attempt} 次）：${redactUrl(this.options.url)}`);
    ws.on('open', () => this.onOpen(ws, readyTimeoutMs));
    ws.on('message', (data) => this.onMessage(data));
    ws.on('pong', () => this.heartbeat.noteActivity());
    ws.on('error', (error) => this.options.log(`连接出错：${error.message}`));
    ws.on('close', (code, reason) => this.onClose(ws, code, reason.toString('utf8')));
  }

  /** 控制帧（bridge-v1 的 OutboundFrame，或 ready 之后切换协议的服务端 face 帧）。 */
  sendControl(frame: Exclude<QueuedFrame, AudioOutFrame>): void {
    this.queue.pushControl(frame);
  }

  sendAudio(frame: QueuedFrame, durationMs: number): void {
    this.queue.pushAudio(frame, durationMs);
  }

  /** 我方正常关闭：排队帧先写出，再发 close 帧；对端不回 close 则到点 terminate。 */
  close(code = 1000, reason = 'bye'): void {
    if (this.finished) return;
    this.closing = true;
    this.clearReconnect();
    const ws = this.ws;
    if (ws === undefined) {
      this.finish({ byUs: true, code, reason });
      return;
    }
    if (ws.readyState === WebSocket.OPEN) {
      this.queue.flush();
      ws.close(code, reason);
      this.closeTimer = setTimeout(() => ws.terminate(), CLOSE_HANDSHAKE_TIMEOUT_MS);
      this.closeTimer.unref?.();
    } else {
      ws.terminate();
    }
  }

  /** 立即销毁（进程收尾用）：不握手、不回调 onClosed。 */
  destroy(): void {
    this.finished = true;
    this.closing = true;
    this.clearTimers();
    this.queue.clear();
    this.ws?.removeAllListeners();
    this.ws?.terminate();
    this.ws = undefined;
  }

  private onOpen(ws: WebSocket, readyTimeoutMs: number): void {
    this.heartbeat.reset();
    ws.send(encodeFrame(this.options.hello));
    this.readyTimer = setTimeout(() => {
      this.options.log(`等待 ready 超时（${readyTimeoutMs}ms），断开`);
      ws.terminate();
    }, readyTimeoutMs);
    this.readyTimer.unref?.();
  }

  private onMessage(data: WebSocket.RawData): void {
    this.heartbeat.noteActivity();
    const frame = parseInboundFrame(data);
    if (frame === undefined) {
      if (!this.unparsableLogged.has('unparsable')) {
        this.unparsableLogged.add('unparsable');
        this.options.log('收到无法解析的帧（非 JSON 对象 / 无 type），忽略；同类只记一次');
      }
      return;
    }
    if (!this.ready) {
      if (frame.type === 'error') {
        const detail = frame as { code?: unknown; message?: unknown };
        this.options.log(`握手被平台拒绝：code=${String(detail.code ?? '-')} message=${String(detail.message ?? '-')}（不重连）`);
        this.destroy();
        this.events.onRejected?.(frame);
        return;
      }
      if (frame.type !== 'ready') {
        this.options.log(`ready 之前收到 ${frame.type} 帧，忽略`);
        return;
      }
      this.ready = true;
      if (this.readyTimer !== undefined) clearTimeout(this.readyTimer);
      this.readyTimer = undefined;
      this.startPing();
      if (this.ws !== undefined) this.queue.attach(sinkOf(this.ws));
      this.events.onReady(frame as ReadyFrame, this.attempt);
      return;
    }
    this.events.onFrame(frame);
  }

  private onClose(ws: WebSocket, code: number, reason: string): void {
    if (this.ws !== ws) return; // 旧连接的迟到 close
    this.ws = undefined;
    const wasReady = this.ready;
    this.ready = false;
    this.clearTimers();
    this.queue.attach(undefined);
    if (this.finished) return;
    if (this.closing) {
      this.finish({ byUs: true, code, reason });
      return;
    }
    this.options.log(`连接断开（code=${code}${reason !== '' ? ` ${reason}` : ''}，${wasReady ? '已就绪' : '未就绪'}）`);
    if (this.options.reconnect && this.attempt < MAX_ATTEMPTS_WITH_RECONNECT) {
      const delay = this.options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
      this.options.log(`${delay}ms 后重连一次`);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        this.connect();
      }, delay);
      return;
    }
    this.finish({ byUs: false, code, reason });
  }

  private startPing(): void {
    const interval = this.options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS;
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      const ws = this.ws;
      if (ws === undefined || ws.readyState !== WebSocket.OPEN) return;
      if (this.heartbeat.tick()) {
        this.options.log(`心跳超时（连续 ${this.heartbeat.idleTicks} 个 ${interval}ms 周期无入站活动），断开`);
        ws.terminate();
        return;
      }
      ws.ping();
    }, interval);
    this.pingTimer.unref?.();
  }

  private finish(info: Omit<ConnectionClosed, 'attempts'>): void {
    if (this.finished) return;
    this.finished = true;
    this.clearTimers();
    this.queue.clear();
    this.events.onClosed({ ...info, attempts: this.attempt });
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  private clearTimers(): void {
    if (this.pingTimer !== undefined) clearInterval(this.pingTimer);
    if (this.readyTimer !== undefined) clearTimeout(this.readyTimer);
    if (this.closeTimer !== undefined) clearTimeout(this.closeTimer);
    this.pingTimer = undefined;
    this.readyTimer = undefined;
    this.closeTimer = undefined;
    this.clearReconnect();
  }
}

function sinkOf(ws: WebSocket): OutQueueSink {
  return {
    get writable() {
      return ws.readyState === WebSocket.OPEN;
    },
    get bufferedAmount() {
      return ws.bufferedAmount;
    },
    send: (data) => ws.send(data),
  };
}

/** 日志里不打印一次性会话令牌（URL 最后一段）。 */
export function redactUrl(url: string): string {
  return url.replace(/(\/sessions\/)([^/?#]+)/, (_match, prefix: string, token: string) =>
    `${prefix}${token.length <= 6 ? '***' : `${token.slice(0, 3)}…${token.slice(-3)}`}`,
  );
}
