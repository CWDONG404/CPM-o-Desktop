/**
 * 会话管理 API（侧栏对话：分组 / 归档 / 删除）：
 * - PUT    /sessions/:id/archive   {archived:boolean} → {sessionId, archived}；404 会话不存在；409 会话进行中（不能归档）
 * - PUT    /sessions/:id/group     {groupId:string}   → {sessionId, groupId}；'default' = 回默认分组；404 会话不存在 / 分组不存在
 * - DELETE /sessions/:id                              → {sessionId, deleted:true}；不可恢复；404；409 进行中 / 后台任务未结束
 * - GET    /session-groups                            → SessionGroupItem[]（用户自建分组，不含默认分组；按 sortOrder、createdAt）
 * - POST   /session-groups         {name}             → SessionGroupItem；400 名称空 / 超长；409 重名（忽略大小写）
 * - PUT    /session-groups/:id     {name}             → SessionGroupItem；400（含默认分组不能改名）/ 404 / 409
 * - DELETE /session-groups/:id                        → {id, movedSessions}（组内会话回默认分组）；404；'default' → 400
 * 409 / 404 的 msg 是给人看的中文（前端直接弹出）。core 未接 → 503。
 */
import type { Router } from 'express';
import {
  API_CODE,
  DEFAULT_SESSION_GROUP_ID,
  SESSION_GROUP_NAME_MAX,
  fail,
  ok,
  type InteractionBridgeGateway,
  type SessionGroupMutation,
} from '@cpmo/protocol';
import { HTTP_BAD_REQUEST, HTTP_CONFLICT, HTTP_NOT_FOUND } from './constants';

type Res = import('express').Response;

/** 会话分组 id 的长度上限（与 session.start.options.groupId 的 zod 上限一致）。 */
const SESSION_GROUP_ID_MAX = 64;

export const MSG_SESSION_ACTIVE_ARCHIVE = '会话正在进行中，结束后才能归档。';
export const MSG_SESSION_ACTIVE_DELETE = '会话正在进行中，请先结束会话再删除。';
export const MSG_SESSION_RUNNING_TASKS = '这个会话还有没结束的后台任务（运行中或已暂停），请先在任务页停止这些任务再删除。';
export const MSG_DEFAULT_GROUP_IMMUTABLE = '默认分组不能改名或删除。';

const sessionNotFound = (res: Res, id: string): void => {
  res.status(HTTP_NOT_FOUND).json(fail(`会话不存在：${id}`, API_CODE.NOT_FOUND));
};
const groupNotFound = (res: Res, id: string): void => {
  res.status(HTTP_NOT_FOUND).json(fail(`分组不存在（可能已被删除）：${id}`, API_CODE.NOT_FOUND));
};
const badRequest = (res: Res, msg: string): void => {
  res.status(HTTP_BAD_REQUEST).json(fail(msg, API_CODE.BAD_REQUEST));
};
const conflict = (res: Res, msg: string): void => {
  res.status(HTTP_CONFLICT).json(fail(msg, API_CODE.CONFLICT));
};

/** 分组名：trim 后 1..SESSION_GROUP_NAME_MAX 个字（按 Unicode 码点数，与 core 同口径）；不合法返回 undefined。 */
function parseGroupName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const length = [...trimmed].length;
  return length >= 1 && length <= SESSION_GROUP_NAME_MAX ? trimmed : undefined;
}

const MSG_GROUP_NAME_INVALID = `分组名称需为 1–${SESSION_GROUP_NAME_MAX} 个字。`;

/** 分组写操作结果 → 响应（ok 回 SessionGroupItem；not_found 404；duplicate 409）。 */
function sendGroupMutation(res: Res, result: SessionGroupMutation, groupId: string, name: string): void {
  if (result.ok) {
    res.json(ok(result.group));
    return;
  }
  if (result.reason === 'not_found') {
    groupNotFound(res, groupId);
    return;
  }
  conflict(res, `已经有叫「${name}」的分组了，换个名字吧。`);
}

