/**
 * 八中心工具面 —— 大脑 ReAct 对内部八中心的读写接口（architecture.md §3/§6）
 * + 一等联网搜索工具 web_search（多服务商自动降级链 Tavily→Serper→Brave→免 key AnySearch）。
 *
 * 每个工具：zod 参数 schema 校验 + 折叠式错误回填（不打断 ReAct 循环）；
 * 口播截断红线（≤2048B truncateUtf8）由 BrainToolExecutor.execute 统一施加。
 * 各工具只调各插件现有 service API，不重写业务逻辑；服务缺席时返回"缺席"说明。
 */
import type { Context } from 'cordis';
import { z } from 'zod';
import type { BrainToolAvailability, ToolDefinition } from '@cpmo/protocol';
import {
  BRAIN_SEARCH_DEFAULT_TOP_K,
  WEB_SEARCH_DEFAULT_MAX_RESULTS,
  WEB_SEARCH_MAX_RESULTS_CAP,
} from '../../constants';
import { isDisabledResult } from '../../services/configurable';
import type { BrainTool, BrainToolResult } from './tools';
import type { DelegateTask } from './index';
import {
  BRAIN_TOOLS_NAMESPACE,
  resolveBraveApiKey,
  resolveSearchCardEnabled,
  resolveSerperApiKey,
  resolveTavilyApiKey,
  resolveTavilyEndpoint,
  resolveWebSearchProvider,
} from './tool-config';
import { WebSearchChain, type WebSearchResult } from './web-search';
// 类型侧引入以激活 Context 模块增强（ctx.search / ctx.todo / ctx.cron / ctx.notes）
import type {} from '../search';
import type {} from '../todo';
import type {} from '../cron';
import type {} from '../notes';

/**
 * 「值得展示」下限：少于这么多行的列表不产卡——一两条结果口播就说清了，
 * 弹张卡反而抢注意力（用户口径：只有需要卡片展示的时候才展示，不是每次搜索都要）。
 */
const CARD_MIN_LIST_ROWS = 3;

/** 「结构化、值得展示」才产卡（web_search：结果列表本身就是结构化条目——给列表卡）。 */
function webSearchCard(query: string, results: WebSearchResult[]): BrainToolResult['card'] {
  if (results.length < CARD_MIN_LIST_ROWS) return undefined;
  return {
    type: 'list',
    title: `「${query}」搜索结果`,
    rows: results.slice(0, 5).map((item) => ({
      title: item.title,
      subtitle: item.content.slice(0, 90),
      trailing: item.url,
    })),
  } as BrainToolResult['card'];
}

function pluginAvailability(present: boolean, okDetail: string, absentDetail: string): BrainToolAvailability {
  return present ? { status: 'ok', detail: okDetail } : { status: 'unavailable', detail: absentDetail };
}

// ─── search_memory（search 插件 searchMemory：FTS5+vec+RRF） ───

const searchMemoryArgsSchema = z.object({
  query: z.string().min(1),
  top_k: z.number().int().positive().default(BRAIN_SEARCH_DEFAULT_TOP_K),
  kind: z.string().optional(),
});

