/**
 * 「我们自己的子任务（run_subtask 派出的子 brain）」的查询与管理工具（大脑 ReAct 工具面）：
 * - subtask_status（只读）：列当前后台任务派出的子任务——运行中 / 排队中 / 最近结束，每个带状态、第几轮、
 *   已运行多久、一句话进度摘要；
 * - subtask_detail（只读）：单个子任务的进度、当前动作、结果正文（截到上限）；
 * - cancel_subtask：只停这一个子任务（不连带父任务，照 cancel_agent 语义），记录发起方与原因。
 *
 * 这是 agent-tools.ts（给外部 CLI 子智能体用的 agent_status / agent_run_detail / cancel_agent）范式，照抄到
 * 「我们自己用后台模型跑的子任务」这一侧：数据面不是 agent-runner，而是 BrainCenter 自己已有的只读 / 停止方法
 * （见 SubtaskQueryHost：全部是 BrainCenter 现成 public 方法的直通，index.ts 装配时注入，不需要新增 core 方法）。
 *
 * 口径差异（与 agent-tools 的刻意不同）：
 * - 子任务「对外隔离」（不跨任务可见）：三个工具都只认**当前后台任务**派出的子任务，child_id 必须是本任务的子任务，
 *   否则拒绝——父任务只管自己的子任务，既是作用域也是安全边界（不会误停别的任务或父任务本身）。
 * - 不扫本机进程（子任务没有本机 CLI 进程这一说，不需要 scan_local_agents 的对应物）。
 *
 * 授权门按 agent-tools 现有口径：三个都不进 permission.riskyToolPrefixes 默认清单（与 todo / cron 等内部控制类
 * 工具同档），谨慎档照样每次问；要让标准档也问 cancel_subtask，把它加进高风险前缀清单即可（主线程的档位事）。
 */
import { z } from 'zod';
import type { BrainTaskMessage, BrainTaskProgress, CancelReason } from '@cpmo/protocol';
import { truncateUtf8 } from '../../services/executor';
import type { BrainTool, BrainToolContext } from './tools';

export const SUBTASK_STATUS_TOOL_NAME = 'subtask_status';
export const SUBTASK_DETAIL_TOOL_NAME = 'subtask_detail';
export const CANCEL_SUBTASK_TOOL_NAME = 'cancel_subtask';

/** 子任务号：createSubtask 发的是 task_xxxxxxxx（randomUUID 前 8 位）。校验只挡明显的错传（如把 goal 当 id）。 */
export const SUBTASK_CHILD_ID_PATTERN = /^task_[A-Za-z0-9]{4,32}$/;

/** subtask_status / subtask_detail 结果上限（字节；后台内部工具结果，与 agent_status / agent_run_detail 同量级）。 */
export const SUBTASK_STATUS_MAX_BYTES = 6_144;
export const SUBTASK_DETAIL_MAX_BYTES = 8_192;
/** 列表里最近结束的缺省条数。 */
const RECENT_DEFAULT = 10;
/** 子任务号写进停止记录时，取其停止原因枚举（CancelReason）。模型给的自由文本原因只回显，不落库（见文件尾接入说明）。 */
const CANCEL_SUBTASK_REASON: CancelReason = 'user_stop';

/**
 * 子任务只读投影（host 从 BrainCenter 的 DelegateTask 结构直通；这里只取工具要用的字段，故意不 import DelegateTask，
 * 保持本文件与 index.ts 解耦——DelegateTask 结构上可直接赋给本类型，index.ts 装配时零适配直通）。
 */
