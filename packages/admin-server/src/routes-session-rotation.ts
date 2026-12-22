/**
 * 会话切换与记忆延续 API（诊断页「立即压缩并切换」按钮、状态卡；回放页「切换记录」卡的数据源）：
 * - GET  /sessions/:id/rotation          当前切换状态快照（阶段 / 代次 / 占用率 / 本代时长；`:id`=current 表示当前活跃会话）
 * - GET  /sessions/:id/rotations         该会话的切换记录列表（每次切换一行：记忆全文 / 最近原文 / 后台任务段 / 耗时 / 模型）
 * - POST /sessions/:id/rotation/trigger  手动触发一次压缩并切换；未被接受（插件停用 / 无活跃会话 / 已在切换中）仍 200，
 *                                        `data.accepted=false` + `reason`，由前端提示原因
 * 开关与阈值走配置中心（PUT /config/rotation）。core 未接（插件未装载）→ 503。
 */
import type { Router } from 'express';
import { API_CODE, fail, ok, type SessionRotationGateway } from '@cpmo/protocol';
import { HTTP_SERVICE_UNAVAILABLE, MSG_SESSION_ROTATION_NOT_WIRED, SESSION_ROTATION_CURRENT_ID } from './constants';

/** `:id` 为 current 时按「当前活跃会话」处理（网关 sessionId 缺省语义）。 */
function resolveSessionId(raw: string): string | undefined {
  return raw === SESSION_ROTATION_CURRENT_ID ? undefined : raw;
}

export function registerSessionRotationRoutes(router: Router, gateway?: SessionRotationGateway): void {
  const requireGateway = (res: import('express').Response): SessionRotationGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_SESSION_ROTATION_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };
  const internalError = (res: import('express').Response, error: unknown): void => {
    res.status(500).json(fail(String(error instanceof Error ? error.message : error), API_CODE.INTERNAL));
  };

  router.get('/sessions/:id/rotation', (req, res) => {
    const rotation = requireGateway(res);
    if (!rotation) return;
    rotation
      .status(resolveSessionId(req.params.id))
      .then((view) => res.json(ok(view ?? null)))
      .catch((error: unknown) => internalError(res, error));
  });

  router.get('/sessions/:id/rotations', (req, res) => {
    const rotation = requireGateway(res);
    if (!rotation) return;
    rotation
      .list(req.params.id)
      .then((records) => res.json(ok(records)))
      .catch((error: unknown) => internalError(res, error));
  });

  router.post('/sessions/:id/rotation/trigger', (req, res) => {
    const rotation = requireGateway(res);
    if (!rotation) return;
    rotation
      .trigger(resolveSessionId(req.params.id))
      .then((result) => res.json(ok(result)))
      .catch((error: unknown) => internalError(res, error));
  });
}