/**
 * 注册路由（在 registerSessionRoutes 里调用，共用它的 requireGateway：core 未接 → 503）。
 * sendWriteError：写路由统一错误映射（AdminValidationError → 400，其余 → 500）。
 */
export function registerSessionAdminRoutes(
  router: Router,
  requireGateway: (res: Res) => InteractionBridgeGateway | undefined,
  sendWriteError: (res: Res, error: unknown) => void,
): void {
  router.put('/sessions/:id/archive', (req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    const archived = (req.body as { archived?: unknown } | undefined)?.archived;
    if (typeof archived !== 'boolean') {
      badRequest(res, 'archived 须为布尔值');
      return;
    }
    try {
      const result = interaction.setArchived(req.params.id, archived);
      if (result === 'not_found') return sessionNotFound(res, req.params.id);
      if (result === 'active') return conflict(res, MSG_SESSION_ACTIVE_ARCHIVE);
      res.json(ok({ sessionId: req.params.id, archived }));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.put('/sessions/:id/group', (req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    const groupId = (req.body as { groupId?: unknown } | undefined)?.groupId;
    if (typeof groupId !== 'string' || groupId.trim() === '' || groupId.length > SESSION_GROUP_ID_MAX) {
      badRequest(res, `groupId 须为 1–${SESSION_GROUP_ID_MAX} 字符的字符串（'${DEFAULT_SESSION_GROUP_ID}' = 默认分组）`);
      return;
    }
    const target = groupId.trim();
    try {
      const result = interaction.setSessionGroup(req.params.id, target);
      if (result === 'not_found') return sessionNotFound(res, req.params.id);
      if (result === 'group_not_found') return groupNotFound(res, target);
      res.json(ok({ sessionId: req.params.id, groupId: target }));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.delete('/sessions/:id', (req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    try {
      const result = interaction.deleteSession(req.params.id);
      if (result === 'not_found') return sessionNotFound(res, req.params.id);
      if (result === 'active') return conflict(res, MSG_SESSION_ACTIVE_DELETE);
      if (result === 'running_tasks') return conflict(res, MSG_SESSION_RUNNING_TASKS);
      res.json(ok({ sessionId: req.params.id, deleted: true as const }));
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.get('/session-groups', (_req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    res.json(ok(interaction.listSessionGroups()));
  });

  router.post('/session-groups', (req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    const name = parseGroupName((req.body as { name?: unknown } | undefined)?.name);
    if (name === undefined) {
      badRequest(res, MSG_GROUP_NAME_INVALID);
      return;
    }
    try {
      sendGroupMutation(res, interaction.createSessionGroup(name), '', name);
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.put('/session-groups/:id', (req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    if (req.params.id === DEFAULT_SESSION_GROUP_ID) {
      badRequest(res, MSG_DEFAULT_GROUP_IMMUTABLE);
      return;
    }
    const name = parseGroupName((req.body as { name?: unknown } | undefined)?.name);
    if (name === undefined) {
      badRequest(res, MSG_GROUP_NAME_INVALID);
      return;
    }
    try {
      sendGroupMutation(res, interaction.renameSessionGroup(req.params.id, name), req.params.id, name);
    } catch (error) {
      sendWriteError(res, error);
    }
  });

  router.delete('/session-groups/:id', (req, res) => {
    const interaction = requireGateway(res);
    if (!interaction) return;
    if (req.params.id === DEFAULT_SESSION_GROUP_ID) {
      badRequest(res, MSG_DEFAULT_GROUP_IMMUTABLE);
      return;
    }
    try {
      const result = interaction.deleteSessionGroup(req.params.id);
      if (result === undefined) return groupNotFound(res, req.params.id);
      res.json(ok({ id: req.params.id, movedSessions: result.movedSessions }));
    } catch (error) {
      sendWriteError(res, error);
    }
  });
}
