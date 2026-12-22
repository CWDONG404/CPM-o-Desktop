/**
 * 交互端 session bridge（§11.5）：/ws/interaction 端点。
 *
 * 每个浏览器连接对应一个独立的 InteractionDuplex 实例：
 * - 注入了 InteractionBridgeGateway（core 启动 admin-server 的正常形态）时，每个连接
 *   建一条 core 真核回路（fork → o5-adapter/brain）——只有真实链路，没有模拟档；
 * - 未接入交互桥（独立起 admin-server 而未接 core）时不回落到任何模拟回路：
 *   session.start 即如实回 session.state{error, errorKind:'unavailable'}；
 * 上行帧过 zod 校验后交给 duplex，下行事件序列化回推浏览器。
 * 会话归属（docs/desktop-pet.md §8）：顺路看各连接的下行 session.state，汇总成一份 InteractionLiveState
 * （此刻有没有语音会话、是哪一个），汇总值变化时回调 onLiveChange（index.ts 推到管理 WS，GET /interaction/live 读 liveState()）。
 * 旁观跟随（同 §8）：每条下行白名单帧（INTERACTION_OBSERVER_FRAME_TYPES，不含音频）落账后带上台账会话号与序号回调 onFrame
 * （index.ts 广播 `interaction.frame`）——非持有窗口据此与持有者看到同一份转写 / 时间轴 / 任务。
 * WebSocketServer 用 noServer:true —— upgrade 路由统一在 index.ts 做
 * （ws 库同端口多 path 端点必须手动路由，见 index.ts 注释）。
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  interactionClientMessageSchema,
  isObserverFrame,
  type InteractionBridgeGateway,
  type InteractionClientMessage,
  type InteractionDuplex,
  type InteractionFrameMessage,
  type InteractionLiveState,
  type InteractionServerMessage,
  type SessionStateMessage,
  type WireLedgerGateway,
} from '@cpmo/protocol';
import { INTERACTION_WIRE_SESSION_PREFIX, MSG_INTERACTION_UNAVAILABLE, SESSION_START_HOOK_TIMEOUT_MS } from './constants';

export interface SessionBridge {
  wss: WebSocketServer;
  /** 由 index.ts 的 upgrade 路由调用。 */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** 当前在线的交互连接数（仪表盘「活跃会话」的事实源）。 */
  activeCount(): number;
  /** 当前会话归属汇总（GET /interaction/live 的事实源；口径见 SessionBridgeOptions.onLiveChange）。 */
  liveState(): InteractionLiveState;
  close(): void;
}

export interface SessionBridgeOptions {
  /** 双工回路工厂（测试注入口：给定即恒用它，覆盖 interaction 网关）。 */
  createDuplex?: () => InteractionDuplex;
  /** 交互桥网关（core 经 gateway 注入——同 ConfigGateway 模式）：每个新连接建一条 core 回路。 */
  interaction?: InteractionBridgeGateway;
  /**
   * wire 台账网关（core 经 gateway 注入）：交互会话的 WS 上下行帧全部经此落账
   * （sanitize 与媒体帧按秒聚合在 core 侧完成，本文件只喂原始事件）。
   */
  wire?: WireLedgerGateway;
  /**
   * 会话归属汇总变化回调（docs/desktop-pet.md §8；index.ts 据此推管理 WS `interaction.state`）：
   * 按各连接下行 session.state 汇总 { active, sessionId?, title?, startedAt? }——任一连接 active 即 active，
   * sessionId / title / startedAt 取最近一次进入 active 的那条连接（startedAt 帧里没带时取该连接建立的时刻）；
   * 连接关闭 / 出错、上行 session.end（core 收到即收尾，此后不再下发帧）即视为该连接已结束；active=false 时不带其余字段。
   * 只在汇总值变化时回调；回调抛错吞掉，不影响帧转发。
   */
  onLiveChange?: (state: InteractionLiveState) => void;
  /**
   * 旁观帧回调（docs/desktop-pet.md §8；index.ts 据此广播管理 WS `interaction.frame`）：
   * 每条下行白名单帧（isObserverFrame：unit.tick / 转写 / 思考 / session.state / 委派 / 卡片 / 内容块；audio.out、prompt.*、
   * client.location.request 不在内）在落账、转发给持有者之后回调一次，seq = 台账 ordinal（台账关闭 / 落账失败时连接内自增，
   * 仍保证单调）。回调抛错吞掉，不影响帧转发。
   */
  onFrame?: (frame: InteractionFrameMessage) => void;
  /**
   * 会话开始前钩子（例如「自动挑一个此刻有空位的模型端点写进运行键」这类开会话前的现算，
   * prepareSessionStart）：收到上行 session.start 时先等它（最长 beforeSessionStartTimeoutMs）再把 session.start 交给回路，
   * 等待期间这条连接后续的上行帧按到达顺序排队、之后原样补交。钩子抛错 / 超时都不拦会话（沿用现有配置）；
   * 超时后 signal 中止，钩子不应再写配置。core 回路、注入的回路（混合形态）、桌宠发起的会话都经这里。
   */
  beforeSessionStart?: (signal: AbortSignal) => Promise<void>;
  /** beforeSessionStart 的等待上限（缺省 SESSION_START_HOOK_TIMEOUT_MS）。 */
  beforeSessionStartTimeoutMs?: number;
}

