/**
 * 评测前门（本机监听）挂载：路由 / 鉴权 / 握手在这里，会话由 core 的 eval-serve 接管（@cpmo/core EvalServeGateway）。
 *
 *   WS  /eval/<profile>/v1/realtime         O5 Semantic Realtime API v3 服务端（允许并忽略 ?mode=audio）
 *   WS  /eval/<profile>/v1/live/sessions    GPT-Live 服务端
 *   GET /eval/<profile>/status              探活（MiniCPM-o 5.5 网关 /status 同形 + `harness` 自述字段——评测协议的字段名，不随产品更名）
 *   GET /status?profile=<profile>           同上（外部评测 harness 的 O5 探活打的是 <httpBase>/status，根路径也接；缺省 full）
 * 鉴权：Authorization: Bearer <evalServe.token>（只认 header）→ 401；档位名非法 / 未知 → 404；未启用 → 不挂（upgrade 交回调用方 destroy）。
 * host-guard 沿用（index.ts 的 upgrade 路由先过它：非浏览器无 Origin 放行）。
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { Router, type Request, type Response } from 'express';
import { WebSocketServer } from 'ws';
import type { EvalProfile, EvalServeGateway, ServerFaceProtocol } from '@cpmo/core';

export const EVAL_PATH_PREFIX = '/eval';

export interface EvalPathTarget {
  kind: 'realtime' | 'live' | 'status';
  protocol?: ServerFaceProtocol;
  profile: string;
}

/** 解析 /eval/<profile>/… 路径；不是评测前门路径返回 undefined。 */
export function parseEvalPath(pathname: string): EvalPathTarget | undefined {
  const parts = pathname.split('/').filter((part) => part !== '');
  if (parts[0] !== 'eval' || parts.length < 3) return undefined;
  const profile = decodeURIComponent(parts[1]!);
  const rest = parts.slice(2).join('/');
  if (rest === 'v1/realtime') return { kind: 'realtime', protocol: 'o5_semantic_v3', profile };
  if (rest === 'v1/live/sessions') return { kind: 'live', protocol: 'gpt_live', profile };
  if (rest === 'status') return { kind: 'status', profile };
  return undefined;
}

export interface EvalServeMount {
  /** 挂在 /eval 下：GET /:profile/status。 */
  router: Router;
  /** 挂在根上：GET /status（外部评测 harness 的 O5 探活打的是 <httpBase>/status；档位经 ?profile= 指定，缺省 full）。 */
  rootRouter: Router;
  /** upgrade 路由：是评测前门路径就接管（含 401 / 404 回复），返回 true；否则返回 false 让调用方处理。 */
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean;
  close(): void;
}

const STATUS_TEXT: Record<number, string> = { 401: 'Unauthorized', 404: 'Not Found', 503: 'Service Unavailable' };

function rejectUpgrade(socket: Duplex, status: number, code: string, message: string): void {
  const body = JSON.stringify({ error: { code, message } });
  // end() 先把响应冲出去再关（write + destroy 可能在对端读到状态行之前就断，客户端只看到 socket hang up）
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? 'Error'}\r\nConnection: close\r\nContent-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

type Admission = { ok: false; status: 401 | 404; code: string; message: string } | { ok: true; profile: EvalProfile };

/** 鉴权 + 档位解析（WS 与 GET 共用）：档位名非法 / 未知 → 404；令牌未配置 / 不符 → 401。 */
function admit(gateway: EvalServeGateway, profileName: string, authorization: string | undefined): Admission {
  if (!gateway.isValidProfileName(profileName)) return { ok: false, status: 404, code: 'unknown_profile', message: `档位名「${profileName}」不合法` };
  const profile = gateway.resolveProfile(profileName);
  if (profile === undefined) return { ok: false, status: 404, code: 'unknown_profile', message: `未知的评测档位「${profileName}」` };
  if (!gateway.tokenConfigured) return { ok: false, status: 401, code: 'token_unconfigured', message: '评测前门未配置访问令牌（evalServe.token），拒绝一切连接' };
  if (!gateway.authorize(authorization)) return { ok: false, status: 401, code: 'unauthorized', message: '需要 Authorization: Bearer <evalServe.token>' };
  return { ok: true, profile };
}

export function createEvalServeMount(gateway: EvalServeGateway, log: (line: string) => void): EvalServeMount {
  const wss = new WebSocketServer({ noServer: true });
  const status = (req: Request, res: Response, profileName: string): void => {
    if (!gateway.enabled) {
      res.status(404).json({ error: { code: 'disabled', message: '评测前门未启用（evalServe.enabled=false）' } });
      return;
    }
    const verdict = admit(gateway, profileName, req.headers.authorization);
    if (!verdict.ok) {
      res.status(verdict.status).json({ error: { code: verdict.code, message: verdict.message } });
      return;
    }
    res.json(gateway.status(verdict.profile));
  };
  const router = Router();
  router.get('/:profile/status', (req: Request, res: Response) => status(req, res, String(req.params.profile ?? '')));
  const rootRouter = Router();
  rootRouter.get('/status', (req: Request, res: Response) => status(req, res, typeof req.query.profile === 'string' && req.query.profile !== '' ? req.query.profile : 'full'));
  return {
    router,
    rootRouter,
    handleUpgrade(request, socket, head) {
      const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
      const target = parseEvalPath(pathname);
      if (target === undefined || target.kind === 'status' || target.protocol === undefined) return false;
      if (!gateway.enabled) return false;
      const verdict = admit(gateway, target.profile, request.headers.authorization);
      if (!verdict.ok) {
        log(`拒绝 ${pathname}：${verdict.status} ${verdict.code}`);
        rejectUpgrade(socket, verdict.status, verdict.code, verdict.message);
        return true;
      }
      const protocol = target.protocol;
      wss.handleUpgrade(request, socket, head, (ws) => gateway.serve(ws, { protocol, profile: verdict.profile }));
      return true;
    },
    close() {
      for (const client of wss.clients) client.terminate();
      wss.close();
    },
  };
}
