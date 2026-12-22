/**
 * eval-serve 插件 —— 评测前门（本机监听）：让外部评测 harness 的 O5 / GPT-Live 适配器**零改动直连** CPM-o Desktop。
 *
 * 路径（admin-server 挂载，见 packages/admin-server/src/eval-serve.ts）：
 *   /eval/<profile>/v1/realtime        O5 Semantic Realtime API v3 服务端（允许并忽略 ?mode=audio）
 *   /eval/<profile>/v1/live/sessions   GPT-Live 服务端
 *   GET /eval/<profile>/status         探活（O5 网关 /status 同形：busy_workers / idle_workers / … + CPM-o Desktop 自述）
 * 鉴权：`Authorization: Bearer <evalServe.token>`（只认 header；token 留空 = 拒绝一切连接）。默认关闭（evalServe.enabled=false）。
 * 一进程一条持有回路：已有连接建了回路（init / session.start 之后）时，新连接按协议回 worker_busy 错误帧后关（1013）；
 * 只握手不开会话的探活连接不占槽位。eval-bridge 模式下 admin-server 不起，自然不监听。
 */
import { Context } from 'cordis';
import type WebSocket from 'ws';
import { z } from 'zod';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';
import type {} from '../../services/trace-log';
import type {} from '../interaction-bridge';
import type {} from '../o5-adapter';
import { gptLiveErrorFrame, o5ErrorFrame, serveEvalFace, type EvalProtocol, type ServedFace } from '../eval-bridge';
import { HARNESS_NAME, resolveHarnessVersion } from '../eval-bridge/harness-info';
import { isValidEvalProfileName, type EvalProfile } from '../interaction-bridge/eval-profiles';

export const EVAL_SERVE_NAMESPACE = 'evalServe';
/** 忙时关连接的 close code（O5 网关 worker_busy 同口径）。 */
export const EVAL_SERVE_BUSY_CLOSE_CODE = 1013;
export type ServerFaceProtocol = Exclude<EvalProtocol, 'eval_bridge_v1'>;

export const evalServeConfigSpec = defineConfigSpec({
  namespace: EVAL_SERVE_NAMESPACE,
  label: '评测前门（本机监听）',
  description: '让外部评测 harness 的 MiniCPM-o 5.5 v3 / GPT-Live 适配器直连本机 /eval/<profile>/… 把 CPM-o Desktop 当成一个模型评测。默认关闭。',
  blankMeansUnset: ['token'],
  schema: z.object({
    enabled: z.boolean(),
    token: z.string(),
  }),
  defaults: { enabled: false, token: '' },
  uiHints: {
    enabled: {
      label: '启用',
      help: '开启后管理面额外监听 /eval/<profile>/v1/realtime（MiniCPM-o 5.5 v3）、/eval/<profile>/v1/live/sessions（GPT-Live）与 GET /eval/<profile>/status。CLI eval-bridge 模式不起管理面，此开关无效。',
      tier: 'advanced',
    },
    token: {
      label: '访问令牌',
      help: '平台连接时必须带 Authorization: Bearer <token>（只认 header）。留空 = 拒绝一切连接。',
      tier: 'advanced',
      secret: true,
    },
  },
});

