/**
 * admin-server 入口 —— REST(/api/v1) + WS 事件推送 +（可选）前端静态托管。
 *
 * - `node dist/index.js`（独立运行）：既有默认行为不变——ADMIN_PORT||46300、监听所有网卡、不托管前端；
 *   可选环境变量：CPM_BIND_HOST（监听地址）、CPM_WEB_DIST（设了才托管 admin-web 产物 + SPA 回退）、
 *   CPM_ALLOWED_HOSTS（设了才启用 Host/Origin 守卫，并额外放行这些主机，见 host-guard.ts）。
 *   CPMO_MODE（兼容旧名 CPM_HARNESS_MODE）分流（文件尾）：缺省 = 本文件独立运行；eval-bridge = 转 core 的评测桥 CLI；
 *   kernel-serve = 不起 core，交互面直连 cpmrt；hybrid = startServer 全管理面 + 交互面经 cpmrt（kernel-serve.ts）。
 * - `startServer()`：可编程入口（桌面 sidecar desktop.ts 用），拉起 @cpmo/core 并接通全部网关，
 *   返回实际端口（传 0 / 端口被占回退时拿得到真端口）与 close()；可注入 createDuplex 让 /ws/interaction
 *   改走自定义双工回路（混合形态：core 只出管理面，交互面归 kernel）。
 * - 独立运行收到 SIGINT / SIGTERM（Ctrl-C、`tsx watch` 重启、进程管理器 stop）时优雅退出：
 *   close()（关 WS / http → 插件逆序卸载、收束转写残段 → 最后关库）后再退出，超过 5 秒强制退出。
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express, { type Express, type Response } from 'express';
import { WebSocketServer } from 'ws';
import type { App, AppOptions, EvalServeGateway } from '@cpmo/core';
import {
  INTERACTION_WS_PATH,
  PERCEPTION_WS_PATH,
  CUA_WS_PATH,
  CUA_OVERLAY_WS_PATH,
  WS_MSG_DELEGATION_EVENT,
  WS_MSG_INTERACTION_FRAME,
  WS_MSG_INTERACTION_STATE,
  fail,
  type AgentRunnerGateway,
  type AsrGateway,
  type CuaGateway,
  type BrainToolAvailability,
  type BrainToolInfo,
  type InteractionDuplex,
  type SearchEmbeddingGateway,
  type SpeakerLockGateway,
  type VoiceLibraryGateway,
  type PhotoAlbumGateway,
  type ReadingCompanionGateway,
  type ConfigGateway,
  type ExecutorGateway,
  type InteractionBridgeGateway,
  type MetricsGateway,
  type PerceptionGateway,
  type SessionPushGateway,
  type SessionRotationGateway,
  type TopologyGateway,
  type WireLedgerGateway,
  CODING_EVENT_FRAME,
} from '@cpmo/protocol';
import {
  API_PREFIX,
  DEFAULT_PORT,
  HYBRID_MODE,
  WS_MSG_HELLO,
  WS_MSG_METRIC_EVENT,
  WS_MSG_PROMPT_EVENT,
  WS_MSG_CANVAS_EVENT,
  WS_MSG_AGENT_RUN_EVENT,
  JSON_BODY_LIMIT,
  WS_MSG_TOPOLOGY_UPDATE,
  WS_PATH,
} from './constants';
import { loadVersionInfo, resolveAppEnvironment } from './app-info';
import { readProductEnv } from './env-names';
import { UpdateService } from './app-update';
import { createHostGuard, ENV_ALLOWED_HOSTS, parseAllowedHosts, type HostGuardConfig } from './host-guard';
import { createEvalServeMount, EVAL_PATH_PREFIX, type EvalServeMount } from './eval-serve';
import { createApiRouter, type ApiRouterOptions } from './routes';
import type { CodingGateway } from './routes-coding';
import { createAppRouter, type AppRoutesOptions } from './routes-app';
import { runPrecheck } from './routes-health';
import { createSessionBridge, type SessionBridgeOptions } from './session-bridge';
import { createPerceptionFeed } from './perception-feed';
import { createCuaFeed, createCuaOverlayFeed } from './cua-feed';

export interface AdminServerOptions extends ApiRouterOptions, SessionBridgeOptions {
  /** 监听地址（缺省 = 所有网卡，独立运行的既有行为）。 */
  host?: string;
  /** admin-web 产物目录（给了才托管静态文件 + SPA 回退）。 */
  webDist?: string;
  /**
   * Coding 前台（apps/coding-web）产物目录，挂在 /coding-front/ 下。缺省：CPM_CODING_WEB_DIST，
   * 否则 webDist 的兄弟目录 <…>/apps/coding-web/dist（桌面包与源码树的布局都是这样）。只在给了 webDist 时挂。
   */
  codingWebDist?: string;
  /** Host/Origin 守卫（给了才启用；端口按实际监听端口取）。 */
  guard?: HostGuardConfig;
  /** 端口被占（EADDRINUSE）时回退随机端口。 */
  portFallback?: boolean;
  /** /api/v1/app 路由选项（版本 / 更新 / 桌面动作）。 */
  app?: AppRoutesOptions;
  /** 评测前门（本机监听 /eval/<profile>/…，eval-serve.ts）：core 经网关注入；缺席或未启用则不挂。 */
  evalServe?: EvalServeGateway;
  /**
   * 本发行自带的附加路由组要挂在根路径（API 前缀之外、SPA 回退之前）的路由。
   * startServer 从 extra-services 取；不带附加服务的发行里恒缺席。
   */
  mountExtraRootRoutes?: (app: Express) => void;
}

// 交互端 bridge 对外导出（测试 / 嵌入方可经 createDuplex 注入自己的回路）
export { createSessionBridge, type SessionBridge, type SessionBridgeOptions } from './session-bridge';
export type { InteractionDuplex } from '@cpmo/protocol';
export { createHostGuard, parseAllowedHosts, type HostGuard, type HostGuardConfig } from './host-guard';

export interface AdminServer {
  server: http.Server;
  wss: WebSocketServer;
  /** 交互端 /ws/interaction 的 WS server（§11.5 session bridge）。 */
  interactionWss: WebSocketServer;
  /** 实际监听端口（传 0 或端口回退时即为系统分配的端口）。 */
  port: number;
  close: () => Promise<void>;
}

