 * - 连接 URL 可带 ?locale=<界面语言>（前端取当前界面语言），传给 gateway.openAudioSession 选取中文 / 英文提示词。
 * o5 路线不走这里：它就是 surface=cua 的 /ws/interaction 会话（Freefall，带视频），cua.event 随交互帧下发。
import { CUA_OVERLAY_MAX_PAYLOAD_BYTES, CUA_OVERLAY_WS_PATH, CUA_WS_MAX_PAYLOAD_BYTES, cuaClientMessageSchema, cuaOverlayClientMessageSchema, type CuaAudioSession, type CuaEvent, type CuaGateway, type CuaOverlayEvent } from '@cpmo/protocol';
  wss.on('connection', (socket: WebSocket, request: IncomingMessage) => {
      send({ type: 'cua.event', kind: 'error', message: '指令操作插件未装载', ts: Date.now() });
    // 界面语言（前端 /ws/cua?locale=zh-CN）；没有或不给就不带 options，由网关用缺省
    const locale = new URL(request.url ?? '', 'http://localhost').searchParams.get('locale');
      session = gateway.openAudioSession(send, locale ? { locale } : undefined);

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
