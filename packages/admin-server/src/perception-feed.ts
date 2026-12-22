/**
 * 会话外感知音频通道：/ws/perception 端点（桌宠「喊名字开始对话」，唯一契约 docs/desktop-pet.md §11）。
 *
 * 为什么单开一个端点、不复用 /ws/interaction：交互端每个连接都会建一条双工回路（O5 / Fork / wire 台账 / 录音），
 * 会话外等唤醒词只需要把声音喂给本机 KWS——这里只调感知网关 feedAudio，从不碰那些（architecture.md §4 G2：
 * 感知通道用独立的裸采集流，不做 NS/AGC/AEC；会话内旁路喂的是回声消除后、静音时补零的上行，叫不醒）。
 *
 * - 连上即回第一帧 `perception.ready`：armed=true 才开始收；armed=false 带机器码原因（unavailable / kws_not_running /
 *   feed_taken / session_active），随后关闭连接，由客户端自己隔一阵再试；
 * - 同一时刻只收一路（先连上的占用）：KWS 是一条连续流，两路交错喂会互相打断唤醒词；
 * - 单通道红线：有语音会话在连 / 在跑时（voiceSessionActive）上行一律丢弃，并把正在喂的那一路打回
 *   （armed=false / session_active）——会话自己的上行在喂感知，客户端据此放掉空闲麦克风；会话中的命中也不往这里推；
 * - 武装期间每 PERCEPTION_FEED_STATUS_POLL_MS 复查唤醒词引擎：不在跑了（配置被关 / worker 降级）同样打回，免得麦克风白占着；
 * - 唤醒词命中（感知网关 subscribe，kind=wake）→ 下行 `perception.wake{keyword, ts}`，只发给正在喂的那一路。
 * WebSocketServer 用 noServer:true —— upgrade 路由统一在 index.ts 做（同 session-bridge.ts）。
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { PerceptionEvent, PerceptionFeedIdleReason, PerceptionFeedServerMessage, PerceptionGateway } from '@cpmo/protocol';
import { PERCEPTION_FEED_CLOSE_NORMAL, PERCEPTION_FEED_MAX_PAYLOAD_BYTES, PERCEPTION_FEED_STATUS_POLL_MS } from './constants';

export interface PerceptionFeedOptions {
  /** 感知网关（core 注入；缺席或不支持 feedAudio / subscribe 时一律回 armed=false / unavailable）。 */
  perception?: PerceptionGateway;
  /** 此刻有没有语音会话在连 / 在跑（index.ts：session bridge 有在线交互连接，或会话归属 active）。 */
  voiceSessionActive: () => boolean;
  /** 武装期间复查唤醒词引擎的间隔（缺省 PERCEPTION_FEED_STATUS_POLL_MS；测试缩短）。 */
  statusPollMs?: number;
}

export interface PerceptionFeed {
  wss: WebSocketServer;
  /** 由 index.ts 的 upgrade 路由调用。 */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** 当前正在喂的连接数（0 / 1）。 */
  armedCount(): number;
  close(): void;
}

/** ws 的 RawData（Buffer / ArrayBuffer / Buffer[]）→ 连续字节。 */
function toBytes(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export function createPerceptionFeed(options: PerceptionFeedOptions): PerceptionFeed {
  const wss = new WebSocketServer({ noServer: true, maxPayload: PERCEPTION_FEED_MAX_PAYLOAD_BYTES });
  const gateway = options.perception;
  const feedAudio = gateway?.feedAudio?.bind(gateway);
  const subscribe = gateway?.subscribe?.bind(gateway);
  const pollMs = options.statusPollMs ?? PERCEPTION_FEED_STATUS_POLL_MS;

  /** 正在喂的那一路（至多一条）及其附属：命中订阅、引擎复查定时器。 */
  let feeder: WebSocket | undefined;
  let unsubscribe: (() => void) | undefined;
  let pollTimer: NodeJS.Timeout | undefined;

  const send = (socket: WebSocket, message: PerceptionFeedServerMessage): void => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  };

  const kwsRunning = (): boolean => {
    try {
      return gateway?.status().kws.running === true;
    } catch {
      return false;
    }
  };

  /** 这条连接为什么不能武装（undefined = 可以）。 */
  const idleReason = (): PerceptionFeedIdleReason | undefined => {
    if (feedAudio === undefined || subscribe === undefined) return 'unavailable';
    if (!kwsRunning()) return 'kws_not_running';
    if (options.voiceSessionActive()) return 'session_active';
    if (feeder !== undefined) return 'feed_taken';
    return undefined;
  };

  /** 摘掉正在喂的那一路（只认当前 feeder；重复调用无副作用）。 */
  const disarm = (socket: WebSocket): void => {
    if (feeder !== socket) return;
    feeder = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    if (pollTimer !== undefined) clearInterval(pollTimer);
    pollTimer = undefined;
  };

  /** 回 armed=false + 原因后关闭（武装中的先摘掉，之后到达的帧一律不认）。 */
  const refuse = (socket: WebSocket, reason: PerceptionFeedIdleReason): void => {
    disarm(socket);
    send(socket, { type: 'perception.ready', armed: false, reason });
    socket.close(PERCEPTION_FEED_CLOSE_NORMAL);
  };

  const onPerception = (event: PerceptionEvent): void => {
    const current = feeder;
    if (event.kind !== 'wake' || current === undefined) return;
    // 有语音会话时的命中来自会话自己的上行（rule-gate 照常处理），不是「叫醒」
    if (options.voiceSessionActive()) return;
    send(current, { type: 'perception.wake', keyword: event.keyword ?? '', ts: event.ts });
  };

  wss.on('connection', (socket: WebSocket) => {
    const reason = idleReason();
    if (reason !== undefined || feedAudio === undefined || subscribe === undefined) {
      refuse(socket, reason ?? 'unavailable');
      return;
    }
    feeder = socket;
    unsubscribe = subscribe(onPerception);
    pollTimer = setInterval(() => {
      if (feeder === socket && !kwsRunning()) refuse(socket, 'kws_not_running');
    }, pollMs);
    pollTimer.unref();
    send(socket, { type: 'perception.ready', armed: true });

    socket.on('message', (data: RawData, isBinary: boolean) => {
      // 上行只认二进制 PCM16 帧；文本帧（以后的控制帧）目前一律忽略
      if (!isBinary || feeder !== socket) return;
      if (options.voiceSessionActive()) {
        refuse(socket, 'session_active');
        return;
      }
      const bytes = toBytes(data);
      if (bytes.byteLength < 2) return;
      try {
        feedAudio(bytes);
      } catch {
        // 感知侧异常不拖垮通道（引擎自己降级并 trace）
      }
    });
    socket.on('close', () => disarm(socket));
    socket.on('error', () => disarm(socket));
  });

  return {
    wss,
    handleUpgrade(request, socket, head) {
      wss.handleUpgrade(request, socket, head, (client) => {
        wss.emit('connection', client, request);
      });
    },
    armedCount() {
      return feeder !== undefined ? 1 : 0;
    },
    close() {
      if (feeder !== undefined) disarm(feeder);
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}
