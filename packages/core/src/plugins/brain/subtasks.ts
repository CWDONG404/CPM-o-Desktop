/**
 * 内置子任务工具 run_subtask（子 brain）：后台任务把一个可独立完成的子目标交给「另一个后台 ReAct」，
 * 用 CPM-o Desktop 自己的后台模型和工具做完，结果（≤8KB 文本）作为工具结果回到父任务。
 *
 * 这里只放与 BrainCenter 状态无关的部分：工具定义与参数校验、每父任务的并发名额（超出排队）、
 * 子任务正文 / 预算尾注 / 结果文案。子任务的生命周期（建记录、跑 ReAct、级联停止、对外隔离）在 index.ts。
 *
 * 纪律：
 * - 子任务绝不对前台说话：没有前台管道，不参与委派路由，总线消息不带会话号（会话侧订阅收不到）；
 * - 深度为 1：子任务里没有 ask_user 与 run_subtask（工具列表剔除，误调也只回说明、不执行）；
 * - 子任务不做记忆提炼、不生成规则、不写会话便签。
 */
import { z } from 'zod';
import type { BrainTaskMessage } from '@cpmo/protocol';
import { ASK_USER_TOOL_NAME } from '@cpmo/protocol';
import { BRAIN_SUBTASK_MAX_ROUNDS, BRAIN_SUBTASK_RESULT_MAX_BYTES } from '../../constants';
import type { TaskFailureKind } from './task-stop';
import type { BrainTool, BrainToolResult } from './tools';

/** 工具名（可并行清单 / 子任务剔除清单共用）。 */
export const RUN_SUBTASK_TOOL_NAME = 'run_subtask';

/** 子任务的 mode 标记（任务台账 / 界面据此认出子任务）。 */
export const SUBTASK_MODE = 'subtask';

/** 父任务剩余时间少于此值时不再派子任务（派出去也来不及做完）。 */
export const SUBTASK_MIN_REMAINING_MS = 2_000;

/** 父任务剩余时间里留给父任务自己收尾（汇总、写结论）的比例上限：子任务不能把父任务的时间用光。 */
const SUBTASK_PARENT_RESERVE_RATIO = 0.25;

/**
 * 子任务的总时长预算：不超过父任务时钟的剩余时间，并给父任务留出收尾的余量
 * （min(单轮超时, 剩余的 1/4)）——子任务先超时、父任务还来得及用已有结果写结论；也不超过 brain.totalTimeoutMs。
 */
export function subtaskTimeBudget(parentRemainingMs: number, llmTimeoutMs: number, totalTimeoutMs: number): number {
  const reserve = Math.min(llmTimeoutMs, parentRemainingMs * SUBTASK_PARENT_RESERVE_RATIO);
  return Math.max(1, Math.floor(Math.min(totalTimeoutMs, parentRemainingMs - reserve)));
}

/** 子任务工具档位：research=只读（查证 / 调研，不改文件、不派 agent）；exec=读写（与父任务同能力，即现状）。 */
export type SubtaskToolProfile = 'research' | 'exec';

/** run_subtask 参数（goal 必填、自包含）。 */
const runSubtaskArgsSchema = z.object({
  goal: z.string().trim().min(1).max(4_000),
  deliverable: z.string().trim().max(1_000).optional(),
  max_rounds: z.number().int().min(1).max(50).optional(),
  // 工具子集 / 档位（均可选；不传 = 现状，父工具集 − SUBTASK_BLOCKED_TOOLS）。tools 优先于 profile。
  tools: z.array(z.string().trim().min(1).max(64)).min(1).max(40).optional(),
  profile: z.enum(['research', 'exec']).optional(),
});

/** 一次派发请求（工具参数校验后的形状）。 */
export interface SubtaskRequest {
  goal: string;
  deliverable?: string;
  maxRounds?: number;
  /** 限定子任务可用工具的显式子集（工具名；在「父工具集 − 阻断集」内取交集）。优先于 profile。 */
  tools?: string[];
  /** 工具档位：research=只读 / exec=读写（缺省不收窄 = 现状）。 */
  profile?: SubtaskToolProfile;
}

/** BrainCenter 提供给工具的窄接口（避免工具层持有整个中心）。 */
export interface SubtaskHost {
  runSubtask(parentTaskId: string, request: SubtaskRequest, signal?: AbortSignal): Promise<BrainToolResult>;
}

/** 子任务里不可用的工具 → 误调时回给模型的说明（不问授权、不执行）。 */
export const SUBTASK_BLOCKED_TOOLS: ReadonlyMap<string, string> = new Map([
  [ASK_USER_TOOL_NAME, '[不可用] 子任务不能向用户提问：按最合理的假设继续，并在结果开头注明假设。'],
  [RUN_SUBTASK_TOOL_NAME, '[不可用] 子任务里不能再派子任务：这一步自己用工具完成。'],
]);

/**
 * research 档默认放行的只读工具（查证 / 调研：搜索、读取、计算、列举，均无世界副作用）。
 * 这是**定义层缺省**：工具名随版本可能增减，主线程 / tool-config 掌握权威分类，可经 narrowSubtaskTools 的
 * opts.researchAllow 注入自己的集合覆盖本缺省（闭合口径：未在集合里的工具一律不给 research 子任务，新增的写工具
 * 不会误漏进只读子任务）。
 */