/** 静态托管不接管的路径前缀（接口与 WS）。 */
function isApiOrWsPath(pathname: string): boolean {
  return pathname === '/api' || pathname.startsWith('/api/') || pathname === WS_PATH || pathname.startsWith(`${WS_PATH}/`);
}

/**
 * admin-web 产物托管：/assets/*（文件名带内容哈希）长缓存；index.html 与其余文件 no-cache；
 * 桌宠页 /pet、/pet/ → pet.html（独立入口，docs/desktop-pet.md §7；no-cache；文件缺失回 404 JSON，不落 SPA 回退）；
 * SPA 回退只给非 /api、非 /ws、非 /assets 的 GET/HEAD 且 Accept 含 text/html 的请求（BrowserRouter 深链刷新）。
 */
function mountWebDist(app: Express, webDist: string): void {
  const root = path.resolve(webDist);
  const indexFile = path.join(root, 'index.html');
  const petFile = path.join(root, 'pet.html');
  const overlayFile = path.join(root, 'overlay.html');
  const sendHtml = (res: Response, file: string): void => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(file, (error) => {
      if (error && !res.headersSent) res.status(404).json(fail(`web dist not found: ${file}`, 404));
    });
  };
  app.use('/assets', express.static(path.join(root, 'assets'), { index: false, immutable: true, maxAge: '365d' }));
  app.get(['/', '/index.html'], (_req, res) => sendHtml(res, indexFile));
  // 桌宠页：必须挂在 express.static(root) 之前——dist/pet/ 是个真目录（vendor/、role-packages/），static 会把 /pet 301 到 /pet/
  // 再 404 穿透；只精确匹配 /pet 与 /pet/，/pet/role-packages/…、/pet/vendor/… 这些真实文件照常由下面的 static 托管
  app.get(['/pet', '/pet/'], (_req, res) => sendHtml(res, petFile));
  // 指令操作覆盖层页（Tauri 透明覆盖层窗口加载；每个显示器一个窗口，各连 /ws/cua-overlay）：同样先于 static
  app.get(['/overlay', '/overlay/'], (_req, res) => sendHtml(res, overlayFile));
  app.use(
    express.static(root, {
      index: false,
      setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache'),
    }),
  );
  app.get('*', (req, res, next) => {
    const accept = req.headers.accept ?? '';
    if (isApiOrWsPath(req.path) || req.path.startsWith('/assets/') || !accept.includes('text/html')) {
      next();
      return;
    }
    sendHtml(res, indexFile);
  });
}

/** Coding 前台的路径前缀（apps/coding-web 生产构建的 base 与之对应）。 */
export const CODING_FRONT_PATH = '/coding-front';

/** Coding 前台产物目录的缺省值：CPM_CODING_WEB_DIST，否则 admin-web dist 的兄弟目录 apps/coding-web/dist。 */
export function defaultCodingWebDist(webDist: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.CPM_CODING_WEB_DIST?.trim();
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  return path.join(path.dirname(path.dirname(path.resolve(webDist))), 'coding-web', 'dist');
}

/**
 * Coding 前台托管（/coding-front/…，要挂在主界面的静态托管与 SPA 回退之前）：/coding-front → 补斜杠；
 * assets 长缓存；其余文件 no-cache；Accept 含 text/html 的 GET 回 index.html（深链刷新）。产物不在时回 404 JSON，不落到主界面。
 */
function mountCodingWebDist(app: Express, codingDist: string): void {
  const root = path.resolve(codingDist);
  const indexFile = path.join(root, 'index.html');
  app.get(CODING_FRONT_PATH, (req, res, next) => {
    // Express 默认不区分末尾斜杠：这条也会接住 /coding-front/，那时不跳（否则拼出 /coding-front//），交给下面的托管
    if (req.path !== CODING_FRONT_PATH) {
      next();
      return;
    }
    const query = req.originalUrl.slice(CODING_FRONT_PATH.length);
    res.redirect(302, `${CODING_FRONT_PATH}/${query}`);
  });
  app.use(`${CODING_FRONT_PATH}/assets`, express.static(path.join(root, 'assets'), { index: false, immutable: true, maxAge: '365d' }));
  app.use(CODING_FRONT_PATH, express.static(root, { index: false, setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));
  app.get(`${CODING_FRONT_PATH}/*`, (req, res) => {
    const accept = req.headers.accept ?? '';
    if (req.path.startsWith(`${CODING_FRONT_PATH}/assets/`) || !accept.includes('text/html')) {
      res.status(404).json(fail('not found', 404));
      return;
    }
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(indexFile, (error) => {
      if (error && !res.headersSent) res.status(404).json(fail(`coding web dist not found: ${indexFile}`, 404));
    });
  });
}

function listenOnce(server: http.Server, port: number, host: string | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    if (host !== undefined) server.listen(port, host);
    else server.listen(port);
  });
}

