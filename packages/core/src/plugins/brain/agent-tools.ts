/**
 * 子智能体的查询与管理工具（大脑 ReAct 工具面，与 run_agent 共用 brain-tools.runAgentEnabled 开关）：
 * - agent_status（只读）：各档位可用性 / 版本 / 适配器 + 排队中、运行中（跨会话、跨后台任务）+ 最近结束；
 * - agent_run_detail（只读）：单次运行的进度时间线、在等用户什么、结果正文、日志路径、session_id；
 * - cancel_agent：只停这一个子智能体（不连带所属后台任务），记录发起方与原因；
 * - scan_local_agents（只读）：扫本机正在运行的 CLI 进程（不限 CPM-o Desktop 派出的：Claude 桌面应用 / 终端 / ChatGPT 应用里开的
 *   Claude Code、Codex 等），数据来自进程表与各 CLI 的会话登记——agent_status 的「运行中」只数 CPM-o Desktop 自己派出的，用户问
 *   「我的 Claude Code 现在有几个任务在跑」要靠它；agent_status 也会把它的摘要带上一句。
 * 授权门按现有口径：三个都不在 permission.riskyToolPrefixes 的默认清单里（与 todo / cron 等 CPM-o Desktop 内部控制类工具同档），
 * 谨慎档照样每次都问；要让标准档也问 cancel_agent，把它加进高风险前缀清单即可。
 */
import type { Context } from 'cordis';
import { z } from 'zod';
import { agentAliasDescription, resolveAgentProfileAlias, type AgentCliStatus, type AgentRunList } from '@cpmo/protocol';
import { probeAgentBinary, type AgentBinaryProbe } from '../agent-runner/binaries';
import { AGENT_DRIVERS } from '../agent-runner/drivers';
import { createAgentRunnerGateway } from '../agent-runner/gateway';
import { formatLocalAgentScan, LOCAL_SCAN_MAX_BYTES, localScanHeadline, localScanSectionLines } from '../agent-runner/local-scan-report';
import {
  AGENT_DETAIL_MAX_BYTES,
  AGENT_STATUS_MAX_BYTES,
  formatAgentStatus,
  formatCancelResult,
  formatRunDetail,
  type ProfileStatusInput,
} from '../agent-runner/status-report';
import type { BrainTool, BrainToolContext } from './tools';

export const AGENT_STATUS_TOOL_NAME = 'agent_status';
export const AGENT_RUN_DETAIL_TOOL_NAME = 'agent_run_detail';
export const CANCEL_AGENT_TOOL_NAME = 'cancel_agent';
export const SCAN_LOCAL_AGENTS_TOOL_NAME = 'scan_local_agents';

/** run_id：新运行 ar_xxxxxxxx；升级前的旧记录沿用执行器 id run_xxxxxxxx。 */
export const AGENT_RUN_ID_PATTERN = /^(?:ar|run)_[A-Za-z0-9]{4,32}$/;
/** 档位 / 版本探测的总等待上限（探测本身各带 5s 超时、结果缓存 60s）。 */
const PROBE_WAIT_MS = 6_000;
/** 本机进程扫描的等待上限（ps + lsof 各自带超时；结果 5s 内复用）。 */
const LOCAL_SCAN_WAIT_MS = 6_000;

const statusArgsSchema = z.object({
  profile: z.string().trim().min(1).max(64).optional(),
  scope: z.enum(['all', 'task']).default('all'),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});
