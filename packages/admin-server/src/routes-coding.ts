/**
 * Coding 前台（O5 → 本地 coding agent）的管理接口：
 *
 * GET    /api/v1/coding/state                       → { currentWorkspaceId?, workspaces, profiles }
 * PUT    /api/v1/coding/current-workspace           body { workspaceId: string | null }
 * POST   /api/v1/coding/focus                       body { sessionId: string | null }（界面右侧开着的会话；没点名工作区的语音委派交给它）
 * POST   /api/v1/coding/workspaces                  body CodingWorkspaceCreate → { workspace }（目录不存在 / 已登记 400）
 * PATCH  /api/v1/coding/workspaces/:id              body CodingWorkspaceUpdate → { workspace }
 * DELETE /api/v1/coding/workspaces/:id              还有 agent 在跑 409
 * GET    /api/v1/coding/sessions?limit=             → { sessions: CodingSession[] }
 * POST   /api/v1/coding/sessions                    body { message?, workspaceId?, profile? } → { taskId?, sessionId? }（界面新开会话；message 空 = 只开空会话）
 * GET    /api/v1/coding/sessions/:id                → CodingSessionDetail（含终端接手命令）
 * POST   /api/v1/coding/sessions/:id/send           body { message, profile?, agentSessionId?, newAgent? } → { taskId, appended }
 *                                                    （在跑 = 追加；否则新一轮。agentSessionId = 交给这个 Agent 会话；newAgent = 新开一个这种 agent 的 Agent 会话；
 *                                                    profile = 换这种 agent 最近那个 Agent 会话做）
 * POST   /api/v1/coding/sessions/:id/agents/:agentSessionId/current  设为当前 Agent 会话（在跑 409）
 * POST   /api/v1/coding/sessions/:id/merge          → CodingMergeResult（worktree 会话合回主目录当前分支；冲突时撤销、列出文件，409）
 * POST   /api/v1/coding/sessions/:id/stop           停止当前这一轮（没在跑 409）
 * POST   /api/v1/coding/sessions/:id/close          body { removeWorktree?: boolean }
 * DELETE /api/v1/coding/sessions/:id
 * GET    /api/v1/coding/sessions/:id/diff           → CodingDiff（git 仓库相对 HEAD 的改动 + 未跟踪文件）
 * GET    /api/v1/coding/browse?path=                → CodingDirListing（选工作区：只列子目录；缺省 = 主目录；不存在 / 无权限 400）
 * POST   /api/v1/coding/pick-folder                 body { prompt?, startDir? } → { path } | { cancelled: true }（弹系统原生的选择文件夹对话框；
 *                                                    只接本机请求；已经开着一个 409；平台没有对话框 501）
 * POST   /api/v1/coding/pick-file                   同上，选一个文件（给 agent 档位指定可执行文件）
 * 变更推送：管理 WS /ws 帧 coding.event（data = CodingEvent，index.ts）。插件未装载 → 503。
 */
import path from 'node:path';
import type { Request, Response, Router } from 'express';
import {
  API_CODE,
  codingCloseSchema,
  codingCurrentWorkspaceSchema,
  codingFocusSchema,
  codingNewSessionSchema,
  codingSendSchema,
  codingWorkspaceCreateSchema,
  codingWorkspaceGitInitSchema,
  codingWorkspaceUpdateSchema,
  fail,
  ok,
  type CodingDiff,
  type CodingDirListing,
  type CodingEvent,
  type CodingMergeResult,
  type CodingFrontState,
  type CodingNewSession,
  type CodingSession,
  type CodingSessionDetail,
  type CodingTurnTimeline,
  type CodingCallChain,
  type CodingWorkspace,
  type CodingWorkspaceCreate,
  type CodingWorkspaceUpdate,
  type PromptLanguageBase,
} from '@cpmo/protocol';
import { HTTP_BAD_REQUEST, HTTP_CONFLICT, HTTP_NOT_FOUND, HTTP_SERVICE_UNAVAILABLE } from './constants';
import { FolderPicker, type PickKind } from './folder-picker';

const HTTP_FORBIDDEN = 403;
const HTTP_NOT_IMPLEMENTED = 501;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PICK_PROMPT_DEFAULT = '选择工作区文件夹';
const PICK_FILE_PROMPT_DEFAULT = '选择 agent 的可执行文件';