export async function createAdminServer(port: number = DEFAULT_PORT, options: AdminServerOptions = {}): Promise<AdminServer> {
  // WS 端点三个：/ws（管理推送）+ /ws/interaction（交互端 session bridge，§11.5）+ /ws/perception（会话外感知音频通道，
  // 桌宠「喊名字开始对话」，docs/desktop-pet.md §11）。
  // ws 库带 server+path 时会对不匹配路径 abortHandshake(400)，同端口无法并存第二端点，
  // 因此各端点都用 noServer:true，upgrade 在下方统一按 pathname 路由（/ws 行为不变）。
  // 管理推送 WS 最先建：bridge 的会话归属变化要往这里推
  const wss = new WebSocketServer({ noServer: true });
  /** 广播一帧到全部管理 WS 客户端（没人在线直接返回）。 */
  const broadcast = (type: string, data: unknown): void => {
    if (wss.clients.size === 0) return;
    const frame = JSON.stringify({ type, data });
    for (const client of wss.clients) {
      if (client.readyState === client.OPEN) client.send(frame);
    }
  };
  // bridge 先于路由建（不依赖 http server）：仪表盘「活跃会话」按在线交互连接计数；
  // 会话归属（桌宠，docs/desktop-pet.md §8）汇总值变化即推到管理 WS，当前值由 GET /interaction/live 读 bridge.liveState()；
  // 旁观帧（持有连接的下行白名单帧）逐帧广播 interaction.frame，非持有窗口据此实时跟随（不做节流：转写增量一帧都不能丢）
  // 会话开始前钩子：显式注入才有（startServer 会把自带附加服务的钩子按这个口子传进来）
  const beforeSessionStart = options.beforeSessionStart;
  const bridge = createSessionBridge({
    ...(options.createDuplex !== undefined ? { createDuplex: options.createDuplex } : {}),
    ...(beforeSessionStart !== undefined ? { beforeSessionStart } : {}),
    ...(options.beforeSessionStartTimeoutMs !== undefined ? { beforeSessionStartTimeoutMs: options.beforeSessionStartTimeoutMs } : {}),
    ...(options.interaction !== undefined ? { interaction: options.interaction } : {}),
    ...(options.wire !== undefined ? { wire: options.wire } : {}),
    onLiveChange: (state) => {
      broadcast(WS_MSG_INTERACTION_STATE, state);
      options.onLiveChange?.(state);
    },
    onFrame: (frame) => {
      broadcast(WS_MSG_INTERACTION_FRAME, frame);
      options.onFrame?.(frame);
    },
  });
  // 会话外感知通道：只喂 KWS（不建回路、不落台账）；有在线交互连接（会话在连）或归属 active（会话在跑）即视为有语音会话——
  // 此时上行丢弃并打回喂的那一路（单通道红线：同一时刻只有一路声音进感知）
  const perceptionFeed = createPerceptionFeed({
    ...(options.perception !== undefined ? { perception: options.perception } : {}),
    voiceSessionActive: () => bridge.activeCount() > 0 || bridge.liveState().active,
  });
  wss.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: WS_MSG_HELLO, msg: 'CPM-o Desktop admin ws' }));
    // 连上即补发当前会话归属快照（带 wireSessionId / seq）：旁观窗口不用等 GET /interaction/live 回来就知道该不该跟随
    socket.send(JSON.stringify({ type: WS_MSG_INTERACTION_STATE, data: bridge.liveState() }));
  });
  const routerOptions: ApiRouterOptions = {
    ...options,
    // 随包语言包目录按实际界面产物目录（webDist/locales）推导；用户目录照旧 ~/.cpm-harness/locales
    ...(options.webDist !== undefined
      ? { customLocales: { ...(options.customLocales ?? {}), webDist: options.webDist } }
      : {}),
    liveSessionCount: () => bridge.activeCount(),
    interactionLive: () => bridge.liveState(),
    perceptionFeedArmed: () => perceptionFeed.armedCount() > 0,
  };
  // 桌宠「只操作电脑」asr 路线：麦克风 PCM → 本机 VAD + ASR → 后台模型规划 → 原生辅助进程执行（o5 路线走 /ws/interaction surface=cua）
  const cuaFeed = createCuaFeed(options.cua);
  // 指令操作覆盖层：透明覆盖层窗口（/overlay）收光标 / 圈选 / 提示 / 墨迹事件
  const cuaOverlayFeed = createCuaOverlayFeed(options.cua);

  // 守卫按「实际监听端口」放行（端口回退后才知道）；listen 之前不会有请求进来
  let boundPort = port;
  const guard = options.guard !== undefined ? createHostGuard(options.guard, () => boundPort) : undefined;

  const app = express();
  app.disable('x-powered-by');
  if (guard !== undefined) app.use(guard.middleware);
  app.use(express.json({ limit: JSON_BODY_LIMIT }));
  // 应用级接口（版本/更新/桌面动作）先于主路由挂载，不进 routes.ts
  app.use(`${API_PREFIX}/app`, createAppRouter(options.app ?? {}));
  app.use(API_PREFIX, createApiRouter(routerOptions));
  // 自带附加路由组的根路径路由：先于评测前门与静态托管挂，免得被 SPA 回退接走
  options.mountExtraRootRoutes?.(app);
  // 评测前门：GET /eval/<profile>/status（WS 升级在下方 upgrade 路由里）；先于静态托管挂，免得被 SPA 回退接走
  // eslint-disable-next-line no-console
  const evalMount: EvalServeMount | undefined = options.evalServe !== undefined ? createEvalServeMount(options.evalServe, (line) => console.log(`[eval-serve] ${line}`)) : undefined;
  if (evalMount !== undefined) {
    app.use(EVAL_PATH_PREFIX, evalMount.router);
    app.use(evalMount.rootRouter);
  }
  if (options.webDist !== undefined) {
    mountCodingWebDist(app, options.codingWebDist ?? defaultCodingWebDist(options.webDist));
    mountWebDist(app, options.webDist);
  }
  app.use((_req, res) => {
    res.status(404).json(fail('not found', 404));
  });

  const server = http.createServer(app);

  // upgrade 统一按 pathname 路由到各 WS 端点（见函数开头）
  server.on('upgrade', (request, socket, head) => {
    // 守卫：Origin 缺省（非浏览器）或本机源才放行；Host 同样校验（防 DNS rebinding）
    if (guard !== undefined && !guard.checkUpgrade(request).ok) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (pathname === WS_PATH) {
      wss.handleUpgrade(request, socket, head, (client) => {
        wss.emit('connection', client, request);
      });
    } else if (pathname === INTERACTION_WS_PATH) {
      bridge.handleUpgrade(request, socket, head);
    } else if (pathname === PERCEPTION_WS_PATH) {
      perceptionFeed.handleUpgrade(request, socket, head);
    } else if (pathname === CUA_WS_PATH) {
      cuaFeed.handleUpgrade(request, socket, head);
    } else if (pathname === CUA_OVERLAY_WS_PATH) {
      cuaOverlayFeed.handleUpgrade(request, socket, head);
    } else if (evalMount !== undefined && evalMount.handleUpgrade(request, socket, head)) {
      // 评测前门（/eval/<profile>/v1/realtime | /v1/live/sessions）已接管（含 401 / 404 回复）
    } else {
      socket.destroy();
    }
  });
  // 授权 / 提问事件推送到管理 WS（会话舱在任意页面都能收到；交互 WS 另有会话内推送）
  let unsubscribePrompts: (() => void) | undefined;
  if (options.userPrompt) {
    unsubscribePrompts = options.userPrompt.subscribe((event) => {
      if (wss.clients.size === 0) return;
      const frame = JSON.stringify({ type: WS_MSG_PROMPT_EVENT, data: event });
      for (const client of wss.clients) {
        if (client.readyState === client.OPEN) client.send(frame);
      }
    });
  }
  // 交互画布事件推送到管理 WS（对话页画布区/放大态实时刷新；上行走 REST /canvas/:id/event）
  let unsubscribeCanvas: (() => void) | undefined;
  if (options.canvas) {
    unsubscribeCanvas = options.canvas.subscribe((event) => {
      if (wss.clients.size === 0) return;
      const frame = JSON.stringify({ type: WS_MSG_CANVAS_EVENT, data: event });
      for (const client of wss.clients) {
        if (client.readyState === client.OPEN) client.send(frame);
      }
    });
  }
  let unsubscribeMetrics: (() => void) | undefined;
  if (options.metrics) {
    unsubscribeMetrics = options.metrics.subscribe((event) => {
      if (wss.clients.size === 0) return;
      const frame = JSON.stringify({ type: WS_MSG_METRIC_EVENT, data: event });
      for (const client of wss.clients) {
        if (client.readyState === client.OPEN) client.send(frame);
      }
    });
  }
  // 委派任务状态迁移推送（cancelling/cancelled/done/failed…）：会话结束后的任务也推——
  // 交互 WS 随会话关闭后，任务卡 / 会话舱 / 任务页据此不再卡在「处理中」
  let unsubscribeTasks: (() => void) | undefined;
  if (options.brain?.subscribe !== undefined) {
    unsubscribeTasks = options.brain.subscribe((event) => {
      if (wss.clients.size === 0) return;
      const frame = JSON.stringify({ type: WS_MSG_DELEGATION_EVENT, data: event });
      for (const client of wss.clients) {
        if (client.readyState === client.OPEN) client.send(frame);
      }
    });
  }
  // 子智能体运行生命周期推送（queued / started / progress / waiting / finished）：对话页任务卡子行、任务详情「子智能体」区块、
  // 任务列表徽标据此实时刷新（progress 已在 core 侧 ≥2s 节流 + 1s 尾沿合并，帧里不带时间线）
  let unsubscribeAgentRuns: (() => void) | undefined;
  if (options.agents?.subscribe !== undefined) {
    unsubscribeAgentRuns = options.agents.subscribe((event) => {
      if (wss.clients.size === 0) return;
      const frame = JSON.stringify({ type: WS_MSG_AGENT_RUN_EVENT, data: event });
      for (const client of wss.clients) {
        if (client.readyState === client.OPEN) client.send(frame);
      }
    });
  }
  // Coding 前台推送（agent 会话状态 / 轮次 / 工作区变更）：对话页左栏会话列表与会话抽屉据此实时刷新
  let unsubscribeCoding: (() => void) | undefined;
  if (options.coding !== undefined) {
    unsubscribeCoding = options.coding.subscribe((event) => {
      if (wss.clients.size === 0) return;
      const frame = JSON.stringify({ type: CODING_EVENT_FRAME, data: event });
      for (const client of wss.clients) {
        if (client.readyState === client.OPEN) client.send(frame);
      }
    });
  }
  // 链路拓扑推送：状态变化才推（core 聚合器已做 status|mode 变化判定），全量快照
  let unsubscribeTopology: (() => void) | undefined;
  if (options.topology) {
    unsubscribeTopology = options.topology.subscribe((snapshot) => {
      if (wss.clients.size === 0) return;
      const frame = JSON.stringify({ type: WS_MSG_TOPOLOGY_UPDATE, data: snapshot });
      for (const client of wss.clients) {
        if (client.readyState === client.OPEN) client.send(frame);
      }
    });
  }
  const unsubscribeAll = (): void => {
    unsubscribeMetrics?.();
    unsubscribePrompts?.();
    unsubscribeCanvas?.();
    unsubscribeTasks?.();
    unsubscribeAgentRuns?.();
    unsubscribeCoding?.();
    unsubscribeTopology?.();
  };

  try {
    await listenOnce(server, port, options.host);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (options.portFallback === true && code === 'EADDRINUSE' && port !== 0) {
      server.close();
      await listenOnce(server, 0, options.host);
    } else {
      unsubscribeAll();
      perceptionFeed.close();
      cuaFeed.close();
      cuaOverlayFeed.close();
      bridge.close();
      throw error;
    }
  }
  boundPort = (server.address() as AddressInfo).port;

  return {
    server,
    wss,
    interactionWss: bridge.wss,
    port: boundPort,
    close: () =>
      new Promise<void>((resolve, reject) => {
        unsubscribeAll();
        // ws v8 的 close() 不断开存量连接：显式 terminate，否则长连接拖住 server.close 回调
        for (const client of wss.clients) client.terminate();
        wss.close();
        perceptionFeed.close();
        cuaFeed.close();
        cuaOverlayFeed.close();
        bridge.close();
        evalMount?.close();
        server.close((error) => {
          if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
          else resolve();
        });
        // keep-alive 空闲连接立刻断；在途请求给 1s 收尾后强断（WebView 会长期占着 keep-alive）
        server.closeIdleConnections();
        setTimeout(() => server.closeAllConnections(), 1_000).unref();
      }),
  };
}