const detailArgsSchema = z.object({ run_id: z.string().trim().regex(AGENT_RUN_ID_PATTERN, 'run_id 形如 ar_xxxxxxxx（从 agent_status 或 run_agent 结果里拿）') });
const cancelArgsSchema = z.object({
  run_id: z.string().trim().regex(AGENT_RUN_ID_PATTERN, 'run_id 形如 ar_xxxxxxxx（从 agent_status 或 run_agent 结果里拿）'),
  reason: z.string().trim().max(300).optional(),
});
const scanArgsSchema = z.object({
  profile: z.string().trim().min(1).max(64).optional(),
  include_disabled: z.coerce.boolean().optional(),
  include_idle: z.coerce.boolean().optional(),
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

function unavailable(ctx: Context): string | undefined {
  if (ctx.agentRunner === undefined) return '[agent-runner 缺席] 子智能体插件未装配，没有可查的子智能体。';
  return undefined;
}

/** 调用方（记进「谁停的」）。 */
function callerOf(context: BrainToolContext): string {
  return `后台任务 ${context.taskId}${context.sessionId !== undefined ? `（会话 ${context.sessionId}）` : ''}`;
}

function invalid(name: string, error: z.ZodError): { spoken: string } {
  return { spoken: `[参数错误] ${name}：${error.issues[0]?.message ?? '参数不合法'}` };
}

/** 各档位：网关检测（可执行文件 / 适配器缓存 / 预热）+ 本机 CLI 版本（binPath --version，缓存 60s）+ 运行计数（全局）。 */
async function profileStatuses(ctx: Context, active: AgentRunList['active']): Promise<ProfileStatusInput[]> {
  const runner = ctx.agentRunner!;
  const gateway = createAgentRunnerGateway(runner);
  const statuses: AgentCliStatus[] = (await withTimeout(gateway.refresh(), PROBE_WAIT_MS)) ?? gateway.list();
  const views = runner.profiles();
  const probes = await Promise.all(
    views.map((view) => withTimeout<AgentBinaryProbe>(probeAgentBinary(view.binPath, AGENT_DRIVERS[view.driver].versionArgs), PROBE_WAIT_MS)),
  );
  return statuses.map((status) => {
    const index = views.findIndex((view) => view.name === status.name);
    const probe = index >= 0 ? probes[index] : undefined;
    const mine = active.filter((run) => run.profile === status.name);
    return {
      status,
      ...(probe !== undefined ? { cliFound: probe.found } : {}),
      ...(probe?.version !== undefined ? { cliVersion: probe.version } : {}),
      running: mine.filter((run) => run.status === 'running').length,
      queued: mine.filter((run) => run.status === 'queued').length,
    };
  });
}

export function createAgentStatusTool(ctx: Context): BrainTool {
  return {
    get definition() {
      const runner = ctx.agentRunner;
      const names = runner?.profiles().map((profile) => profile.name) ?? [];
      return {
        type: 'function' as const,
        function: {
          name: AGENT_STATUS_TOOL_NAME,
          description:
            '查子智能体（三方 CLI：Claude Code / Codex / Grok / OpenCode / OpenHands / DeepSeek Harness / 自定义档位）的现状：' +
            '各档位是否启用、可不可用（找不找得到、版本、ACP 适配器有没有缓存）、正在跑 / 排队的子任务（跨会话、跨后台任务：run_id、任务摘要、' +
            '所属任务与会话、已运行多久、是否在等用户回答或批准、最新进展），以及最近结束的子任务（结果摘要、可续接的 session_id）。' +
            '口径：「运行中」只数 CPM-o Desktop 自己经 run_agent 派出的；用户自己在 Claude 桌面应用 / 终端 / ChatGPT 应用里开的 Claude Code、Codex 会话' +
            '不经 CPM-o Desktop，本工具结尾的「本机其它进程」一节给它们的数量与忙闲摘要，逐个看用 scan_local_agents。' +
            '数据来自 CPM-o Desktop 自己的登记与本机进程扫描，不是 ACP 查询（ACP 没有列会话的能力）——转述时别说「通过 ACP 查了」。' +
            '用户问「后台 / 子智能体 / Claude Code / Codex 现在有几个任务、在跑什么、跑完没有、能不能用」时调本工具，' +
            '不要说查不到，也不要派新的子智能体去查。第一行是可直接转述的一句话。' +
            `口语与语音转写里的说法对照（都指子智能体档位）：${agentAliasDescription()}。` +
            '看某次的进度与结果用 agent_run_detail，停掉某一个用 cancel_agent。',
          parameters: {
            type: 'object',
            properties: {
              profile: {
                type: 'string',
                description: `只看这个档位（档位名，或上面的口语说法；缺省看全部）${names.length > 0 ? `。现有档位：${names.join('、')}` : ''}`,
              },
              scope: { type: 'string', enum: ['all', 'task'], description: 'all（缺省）= 所有会话与后台任务；task = 只看当前这个后台任务（含它的子任务）派的' },
              limit: { type: 'integer', minimum: 1, maximum: 50, description: '最近结束的列几条（缺省 10）' },
            },
          },
        },
      };
    },
    maxResultBytes: AGENT_STATUS_MAX_BYTES,
    availability() {
      return ctx.agentRunner !== undefined ? { status: 'ok', detail: '子智能体状态（只读）' } : { status: 'unavailable', detail: 'agent-runner 插件未装配' };
    },
    async execute(rawArgs, context) {
      const missing = unavailable(ctx);
      if (missing !== undefined) return { spoken: missing };
      const runner = ctx.agentRunner!;
      const parsed = statusArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return invalid(AGENT_STATUS_TOOL_NAME, parsed.error);
      const known = runner.profiles().map((profile) => ({ name: profile.name, label: profile.label }));
      let profile: string | undefined;
      if (parsed.data.profile !== undefined) {
        profile = resolveAgentProfileAlias(parsed.data.profile, known);
        if (profile === undefined) {
          return { spoken: `[参数错误] agent_status：不认识的档位「${parsed.data.profile}」（现有：${known.map((item) => `${item.name}=${item.label}`).join('、')}）。` };
        }
      }
      const global = runner.listRuns({ limit: 1 });
      const list = runner.listRuns({
        ...(profile !== undefined ? { profile } : {}),
        ...(parsed.data.scope === 'task' ? { taskId: context.taskId } : {}),
        ...(parsed.data.limit !== undefined ? { limit: parsed.data.limit } : {}),
      });
      const [statuses, scan] = await Promise.all([
        profileStatuses(ctx, global.active).then((items) => items.filter((item) => profile === undefined || item.status.name === profile)),
        withTimeout(runner.scanLocal(profile !== undefined ? { profile } : {}), LOCAL_SCAN_WAIT_MS),
      ]);
      const local =
        scan !== undefined
          ? { headline: localScanHeadline(scan), lines: localScanSectionLines(scan) }
          : { headline: '', lines: ['本机其它进程（非 CPM-o Desktop 派出）：这次扫描没在限时内完成，稍后用 scan_local_agents 再看。'] };
      return {
        spoken: formatAgentStatus(statuses, list, {
          scope: parsed.data.scope,
          currentTaskId: context.taskId,
          local,
          ...(profile !== undefined ? { profileFilter: profile } : {}),
          ...(!runner.enabled ? { disabledNotice: '「能力」页 › 子智能体 › 设置 里的启用开关（agent-runner.enabled）关着，run_agent 不会起任何子智能体。' } : {}),
          ...(context.runtime?.timezone !== undefined ? { timeZone: context.runtime.timezone } : {}),
        }),
      };
    },
  };
}

export function createAgentRunDetailTool(ctx: Context): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: AGENT_RUN_DETAIL_TOOL_NAME,
        description:
          '看一次子智能体运行的详情：状态、进度时间线（最近 20 条）、正在等用户回答的问题或待批准的操作、结果正文（截到上限）、' +
          '完整日志路径、可续接的 session_id 与 workdir、被谁停的。run_id 从 agent_status 或 run_agent 的结果里拿。',
        parameters: {
          type: 'object',
          properties: { run_id: { type: 'string', description: '运行 id（ar_xxxxxxxx；旧记录是 run_xxxxxxxx）' } },
          required: ['run_id'],
        },
      },
    },
    maxResultBytes: AGENT_DETAIL_MAX_BYTES,
    availability() {
      return ctx.agentRunner !== undefined ? { status: 'ok', detail: '子智能体运行详情（只读）' } : { status: 'unavailable', detail: 'agent-runner 插件未装配' };
    },
    async execute(rawArgs, context) {
      const missing = unavailable(ctx);
      if (missing !== undefined) return { spoken: missing };
      const parsed = detailArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return invalid(AGENT_RUN_DETAIL_TOOL_NAME, parsed.error);
      const detail = ctx.agentRunner!.getRun(parsed.data.run_id);
      if (detail === undefined) return { spoken: `[未找到] 没有子智能体运行 ${parsed.data.run_id}（agent_status 可以列出现有的 run_id）。` };
      return {
        spoken: formatRunDetail(detail, { currentTaskId: context.taskId, ...(context.runtime?.timezone !== undefined ? { timeZone: context.runtime.timezone } : {}) }),
      };
    },
  };
}