export const SUBTASK_RESEARCH_TOOLS: ReadonlySet<string> = new Set([
  'web_search',
  'read_web',
  'search_memory',
  'file_read',
  'find_tools',
  'calculate',
  'map_search',
  'todo_list',
]);

/**
 * 子任务实际可用的工具集：父工具集 − SUBTASK_BLOCKED_TOOLS（深度 1 不变），再按 request 收窄——
 * - request.tools 非空：取交集（显式子集，优先于 profile；父任务没有 / 已阻断的名字自然落空）；
 * - 否则 request.profile==='research'：收到只读集（opts.researchAllow ?? SUBTASK_RESEARCH_TOOLS）；
 * - 否则（profile==='exec' 或都不传）：不再收窄 = 现状。
 * 纯函数、不触碰 index.ts；index.ts 构建子任务工具定义时调它取允许集（接入说明见 subtask-tools.ts 文件尾）。
 */
export function narrowSubtaskTools(
  parentToolNames: Iterable<string>,
  request: Pick<SubtaskRequest, 'tools' | 'profile'>,
  opts: { researchAllow?: ReadonlySet<string> } = {},
): Set<string> {
  const base = new Set<string>();
  for (const name of parentToolNames) if (!SUBTASK_BLOCKED_TOOLS.has(name)) base.add(name);
  if (request.tools !== undefined && request.tools.length > 0) {
    const wanted = new Set(request.tools);
    return new Set([...base].filter((name) => wanted.has(name)));
  }
  if (request.profile === 'research') {
    const allow = opts.researchAllow ?? SUBTASK_RESEARCH_TOOLS;
    return new Set([...base].filter((name) => allow.has(name)));
  }
  return base;
}

export function createRunSubtaskTool(host: SubtaskHost): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: RUN_SUBTASK_TOOL_NAME,
        description:
          '派一个子任务：用后台自己的模型和工具（联网搜索、读网页、查记忆、计算、读写文件、run_agent 等）独立完成一个子目标，' +
          '返回结果文本。适合调研、查证、汇总这类要好几步、但用现有工具就能做完的子目标；几个互不依赖的子目标在同一轮里各发一个，会并行执行。' +
          '子任务看不到这里的对话，也不能向用户提问：goal 必须自包含（要做什么、已知条件、交付物格式）。' +
          '要派「只查不改」的受限子任务传 profile="research"（只给只读工具）；要更精细地限定工具子集用 tools（工具名列表，优先于 profile）；' +
          '缺省（都不传）= 子任务与本任务同样的工具（除了不能提问、不能再派子任务）。' +
          '写代码、改文件、跑长作业用 run_agent；一步就能查到的事自己做，不要派。',
        parameters: {
          type: 'object',
          properties: {
            goal: {
              type: 'string',
              description: '自包含的子目标：要做什么、已知条件（时间、地点、对象、约束）、交付物要什么格式',
            },
            deliverable: { type: 'string', description: '交付物格式（如「三条要点，各附来源链接」；可以直接写进 goal）' },
            max_rounds: { type: 'integer', description: `子任务推理轮数上限（缺省按配置，一般 ${BRAIN_SUBTASK_MAX_ROUNDS} 轮）` },
            profile: {
              type: 'string',
              enum: ['research', 'exec'],
              description: '工具档位：research=只读（查证 / 调研，不改文件、不派 agent）；exec=读写（与本任务同能力，缺省）。',
            },
            tools: {
              type: 'array',
              items: { type: 'string' },
              description: '只给子任务这些工具（工具名列表；在本任务可用工具内取交集，优先于 profile）。缺省=按 profile / 不收窄。',
            },
          },
          required: ['goal'],
        },
      },
    },
    maxResultBytes: BRAIN_SUBTASK_RESULT_MAX_BYTES,
    availability: () => ({ status: 'ok', detail: '子任务：后台模型与工具独立完成一个子目标（不与用户对话、不能再派子任务）' }),
    async execute(rawArgs, context) {
      if (context.surface === 'frontend' || context.surface === 'skill') {
        return { spoken: '[不可用] run_subtask 只能在后台任务里用。' };
      }
      const parsed = runSubtaskArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { spoken: `[参数错误] run_subtask：${parsed.error.issues[0]?.message ?? '参数不合法'}（goal 必填，写清目标、已知条件和交付物）` };
      }
      return host.runSubtask(
        context.taskId,
        {
          goal: parsed.data.goal,
          ...(parsed.data.deliverable !== undefined && parsed.data.deliverable !== '' ? { deliverable: parsed.data.deliverable } : {}),
          ...(parsed.data.max_rounds !== undefined ? { maxRounds: parsed.data.max_rounds } : {}),
          ...(parsed.data.tools !== undefined ? { tools: parsed.data.tools } : {}),
          ...(parsed.data.profile !== undefined ? { profile: parsed.data.profile } : {}),
        },
        context.signal,
      );
    },
  };
}