export interface StartServerOptions {
  /** 监听端口（缺省 ADMIN_PORT || 46300；0 = 系统分配）。 */
  port?: number;
  /** 监听地址（缺省 CPM_BIND_HOST；都没有 = 所有网卡）。 */
  host?: string;
  /** admin-web 产物目录（缺省 CPM_WEB_DIST；都没有 = 不托管前端）。 */
  webDist?: string;
  /**
   * Host/Origin 守卫：true = 本机回环（+ CPM_ALLOWED_HOSTS 额外项）；对象 = 自定义；false = 关；
   * 缺省 = 仅当设置了 CPM_ALLOWED_HOSTS 才启用。
   */
  guard?: boolean | HostGuardConfig;
  /** 端口被占时回退随机端口（桌面用；独立运行缺省不回退，照旧报错）。 */
  portFallback?: boolean;
  /** 透传 @cpmo/core createApp。 */
  appOptions?: AppOptions;
  /**
   * 交互面双工回路工厂（混合形态 CPMO_MODE=hybrid）：给定即恒用它为 /ws/interaction
   * 的每个浏览器连接建回路，覆盖 core 交互桥网关的缺省回路（session-bridge.ts pickDuplex 的优先级）。
   * core 的 fork→o5-adapter 回路因此不再被 /ws/interaction 创建——同一会话不会出现两个后端。
   */
  createDuplex?: () => InteractionDuplex;
  /** /app/quit 与自动更新重启时的退出请求（桌面入口的优雅退出）。 */
  onQuit?: (code: number) => void;
  /**
   * 启动阶段进度（桌面 sidecar 用：里程碑转成 [cpm-harness:progress] 行给壳 → 启动页状态行；
   * 独立运行不传 = 不打）。回调点：加载核心模块（import @cpmo/core 之前）、装载插件（createApp 之前）、
   * 接通管理网关（createApp 之后）、启动本机服务（createAdminServer 之前）。
   */
  onStartupProgress?: (message: string) => void;
  /**
   * 本发行自带的附加服务（extra-services.ts）的构造覆盖，按服务键分组（测试注入用）。
   * 键与覆盖项的形状由自带的 extra-services 自己认；不带附加服务的发行里给什么都不会被用到。
   */
  extras?: Readonly<Record<string, unknown>>;
}