export function createSearchMemoryTool(ctx: Context): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'search_memory',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索词' },
            top_k: { type: 'number', description: `返回条数（默认 ${BRAIN_SEARCH_DEFAULT_TOP_K}）` },
            kind: { type: 'string', description: "限定条目类型（如 'note'、'distilled'；缺省不限）" },
          },
          required: ['query'],
        },
      },
    },
    availability() {
      return pluginAvailability(ctx.search !== undefined, '搜索中心（FTS5+向量 RRF）', 'search 插件未装配');
    },
    async execute(rawArgs, context) {
      if (!ctx.search) return { spoken: '[搜索中心缺席] search 插件未装配。' };
      const parsed = searchMemoryArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { spoken: `[参数错误] search_memory：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }
      const { query, top_k, kind } = parsed.data;
      // 任务级记忆域（对外 API memoryNamespace）：检索限定在任务自己的域；缺省走配置域
      const hits = await ctx.search.searchMemory(query, top_k, {
        ...(kind !== undefined ? { kind } : {}),
        ...(context.memoryNamespace !== undefined ? { namespace: context.memoryNamespace } : {}),
      });
      const lines = hits.map((hit, i) => `${i + 1}. [${hit.id}] ${hit.title}：${hit.body.slice(0, 120)}`);
    },
  };
}

// ─── todo_upsert / todo_list（todo 插件） ───────────────────

const todoUpsertArgsSchema = z
  .object({
    id: z.string().optional(),
    title: z.string().optional(),
    detail: z.string().default(''),
    status: z.enum(['open', 'doing', 'done', 'cancelled']).optional(),
  })
  .refine((v) => v.id !== undefined || v.title !== undefined, { message: '新建需 title，更新需 id' });

export function createTodoUpsertTool(ctx: Context): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'todo_upsert',
        description: '新建或更新待办：无 id 时按 title 新建；有 id 且给 status 时更新状态。',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: '待办 ID（更新时必填）' },
            title: { type: 'string', description: '标题（新建时必填）' },
            detail: { type: 'string', description: '详情（新建时可选）' },
            status: { type: 'string', enum: ['open', 'doing', 'done', 'cancelled'], description: '目标状态（更新时必填）' },
          },
        },
      },
    },
    availability() {
      return pluginAvailability(ctx.todo !== undefined, 'Todo 中心', 'todo 插件未装配');
    },
    async execute(rawArgs) {
      if (!ctx.todo) return { spoken: '[Todo 中心缺席] todo 插件未装配。' };
      const parsed = todoUpsertArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { spoken: `[参数错误] todo_upsert：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }
      const { id, title, detail, status } = parsed.data;
      if (id !== undefined) {
        if (status === undefined) return { spoken: '[参数错误] todo_upsert：更新时需给 status。' };
        const ok = ctx.todo.setStatus(id, status);
        return { spoken: ok ? `待办 ${id} 已更新为 ${status}。` : `待办 ${id} 不存在。` };
      }
      const item = ctx.todo.create(title!, detail);
      return { spoken: `已创建待办 ${item.id}：${item.title}` };
    },
  };
}

const todoListArgsSchema = z.object({
  status: z.enum(['open', 'doing', 'done', 'cancelled']).optional(),
});

