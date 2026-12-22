/**
 * 会话回放 API（任务过程全持久化：重启 / 对话结束后都能回放；数据面见 @cpmo/protocol session-replay.ts）：
 * - GET /sessions/:id/transcript?after=<id>&limit=<≤1000>   会话转写（按回合聚合，一回合一行）
 * - GET /sessions/:id/task-events?after=<id>&limit=<≤1000>  本会话全部后台任务的事件流
 * 两者都按行 id 升序：返回 { sessionId, items, next }，next=本页最后一行 id（无新行回 after 原值）。
 * 会话不存在时返回空页（与 /sessions/:id/utterances 同口径，不报 404）。
 */
import type { Request, Response, Router } from 'express';
import {
  API_CODE,
  fail,
  ok,
  SESSION_REPLAY_DEFAULT_LIMIT,
  SESSION_REPLAY_MAX_LIMIT,
  type SessionReplayGateway,
} from '@cpmo/protocol';
import { HTTP_SERVICE_UNAVAILABLE, MSG_REPLAY_NOT_WIRED } from './constants';

/** after：非负整数游标（非法按 0）。 */
function afterOf(req: Request): number {
  const value = Number(req.query.after);
  return Number.isInteger(value) && value > 0 ? value : 0;
}

/** limit：1..1000（非法 / 缺省按 500）。 */
function limitOf(req: Request): number {
  const value = Number(req.query.limit);
  return Number.isInteger(value) && value > 0 ? Math.min(value, SESSION_REPLAY_MAX_LIMIT) : SESSION_REPLAY_DEFAULT_LIMIT;
}

export function registerSessionReplayRoutes(router: Router, gateway?: SessionReplayGateway): void {
  const requireGateway = (res: Response): SessionReplayGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_REPLAY_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };

  router.get('/sessions/:id/transcript', (req, res) => {
    const replay = requireGateway(res);
    if (!replay) return;
    res.json(ok(replay.transcript(req.params.id, afterOf(req), limitOf(req))));
  });

  router.get('/sessions/:id/task-events', (req, res) => {
    const replay = requireGateway(res);
    if (!replay) return;
    res.json(ok(replay.taskEvents(req.params.id, afterOf(req), limitOf(req))));
  });
}