export interface StartedServer {
  /** 实际监听端口。 */
  port: number;
  host: string | undefined;
  /** 本机访问地址（http://<host|localhost>:<port>/）。 */
  url: string;
  server: http.Server;
  admin: AdminServer;
  /** core 上下文（桌面入口读外观生效值、订阅配置变更用）。 */
  ctx: App['ctx'];
  /** 关 WS / http server，再停 core（插件 dispose）。 */
  close: () => Promise<void>;
}

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value !== undefined && value !== '' ? value : undefined;
}

function resolveGuard(option: StartServerOptions['guard']): HostGuardConfig | undefined {
  const extraHosts = parseAllowedHosts(process.env[ENV_ALLOWED_HOSTS]);
  if (option === false) return undefined;
  if (option === true) return { loopback: true, extraHosts: extraHosts ?? [] };
  if (option !== undefined) return option;
  return extraHosts !== undefined ? { loopback: true, extraHosts } : undefined;
}

/** 附加服务的装配函数（本发行自带的那份住 extra-services.ts，启动时自己登记进来）。 */
export type CreateExtraServices = (deps: {
  /** 配置网关（附加服务要写运行键就走它）。 */
  config: ConfigGateway;
  /** 数据根目录（附加服务的本机状态文件放这儿）。 */
  dataDir: string;
  /** 各附加服务的构造覆盖，按服务键分组（测试注入）。 */
  overrides?: Readonly<Record<string, unknown>>;
}) => {
  /** 原样交给 createApiRouter 的 options.extras。 */
  readonly extras: Readonly<Record<string, unknown>>;
  /** 挂在 API 前缀之外、SPA 回退之前的根路径路由。 */
  mountRootRoutes(app: Express): void;
  /** 会话开始前钩子（显式注入的 beforeSessionStart 优先）。 */
  beforeSessionStart?: (signal: AbortSignal) => Promise<void>;
};

let extraServicesFactory: CreateExtraServices | undefined;

/** 登记本发行自带的附加服务装配函数（extra-services.ts 在模块加载时调它）。 */
export function registerExtraServices(factory: CreateExtraServices): void {
  extraServicesFactory = factory;
}

/**
 * 本发行自带的附加服务装配入口（extra-services.ts）：模块名是运行期拼出的字符串，不走静态解析——
 * 没有这份文件（本发行不带附加服务）就返回 undefined，调用方据此整组跳过。
 * 注意：走 CommonJS require，**只在编译产物（dist）里生效**；vitest 直接跑 TS 源码时解析不到，
 * 所以测试里要用这些服务，请在测试顶部显式 `import '../src/extra-services'`（它会自己登记）。
 */
const EXTRA_SERVICES_MODULE = ['.', 'extra-services'].join('/');

function loadExtraServices(): CreateExtraServices | undefined {
  if (extraServicesFactory !== undefined) return extraServicesFactory;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require(EXTRA_SERVICES_MODULE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // 没有这份文件 = 本发行不带附加服务，属正常形态；其它错误（附加服务自己坏了）要说出来，但不拦启动
    if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND') {
      // eslint-disable-next-line no-console
      console.warn(`[admin-server] 附加服务加载失败（已跳过，只影响这些能力）：${String(error instanceof Error ? error.message : error)}`);
    }
  }
  return extraServicesFactory;
}