/** 单条连接的会话归属（下行 session.state 的投影）。 */
interface ConnectionLive {
  active: boolean;
  sessionId?: string;
  title?: string;
  startedAt?: number;
  /** 发起界面（session.state.surface；coding 前台据此只跟随自己的会话）。 */
  surface?: SessionStateMessage['surface'];
  /** 连接建立的时刻（帧里没带 startedAt 时的兜底）。 */
  readonly connectedAt: number;
  /** 进入 active 的先后（单调递增；汇总取最近一次进入 active 的连接）。 */
  activatedSeq: number;
  /** 这条连接的 wire 台账会话号（旁观方按它回灌 / 增量补帧）。 */
  readonly wireSessionId: string;
  /** 最近一帧旁观广播的序号（= 台账 ordinal；台账关闭时连接内自增）。 */
  lastSeq: number;
}

/** 归属是否变化：不看 seq（seq 每帧都变，不该触发 interaction.state 推送）。 */
function sameLiveState(a: InteractionLiveState, b: InteractionLiveState): boolean {
  return (
    a.active === b.active &&
    a.sessionId === b.sessionId &&
    a.title === b.title &&
    a.startedAt === b.startedAt &&
    a.wireSessionId === b.wireSessionId &&
    a.surface === b.surface
  );
}

/** 汇总：任一连接 active 即 active，取最近一次进入 active 的那条；都不 active 时只有 active:false。 */
function pickLatestActive(connections: Iterable<ConnectionLive>): ConnectionLive | undefined {
  let latest: ConnectionLive | undefined;
  for (const entry of connections) {
    if (entry.active && (latest === undefined || entry.activatedSeq > latest.activatedSeq)) latest = entry;
  }
  return latest;
}

/** 汇总值（带持有连接的台账会话号与当前帧序号）。 */
function aggregateLiveState(connections: Iterable<ConnectionLive>): InteractionLiveState {
  const latest = pickLatestActive(connections);
  if (latest === undefined) return { active: false };
  return {
    active: true,
    ...(latest.sessionId !== undefined ? { sessionId: latest.sessionId } : {}),
    ...(latest.title !== undefined ? { title: latest.title } : {}),
    ...(latest.startedAt !== undefined ? { startedAt: latest.startedAt } : {}),
    ...(latest.surface !== undefined ? { surface: latest.surface } : {}),
    wireSessionId: latest.wireSessionId,
    seq: latest.lastSeq,
  };
}

/**
 * 交互桥未接入时的回路：不产生任何模拟帧，只在 session.start 时如实报「服务未接入」。
 * （独立起 admin-server 调试 REST 时才会走到这里；桌面 / 沙盒 / pnpm dev 都经 core 启动。）
 */