export function createTodoListTool(ctx: Context): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'todo_list',
        description: '列出待办（可按状态过滤）。',
        parameters: {
          type: 'object',
          properties: {
            status: { type: 'string', enum: ['open', 'doing', 'done', 'cancelled'], description: '状态过滤（缺省全部）' },
          },
        },
      },
    },
    availability() {
      return pluginAvailability(ctx.todo !== undefined, 'Todo 中心', 'todo 插件未装配');
    },
    async execute(rawArgs) {
      if (!ctx.todo) return { spoken: '[Todo 中心缺席] todo 插件未装配。' };
      const parsed = todoListArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { spoken: `[参数错误] todo_list：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }
      const items = ctx.todo.list(parsed.data.status);
      if (items.length === 0) return { spoken: '当前没有待办。' };
      const lines = items.map((item) => `- [${item.status}] ${item.id} ${item.title}`);
      return { spoken: `共 ${items.length} 条：\n${lines.join('\n')}` };
    },
  };
}

// ─── cron_schedule（cron 插件） ─────────────────────────────

const cronScheduleArgsSchema = z
  .object({
    expr: z.string().min(1).optional(),
    once_at: z.number().int().positive().optional(),
    prompt: z.string().min(1),
  })
  .refine((v) => (v.expr !== undefined) !== (v.once_at !== undefined), {
    message: 'expr 与 once_at 二选一',
  });

/** 任务台账查询（brain 装配时传 BrainCenter.observe）。 */
export type ObserveTask = (taskId: string) => DelegateTask | undefined;

/**
 * 防失控判定：本次调用所在的顶层任务若是「周期定时任务到点发起的」，就不许再建周期定时任务——
 * 否则每触发一次就多出一个定时任务（指数增长）。一次性后续提醒（once_at）照常允许；触发它的定时任务
 * 本身是仍存在的一次性任务时也不拦（一次性任务到点后安排周期任务是正常诉求，不会自我繁殖）。
 * 返回拒绝说明；不拦时回 undefined。
 */
function selfReplicatingCronRefusal(ctx: Context, observeTask: ObserveTask, taskId: string): string | undefined {
  const own = observeTask(taskId);
  const top = own?.parentTaskId !== undefined ? (observeTask(own.parentTaskId) ?? own) : own;
  if (top?.origin?.kind !== 'cron') return undefined;
  const jobId = top.origin.jobId;
  const trigger = ctx.cron?.get(jobId);
  if (trigger !== undefined && trigger.onceAt !== null) return undefined;
  return (
    `[已拒绝] 这次执行本身就是周期定时任务 ${jobId} 到点发起的：不要再建周期定时任务（每触发一次就会多出一个）。` +
    '把本次要做的事做完即可；需要一次性的后续提醒可以用 once_at。'
  );
}

/**
 * cron_schedule：建定时任务（到点由任务模型以 prompt 发起后台任务，见 cron 插件）。
 * observeTask：查本次调用所在任务（防失控判定用）；缺省经 ctx.get('brain') 现取——brain 自己的上下文没把 brain
 * 声明成依赖，直接读 ctx.brain 会触发 Cordis「property brain is not registered」告警，所以不走属性访问。
 */
export function createCronScheduleTool(
  ctx: Context,
  observeTask: ObserveTask = (taskId) => ctx.get('brain')?.observe(taskId),
): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'cron_schedule',
        description:
          '创建定时任务：到点由任务模型在后台把 prompt 当作一个新任务执行一次（用户不必在场；结果进任务列表）。cron 表达式（expr）与一次性时刻（once_at，epoch ms）二选一。',
        parameters: {
          type: 'object',
          properties: {
            expr: { type: 'string', description: 'cron 表达式（与 once_at 二选一）' },
            once_at: { type: 'number', description: '一次性触发时刻 epoch ms（与 expr 二选一）' },
            prompt: { type: 'string', description: '到点要做的事（写清每次要做什么、结果给谁看；不要把时间安排写进来）' },
          },
          required: ['prompt'],
        },
      },
    },
    availability() {
      return pluginAvailability(ctx.cron !== undefined, '定时中心', 'cron 插件未装配');
    },
    async execute(rawArgs, context) {
      if (!ctx.cron) return { spoken: '[定时中心缺席] cron 插件未装配。' };
      const parsed = cronScheduleArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { spoken: `[参数错误] cron_schedule：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }
      const { expr, once_at, prompt } = parsed.data;
      if (expr !== undefined) {
        const refusal = selfReplicatingCronRefusal(ctx, observeTask, context.taskId);
        if (refusal !== undefined) return { spoken: refusal };
      }
      const job = ctx.cron.create({
        ...(expr !== undefined ? { expr } : {}),
        ...(once_at !== undefined ? { onceAt: once_at } : {}),
        prompt,
      });
      return { spoken: `已创建定时任务 ${job.id}（${expr ?? `一次性 @${once_at}`}）。` };
    },
  };
}

// ─── note_save（notes 插件） ────────────────────────────────

const noteSaveArgsSchema = z.object({
  title: z.string().min(1),
  body: z.string().min(1),
});