/** 拉起 @cpmo/core（全部插件装载完成后创建网关）并启动 admin-server。 */
export async function startServer(options: StartServerOptions = {}): Promise<StartedServer> {
  // 启动阶段进度（可选；桌面 sidecar 注入后经 [cpm-harness:progress] 行上启动页状态行，见 desktop.ts）
  const progress = (message: string): void => options.onStartupProgress?.(message);
  const port = options.port ?? Number(process.env.ADMIN_PORT ?? DEFAULT_PORT);
  const host = options.host ?? envValue('CPM_BIND_HOST');
  const webDist = options.webDist ?? envValue('CPM_WEB_DIST');
  if (webDist !== undefined && !fs.existsSync(path.join(webDist, 'index.html'))) {
    throw new Error(`前端产物不存在：${path.join(webDist, 'index.html')}（先 pnpm --filter @cpmo/admin-web build）`);
  }
  // @cpmo/core 连同原生模块一起加载，冷启动上是 ready 前最重的一步（Windows 实测可达数十秒）
  progress('正在加载核心模块…');
  const {
    createApp,
    createAgentRunnerGateway,
    createAsrGateway,
    createSearchEmbeddingGateway,
    createSpeakerLockGateway,
    createVoiceLibraryGateway,
    createPhotoAlbumGateway,
    createReadingCompanionGateway,
    createBrainGateway,
    createBusRegistryGateway,
    createUserPromptGateway,
    createCanvasGateway,
    createContentBlockGateway,
    createConfigGateway,
    createCronGateway,
    createEvalServeGateway,
    createExecutorGateway,
    createInteractionBridgeGateway,
    createMcpGateway,
    createMemoryGateway,
    createMetricsGateway,
    createPerceptionGateway,
    createCuaGateway,
    createRecordingGateway,
    createRuleGateway,
    createSessionExportGateway,
    resolveSessionPushGateway,
    createSessionReplayGateway,
    createSessionRotationGateway,
    createTodoGateway,
    createToolAdminGateway,
    createToolflowGateway,
    createTopologyGateway,
    createTurnTraceGateway,
    createWireLedgerGateway,
    DEFAULT_DATA_DIR,
    DEFAULT_DB_FILE,
    describeSqliteOpenError,
    sqliteOpenFailure,
  } = await import('@cpmo/core');
  progress('正在装载插件…');
  const app = await createApp(options.appOptions);
  progress('正在接通管理网关…');
  // Cordis 把插件装载异常只记日志不上抛：库没打开时后续网关会报一串看不懂的 undefined，这里先拦成人话——
  // 按 SqliteService 记下的真实原因分开说（写锁冲突 / 磁盘满 / 权限 / 只读文件系统 / 文件损坏…）
  if ((app.ctx as { sqlite?: unknown }).sqlite === undefined) {
    const failure = sqliteOpenFailure();
    await app.stop().catch(() => undefined);
    const file = failure?.file ?? options.appOptions?.dbPath ?? DEFAULT_DB_FILE;
    throw new Error(
      failure !== undefined ? describeSqliteOpenError(failure.error, file) : `数据库服务没有起来：${file}（原因见上方启动日志）`,
    );
  }
  const gateway: ConfigGateway = createConfigGateway(app.ctx.configRegistry, app.ctx.configCenter);
  const metricsGateway: MetricsGateway = createMetricsGateway(app.ctx.metrics);
  const executorGateway: ExecutorGateway = createExecutorGateway(app.ctx.executor);
  const agentsGateway: AgentRunnerGateway = createAgentRunnerGateway(app.ctx.agentRunner);
  const wireGateway: WireLedgerGateway = createWireLedgerGateway(app.ctx.wireLedger);
  const interactionGateway: InteractionBridgeGateway = createInteractionBridgeGateway(app.ctx.interactionBridge);
  const perceptionGateway: PerceptionGateway | undefined = createPerceptionGateway(app.ctx.perception);
  // 桌宠「只操作电脑」（插件未装载时网关缺席 → /ws/cua 回 error 帧后关闭、/cua/status 回 503）
  const cuaGateway: CuaGateway | undefined = (app.ctx as { cua?: unknown }).cua !== undefined ? createCuaGateway(app.ctx.cua) : undefined;
  const asrGateway: AsrGateway | undefined = createAsrGateway(app.ctx.asr);
  const searchEmbeddingGateway: SearchEmbeddingGateway | undefined = createSearchEmbeddingGateway(app.ctx.search);
  // 声纹锁（插件未装载时网关缺席 → /speaker-lock 回 503、体检不出声纹锁项）
  const speakerLockGateway: SpeakerLockGateway | undefined = createSpeakerLockGateway(app.ctx.speakerLock);
  // 音色库（插件未装载时网关缺席 → /voices 回 503、体检不查选用的音色文件）
  const voicesGateway: VoiceLibraryGateway | undefined = createVoiceLibraryGateway(app.ctx.voiceLibrary);
  // 照片（前台 take_photo 拍下的；插件未装载时网关缺席 → /photos 回 503）
  const photosGateway: PhotoAlbumGateway | undefined = createPhotoAlbumGateway(app.ctx.photoAlbum);
  // 浏览器伴读（插件未装载时网关缺席 → /reading-companion/* 回 503）
  const readingCompanionGateway: ReadingCompanionGateway | undefined = createReadingCompanionGateway(app.ctx.get('readingCompanion') ?? undefined);
  // 会话切换与记忆延续（插件未装载时网关缺席 → /sessions/:id/rotation* 回 503）
  const sessionRotationGateway: SessionRotationGateway | undefined = createSessionRotationGateway(app.ctx);
  const brainGateway = createBrainGateway(app.ctx.brain);
  // 评测前门（本机监听 /eval/<profile>/…）：插件未装载时网关缺席 → 不挂路由
  const evalServeGateway: EvalServeGateway | undefined = createEvalServeGateway(app.ctx.evalServe);
  // 当前工具表（前台 + 后台含 MCP / 动态工具）：体检「提示词可能已过期」判已下线的工具用；读不到的那一侧按空
  const toolNames = (): string[] => {
    const names: string[] = [];
    try {
      names.push(...brainGateway.listTools().map((tool) => tool.name));
    } catch {
      // 任务模型工具面读不出：少这一侧
    }
    try {
      names.push(...interactionGateway.listForegroundTools().map((tool) => tool.name));
    } catch {
      // 前台工具面读不出：少这一侧
    }
    return names;
  };
  // 发车前体检的探测参数（/health/precheck 与 topology 聚合器共用同一 runPrecheck——逻辑复用，不重写探测）
  // 任务模型工具表（体检 calculate 项读可用性；读之前先让 calculate 起一次 Python 自检）
  const brainTools = (): BrainToolInfo[] => brainGateway.listTools();
  const refreshBrainTools = async (): Promise<void> => {
    await brainGateway.refreshToolAvailability?.();
  };
  const calculateRuntime = (): BrainToolAvailability | undefined => brainGateway.toolRuntimeAvailability?.('calculate');
  const healthOptions = {
    config: gateway,
    agents: agentsGateway,
    ...(perceptionGateway !== undefined ? { perception: perceptionGateway } : {}),
    ...(asrGateway !== undefined ? { asr: asrGateway } : {}),
    ...(speakerLockGateway !== undefined ? { speakerLock: speakerLockGateway } : {}),
    ...(voicesGateway !== undefined ? { voices: voicesGateway } : {}),
    dbFile: DEFAULT_DB_FILE,
    dataDir: path.dirname(DEFAULT_DB_FILE),
    toolNames,
    brainTools,
    refreshBrainTools,
    calculateRuntime,
  };
  const topologyGateway: TopologyGateway = createTopologyGateway(app.ctx.topology, () => runPrecheck(healthOptions));
  // 会话推送目标：由实现它的插件 provide 到 ctx.sessionPush；本发行没装任何目标时恒 undefined
  const sessionPushGateway: SessionPushGateway | undefined = resolveSessionPushGateway(app.ctx);
  // 应用级接口：数据根以 core 实际生效值为准
  const environment = resolveAppEnvironment(process.env, { dataDir: DEFAULT_DATA_DIR });
  const version = loadVersionInfo({ resourcesDir: environment.resourcesDir });
  const updates = new UpdateService({
    currentVersion: version.version,
    base: environment.updateBase,
    downloadsDir: environment.downloadsDir,
    // 构建写进 app-version.json 的 depot 渠道优先（源码运行的 'source' 回落本机推导）
    channel: version.channel,
  });
  const guard = resolveGuard(options.guard);
  // 本发行自带的附加服务（有这份文件才有；见 loadExtraServices）
  const extra = loadExtraServices()?.({
    config: gateway,
    dataDir: DEFAULT_DATA_DIR,
    ...(options.extras !== undefined ? { overrides: options.extras } : {}),
  });
  let admin: AdminServer;
  try {
    progress('正在启动本机服务…');
    admin = await createAdminServer(port, {
      ...(host !== undefined ? { host } : {}),
      ...(webDist !== undefined ? { webDist } : {}),
      ...(guard !== undefined ? { guard } : {}),
      ...(options.portFallback === true ? { portFallback: true } : {}),
      // 自带附加路由组的注入物 + 根路径路由 + 会话开始前钩子（没带附加服务时整组缺席）
      ...(extra !== undefined ? { extras: extra.extras, mountExtraRootRoutes: (expressApp: Express) => extra.mountRootRoutes(expressApp) } : {}),
      ...(extra?.beforeSessionStart !== undefined ? { beforeSessionStart: extra.beforeSessionStart } : {}),
      app: {
        environment,
        version,
        updates,
        ...(options.onQuit !== undefined ? { requestQuit: options.onQuit } : {}),
      },
      // 混合形态：注入的回路工厂优先于 core 交互桥网关（pickDuplex），/ws/interaction 整体改走它，
      // core 回路不被创建（REST 管理面网关不受影响，照常全量接通）
      ...(options.createDuplex !== undefined ? { createDuplex: options.createDuplex } : {}),
      config: gateway,
      metrics: metricsGateway,
      // 端到端回合 trace（GET /traces* + otel 导出信息）
      traces: createTurnTraceGateway(app.ctx.turnTrace, () => app.ctx.otel.info()),
      executor: executorGateway,
      // 子智能体 CLI 检测（GET /agents + 就绪清单 executor 项逐个列出六个 CLI）
      agents: agentsGateway,
      // Coding 前台（/coding/* + WS coding.event）：插件没装载时缺席
      ...((app.ctx as { codingAgent?: CodingGateway }).codingAgent !== undefined ? { coding: (app.ctx as unknown as { codingAgent: CodingGateway }).codingAgent } : {}),
      wire: wireGateway,
      interaction: interactionGateway,
      // 对话录音（GET /sessions/:id/utterances + GET /recordings/:uttId.wav）
      recording: createRecordingGateway(app.ctx.recording),
      // 会话导出（GET /sessions/:id/export → zip：manifest 对齐 AgentBundle + WAV）
      sessionExport: createSessionExportGateway(app.ctx),
      // 会话推送（POST /sessions/:id/push）：目标由插件 provide 到 ctx.sessionPush；本发行没装目标就缺席
      ...(sessionPushGateway !== undefined ? { sessionPush: sessionPushGateway } : {}),
      // 会话回放（GET /sessions/:id/transcript 与 /task-events：直接读落库数据，重启 / 对话结束后可回放）
      replay: createSessionReplayGateway(app.ctx),
      ...(cuaGateway !== undefined ? { cua: cuaGateway } : {}),
      ...(perceptionGateway !== undefined ? { perception: perceptionGateway } : {}),
      // 语音转写（GET /asr/status + 本机模型下载 / 删除：设置页本机模型卡片、就绪清单一键启用）
      ...(asrGateway !== undefined ? { asr: asrGateway } : {}),
      ...(searchEmbeddingGateway !== undefined ? { searchEmbedding: searchEmbeddingGateway } : {}),
      // 声纹锁（GET /speaker-lock/status + 默认模型下载 / 删除：设置 › 对话 › 声纹锁 的模型卡）
      ...(speakerLockGateway !== undefined ? { speakerLock: speakerLockGateway } : {}),
      // 音色库（GET/POST/PATCH/DELETE /voices + 试听：设置 › 音色、开始页「音色」）
      ...(voicesGateway !== undefined ? { voices: voicesGateway } : {}),
      // 照片（GET /photos 列表 / 图片、DELETE：对话流内联与成果页）
      ...(photosGateway !== undefined ? { photos: photosGateway } : {}),
      // 浏览器伴读（GET /reading-companion/status、POST /reading-companion/extension/export：设置 › 浏览器伴读 / 能力页伴读卡片）
      ...(readingCompanionGateway !== undefined ? { readingCompanion: readingCompanionGateway } : {}),
      // 会话切换与记忆延续（GET /sessions/:id/rotation 状态 + /rotations 记录 + POST /rotation/trigger 手动触发）
      ...(sessionRotationGateway !== undefined ? { sessionRotation: sessionRotationGateway } : {}),
      // 管理面写网关（规则闸 / 工具开关与审核 / cron / todo / toolflow）
      rules: createRuleGateway(app.ctx.ruleGate),
      toolAdmin: createToolAdminGateway(app.ctx.toolRegistry),
      cron: createCronGateway(app.ctx.cron),
      todo: createTodoGateway(app.ctx.todo),
      toolflow: createToolflowGateway(app.ctx.toolflow),
      // 委派任务（GET /tasks 真表 + POST /delegations/:id/stop 手动停止）
      brain: brainGateway,
      // 链路拓扑（GET /topology + /ws 'topology.update' 推送）
      topology: topologyGateway,
      // MCP 服务（GET /mcp/servers 状态 + POST /mcp/servers/:name/refresh 重连重发现）
      mcp: createMcpGateway(app.ctx.mcp),
      // 消息总线注册中心（GET /bus/registry：谁发布/谁订阅）+ 台账（GET /bus/messages）
      busRegistry: createBusRegistryGateway(app.ctx.bus),
      // 授权 / 提问中心（GET /prompts + POST /prompts/:id/respond；WS /ws 'prompt.event' 推送）
      userPrompt: createUserPromptGateway(app.ctx.userPrompt),
      // 交互画布（GET /canvas + POST /canvas/:id/event 等；WS /ws 'canvas.event' 推送）
      canvas: createCanvasGateway(app.ctx.canvas),
      // 内容块（GET /content-blocks[...]：大段内容卡片的按编号/会话/调用反查；帧走会话 WS）
      contentBlocks: createContentBlockGateway(app.ctx.contentBlocks),
      // 记忆中心（GET /memory 实况 L1/L2 + GET /memory/search 混合检索）
      memory: createMemoryGateway(app.ctx),
      // 发车前体检：库文件 / data 目录按 core 实际路径探测；工具表给「提示词可能已过期」用（routes-health.ts）
      health: { dbFile: DEFAULT_DB_FILE, dataDir: path.dirname(DEFAULT_DB_FILE), toolNames, brainTools, refreshBrainTools, calculateRuntime },
      // 评测前门（evalServe.enabled 时监听 /eval/<profile>/v1/realtime | /v1/live/sessions | /status）
      ...(evalServeGateway !== undefined ? { evalServe: evalServeGateway } : {}),
    });
  } catch (error) {
    // 端口拿不到等：core 已起，先停掉再上抛（否则定时器/子进程把进程吊住）
    updates.cancel();
    await app.stop().catch(() => undefined);
    throw error;
  }
  const displayHost = host === undefined || host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  return {
    port: admin.port,
    host,
    url: `http://${displayHost}:${admin.port}/`,
    server: admin.server,
    admin,
    ctx: app.ctx,
    close: async () => {
      updates.cancel();
      try {
        await admin.close();
      } finally {
        await app.stop();
      }
    },
  };
}

