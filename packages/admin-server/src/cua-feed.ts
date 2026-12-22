/**
 * 桌宠「只操作电脑」asr 路线的音频通道：/ws/cua。
 *
 * - 上行二进制帧 = 麦克风 PCM16 16kHz mono（直接喂 core cua 插件的本机 VAD + ASR）；
 *   文本帧 = 控制（cua.cancel 取消当前指令 / cua.text 打字指令）；
 * - 下行文本帧 = cua.event（ready / speech_start / partial / command / planning / action / done / ask / error）；
 * - 每条连接一路独立的音频会话；连接关掉即关会话（worker 退出、在执行的指令取消）。
 * - 连接 URL 可带 ?locale=<界面语言>（前端取当前界面语言），传给 gateway.openAudioSession 选取中文 / 英文提示词。
 * o5 路线不走这里：它就是 surface=cua 的 /ws/interaction 会话（Freefall，带视频），cua.event 随交互帧下发。
 * WebSocketServer 用 noServer:true —— upgrade 路由统一在 index.ts 做（同 perception-feed.ts）。
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { CUA_OVERLAY_MAX_PAYLOAD_BYTES, CUA_OVERLAY_WS_PATH, CUA_WS_MAX_PAYLOAD_BYTES, cuaClientMessageSchema, cuaOverlayClientMessageSchema, type CuaAudioSession, type CuaEvent, type CuaGateway, type CuaOverlayEvent } from '@cpmo/protocol';

export interface CuaFeed {
  wss: WebSocketServer;
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** 当前连接数。 */
  activeCount(): number;
  close(): void;
}

function toBytes(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export function createCuaFeed(gateway: CuaGateway | undefined): CuaFeed {
  const wss = new WebSocketServer({ noServer: true, maxPayload: CUA_WS_MAX_PAYLOAD_BYTES });
  const sessions = new Map<WebSocket, CuaAudioSession>();

  wss.on('connection', (socket: WebSocket, request: IncomingMessage) => {
    const send = (event: CuaEvent): void => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(event));
    };
    if (gateway === undefined) {
      send({ type: 'cua.event', kind: 'error', message: '指令操作插件未装载', ts: Date.now() });
      socket.close(1000);
      return;
    }
    // 界面语言（前端 /ws/cua?locale=zh-CN）；没有或不给就不带 options，由网关用缺省
    const locale = new URL(request.url ?? '', 'http://localhost').searchParams.get('locale');
    let session: CuaAudioSession;
    try {
      session = gateway.openAudioSession(send, locale ? { locale } : undefined);
    } catch (error) {
      send({ type: 'cua.event', kind: 'error', message: error instanceof Error ? error.message : String(error), ts: Date.now() });
      socket.close(1000);
      return;
    }
    sessions.set(socket, session);

    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        const bytes = toBytes(data);
        if (bytes.byteLength < 2) return;
        session.feed(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength - (bytes.byteLength % 2)));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(toBytes(data).toString('utf8'));
      } catch {
        return;
      }
      const message = cuaClientMessageSchema.safeParse(parsed);
      if (!message.success) return;
      if (message.data.type === 'cua.cancel') session.cancel();
      else session.text(message.data.text);
    });
    const close = (): void => {
      if (sessions.get(socket) !== session) return;
      sessions.delete(socket);
      session.close();
    };
    socket.on('close', close);
    socket.on('error', close);
  });

  return {
    wss,
    handleUpgrade(request, socket, head) {
      wss.handleUpgrade(request, socket, head, (client) => {
        wss.emit('connection', client, request);
      });
    },
    activeCount: () => sessions.size,
    close() {
      for (const [socket, session] of sessions) {
        session.close();
        socket.terminate();
      }
      sessions.clear();
      wss.close();
    },
  };
}

/**
 * 指令操作覆盖层通道：/ws/cua-overlay。
 * Tauri 的透明覆盖层窗口（每个显示器一个）加载 `/overlay`，连这条 WS 收覆盖层事件（光标 / 圈选 / 提示 / 墨迹）；
 * 服务端只下行广播（core 的 runner 发什么就转什么），上行只认 `cua.overlay.ready` 打招呼。
 */
export function createCuaOverlayFeed(gateway: CuaGateway | undefined): CuaFeed {
  const wss = new WebSocketServer({ noServer: true, maxPayload: CUA_OVERLAY_MAX_PAYLOAD_BYTES });
  let unsubscribe: (() => void) | undefined;
  if (gateway?.subscribeOverlay !== undefined) {
    unsubscribe = gateway.subscribeOverlay((event: CuaOverlayEvent) => {
      const payload = JSON.stringify(event);
      for (const client of wss.clients) {
        if (client.readyState === client.OPEN) client.send(payload);
      }
    });
  }
  wss.on('connection', (socket: WebSocket) => {
    socket.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) return;
      try {
        const parsed: unknown = JSON.parse(toBytes(data).toString('utf8'));
        cuaOverlayClientMessageSchema.safeParse(parsed);
      } catch {
        // 不是 JSON：忽略
      }
    });
    socket.on('error', () => {
      // 关闭由 close 事件处理
    });
  });
  return {
    wss,
    handleUpgrade(request, socket, head) {
      wss.handleUpgrade(request, socket, head, (client) => {
        wss.emit('connection', client, request);
      });
    },
    activeCount: () => wss.clients.size,
    close() {
      unsubscribe?.();
      unsubscribe = undefined;
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}