export function createCancelAgentTool(ctx: Context): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: CANCEL_AGENT_TOOL_NAME,
        description:
          '只停一个子智能体运行（可以是别的会话 / 别的后台任务派的）：排队中的直接出队，运行中的发停止（ACP 先 session/cancel，再按进程组收掉），' +
          '它挂起的提问卡 / 授权卡一并撤回。不会停掉它所属的后台任务——那边的 run_agent 会拿到「被单独停止」接着处理。' +
          '谁停的、为什么停记进运行记录：请写 reason（如「用户说不用做了」）。只在用户要求停、或确认它跑偏 / 卡死时用；run_id 从 agent_status 拿。',
        parameters: {
          type: 'object',
          properties: {
            run_id: { type: 'string', description: '要停的运行 id（ar_xxxxxxxx）' },
            reason: { type: 'string', description: '为什么停（≤300 字，记进运行记录，所属任务也会看到）' },
          },
          required: ['run_id'],
        },
      },
    },
    availability() {
      return ctx.agentRunner !== undefined ? { status: 'ok', detail: '单独停止一个子智能体' } : { status: 'unavailable', detail: 'agent-runner 插件未装配' };
    },
    async execute(rawArgs, context) {
      const missing = unavailable(ctx);
      if (missing !== undefined) return { spoken: missing };
      const parsed = cancelArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return invalid(CANCEL_AGENT_TOOL_NAME, parsed.error);
      const reason = parsed.data.reason !== undefined && parsed.data.reason !== '' ? parsed.data.reason : undefined;
      const result = ctx.agentRunner!.cancelRun(parsed.data.run_id, { by: callerOf(context), ...(reason !== undefined ? { reason } : {}) });
      return { spoken: formatCancelResult(result) };
    },
  };
}