function createUnavailableDuplex(): InteractionDuplex {
  let listener: ((message: InteractionServerMessage) => void) | undefined;
  return {
    handleClientMessage(message) {
      if (message.type !== 'session.start') return;
      listener?.({
        type: 'session.state',
        active: false,
        muted: message.options.muteOnConnect,
        error: MSG_INTERACTION_UNAVAILABLE,
        errorKind: 'unavailable',
      });
    },
    onMessage(fn) {
      listener = fn;
    },
    start() {},
    stop() {
      listener = undefined;
    },
  };
}

export function createSessionBridge(options: SessionBridgeOptions = {}): SessionBridge {
  /** 每连接选择回路：显式注入 > interaction 网关（core 真核回路）> 未接入则如实报错。 */
  const pickDuplex = (): InteractionDuplex => {
    if (options.createDuplex !== undefined) return options.createDuplex();
    if (options.interaction !== undefined) return options.interaction.createDuplex();
    return createUnavailableDuplex();
  };
  const wss = new WebSocketServer({ noServer: true });
  let connectionSeq = 0;
  /** 在线回路（连接建立入场、关闭离场）。 */
  const liveDuplexes = new Set<InteractionDuplex>();
  /** 各在线连接的会话归属（连接建立入场、关闭离场）与当前汇总值。 */
  const liveConnections = new Set<ConnectionLive>();
  let activationSeq = 0;
  let liveState: InteractionLiveState = { active: false };

  /** 重新汇总；与上次不同才回调（旁路纪律：回调抛错吞掉）。 */
  const refreshLiveState = (): void => {
    const next = aggregateLiveState(liveConnections);
    if (sameLiveState(next, liveState)) return;
    liveState = next;
    try {
      options.onLiveChange?.({ ...next });
    } catch {
      // 归属广播失败不影响会话帧转发
    }
  };
  /** 某连接的归属变了（下行 session.state / 上行 session.end）：更新投影并重新汇总；已离场的连接不再计入。 */
  const noteConnectionLive = (
    entry: ConnectionLive,
    message: Pick<SessionStateMessage, 'active' | 'sessionId' | 'title' | 'startedAt' | 'surface'>,
  ): void => {
    if (!liveConnections.has(entry)) return;
    if (message.active) {
      if (!entry.active) entry.activatedSeq = ++activationSeq;
      entry.active = true;
      entry.sessionId = message.sessionId;
      entry.title = message.title;
      entry.startedAt = message.startedAt ?? entry.connectedAt;
      entry.surface = message.surface;
    } else {
      entry.active = false;
      entry.sessionId = undefined;
      entry.title = undefined;
      entry.startedAt = undefined;
      entry.surface = undefined;
    }
    refreshLiveState();
  };

  wss.on('connection', (socket: WebSocket) => {
    const duplex = pickDuplex();
    liveDuplexes.add(duplex);
    connectionSeq += 1;
    // 每个浏览器连接一个台账会话（双工回路与连接同生命周期，generation 恒为 1）
    const wireSessionId = `${INTERACTION_WIRE_SESSION_PREFIX}-${Date.now()}-${connectionSeq}`;
    const live: ConnectionLive = { active: false, connectedAt: Date.now(), activatedSeq: 0, wireSessionId, lastSeq: 0 };
    liveConnections.add(live);

    duplex.onMessage((message) => {
      const recorded = options.wire?.record({ sessionId: wireSessionId, direction: 'down', payload: message });
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
      if (message.type === 'session.state') noteConnectionLive(live, message);
      // 旁观广播：白名单帧带台账会话号 + 序号回调（归属更新在前，帧里的 sessionId 才是最新的）。
      // seq 取台账 ordinal；没落下行（台账关闭 / 媒体聚合 / DB 异常）就连接内 +1，max 保证单调不回退
      if (!isObserverFrame(message) || options.onFrame === undefined) return;
      live.lastSeq = Math.max(live.lastSeq + 1, recorded?.ordinal ?? 0);
      try {
        options.onFrame({
          wireSessionId,
          ...(live.sessionId !== undefined ? { sessionId: live.sessionId } : {}),
          seq: live.lastSeq,
          frame: message,
        });
      } catch {
        // 旁观广播失败不影响持有者的帧转发
      }
    });

    let closed = false;
    /** 会话开始前钩子在跑时的上行排队（钩子结束后按序补交）；undefined = 没在等。 */
    let held: InteractionClientMessage[] | undefined;
    let hookAbort: AbortController | undefined;
    /** 上行帧交给回路。 */
    const deliver = (message: InteractionClientMessage): void => {
      if (closed) return;
      duplex.handleClientMessage(message);
      // 用户显式结束：core 收到 session.end 即收尾（释放 O5 通道），此后不再下发 session.state——归属当场算结束，
      // 不等浏览器随后断连（前端都是先发 session.end 再断，这里只是不留那一小段错报）
      if (message.type === 'session.end') noteConnectionLive(live, { active: false });
    };
    /** session.start 先过会话开始前钩子（有时间上限），再连同等待期间排队的上行帧一起按序交给回路。 */
    const startAfterHook = (start: InteractionClientMessage, hook: (signal: AbortSignal) => Promise<void>): void => {
      const queue: InteractionClientMessage[] = [start];
      held = queue;
      const controller = new AbortController();
      hookAbort = controller;
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve();
        }, options.beforeSessionStartTimeoutMs ?? SESSION_START_HOOK_TIMEOUT_MS);
      });
      let run: Promise<void>;
      try {
        run = Promise.resolve(hook(controller.signal)).catch(() => undefined);
      } catch {
        run = Promise.resolve();
      }
      void Promise.race([run, timeout]).then(() => {
        clearTimeout(timer);
        if (hookAbort === controller) hookAbort = undefined;
        held = undefined;
        for (const message of queue) deliver(message);
      });
    };

    socket.on('message', (raw) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(raw));
      } catch {
        return; // 非 JSON 帧忽略（不因脏帧断连）
      }
      const result = interactionClientMessageSchema.safeParse(parsed);
      if (!result.success) return; // 形状不合法的帧丢弃，音频时钟不受影响
      options.wire?.record({ sessionId: wireSessionId, direction: 'up', payload: result.data });
      if (held !== undefined) {
        held.push(result.data);
        return;
      }
      const hook = options.beforeSessionStart;
      if (result.data.type === 'session.start' && hook !== undefined) {
        startAfterHook(result.data, hook);
        return;
      }
      deliver(result.data);
    });

    /** 连接离场：先摘掉归属（stop 期间再有帧也不计入），再停回路，最后重新汇总。 */
    const leave = (): void => {
      closed = true;
      held = undefined;
      hookAbort?.abort();
      liveDuplexes.delete(duplex);
      const wasPresent = liveConnections.delete(live);
      duplex.stop();
      if (wasPresent) refreshLiveState();
    };
    socket.on('close', leave);
    socket.on('error', leave);

    duplex.start();
  });

  return {
    wss,
    handleUpgrade(request, socket, head) {
      wss.handleUpgrade(request, socket, head, (client) => {
        wss.emit('connection', client, request);
      });
    },
    activeCount() {
      return liveDuplexes.size;
    },
    liveState() {
      // seq 不进变化比较，所以这里按当前连接现算一份（跟随方拿到的是最新序号）
      return aggregateLiveState(liveConnections);
    },
    close() {
      // 先同步停掉在线回路（释放 O5 连接、会话落 closed），再断浏览器连接：socket 的 close 事件是异步的，
      // 等它回调时 core 可能已经停了（桌面退出时会话还开着），stop() 再碰已关闭的库就会抛错、会话也落不了 closed。
      // duplex.stop() 幂等，后续 close 事件里再调一次无副作用。
      for (const duplex of liveDuplexes) duplex.stop();
      liveDuplexes.clear();
      // 归属同步清零（会话都随回路停了）；之后异步到达的 close 事件找不到连接，不再重复回调
      liveConnections.clear();
      refreshLiveState();
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}