type Outcome<T = object> = ({ ok: true } & T) | { ok: false; error: string; notFound?: boolean };

/** core coding-agent 插件的形状（结构类型：直接传 app.ctx.codingAgent）。 */
export interface CodingGateway {
  frontState(): CodingFrontState;
  setCurrentWorkspace(id: string | null): { ok: boolean; error?: string };
  setFocus(sessionId: string | null): { ok: boolean; error?: string };
  createWorkspace(input: CodingWorkspaceCreate): Outcome<{ workspace: CodingWorkspace }>;
  updateWorkspace(id: string, patch: CodingWorkspaceUpdate): Outcome<{ workspace: CodingWorkspace }>;
  initWorkspaceGit(id: string, options: { worktree?: boolean }): Promise<Outcome<{ workspace: CodingWorkspace; created: boolean }>>;
  deleteWorkspace(id: string): { ok: boolean; error?: string; notFound?: boolean };
  listSessions(limit?: number): CodingSession[];
  getSession(id: string): CodingSessionDetail | undefined;
  turnTimeline(sessionId: string, turnId: string): CodingTurnTimeline | undefined;
  callChain(voiceSessionId: string): string[];
  hasVoiceSession(voiceSessionId: string): boolean;
  newSession(input: CodingNewSession): Outcome<{ taskId?: string; sessionId?: string }>;
  sendToSession(
    id: string,
    message: string,
    options?: { profile?: string; agentSessionId?: string; newAgent?: string; language?: PromptLanguageBase },
  ): Outcome<{ taskId: string; appended: boolean }>;
  setCurrentAgentSession(id: string, agentSessionId: string): { ok: boolean; error?: string; notFound?: boolean };
  mergeSession(id: string): Promise<CodingMergeResult & { notFound?: boolean }>;
  stopSession(id: string): { ok: boolean; error?: string };
  closeSession(id: string, options?: { removeWorktree?: boolean }): Promise<{ ok: boolean; error?: string; note?: string }>;
  deleteSession(id: string): { ok: boolean; error?: string };
  diff(id: string): Promise<CodingDiff | undefined>;
  browse(dir?: string): ({ ok: true } & CodingDirListing) | { ok: false; error: string };
  subscribe(listener: (event: CodingEvent) => void): () => void;
}