export interface SubtaskRecord {
  id: string;
  request: string;
  /** DelegateTaskStatus：pending（排队待开跑）/ running / waiting_tool / paused / cancelling / done / failed / cancelled / destroyed。 */
  status: string;
  rounds: number;
  result?: string;
  error?: string;
  cancelReason?: string;
  /** 子任务指向的父任务（作用域校验用：必须等于当前后台任务）。 */
  parentTaskId?: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * BrainCenter 提供给工具的窄接口（避免工具层持有整个中心；与 subtasks.ts 的 SubtaskHost 同风格）。
 * 每个方法都是 BrainCenter 现成 public 方法的直通，见文件尾「接入说明」。
 */
export interface SubtaskQueryHost {
  /** 某父任务派出的子任务（创建序）。= BrainCenter.subtasksOf。 */
  subtasksOf(parentTaskId: string): readonly SubtaskRecord[];
  /** 单个任务只读视图（内存优先，回落库；库回落也带 parentTaskId）。= BrainCenter.lookupTask。 */
  lookupTask(taskId: string): SubtaskRecord | undefined;
  /** 最新结构化进度快照（createSubtask 起就有 queued 档，故带 maxRounds）。= BrainCenter.latestProgress。 */
  latestProgress(taskId: string): BrainTaskProgress | undefined;
  /** 最新一条中间消息（当前动作）。= BrainCenter.latestMessage。 */
  latestMessage(taskId: string): BrainTaskMessage | undefined;
  /** 只停一个任务（级联只及它自己的子任务——子任务深度 1 没有，故不碰父任务）。= BrainCenter.cancel。返回 false=不存在/已终态。 */
  cancel(taskId: string, opts: { reason: CancelReason }): boolean;
}

// ─── 状态分类与文案 ───

const STATUS_LABEL: Readonly<Record<string, string>> = {
  pending: '排队中',
  running: '运行中',
  waiting_tool: '运行中（等工具）',
  paused: '已暂停',
  cancelling: '正在停止',
  done: '已完成',
  failed: '已失败',
  cancelled: '已停止',
  destroyed: '已销毁',
};
const statusLabel = (status: string): string => STATUS_LABEL[status] ?? status;

/** 待开跑（还没拿到并发名额 / 还没进 ReAct）。 */
const isQueued = (status: string): boolean => status === 'pending';
/** 真正在跑。 */
const isRunning = (status: string): boolean => status === 'running' || status === 'waiting_tool' || status === 'paused';
/** 停止中（已决定停、等退出）。 */
const isStopping = (status: string): boolean => status === 'cancelling';
/** 已落定。 */
const isFinished = (status: string): boolean => status === 'done' || status === 'failed' || status === 'cancelled' || status === 'destroyed';
/** 仍可停止（活跃或停止中）。 */
const isLive = (status: string): boolean => isQueued(status) || isRunning(status) || isStopping(status);

function humanDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

/** 压成单行并截断（字符数）。 */
function flatClip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join('')}…`;
}

const PHASE_WORDS: Readonly<Record<BrainTaskProgress['phase'], string>> = {
  queued: '已入队',
  thinking: '推理中',
  tool: '正在执行工具',
  awaiting_auth: '等待授权',
  awaiting_user: '等用户回答',
  finalizing: '整理结论中',
  cancelling: '正在停止',
  done: '已完成',
  failed: '已失败',
  cancelled: '已取消',
};

function phaseWords(progress: BrainTaskProgress): string {
  if (progress.phase === 'tool') return `正在执行 ${progress.tool ?? '工具'}`;
  if (progress.phase === 'awaiting_auth') return `等待授权 ${progress.tool ?? ''}`.trim();
  return PHASE_WORDS[progress.phase];
}

/** 第几轮（有进度用进度的 round/maxRounds，否则回退任务的 rounds）。 */
function roundText(record: SubtaskRecord, progress: BrainTaskProgress | undefined): string {
  if (progress !== undefined) return `第 ${progress.round}/${progress.maxRounds} 轮`;
  return `第 ${record.rounds} 轮`;
}

/** 子任务一句话进度摘要（进度 note 优先，其次最近一条消息，再次需求原文）。 */
function childSummary(host: SubtaskQueryHost, record: SubtaskRecord, progress: BrainTaskProgress | undefined): string {
  if (progress?.note !== undefined && progress.note.trim() !== '') return flatClip(progress.note, 80);
  const message = host.latestMessage(record.id);
  if (message !== undefined && message.content.trim() !== '') return flatClip(message.content, 80);
  return flatClip(record.request, 80);
}

function invalid(name: string, error: z.ZodError): { spoken: string } {
  return { spoken: `[参数错误] ${name}：${error.issues[0]?.message ?? '参数不合法'}` };
}

// ─── subtask_status（只读）───

const statusArgsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).optional(),
});

function activeChildLine(host: SubtaskQueryHost, record: SubtaskRecord, now: number): string {
  const progress = host.latestProgress(record.id);
  const where = isQueued(record.status) ? `排队中 ${humanDuration(now - record.createdAt)}` : `${statusLabel(record.status)}·已运行 ${humanDuration(now - record.createdAt)}`;
  return `- ${record.id}｜${where}｜${roundText(record, progress)}｜${childSummary(host, record, progress)}`;
}

function recentChildLine(record: SubtaskRecord): string {
  const parts = [`- ${record.id}｜${statusLabel(record.status)}`];
  if (record.status === 'done' && record.result !== undefined) parts.push(`结果：${flatClip(record.result, 120)}`);
  else if (record.status !== 'done' && record.error !== undefined) parts.push(`原因：${flatClip(record.error, 120)}`);
  else parts.push(flatClip(record.request, 80));
  return parts.join('｜');
}

export function createSubtaskStatusTool(host: SubtaskQueryHost): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: SUBTASK_STATUS_TOOL_NAME,
        description:
          '查本后台任务自己派出的子任务（run_subtask：用后台模型和工具独立做一个子目标）的现状：运行中 / 排队中的各是哪个、' +
          '第几轮、已经跑了多久、最新一步在做什么；以及最近结束的（结果或失败原因摘要）。' +
          '只看当前这个后台任务派出的子任务（子任务不跨任务可见）。第一行是可直接转述的一句话。' +
          '看某个子任务的进度与结果正文用 subtask_detail(child_id)，只停其中一个用 cancel_subtask(child_id)。',
        parameters: {
          type: 'object',
          properties: {
            limit: { type: 'integer', minimum: 1, maximum: 50, description: `最近结束的列几条（缺省 ${RECENT_DEFAULT}）` },
          },
        },
      },
    },
    maxResultBytes: SUBTASK_STATUS_MAX_BYTES,
    availability() {
      return { status: 'ok', detail: '子任务状态（只读）' };
    },
    execute(rawArgs, context) {
      const parsed = statusArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return Promise.resolve(invalid(SUBTASK_STATUS_TOOL_NAME, parsed.error));
      const children = host.subtasksOf(context.taskId);
      if (children.length === 0) {
        return Promise.resolve({
          spoken: '本任务还没派过子任务。用 run_subtask 派一个独立子目标；几个互不依赖的子目标同一轮里各发一个会并行跑。',
        });
      }
      const now = Date.now();
      const running = children.filter((child) => isRunning(child.status));
      const queued = children.filter((child) => isQueued(child.status));
      const stopping = children.filter((child) => isStopping(child.status));
      const finished = children.filter((child) => isFinished(child.status));
      const done = finished.filter((child) => child.status === 'done').length;
      const failed = finished.filter((child) => child.status === 'failed').length;
      const stopped = finished.filter((child) => child.status === 'cancelled' || child.status === 'destroyed').length;
      const counts = [
        `运行中 ${running.length}`,
        `排队 ${queued.length}`,
        ...(stopping.length > 0 ? [`停止中 ${stopping.length}`] : []),
        `已完成 ${done}`,
        ...(failed > 0 ? [`失败 ${failed}`] : []),
        ...(stopped > 0 ? [`已停止 ${stopped}`] : []),
      ];
      const lines: string[] = [`一句话：本任务的子任务共 ${children.length} 个（${counts.join('、')}）。`];
      const active = [...running, ...queued, ...stopping];
      lines.push(`运行中 / 排队中（${active.length === 0 ? '无' : `共 ${active.length} 个`}）：`);
      for (const child of active) lines.push(activeChildLine(host, child, now));
      const limit = parsed.data.limit ?? RECENT_DEFAULT;
      const recent = [...finished].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
      lines.push(`最近结束（${recent.length === 0 ? '无' : `${recent.length} 条，新→旧`}）：`);
      for (const child of recent) lines.push(recentChildLine(child));
      lines.push('（看某个的进度与结果正文：subtask_detail(child_id)；只停其中一个：cancel_subtask(child_id)。）');
      return Promise.resolve({ spoken: truncateUtf8(lines.join('\n'), SUBTASK_STATUS_MAX_BYTES) });
    },
  };
}

// ─── subtask_detail（只读）───

const detailArgsSchema = z.object({
  child_id: z.string().trim().regex(SUBTASK_CHILD_ID_PATTERN, 'child_id 形如 task_xxxxxxxx（从 subtask_status 或 run_subtask 结果里拿）'),
});

/** 不是本任务子任务（不存在 / 属于别的任务）时的拒绝说明；是则返回 undefined。 */
function rejectForeign(host: SubtaskQueryHost, name: string, childId: string, parentTaskId: string): { spoken: string } | undefined {
  const record = host.lookupTask(childId);
  if (record === undefined) return { spoken: `[未找到] 没有子任务 ${childId}（subtask_status 可以列出本任务的子任务）。` };
  if (record.parentTaskId !== parentTaskId) {
    return { spoken: `[不是本任务的子任务] ${childId} 不属于当前任务，${name} 只能看 / 停本任务自己派出的子任务。` };
  }
  return undefined;
}

export function createSubtaskDetailTool(host: SubtaskQueryHost): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: SUBTASK_DETAIL_TOOL_NAME,
        description:
          '看本任务某个子任务的详情：状态、第几轮 / 已运行多久、它的子目标、当前进度与最近一步在做什么、' +
          '（已结束的）结果正文或失败原因。child_id 从 subtask_status 或 run_subtask 的结果里拿。',
        parameters: {
          type: 'object',
          properties: { child_id: { type: 'string', description: '子任务号（task_xxxxxxxx）' } },
          required: ['child_id'],
        },
      },
    },
    maxResultBytes: SUBTASK_DETAIL_MAX_BYTES,
    availability() {
      return { status: 'ok', detail: '子任务详情（只读）' };
    },
    execute(rawArgs, context) {
      const parsed = detailArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return Promise.resolve(invalid(SUBTASK_DETAIL_TOOL_NAME, parsed.error));
      const childId = parsed.data.child_id;
      const foreign = rejectForeign(host, SUBTASK_DETAIL_TOOL_NAME, childId, context.taskId);
      if (foreign !== undefined) return Promise.resolve(foreign);
      const record = host.lookupTask(childId)!;
      const now = Date.now();
      const progress = host.latestProgress(childId);
      const state = isLive(record.status)
        ? `${statusLabel(record.status)}，已运行 ${humanDuration(now - record.createdAt)}`
        : `${statusLabel(record.status)}，用时 ${humanDuration(record.updatedAt - record.createdAt)}`;
      const lines = [`[${record.id}] ${state}｜${roundText(record, progress)}`];
      lines.push(`子目标：${flatClip(record.request, 600)}`);
      if (progress !== undefined) {
        const note = progress.note !== undefined && progress.note.trim() !== '' ? `｜${flatClip(progress.note, 120)}` : '';
        lines.push(`当前：${phaseWords(progress)}（已运行 ${Math.round(progress.elapsedMs / 1000)}s）${note}`);
      }
      const message = host.latestMessage(childId);
      if (message !== undefined && message.content.trim() !== '') lines.push(`最近一步：${flatClip(message.content, 200)}`);
      if (record.cancelReason !== undefined) lines.push(`停止原因：${record.cancelReason}`);
      const header = lines.join('\n');
      const body = record.status === 'done' ? (record.result ?? '').trim() : record.status !== 'destroyed' ? (record.error ?? '').trim() : '';
      if (body === '') {
        return Promise.resolve({ spoken: truncateUtf8(`${header}${record.status === 'done' ? '\n（没有文本产出）' : ''}`, SUBTASK_DETAIL_MAX_BYTES) });
      }
      const separator = `\n—— ${record.status === 'done' ? '结果' : '原因'} ——\n`;
      return Promise.resolve({ spoken: truncateUtf8(`${header}${separator}${body}`, SUBTASK_DETAIL_MAX_BYTES) });
    },
  };
}

// ─── cancel_subtask ───

const cancelArgsSchema = z.object({
  child_id: z.string().trim().regex(SUBTASK_CHILD_ID_PATTERN, 'child_id 形如 task_xxxxxxxx（从 subtask_status 或 run_subtask 结果里拿）'),
  reason: z.string().trim().max(300).optional(),
});

export function createCancelSubtaskTool(host: SubtaskQueryHost): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: CANCEL_SUBTASK_TOOL_NAME,
        description:
          '只停本任务的一个子任务：排队中的直接出队，运行中的发停止（打断推理与工具、撤回它挂起的卡）。' +
          '不会停掉父任务，也不影响别的子任务——父任务的 run_subtask 会拿到「子任务已停止」接着收尾。' +
          '为什么停请写 reason（如「这个方向跑偏了」）。只在确认某个子任务跑偏 / 卡死 / 不需要了时用；child_id 从 subtask_status 拿。',
        parameters: {
          type: 'object',
          properties: {
            child_id: { type: 'string', description: '要停的子任务号（task_xxxxxxxx）' },
            reason: { type: 'string', description: '为什么停（≤300 字，回报里带上）' },
          },
          required: ['child_id'],
        },
      },
    },
    availability() {
      return { status: 'ok', detail: '单独停止一个子任务' };
    },
    execute(rawArgs, context) {
      const parsed = cancelArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return Promise.resolve(invalid(CANCEL_SUBTASK_TOOL_NAME, parsed.error));
      const childId = parsed.data.child_id;
      const foreign = rejectForeign(host, CANCEL_SUBTASK_TOOL_NAME, childId, context.taskId);
      if (foreign !== undefined) return Promise.resolve(foreign);
      const record = host.lookupTask(childId)!;
      const reasonTail = parsed.data.reason !== undefined && parsed.data.reason !== '' ? ` 原因：${flatClip(parsed.data.reason, 120)}` : '';
      if (isFinished(record.status)) {
        return Promise.resolve({ spoken: `[无需停止] 子任务 ${childId} 已经结束了（${statusLabel(record.status)}）。` });
      }
      if (isStopping(record.status)) {
        return Promise.resolve({ spoken: `子任务 ${childId} 正在停止中（已在收尾）。父任务不受影响。${reasonTail}` });
      }
      const wasQueued = isQueued(record.status);
      const goal = flatClip(record.request, 40);
      const ok = host.cancel(childId, { reason: CANCEL_SUBTASK_REASON });
      if (!ok) {
        return Promise.resolve({ spoken: `[未停止] 子任务 ${childId} 刚好已经结束，无需停止。` });
      }
      const head = wasQueued
        ? `已把子任务 ${childId}（${goal}）移出队列，它还没开始跑。`
        : `已停止子任务 ${childId}（${goal}）：正在收尾（打断推理与工具、撤回挂起的卡）。`;
      return Promise.resolve({ spoken: `${head}父任务不受影响，它的 run_subtask 会收到「子任务已停止」。${reasonTail}` });
    },
  };
}

/** 三件套（index.ts 注册进 ReAct 工具面时一次拿齐；注入 host 见文件尾接入说明）。 */
export function createSubtaskManagementTools(host: SubtaskQueryHost): BrainTool[] {
  return [createSubtaskStatusTool(host), createSubtaskDetailTool(host), createCancelSubtaskTool(host)];
}

/*
 * ───────────────────────── 接入说明（主线程 / index.ts 侧，本文件不改 index.ts）─────────────────────────
 *
 * 1) 注入 host（零新增 core 方法：五个都是 BrainCenter 现成 public 方法的直通，DelegateTask 结构上可直接当
 *    SubtaskRecord 用）。在 index.ts 组装 brain 内建工具处（run_subtask 注册附近，约 createRunSubtaskTool 那行）加：
 *
 *      ...createSubtaskManagementTools({
 *        subtasksOf: (parentId) => this.subtasksOf(parentId),
 *        lookupTask: (id) => this.lookupTask(id),
 *        latestProgress: (id) => this.latestProgress(id),
 *        latestMessage: (id) => this.latestMessage(id),
 *        cancel: (id, opts) => this.cancel(id, opts),
 *      }),
 *
 *    - subtasksOf / lookupTask / latestProgress / latestMessage / cancel 均已是 BrainCenter 的 public 方法，
 *      返回类型（DelegateTask / BrainTaskProgress / BrainTaskMessage / boolean）与本 host 接口结构兼容，直通即可。
 *    - 无需向 index.ts 新增任何方法。
 *
 * 2) 工具注册与开关档位（归主线程）：三个工具应和 run_subtask 同一个「子任务（subtaskEnabled）」开关族——
 *    子任务关着时查 / 停子任务没有意义。建议在 tool-config 的后台层开关 / brain-tools gate 里把它们与 run_subtask
 *    绑同一开关（参考 index.ts 现有 `name === RUN_SUBTASK_TOOL_NAME && subtaskEnabled !== true` 的剔除分支，把这三个
 *    工具名一并纳入）。本文件的 availability() 恒 ok，启停完全交给 gate。
 *
 * 3) 授权档位（归主线程，照 agent-tools 口径）：三个默认都不在 permission.riskyToolPrefixes，谨慎档每次问、
 *    标准档放行。若希望标准档也对 cancel_subtask 弹授权卡，把 'cancel_subtask' 加进高风险前缀清单即可。
 *    （subtask_status / subtask_detail 是只读，建议保持不入清单。）
 *
 * 4) 停止原因的已知缺口（可选增强，不阻断接入）：cancel_subtask 目前复用 BrainCenter.cancel(childId, { reason })，
 *    而 CancelReason 枚举没有「父任务模型主动停子任务」这一项，也不落库自由文本原因。现状：传 reason='user_stop'
 *    （子任务 error 落 CANCEL_ERROR_NOTICES['user_stop']=「任务已被用户取消」），模型给的 reason 只在工具回报里回显。
 *    若要像 cancel_agent 那样把「谁停的 / 为什么停」记进子任务记录，core 需二选一（主线程决定）：
 *      a) CancelReason 增 'parent_stop'（同步 CANCEL_ERROR_NOTICES / cancelSpokenNotice），cancel_subtask 改传它；或
 *      b) BrainCenter.cancel 增可选 `{ note?: string; by?: string }`，落 task.error / 审计。
 *    届时把 CANCEL_SUBTASK_REASON 换成 'parent_stop'，或给 host.cancel 的 opts 增 note/by 并透传。
 *
 * 5) 架构注意（归主线程）：现有 run_subtask 的 execute 会 await 子任务整个生命周期（host.runSubtask 阻塞到子任务落定），
 *    因此在「单个父任务、单轮」里，父任务模型拿不到中途 child_id、也无法在 run_subtask 挂起期间再调 subtask_status /
 *    cancel_subtask（ReAct 本轮批次被阻塞）。这三个工具要真正有用，依赖主线程的编排侧其一：
 *      - 把 run_subtask 改为「即时返回 child_id、子任务后台跑」的非阻塞形态（照 run_agent 的 fire-and-handle）；或
 *      - 并行 fan-out：同一轮派多个子任务时，由并发编排 / 另一侧观察者用这三个工具查看与干预。
 *    本文件只做定义层，不触碰该编排决策。建议的「积极并发 fan-out」prompt 文本见下。
 *
 * 6) 建议的「积极并发 fan-out」prompt 文本（供主线程写进 orchestrationProtocol，非本文件职责）：
 *    「把一个大目标拆成几个互不依赖的子目标时，同一轮里各发一个 run_subtask 并行跑（别一个跑完再派下一个），
 *      它们在并发名额内并行执行、各自独立上下文与预算。派出后用 subtask_status 看整体进度（第几轮、在做什么），
 *      用 subtask_detail(child_id) 看某一个的细节；发现某个跑偏 / 卡死 / 已不需要，用 cancel_subtask(child_id)
 *      只停那一个、不影响其它与你自己。全部回来后再汇总成一句可口播的结论。」
 */
