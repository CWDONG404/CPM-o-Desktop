/**
 * 子智能体 CLI 检测（能力页「子智能体」区块 / 就绪清单的数据源）：
 *
 * GET  /api/v1/agents → ApiResponse<{ profiles: AgentCliStatus[] }>
 *   每个档位：生效配置摘要（启用、实际模式、审批 / 提问透传能力、备选的原生适配模式）+ 本机检测（可执行文件、--version，带超时、
 *   缓存 60s）+ 走 ACP 适配器的 claude / codex 的适配器状态（是否已缓存、最近一次预热的进度 / 结果）。
 * POST /api/v1/agents/:name/warmup → ApiResponse<{ profile: AgentCliStatus }>
 *   开始预热该档位的钉版本适配器（下载进 npx 缓存 + 握手验证；进行中的不重复起），立即返回带 adapter.warmup 的状态，
 *   进度经 GET /agents 轮询。档位不存在 404；该档位不走适配器（非 ACP 的 claude / codex、其它 CLI）400。
 * GET  /api/v1/agent-runner/runs?profile=&taskId=&sessionId=&limit= → ApiResponse<AgentRunList>
 *   子智能体运行列表（只读）：排队中 / 运行中（跨会话、跨后台任务）+ 最近结束（limit 管条数，默认 10、上限 50；含旧版记录与
 *   上次意外中断的运行）。参数不合法 400。
 * GET  /api/v1/agent-runner/runs/by-task → ApiResponse<AgentRunCountsByTask>
 *   按所属任务聚合的运行计数 { counts: { [taskId]: { active, total, failed } } }（任务列表徽标「子智能体 n 在跑 / N」；一条 GROUP BY，
 *   不按任务 N+1）。
 * GET  /api/v1/agent-runner/runs/:id → ApiResponse<{ run: AgentRunDetail }>
 *   单次运行详情（进度时间线、待回答的问题 / 待批准的操作、结果正文、日志路径、session_id、谁停的）；没有这个 run_id 404。
 * POST /api/v1/agent-runner/runs/:id/cancel  body { reason?: string } → ApiResponse<AgentRunCancelResult>
 *   只停这一个子智能体（不连带停所属的后台任务；发起方记成「管理界面」）：排队中的出队、运行中的走取消链路并撤回挂起的提问卡 / 授权卡。
 *   没有这个 run_id 404；已经结束 / 在另一个 CPM-o Desktop 实例里跑 409（body 里 reason 说明是哪种）。
 * GET  /api/v1/agent-runner/local-processes?profile=&includeDisabled=&limit= → ApiResponse<LocalAgentScan>
 *   本机正在运行的 CLI 进程（不限本应用派出的：Claude 桌面应用 / 终端 / ChatGPT 应用里开的 Claude Code、Codex 等），
 *   数据来自进程表与各 CLI 的会话登记（只能看，不能从这里停）。缺省只扫启用的档位。参数不合法 400。
 * 运行生命周期（queued / started / progress / waiting / finished）另经管理 WS /ws 帧 agent_run.event 推送（index.ts）。
 * 启停 / 改档位仍走配置写接口（agent-runner.profiles 按名覆盖）。网关缺席（未经 core 启动）→ 503。
 */
import type { Router } from 'express';
import { API_CODE, fail, ok, type AgentRunListQuery, type AgentRunnerGateway, type LocalAgentScanOptions } from '@cpmo/protocol';
import { HTTP_CONFLICT, HTTP_SERVICE_UNAVAILABLE } from './constants';

const MSG_AGENTS_NOT_WIRED = 'agent-runner gateway not wired (start via core app)';
const MSG_UNKNOWN_PROFILE = 'unknown agent profile';
const MSG_NO_ADAPTER = 'this profile does not run through an ACP adapter (only claude / codex in acp mode need warm-up)';
const MSG_UNKNOWN_RUN = 'unknown agent run';
/** 界面发起的单独停止在运行记录里的发起方说明。 */
const CANCEL_BY_ADMIN = '管理界面';
/** 取消原因上限（与 cancel_agent 同口径）。 */
const CANCEL_REASON_MAX_CHARS = 300;
/** 查询参数里的 id / 档位名（与 run_id、档位名的形状同口径，防超长或控制字符）。 */
const QUERY_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** 列表查询参数 → AgentRunListQuery；不合法返回错误说明。 */
export function parseRunListQuery(query: Record<string, unknown>): { ok: true; value: AgentRunListQuery } | { ok: false; error: string } {
  const value: AgentRunListQuery = {};
  for (const key of ['profile', 'taskId', 'sessionId'] as const) {
    const raw = query[key];
    if (raw === undefined || raw === '') continue;
    if (typeof raw !== 'string' || !QUERY_TOKEN.test(raw)) return { ok: false, error: `invalid ${key}` };
    value[key] = raw;
  }
  const limit = query.limit;
  if (limit !== undefined && limit !== '') {
    const parsed = typeof limit === 'string' && /^\d{1,3}$/.test(limit) ? Number(limit) : NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) return { ok: false, error: 'limit must be an integer in 1..50' };
    value.limit = parsed;
  }
  return { ok: true, value };
}