const MSG_NOT_WIRED = 'coding-agent plugin not loaded';
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function registerCodingRoutes(router: Router, gateway?: CodingGateway, folderPicker: FolderPicker = new FolderPicker()): void {
  const need = (res: Parameters<Parameters<Router['get']>[1]>[1]): boolean => {
    if (gateway !== undefined) return true;
    res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_NOT_WIRED, API_CODE.INTERNAL));
    return false;
  };
  const badId = (id: string | undefined): boolean => id === undefined || !ID.test(id);

  router.get('/coding/state', (_req, res) => {
    if (!need(res)) return;
    res.json(ok(gateway!.frontState()));
  });

  router.put('/coding/current-workspace', (req, res) => {
    if (!need(res)) return;
    const body = codingCurrentWorkspaceSchema.safeParse(req.body);
    if (!body.success) return void res.status(HTTP_BAD_REQUEST).json(fail(body.error.message, API_CODE.BAD_REQUEST));
    const result = gateway!.setCurrentWorkspace(body.data.workspaceId);
    if (!result.ok) return void res.status(HTTP_BAD_REQUEST).json(fail(result.error ?? 'failed', API_CODE.BAD_REQUEST));
    res.json(ok(gateway!.frontState()));
  });

  // POST（不是 PUT）：页面关掉时用 navigator.sendBeacon 报 null
  router.post('/coding/focus', (req, res) => {
    if (!need(res)) return;
    const body = codingFocusSchema.safeParse(req.body);
    if (!body.success) return void res.status(HTTP_BAD_REQUEST).json(fail(body.error.message, API_CODE.BAD_REQUEST));
    const result = gateway!.setFocus(body.data.sessionId);
    if (!result.ok) return void res.status(HTTP_NOT_FOUND).json(fail(result.error ?? 'failed', API_CODE.NOT_FOUND));
    res.json(ok({}));
  });

  router.post('/coding/workspaces', (req, res) => {
    if (!need(res)) return;
    const body = codingWorkspaceCreateSchema.safeParse(req.body);
    if (!body.success) return void res.status(HTTP_BAD_REQUEST).json(fail(body.error.message, API_CODE.BAD_REQUEST));
    const result = gateway!.createWorkspace(body.data);
    if (!result.ok) return void res.status(HTTP_BAD_REQUEST).json(fail(result.error, API_CODE.BAD_REQUEST));
    res.json(ok({ workspace: result.workspace }));
  });

  router.patch('/coding/workspaces/:id', (req, res) => {
    if (!need(res)) return;
    if (badId(req.params.id)) return void res.status(HTTP_BAD_REQUEST).json(fail('invalid id', API_CODE.BAD_REQUEST));
    const body = codingWorkspaceUpdateSchema.safeParse(req.body);
    if (!body.success) return void res.status(HTTP_BAD_REQUEST).json(fail(body.error.message, API_CODE.BAD_REQUEST));
    const result = gateway!.updateWorkspace(req.params.id, body.data);
    if (!result.ok) return void res.status(result.notFound === true ? HTTP_NOT_FOUND : HTTP_BAD_REQUEST).json(fail(result.error, API_CODE.BAD_REQUEST));
    res.json(ok({ workspace: result.workspace }));
  });

  // 普通文件夹初始化成 git 仓库（为了用 worktree 让多个会话并行）：git init + 最小 .gitignore + 首次提交；失败自动还原
  router.post('/coding/workspaces/:id/git-init', async (req, res) => {
    if (!need(res)) return;
    if (badId(req.params.id)) return void res.status(HTTP_BAD_REQUEST).json(fail('invalid id', API_CODE.BAD_REQUEST));
    const body = codingWorkspaceGitInitSchema.safeParse(req.body ?? {});
    if (!body.success) return void res.status(HTTP_BAD_REQUEST).json(fail(body.error.message, API_CODE.BAD_REQUEST));
    const result = await gateway!.initWorkspaceGit(req.params.id, body.data);
    if (!result.ok) return void res.status(result.notFound === true ? HTTP_NOT_FOUND : HTTP_BAD_REQUEST).json(fail(result.error, API_CODE.BAD_REQUEST));
    res.json(ok({ workspace: result.workspace, created: result.created }));
  });

  router.delete('/coding/workspaces/:id', (req, res) => {
    if (!need(res)) return;
    if (badId(req.params.id)) return void res.status(HTTP_BAD_REQUEST).json(fail('invalid id', API_CODE.BAD_REQUEST));
    const result = gateway!.deleteWorkspace(req.params.id);
    if (!result.ok) return void res.status(result.notFound === true ? HTTP_NOT_FOUND : HTTP_CONFLICT).json(fail(result.error ?? 'failed', API_CODE.BAD_REQUEST));
    res.json(ok({ deleted: true }));
  });

  router.get('/coding/browse', (req, res) => {
    if (!need(res)) return;
    const raw = typeof req.query.path === 'string' ? req.query.path : undefined;
    if (raw !== undefined && raw.length > 4096) return void res.status(HTTP_BAD_REQUEST).json(fail('path too long', API_CODE.BAD_REQUEST));
    const result = gateway!.browse(raw);
    if (!result.ok) return void res.status(HTTP_BAD_REQUEST).json(fail(result.error, API_CODE.BAD_REQUEST));
    const { ok: _ok, ...listing } = result;
    res.json(ok(listing));
  });

  // 系统原生的选择文件夹 / 文件对话框：弹在这台机器的屏幕上，所以只接本机请求（服务可能监听在所有网卡上）
  const pickRoute = (kind: PickKind, defaultPrompt: string) => (req: Request, res: Response): void => {
    if (!LOOPBACK.has(req.socket.remoteAddress ?? '')) return void res.status(HTTP_FORBIDDEN).json(fail(`pick-${kind} is only available on this computer`, API_CODE.BAD_REQUEST));
    const body = (req.body ?? {}) as { prompt?: unknown; startDir?: unknown };
    const prompt = typeof body.prompt === 'string' && body.prompt.trim() !== '' ? body.prompt.trim().slice(0, 120) : defaultPrompt;
    const startDir = typeof body.startDir === 'string' && path.isAbsolute(body.startDir) && body.startDir.length <= 4096 ? body.startDir : undefined;
    folderPicker
      .pick(prompt, startDir, kind)
      .then((result) => {
        if (result.ok) return void res.json(ok('path' in result ? { path: result.path } : { cancelled: true }));
        const status = result.code === 'busy' ? HTTP_CONFLICT : result.code === 'unsupported' ? HTTP_NOT_IMPLEMENTED : 500;
        res.status(status).json(fail(result.code, API_CODE.BAD_REQUEST));
      })
      .catch((error: unknown) => res.status(500).json(fail(String(error), API_CODE.INTERNAL)));
  };
  router.post('/coding/pick-folder', pickRoute('folder', PICK_PROMPT_DEFAULT));
  router.post('/coding/pick-file', pickRoute('file', PICK_FILE_PROMPT_DEFAULT));

  router.get('/coding/sessions', (req, res) => {
    if (!need(res)) return;
    const raw = typeof req.query.limit === 'string' ? Number(req.query.limit) : 200;
    const limit = Number.isInteger(raw) && raw >= 1 && raw <= 500 ? raw : 200;
    res.json(ok({ sessions: gateway!.listSessions(limit) }));
  });

  router.post('/coding/sessions', (req, res) => {
    if (!need(res)) return;
    const body = codingNewSessionSchema.safeParse(req.body);
    if (!body.success) return void res.status(HTTP_BAD_REQUEST).json(fail(body.error.message, API_CODE.BAD_REQUEST));
    const result = gateway!.newSession(body.data);
    if (!result.ok) return void res.status(HTTP_BAD_REQUEST).json(fail(result.error, API_CODE.BAD_REQUEST));
    res.json(ok({ ...(result.taskId !== undefined ? { taskId: result.taskId } : {}), ...(result.sessionId !== undefined ? { sessionId: result.sessionId } : {}) }));
  });

  router.get('/coding/sessions/:id', (req, res) => {
    if (!need(res)) return;
    if (badId(req.params.id)) return void res.status(HTTP_BAD_REQUEST).json(fail('invalid id', API_CODE.BAD_REQUEST));
    const detail = gateway!.getSession(req.params.id);
    if (detail === undefined) return void res.status(HTTP_NOT_FOUND).json(fail('unknown coding session', API_CODE.NOT_FOUND));
    res.json(ok(detail));
  });

  // 一轮里 agent 的过程（逐条：说的话 / 思考 / 工具调用与输出 / 计划）；运行中界面轮询，日志按增量解析
  router.get('/coding/sessions/:id/turns/:turnId/timeline', (req, res) => {
    if (!need(res)) return;
    if (badId(req.params.id) || badId(req.params.turnId)) return void res.status(HTTP_BAD_REQUEST).json(fail('invalid id', API_CODE.BAD_REQUEST));
    const timeline = gateway!.turnTimeline(req.params.id, req.params.turnId);
    if (timeline === undefined) return void res.status(HTTP_NOT_FOUND).json(fail('unknown coding turn', API_CODE.NOT_FOUND));
    res.json(ok(timeline));
  });

  // 一通电话的接续链（从最早到它自己）：界面把整条链的转写连起来显示，与拼给 O5 的原文口径一致
  router.get('/coding/calls/:id/chain', (req, res) => {
    if (!need(res)) return;
    if (badId(req.params.id)) return void res.status(HTTP_BAD_REQUEST).json(fail('invalid id', API_CODE.BAD_REQUEST));
    if (!gateway!.hasVoiceSession(req.params.id)) return void res.status(HTTP_NOT_FOUND).json(fail('unknown voice session', API_CODE.NOT_FOUND));
    const chain: CodingCallChain = { calls: gateway!.callChain(req.params.id) };
    res.json(ok(chain));
  });

  router.post('/coding/sessions/:id/send', (req, res) => {
    if (!need(res)) return;
    if (badId(req.params.id)) return void res.status(HTTP_BAD_REQUEST).json(fail('invalid id', API_CODE.BAD_REQUEST));
    const body = codingSendSchema.safeParse(req.body);
    if (!body.success) return void res.status(HTTP_BAD_REQUEST).json(fail(body.error.message, API_CODE.BAD_REQUEST));
    const { message, ...options } = body.data;
    const result = gateway!.sendToSession(req.params.id, message, options);
    if (!result.ok) return void res.status(result.notFound === true ? HTTP_NOT_FOUND : HTTP_BAD_REQUEST).json(fail(result.error, API_CODE.BAD_REQUEST));
    res.json(ok({ taskId: result.taskId, appended: result.appended }));
  });

  router.post('/coding/sessions/:id/agents/:agentSessionId/current', (req, res) => {
    if (!need(res)) return;
    if (badId(req.params.id) || badId(req.params.agentSessionId)) return void res.status(HTTP_BAD_REQUEST).json(fail('invalid id', API_CODE.BAD_REQUEST));
    const result = gateway!.setCurrentAgentSession(req.params.id, req.params.agentSessionId);
    if (!result.ok) return void res.status(result.notFound === true ? HTTP_NOT_FOUND : HTTP_CONFLICT).json(fail(result.error ?? 'failed', API_CODE.BAD_REQUEST));
    res.json(ok({ current: req.params.agentSessionId }));
  });

  router.post('/coding/sessions/:id/merge', (req, res) => {
    if (!need(res)) return;
    if (badId(req.params.id)) return void res.status(HTTP_BAD_REQUEST).json(fail('invalid id', API_CODE.BAD_REQUEST));
    gateway!
      .mergeSession(req.params.id)
      .then((result) => {
        if (result.ok) return void res.json(ok(result));
        const status = result.notFound === true ? HTTP_NOT_FOUND : HTTP_CONFLICT;
        res.status(status).json({ ...fail(result.error, API_CODE.BAD_REQUEST), ...(result.conflicts !== undefined ? { conflicts: result.conflicts } : {}) });
      })
      .catch((error: unknown) => res.status(500).json(fail(String(error), API_CODE.INTERNAL)));
  });

  router.post('/coding/sessions/:id/stop', (req, res) => {
    if (!need(res)) return;
    if (badId(req.params.id)) return void res.status(HTTP_BAD_REQUEST).json(fail('invalid id', API_CODE.BAD_REQUEST));
    const result = gateway!.stopSession(req.params.id);
    if (!result.ok) return void res.status(HTTP_CONFLICT).json(fail(result.error ?? 'failed', API_CODE.BAD_REQUEST));
    res.json(ok({ stopping: true }));
  });

  router.post('/coding/sessions/:id/close', (req, res) => {
    if (!need(res)) return;
    if (badId(req.params.id)) return void res.status(HTTP_BAD_REQUEST).json(fail('invalid id', API_CODE.BAD_REQUEST));
    const body = codingCloseSchema.safeParse(req.body ?? {});
    if (!body.success) return void res.status(HTTP_BAD_REQUEST).json(fail(body.error.message, API_CODE.BAD_REQUEST));
    gateway!
      .closeSession(req.params.id, body.data)
      .then((result) => {
        if (!result.ok) return void res.status(HTTP_CONFLICT).json(fail(result.error ?? 'failed', API_CODE.BAD_REQUEST));
        res.json(ok({ closed: true, ...(result.note !== undefined ? { note: result.note } : {}) }));
      })
      .catch((error: unknown) => res.status(500).json(fail(String(error), API_CODE.INTERNAL)));
  });

  router.delete('/coding/sessions/:id', (req, res) => {
    if (!need(res)) return;
    if (badId(req.params.id)) return void res.status(HTTP_BAD_REQUEST).json(fail('invalid id', API_CODE.BAD_REQUEST));
    const result = gateway!.deleteSession(req.params.id);
    if (!result.ok) return void res.status(HTTP_CONFLICT).json(fail(result.error ?? 'failed', API_CODE.BAD_REQUEST));
    res.json(ok({ deleted: true }));
  });

  router.get('/coding/sessions/:id/diff', (req, res) => {
    if (!need(res)) return;
    if (badId(req.params.id)) return void res.status(HTTP_BAD_REQUEST).json(fail('invalid id', API_CODE.BAD_REQUEST));
    gateway!
      .diff(req.params.id)
      .then((diff) => {
        if (diff === undefined) return void res.status(HTTP_NOT_FOUND).json(fail('unknown coding session', API_CODE.NOT_FOUND));
        res.json(ok(diff));
      })
      .catch((error: unknown) => res.status(500).json(fail(String(error), API_CODE.INTERNAL)));
  });
}