/** 独立入口优雅退出的上限（ms）：进程管理器一般 SIGTERM 后等 10 秒才 kill -9，这里必须先于它退出。 */
export const STANDALONE_SHUTDOWN_GRACE_MS = 5_000;

export interface ShutdownSignalOptions {
  /** 接管的信号（缺省 SIGINT / SIGTERM）。 */
  signals?: readonly NodeJS.Signals[];
  /** 优雅退出上限（缺省 STANDALONE_SHUTDOWN_GRACE_MS），超过即强制退出。 */
  graceMs?: number;
  /** 信号源（缺省 process；测试注入）。 */
  target?: Pick<NodeJS.EventEmitter, 'on' | 'off'>;
  /** 退出动作（缺省 process.exit；测试注入）。 */
  exit?: (code: number) => void;
  log?: (line: string) => void;
}

/**
 * 独立运行的优雅退出：第一次收到信号就 close()（等它跑完再以 0 退出，出错以 1 退出），超过上限强制退出；
 * 退出途中再来一次信号（再按一次 Ctrl-C）立即退出。返回解除接管的函数。
 */
export function installShutdownSignals(close: () => Promise<void>, options: ShutdownSignalOptions = {}): () => void {
  const target = options.target ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  // eslint-disable-next-line no-console
  const log = options.log ?? ((line: string) => console.log(line));
  const graceMs = options.graceMs ?? STANDALONE_SHUTDOWN_GRACE_MS;
  let shuttingDown = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      log(`CPM-o Desktop admin-server 再次收到 ${signal}，立即退出`);
      exit(1);
      return;
    }
    shuttingDown = true;
    log(`CPM-o Desktop admin-server 收到 ${signal}，正在收尾（最长 ${graceMs / 1000} 秒）…`);
    const hard = setTimeout(() => {
      log(`CPM-o Desktop admin-server 收尾超过 ${graceMs / 1000} 秒，强制退出`);
      exit(1);
    }, graceMs);
    hard.unref?.();
    close()
      .then(
        () => exit(0),
        (error: unknown) => {
          log(`CPM-o Desktop admin-server 收尾出错：${error instanceof Error ? error.message : String(error)}`);
          exit(1);
        },
      )
      .finally(() => clearTimeout(hard));
  };
  const signals = options.signals ?? (['SIGINT', 'SIGTERM'] as const);
  for (const signal of signals) target.on(signal, onSignal);
  return () => {
    for (const signal of signals) target.off(signal, onSignal);
  };
}