export function registerAgentRoutes(router: Router, gateway?: AgentRunnerGateway): void {
  router.get('/agents', (_req, res) => {
    if (gateway === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_AGENTS_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    gateway
      .refresh()
      .then((profiles) => res.json(ok({ profiles })))
      .catch((error: unknown) => res.status(500).json(fail(String(error instanceof Error ? error.message : error), API_CODE.INTERNAL)));
  });

  router.get('/agent-runner/runs', (req, res) => {
    if (gateway?.listRuns === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_AGENTS_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    const query = parseRunListQuery(req.query as Record<string, unknown>);
    if (!query.ok) {
      res.status(400).json(fail(query.error, API_CODE.BAD_REQUEST));
      return;
    }
    try {
      res.json(ok(gateway.listRuns(query.value)));
    } catch (error) {
      res.status(500).json(fail(String(error instanceof Error ? error.message : error), API_CODE.INTERNAL));
    }
  });

  // 先于 /agent-runner/runs/:id 注册，免得 by-task 被当成 run id
  router.get('/agent-runner/runs/by-task', (_req, res) => {
    if (gateway?.countsByTask === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_AGENTS_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    try {
      res.json(ok(gateway.countsByTask()));
    } catch (error) {
      res.status(500).json(fail(String(error instanceof Error ? error.message : error), API_CODE.INTERNAL));
    }
  });

  router.get('/agent-runner/runs/:id', (req, res) => {
    if (gateway?.getRun === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_AGENTS_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    if (!QUERY_TOKEN.test(req.params.id)) {
      res.status(400).json(fail('invalid run id', API_CODE.BAD_REQUEST));
      return;
    }
    try {
      const run = gateway.getRun(req.params.id);
      if (run === undefined) {
        res.status(404).json(fail(MSG_UNKNOWN_RUN, API_CODE.NOT_FOUND));
        return;
      }
      res.json(ok({ run }));
    } catch (error) {
      res.status(500).json(fail(String(error instanceof Error ? error.message : error), API_CODE.INTERNAL));
    }
  });

  router.post('/agent-runner/runs/:id/cancel', (req, res) => {
    if (gateway?.cancelRun === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_AGENTS_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    if (!QUERY_TOKEN.test(req.params.id)) {
      res.status(400).json(fail('invalid run id', API_CODE.BAD_REQUEST));
      return;
    }
    const body = (req.body ?? {}) as { reason?: unknown };
    if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.length > CANCEL_REASON_MAX_CHARS)) {
      res.status(400).json(fail(`reason must be a string of at most ${CANCEL_REASON_MAX_CHARS} chars`, API_CODE.BAD_REQUEST));
      return;
    }
    try {
      const result = gateway.cancelRun(req.params.id, { by: CANCEL_BY_ADMIN, ...(typeof body.reason === 'string' && body.reason.trim() !== '' ? { reason: body.reason.trim() } : {}) });
      if (result.ok) {
        res.json(ok(result));
        return;
      }
      if (result.reason === 'not-found') {
        res.status(404).json(fail(result.message, API_CODE.NOT_FOUND));
        return;
      }
      // 已结束 / 另一实例：请求合法但当前状态下停不了（界面据此刷新该行并说明）
      res.status(HTTP_CONFLICT).json(fail(result.message, API_CODE.BAD_REQUEST));
    } catch (error) {
      res.status(500).json(fail(String(error instanceof Error ? error.message : error), API_CODE.INTERNAL));
    }
  });

  router.get('/agent-runner/local-processes', (req, res) => {
    if (gateway?.scanLocal === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_AGENTS_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    const query = req.query as Record<string, unknown>;
    const options: LocalAgentScanOptions = {};
    if (query.profile !== undefined && query.profile !== '') {
      if (typeof query.profile !== 'string' || !QUERY_TOKEN.test(query.profile)) {
        res.status(400).json(fail('invalid profile', API_CODE.BAD_REQUEST));
        return;
      }
      options.profile = query.profile;
    }
    if (query.includeDisabled !== undefined && query.includeDisabled !== '') {
      if (query.includeDisabled !== 'true' && query.includeDisabled !== 'false') {
        res.status(400).json(fail('includeDisabled must be true or false', API_CODE.BAD_REQUEST));
        return;
      }
      options.includeDisabled = query.includeDisabled === 'true';
    }
    if (query.limit !== undefined && query.limit !== '') {
      const parsed = typeof query.limit === 'string' && /^\d{1,3}$/.test(query.limit) ? Number(query.limit) : NaN;
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
        res.status(400).json(fail('limit must be an integer in 1..50', API_CODE.BAD_REQUEST));
        return;
      }
      options.limit = parsed;
    }
    gateway
      .scanLocal(options)
      .then((scan) => res.json(ok(scan)))
      .catch((error: unknown) => res.status(500).json(fail(String(error instanceof Error ? error.message : error), API_CODE.INTERNAL)));
  });

  router.post('/agents/:name/warmup', (req, res) => {
    if (gateway?.warmup === undefined) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_AGENTS_NOT_WIRED, API_CODE.INTERNAL));
      return;
    }
    try {
      const profile = gateway.warmup(req.params.name);
      if (profile === undefined) {
        res.status(404).json(fail(MSG_UNKNOWN_PROFILE, API_CODE.NOT_FOUND));
        return;
      }
      if (profile.adapter === undefined) {
        res.status(400).json(fail(MSG_NO_ADAPTER, API_CODE.BAD_REQUEST));
        return;
      }
      res.json(ok({ profile }));
    } catch (error) {
      res.status(500).json(fail(String(error instanceof Error ? error.message : error), API_CODE.INTERNAL));
    }
  });
}