export function createScanLocalAgentsTool(ctx: Context): BrainTool {
  return {
    get definition() {
      const runner = ctx.agentRunner;
      const names = runner?.profiles().map((profile) => profile.name) ?? [];
      return {
        type: 'function' as const,
        function: {
          name: SCAN_LOCAL_AGENTS_TOOL_NAME,
          description:
            '扫本机正在运行的 CLI 子智能体进程——不限 CPM-o Desktop 派出的：用户自己在 Claude 桌面应用 / 终端 / ChatGPT 应用里开的 Claude Code、Codex 等会话。' +
            '逐个给出 pid、会话标题（Claude Code 有）、忙碌还是空闲、所在应用、已运行多久、工作目录；Codex 桌面应用的服务进程给按会话记录推断的线程数。' +
            '数据来自本机进程表（ps）与各 CLI 自己落盘的会话登记（Claude Code ~/.claude/sessions、Codex ~/.codex/sessions），' +
            '不是 ACP 查询（ACP 没有列会话的能力）——转述时如实说「扫了本机进程」。这些进程不归 CPM-o Desktop 管：只能看，cancel_agent 停不了。' +
            '用户问「我的 Claude Code / Codex 现在有几个任务在跑、哪些在忙、在做什么」时调本工具；问 CPM-o Desktop 自己派出的子智能体用 agent_status。' +
            '缺省只扫启用的档位（「能力」页 › 子智能体 里开了开关的）。第一行是可直接转述的一句话。' +
            `口语与语音转写里的说法对照（都指档位）：${agentAliasDescription()}。`,
          parameters: {
            type: 'object',
            properties: {
              profile: {
                type: 'string',
                description: `只扫这个档位（档位名，或上面的口语说法；缺省扫全部启用的档位；指名时未启用也扫）${names.length > 0 ? `。现有档位：${names.join('、')}` : ''}`,
              },
              include_disabled: { type: 'boolean', description: '连未启用的档位一起扫（缺省 false）' },
              include_idle: { type: 'boolean', description: '把空闲的进程也逐个列出（缺省 true；只想看忙碌的传 false）' },
              limit: { type: 'integer', minimum: 1, maximum: 50, description: '每个档位最多列几个进程（缺省 20，忙碌的排前面）' },
            },
          },
        },
      };
    },
    maxResultBytes: LOCAL_SCAN_MAX_BYTES,
    availability() {
      return ctx.agentRunner !== undefined ? { status: 'ok', detail: '本机 CLI 进程扫描（只读）' } : { status: 'unavailable', detail: 'agent-runner 插件未装配' };
    },
    async execute(rawArgs, context) {
      const missing = unavailable(ctx);
      if (missing !== undefined) return { spoken: missing };
      const runner = ctx.agentRunner!;
      const parsed = scanArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return invalid(SCAN_LOCAL_AGENTS_TOOL_NAME, parsed.error);
      const known = runner.profiles().map((profile) => ({ name: profile.name, label: profile.label }));
      let profile: string | undefined;
      if (parsed.data.profile !== undefined) {
        profile = resolveAgentProfileAlias(parsed.data.profile, known);
        if (profile === undefined) {
          return { spoken: `[参数错误] scan_local_agents：不认识的档位「${parsed.data.profile}」（现有：${known.map((item) => `${item.name}=${item.label}`).join('、')}）。` };
        }
      }
      const scan = await withTimeout(
        runner.scanLocal({
          ...(profile !== undefined ? { profile } : {}),
          ...(parsed.data.include_disabled !== undefined ? { includeDisabled: parsed.data.include_disabled } : {}),
          ...(parsed.data.limit !== undefined ? { limit: parsed.data.limit } : {}),
        }),
        LOCAL_SCAN_WAIT_MS,
      );
      if (scan === undefined) return { spoken: '[扫描超时] 本机进程表这次没在限时内读完（ps / lsof 卡住），稍后再试。' };
      return {
        spoken: formatLocalAgentScan(scan, {
          ...(parsed.data.include_idle !== undefined ? { includeIdle: parsed.data.include_idle } : {}),
          ...(context.runtime?.timezone !== undefined ? { timeZone: context.runtime.timezone } : {}),
        }),
      };
    },
  };
}

export function createAgentManagementTools(ctx: Context): BrainTool[] {
  return [createAgentStatusTool(ctx), createAgentRunDetailTool(ctx), createCancelAgentTool(ctx), createScanLocalAgentsTool(ctx)];
}
