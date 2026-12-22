/**
 * admin-server 网关：REST 只经 protocol 的 SessionRotationGateway，不碰 ctx。
 * 服务缺席（插件未装载）回 undefined → 路由回 503（与 asr 网关同模式）。
 */
import type { Context } from 'cordis';
import type { SessionRotationGateway } from '@cpmo/protocol';
import type { SessionRotationService } from './index';

export function createSessionRotationGateway(ctx: Context): SessionRotationGateway | undefined {
  const service = (ctx as unknown as { sessionRotation?: SessionRotationService }).sessionRotation;
  if (service === undefined) return undefined;
  return {
    status: async (sessionId) => service.status(sessionId),
    list: async (sessionId) => service.list(sessionId),
    trigger: (sessionId) => service.trigger(sessionId),
  };
}