/** admin-server 依赖的网关面（路由 / 鉴权 / 握手在 admin-server，会话在这里）。 */
export interface EvalServeGateway {
  readonly enabled: boolean;
  readonly tokenConfigured: boolean;
  readonly busy: boolean;
  /** 校验 Authorization 头（Bearer，大小写不敏感的方案名，常量时间比较）。 */
  authorize(authorization: string | undefined): boolean;
  isValidProfileName(name: string): boolean;
  resolveProfile(name: string): EvalProfile | undefined;
  /** GET /eval/<profile>/status 的响应体。 */
  status(profile: EvalProfile): Record<string, unknown>;
  /** 接管一条已握手的 ws：忙则回 worker_busy 并关；否则架上对应 face。 */
  serve(ws: WebSocket, options: { protocol: ServerFaceProtocol; profile: EvalProfile }): void;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export class EvalServeCenter extends ConfigurablePlugin<typeof evalServeConfigSpec.schema> implements EvalServeGateway {
  private readonly sessions = new Set<ServedFace>();

  constructor(ctx: Context) {
    super(ctx, evalServeConfigSpec);
  }

  override get enabled(): boolean {
    return this.config.enabled;
  }

  get tokenConfigured(): boolean {
    return this.config.token.trim() !== '';
  }

  /** 忙 = 有一条连接已建回路（init / session.start 之后）；只握手不开会话的探活连接（GPT-Live Probe）不算。 */
  get busy(): boolean {
    for (const served of this.sessions) if (served.face.holding) return true;
    return false;
  }

  authorize(authorization: string | undefined): boolean {
    const token = this.config.token.trim();
    if (token === '' || authorization === undefined) return false;
    const match = /^\s*bearer\s+(.+?)\s*$/i.exec(authorization);
    return match?.[1] !== undefined && constantTimeEqual(match[1], token);
  }

  isValidProfileName(name: string): boolean {
    return isValidEvalProfileName(name);
  }

  resolveProfile(name: string): EvalProfile | undefined {
    return this.ctx.interactionBridge?.resolveProfile(name);
  }

  status(profile: EvalProfile): Record<string, unknown> {
    const busy = this.busy ? 1 : 0;
    return {
      total_workers: 1,
      idle_workers: 1 - busy,
      busy_workers: busy,
      duplex_workers: busy,
      loading_workers: 0,
      error_workers: 0,
      offline_workers: 0,
      queue_length: 0,
      max_queue_size: 0,
      max_workers: 1,
      running_tasks: busy,
      harness: { name: HARNESS_NAME, version: resolveHarnessVersion(), profile: profile.name, mode: profile.mode },
    };
  }

  serve(ws: WebSocket, options: { protocol: ServerFaceProtocol; profile: EvalProfile }): void {
    if (this.busy || !this.ctx.interactionBridge || !this.ctx.o5) {
      const message = this.busy ? 'CPM-o Desktop 进程同一时刻只持有一条评测回路（worker busy）' : '会话接入或语音模型适配器未装载';
      const frame = options.protocol === 'o5_semantic_v3' ? o5ErrorFrame('worker_busy', message) : gptLiveErrorFrame('server_error', 'worker_busy', message);
      this.log(`拒绝 ${options.protocol} 连接（profile=${options.profile.name}）：${message}`);
      ws.send(JSON.stringify(frame), () => ws.close(EVAL_SERVE_BUSY_CLOSE_CODE, 'worker_busy'));
      return;
    }
    this.log(`接入 ${options.protocol} 会话（profile=${options.profile.name}，${options.profile.mode}）`);
    const served = serveEvalFace(ws, {
      ctx: this.ctx,
      protocol: options.protocol,
      profile: options.profile,
      log: (line) => this.log(line),
      onClosed: () => {
        this.sessions.delete(served);
        this.log(`会话结束（${options.protocol}，剩余 ${this.sessions.size} 条）`);
      },
    });
    this.sessions.add(served);
  }

  /** 进程收尾：停掉在线会话。 */
  dispose(): void {
    for (const served of [...this.sessions]) served.close('disposed');
    this.sessions.clear();
  }

  private log(line: string): void {
    // eslint-disable-next-line no-console
    console.log(`[eval-serve] ${line}`);
    this.ctx.traceLog?.append('eval-serve', line);
  }
}

/** admin-server 用：插件未装载返回 undefined（路由不挂）。 */
export function createEvalServeGateway(center: EvalServeCenter | undefined): EvalServeGateway | undefined {
  return center;
}

declare module 'cordis' {
  interface Context {
    evalServe: EvalServeCenter;
  }
}

export const name = 'eval-serve';
export const inject = {
  configCenter: { required: true },
  configRegistry: { required: true },
  interactionBridge: { required: false },
  o5: { required: false },
  metrics: { required: false },
  traceLog: { required: false },
};

export function apply(ctx: Context): void {
  const center = new EvalServeCenter(ctx);
  ctx.provide('evalServe', center);
  ctx.on('dispose', () => center.dispose());
}