/** 评测桥模式（CPMO_MODE=eval-bridge）：与 `cpm-harness eval-bridge` 子命令等价——不起管理面，只起 core 反连外部评测 harness。 */
const EVAL_BRIDGE_MODE = 'eval-bridge';
/** kernel-serve 模式（CPMO_MODE=kernel-serve，B4 第一段）：不起 core，交互面直连 cpmrt serve（kernel-serve.ts）。 */
const KERNEL_SERVE_MODE = 'kernel-serve';
// 混合模式（CPMO_MODE=hybrid）：startServer 起 core 全管理面 + 交互面注入 kernel duplex 工厂（kernel-serve.ts）。
/** 形态分流取值：新名 CPMO_MODE 优先，旧名 CPM_HARNESS_MODE 继续识别（外部仓与沙盒 hooks 还在设旧名）。 */
const processMode = readProductEnv(process.env, 'CPMO_MODE');

if (require.main === module && processMode === KERNEL_SERVE_MODE) {
  import('./kernel-serve')
    .then(({ runKernelServeMode }) => runKernelServeMode())
    .then(
      (code) => process.exit(code),
      (error: unknown) => {
        // eslint-disable-next-line no-console
        console.error('kernel-serve failed to start:', error);
        process.exit(1);
      },
    );
} else if (require.main === module && processMode === HYBRID_MODE) {
  import('./kernel-serve')
    .then(({ runHybridMode }) => runHybridMode())
    .then(
      (code) => process.exit(code),
      (error: unknown) => {
        // eslint-disable-next-line no-console
        console.error('hybrid failed to start:', error);
        process.exit(1);
      },
    );
} else if (require.main === module && processMode === EVAL_BRIDGE_MODE) {
  import('@cpmo/core/dist/eval-bridge-cli')
    .then(({ runEvalBridgeCli }) => runEvalBridgeCli(process.argv.slice(2)))
    .then(
      (code) => process.exit(code),
      (error: unknown) => {
        // eslint-disable-next-line no-console
        console.error('eval-bridge failed:', error);
        process.exit(1);
      },
    );
} else if (require.main === module) {
  const port = Number(process.env.ADMIN_PORT ?? DEFAULT_PORT);
  // 先接管信号再启动：启动途中被停也走收尾（等启动完成后再 close）
  let startup: Promise<StartedServer> | undefined;
  installShutdownSignals(async () => {
    const started = await startup?.catch(() => undefined);
    await started?.close();
  });
  startup = startServer({ port });
  startup
    .then((started) => {
      // eslint-disable-next-line no-console
      console.log(`CPM-o Desktop admin-server listening on ${started.url.replace(/\/$/, '')}${API_PREFIX}`);
      if (envValue('CPM_WEB_DIST') !== undefined) {
        // eslint-disable-next-line no-console
        console.log(`CPM-o Desktop web ui: ${started.url}`);
      }
    })
    .catch((error) => {
      // eslint-disable-next-line no-console
      console.error('admin-server failed to start:', error);
      process.exitCode = 1;
    });
}