/** 子任务的任务正文（也是台账里的 request：界面直接展示）。 */
export function subtaskRequestText(request: SubtaskRequest): string {
  return request.deliverable !== undefined ? `${request.goal}\n\n【交付物】${request.deliverable}` : request.goal;
}

/** 子任务正文尾注：本次预算（动态内容，只进正文尾部，不进 system 段）。 */
export function subtaskBudgetNote(rounds: number, timeBudgetMs: number): string {
  return `[子任务预算] 最多 ${rounds} 轮推理、约 ${Math.max(1, Math.round(timeBudgetMs / 1000))} 秒；用完之前给出结果，做不完就交出已经查到的部分并说明缺什么。`;
}

/** 子任务总超时说明（task.error；时长受父任务剩余时间约束，与顶层任务的总超时文案区分）。 */
export function subtaskTimeoutNotice(rounds: number, timeBudgetMs: number): string {
  return `子任务超时（已跑 ${rounds} 轮，限时 ${Math.round(timeBudgetMs / 1000)} 秒，受父任务剩余时间约束）`;
}

/**
 * 每个父任务的子任务并发名额（brain.maxSubtasks）：满了排队（先来先得），排队中父任务停止（signal）即放弃。
 * 释放时名额直接交给队首（不经过计数），保证排队的按序开跑。
 */
export class SubtaskSlots {
  private readonly running = new Map<string, number>();
  private readonly queues = new Map<string, Array<{ grant: () => void }>>();

  acquire(key: string, limit: () => number, signal?: AbortSignal): Promise<(() => void) | undefined> {
    if (signal?.aborted === true) return Promise.resolve(undefined);
    const used = this.running.get(key) ?? 0;
    if (used < Math.max(1, limit())) {
      this.running.set(key, used + 1);
      return Promise.resolve(this.releaser(key));
    }
    return new Promise((resolve) => {
      const queue = this.queues.get(key) ?? [];
      const onAbort = (): void => {
        const index = queue.indexOf(entry);
        if (index >= 0) queue.splice(index, 1);
        if (queue.length === 0) this.queues.delete(key);
        resolve(undefined);
      };
      const entry = {
        grant: (): void => {
          signal?.removeEventListener('abort', onAbort);
          resolve(this.releaser(key));
        },
      };
      queue.push(entry);
      this.queues.set(key, queue);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** 该父任务正在占用的名额数。 */
  inUse(key: string): number {
    return this.running.get(key) ?? 0;
  }

  private releaser(key: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const queue = this.queues.get(key);
      const next = queue?.shift();
      if (queue !== undefined && queue.length === 0) this.queues.delete(key);
      if (next !== undefined) {
        next.grant(); // 名额直接交接给队首，占用数不变
        return;
      }
      const used = (this.running.get(key) ?? 1) - 1;
      if (used <= 0) this.running.delete(key);
      else this.running.set(key, used);
    };
  }
}

/** 子任务失败分类 → 给父任务模型看的一句原因（不是对用户说的话）。 */
function subtaskFailureWords(kind: TaskFailureKind | undefined, rounds: number): string {
  switch (kind) {
    case 'max_rounds':
      return `用完 ${rounds} 轮还没做完`;
    case 'llm_timeout':
      return '模型调用超时';
    case 'unconfigured':
      return '任务模型未配置';
    case 'llm_error':
      return '模型服务出错';
    case 'context_overflow':
      return '材料超出模型上下文长度';
    case 'empty_result':
      return '没有给出结果';
    default:
      return '执行出错';
  }
}

/** 子任务失败时附给父任务的「已拿到的线索」（最近 ≤3 条工具结果摘要，各 ≤300 字）。 */
export function subtaskClues(messages: readonly BrainTaskMessage[]): string {
  const clues = messages
    .filter((message) => message.kind === 'tool_result')
    .slice(-3)
    .map((message) => `- ${message.content.replace(/\s+/g, ' ').trim().slice(0, 300)}`);
  return clues.length > 0 ? `\n已拿到的线索：\n${clues.join('\n')}` : '';
}

/** 子任务终态 → 父任务收到的工具结果（成功给结果全文；失败 / 超时 / 停止给错误说明 + 线索）。 */
export function subtaskOutcomeText(
  child: { id: string; status: string; result?: string; error?: string; cancelReason?: string; failureKind?: TaskFailureKind },
  rounds: number,
  clues: string,
): string {
  if (child.status === 'done') return `[子任务完成] ${child.result ?? ''}`.trim();
  if (child.status === 'failed' && child.cancelReason === 'timeout') {
    return `[子任务超时] ${child.error ?? '子任务没能在限定时间内做完'}。可以缩小目标重派，或用已有结果自己收尾。${clues}`;
  }
  if (child.status === 'failed') {
    return `[子任务失败] ${subtaskFailureWords(child.failureKind, rounds)}：${child.error ?? '未知原因'}。可以缩小目标重派，或用已有结果自己收尾。${clues}`;
  }
  return `[子任务已停止] ${child.error ?? '子任务已停止'}${clues}`;
}