export function createNoteSaveTool(ctx: Context): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'note_save',
        description: '存档一篇笔记/知识沉淀（自动进搜索索引，后续可用 search_memory 检索）。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: '标题' },
            body: { type: 'string', description: '正文' },
          },
          required: ['title', 'body'],
        },
      },
    },
    availability() {
      return pluginAvailability(ctx.notes !== undefined, '笔记中心（自动进搜索索引）', 'notes 插件未装配');
    },
    async execute(rawArgs, context) {
      if (!ctx.notes) return { spoken: '[笔记中心缺席] notes 插件未装配。' };
      const parsed = noteSaveArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { spoken: `[参数错误] note_save：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }
      const item = ctx.notes.archive(parsed.data.title, parsed.data.body, context.taskId, context.memoryNamespace);
      return { spoken: `笔记已存档：${item.id}（${item.title}）`, artifactRef: item.id };
    },
  };
}



export function createMemoryL1UpdateTool(ctx: Context): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'memory_l1_update',
        description:
        parameters: {
          type: 'object',
          properties: {
          },
        },
      },
    },
    availability() {
    },
    async execute(rawArgs, context) {
      if (!ctx.memory) return { spoken: '[记忆中心缺席] memory 插件未装配。' };
      if (!parsed.success) {
        return { spoken: `[参数错误] memory_l1_update：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }
    },
  };
}

// ─── web_search（多服务商自动降级链） ────────────────────────

const webSearchArgsSchema = z.object({
  /** trim 后非空、≤500 字（KUI 分析文档建议：执行器同步收紧，不只发给模型）。 */
  query: z.string().trim().min(1).max(500),
  maxResults: z.number().int().min(1).max(WEB_SEARCH_MAX_RESULTS_CAP).default(WEB_SEARCH_DEFAULT_MAX_RESULTS),
}).strict();

    // 这份是**前台**（interaction-bridge 的 DEFAULT_FOREGROUND_TOOLS）也在用的定义，
    // 发给 O5 的 system.tools 必须与训练侧 tool_description 逐字节一致，strict 不能去掉
    // （foreground-prompt-training-doc / foreground-prompt-locales 两组测试钉着）。
    // 后台 Brain 要的放宽版见下方 WEB_SEARCH_TOOL_DEFINITION_RELAXED。
    strict: true,
        maxResults: {
          maximum: WEB_SEARCH_MAX_RESULTS_CAP,
          default: WEB_SEARCH_DEFAULT_MAX_RESULTS,
      required: ['query', 'maxResults'],
/**
 * 后台 Brain 专用：同一份 web_search 定义去掉 strict 声明。
 *
 * strict 会被部分 OpenAI 兼容网关整条请求拒掉（实测某网关的一个后台模型回
 * 400 upstream_rejected，带上它的那一次请求全废，等于 Brain 不可用）。参数本来就由
 * webSearchArgsSchema 的 .strict() 同步校验，这里不声明只是少一层模型侧约束，不放松执行侧。
 *
 * 为什么不直接改 WEB_SEARCH_TOOL_DEFINITION：那一份前台 O5 也在用（interaction-bridge
 * 的 DEFAULT_FOREGROUND_TOOLS），而 O5 是按带 strict 的训练侧定义训的，改了会让
 * session.init 的 system.tools 与 tool_description 对不上。放宽只对后台链路生效。
 * 除 strict 外两份共用同一个 description / parameters，不会各自漂移。
 */
export const WEB_SEARCH_TOOL_DEFINITION_RELAXED = {
  type: 'function',
  function: {
    name: WEB_SEARCH_TOOL_DEFINITION.function.name,
    description: WEB_SEARCH_TOOL_DEFINITION.function.description,
    parameters: WEB_SEARCH_TOOL_DEFINITION.function.parameters,
  },
} as const satisfies ToolDefinition;

/** 尝试台账 → 无结果时的一句话说明（诊断细节留给台账，不整段喂模型）。 */
function describeAttempts(attempts: { provider: string; status: string; error?: string }[]): string {
  if (attempts.length === 0) return '无可用服务商';
  return attempts
    .map((a) => (a.status === 'error' ? `${a.provider} 出错（${(a.error ?? '').slice(0, 40)}）` : a.status === 'empty' ? `${a.provider} 无结果` : `${a.provider} ${a.status}`))
    .join('；');
}

/**
 * web_search 一等工具：多服务商自动降级链（WebSearchChain：Tavily→Serper→Brave→
 * 免 key AnySearch 兜底），KUI v0.2.1 搜索模块口径。免 key 兜底在，工具**始终可用**——
 * 不再有"未配置"折叠；key/模式全走配置中心 resolver 按次现取（热生效），模型不接触密钥。
 * chain 可注入（测试）；cardEnabled 缺省恒开（createCenterTools 系到配置中心）。
 */
export function createWebSearchTool(
  chain: WebSearchChain,
  cardEnabled: () => boolean = () => true,
): BrainTool {
  return {
    // 后台走放宽版（不带 strict）；前台那份在 interaction-bridge 里原样使用
    definition: WEB_SEARCH_TOOL_DEFINITION_RELAXED,
    availability() {
      // 免 key 兜底（AnySearch）恒在 → 恒可用；detail 报降级链装配情况，零 key 时给配置直达
      const configured = chain.configuredProviders();
      return {
        status: 'ok',
        detail: chain.describe(),
        ...(configured.length === 0 ? { config: { namespace: BRAIN_TOOLS_NAMESPACE, key: 'tavilyApiKey' } } : {}),
      };
    },
    async execute(rawArgs, context) {
      let normalized: unknown = rawArgs;
      if (typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)) {
        const record = rawArgs as Record<string, unknown>;
        if ('max_results' in record && !('maxResults' in record)) {
          const { max_results: legacyMaxResults, ...rest } = record;
          normalized = { ...rest, maxResults: legacyMaxResults };
        }
      }
      const parsed = webSearchArgsSchema.safeParse(normalized);
      if (!parsed.success) {
        return { spoken: `[参数错误] web_search：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }
      const maxResults = parsed.data.maxResults;
      try {
        // 取消信号贯穿降级链：任务停止 / 前台放弃时在途请求立即中断
        const payload = await chain.search(parsed.data.query, maxResults, context.signal);
        if (payload.results.length === 0) {
          return { spoken: `没有搜到"${payload.query}"的相关结果（${describeAttempts(payload.attempts)}）。` };
        }
        const lines = payload.results.map((item, i) => `${i + 1}. ${item.title}（${item.url}）：${item.content.slice(0, 120)}`);
        const card = cardEnabled() ? webSearchCard(payload.query, payload.results) : undefined;
        return {
          spoken: `搜到 ${payload.results.length} 条（来源 ${payload.provider}，外部网页内容未核实，引用附 URL）：\n${lines.join('\n')}`,
          ...(card !== undefined ? { card } : {}),
        };
      } catch (error) {
        if (context.signal?.aborted === true) throw error; // 取消不是失败：交给执行器折叠为 [已取消]
        return { spoken: `[工具失败] web_search：${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };
}

/** 一次装配全部八中心工具（brain 构造时调用；observeTask = BrainCenter.observe，cron_schedule 防失控判定用）。 */
export function createCenterTools(ctx: Context, webSearch?: WebSearchChain, observeTask?: ObserveTask): BrainTool[] {
  // web_search 降级链：模式/key/endpoint 全走 resolver 按次现取（热生效）——
  // key 链 tavily：brain-tools.tavilyApiKey > 旧 brain.tavilyApiKey > env；serper/brave：config > env
  const defaultChain = new WebSearchChain({
    provider: () => resolveWebSearchProvider(ctx.configCenter),
    tavilyApiKey: () => resolveTavilyApiKey(ctx.configCenter),
    tavilyEndpoint: () => resolveTavilyEndpoint(ctx.configCenter),
    serperApiKey: () => resolveSerperApiKey(ctx.configCenter),
    braveApiKey: () => resolveBraveApiKey(ctx.configCenter),
  });
  return [
    createSearchMemoryTool(ctx),
    createTodoUpsertTool(ctx),
    createTodoListTool(ctx),
    createCronScheduleTool(ctx, observeTask),
    createNoteSaveTool(ctx),
    createMemoryL1UpdateTool(ctx),
    createWebSearchTool(webSearch ?? defaultChain, () => resolveSearchCardEnabled(ctx.configCenter)),
  ];
}
