/**
 * 进度提问兜底（纯逻辑：判定 + 窗口状态机；interaction-bridge 只做接线）。
 *
 * 背景（本机 10-04~10-14 台账）：有任务在跑时用户问了 29 次进度，只有 10 次前台读到了快照；13 次前台 O5 根本没调工具，
 * 自己说「还在处理中，具体进度我这边暂时看不到」，还有任务已结束仍说「还在处理中」。checkpoint 的训练规格是「催问不重发」，
 * 提示词压不住，所以在 CPM-o Desktop 侧兜底：
 *
 * - 触发：用户语音定稿（ASR；键入文字不算）经规则引擎判成 query 且命中 progress 规则（把握度 ≥0.6 即可，不要求 hybrid 直接采用的 0.8），
 *   并且本会话有在办的顶层任务，或最近一个顶层任务 120 秒内刚结束（纠正「已经办完还说在处理」）；没有任务不管；
 * - 开窗 PROGRESS_QUESTION_WINDOW_MS：窗口内本会话出现任意一次 delegate_task 前台调用（任何形态）= 前台自己处理了，撤窗；
 *   窗口内又来一句用户定稿 → 按新句子重判（是进度提问就重开窗，不是就撤）；会话停止 / 结束清计时器；
 * - 到期前台没调：bridge 留痕（任务 control 行 + wire 备注 + trace），通道支持独立通知且开关开着时再把真实进度经通知器递给前台念。
 */
import type { RouterInput, RouterTask } from './delegation-router';
import { judgeByRules } from './router-rules';

/** 用户问进度后等前台模型自己去查的窗口（到期没调 delegate_task 才兜底）。 */
export const PROGRESS_QUESTION_WINDOW_MS = 4_000;
/** 本会话没有在办任务时，最近一个顶层任务结束后这么久内问进度也兜底（「已经办完了」要如实说）。 */
export const PROGRESS_QUESTION_RECENT_END_MS = 120_000;
/** 判成进度提问的最低把握度（规则多任务靠猜目标时是 0.7，也算）。 */
export const PROGRESS_QUESTION_MIN_CONFIDENCE = 0.6;
/**
 * 定稿到达前这么久内前台已调过 delegate_task 也算「前台查了」：前台模型直接听音频，常在本机 ASR 定稿出来之前就发起调用
 * （定稿要等 VAD 收段 + 转写，晚 0.5–2 秒），只看定稿之后的调用会把已经查过的提问误判成没查。
 */
export const PROGRESS_QUESTION_LOOKBACK_MS = 3_000;

/** 兜底看得到的任务字段（brain DelegateTask 的子集，便于单测构造）。 */
export interface ProgressQuestionTaskLike {
  id: string;
  request: string;
  status: string;
  sessionId?: string;
  parentTaskId?: string;
  createdAt: number;
  updatedAt: number;
}

/** 本会话的兜底范围：在办的顶层任务（创建序）；没有在办时为最近一个刚结束的顶层任务。 */
export interface ProgressQuestionScope<T extends ProgressQuestionTaskLike = ProgressQuestionTaskLike> {
  active: T[];
  ended?: T;
}

/** 在办（与 brain 的 isActive 同口径：排队 / 推理 / 工具执行 / 暂停）。 */
const ACTIVE_STATUSES = new Set(['pending', 'running', 'waiting_tool', 'paused']);
/** 已结束或正在停（停止中不算在办，前台同样可能误说「还在处理」）。destroyed 是删会话收口，不算。 */
const ENDED_STATUSES = new Set(['done', 'failed', 'cancelled', 'cancelling']);

/**
 * 算本会话的兜底范围；既没有在办任务、也没有 recentEndMs 内刚结束的顶层任务 → undefined（什么都不做）。
 * 「最近一个」= 本会话顶层任务里 updatedAt 最新的那个已结束任务；它更早之前结束的不看。
 */
export function progressQuestionScope<T extends ProgressQuestionTaskLike>(
  tasks: readonly T[],
  sessionId: string | undefined,
  now: number,
  recentEndMs: number = PROGRESS_QUESTION_RECENT_END_MS,
): ProgressQuestionScope<T> | undefined {
  if (sessionId === undefined) return undefined;
  const own = tasks.filter((task) => task.sessionId === sessionId && task.parentTaskId === undefined);
  const active = own.filter((task) => ACTIVE_STATUSES.has(task.status)).sort((a, b) => a.createdAt - b.createdAt);
  if (active.length > 0) return { active };
  let ended: T | undefined;
  for (const task of own) {
    if (!ENDED_STATUSES.has(task.status)) continue;
    if (ended === undefined || task.updatedAt > ended.updatedAt) ended = task;
  }
  return ended !== undefined && now - ended.updatedAt <= recentEndMs ? { active: [], ended } : undefined;
}

/** 一次进度提问（开窗时记下；到期时 bridge 按此刻的任务状态现算进度句）。 */
export interface ProgressQuestion {
  /** 用户原话（定稿转写）。 */
  text: string;
  /** 规则引擎挑的目标任务（点名的 / 最近提到的 / 最新的）。 */
  taskId: string;
  /** 规则把握度（≥0.8 = 点名了或只有一个任务；更低 = 多任务里靠猜）。 */
  confidence: number;
  /** 规则理由（留痕用）。 */
  reason: string;
  askedAt: number;
}

/**
 * 判一句定稿是不是进度提问（规则引擎：route=query 且 rule=progress、把握度 ≥ PROGRESS_QUESTION_MIN_CONFIDENCE）。
 * input.tasks 为空（没有在办任务）时把刚结束的那个任务垫进去判——规则引擎对「没有活任务」一律判 new，
 * 而这里正要认「好了没」问的是刚办完的那件事。
 */
export function judgeProgressQuestion(
  input: RouterInput,
  scope: ProgressQuestionScope | undefined,
  now: number,
): ProgressQuestion | undefined {
  if (scope === undefined || input.message.trim() === '') return undefined;
  const tasks: RouterTask[] =
    input.tasks.length > 0 || scope.ended === undefined
      ? input.tasks
      : [{ id: scope.ended.id, request: scope.ended.request, appends: [], status: '已结束' }];
  if (tasks.length === 0) return undefined;
  const verdict = judgeByRules({ ...input, tasks });
  if (verdict.decision.route !== 'query' || verdict.rule !== 'progress') return undefined;
  if (verdict.confidence < PROGRESS_QUESTION_MIN_CONFIDENCE) return undefined;
  return { text: input.message, taskId: verdict.decision.taskId, confidence: verdict.confidence, reason: verdict.reason, askedAt: now };
}

export interface ProgressQuestionWatchOptions {
  /** 窗口到期、前台没调 delegate_task：bridge 留痕并（能的话）补报。失败不反噬。 */
  onExpire: (question: ProgressQuestion) => void;
  windowMs?: number;
  lookbackMs?: number;
  now?: () => number;
}

/** ask 的结果：armed=开窗；cleared=不是进度提问，撤窗；queried=定稿前刚调过 delegate_task，视为前台已查、不开窗。 */
export type ProgressQuestionAsk = 'armed' | 'cleared' | 'queried';

/**
 * 窗口状态机（每会话一个）：同一时刻最多一个待兜底的进度提问。
 * - ask(question)：用户一句定稿的判定结果——是进度提问 → （重）开窗（定稿前 lookbackMs 内刚调过 delegate_task 的不开）；
 *   undefined → 撤窗；
 * - frontendQueried()：前台调了 delegate_task（任何形态）→ 记下时刻并撤窗，返回被撤掉的提问（留痕用）；
 * - clear()：会话停止 / 结束。
 */
export class ProgressQuestionWatch {
  private current: ProgressQuestion | undefined;
  private timer: NodeJS.Timeout | undefined;
  private lastQueriedAt = Number.NEGATIVE_INFINITY;
  private readonly windowMs: number;
  private readonly lookbackMs: number;
  private readonly now: () => number;

  constructor(private readonly options: ProgressQuestionWatchOptions) {
    this.windowMs = options.windowMs ?? PROGRESS_QUESTION_WINDOW_MS;
    this.lookbackMs = options.lookbackMs ?? PROGRESS_QUESTION_LOOKBACK_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /** 正在等的提问（测试 / 诊断用）。 */
  get pending(): ProgressQuestion | undefined {
    return this.current;
  }

  ask(question: ProgressQuestion | undefined): ProgressQuestionAsk {
    this.clear();
    if (question === undefined) return 'cleared';
    if (this.now() - this.lastQueriedAt <= this.lookbackMs) return 'queried';
    this.current = question;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const expired = this.current;
      this.current = undefined;
      if (expired === undefined) return;
      try {
        this.options.onExpire(expired);
      } catch {
        // 旁路纪律：兜底失败不反噬会话
      }
    }, this.windowMs);
    this.timer.unref?.();
    return 'armed';
  }

  frontendQueried(): ProgressQuestion | undefined {
    const question = this.current;
    this.lastQueriedAt = this.now();
    this.clear();
    return question;
  }

  clear(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.current = undefined;
  }
}

// ─────────────────────────────────────────────────────────────
// 留痕 / 补报文案（任务 control 行与通知正文；一次查询只一行）
// ─────────────────────────────────────────────────────────────

/** control 行里进度句的上限（字）：带「最近进展」的回填只取首行（进度句本身），多任务合并句最长 100 字。 */
const CONTROL_LINE_MAX_CHARS = 120;

/** 回出去的口播文本 → control 行里的一句（首行、压空白、限长）。 */
export function controlLineOf(spoken: string): string {
  const first = (spoken.split('\n')[0] ?? '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(first);
  return chars.length <= CONTROL_LINE_MAX_CHARS ? first : `${chars.slice(0, CONTROL_LINE_MAX_CHARS - 1).join('')}…`;
}

/**
 * 前台查进度的留痕：查询形态「前台查进度（查询形态）：<进度句>」；路由判成 query「前台查进度（路由判定）：<进度句>——<判定依据>」
 * （依据 = 规则理由 + 判定来源，如「查进度 / 催促（规则判定，把握 0.92）」）。
 */
export function progressQueryControlText(spoken: string, via: 'query_form' | 'router', basis?: string): string {
  const line = controlLineOf(spoken);
  if (via === 'query_form') return `前台查进度（查询形态）：${line}`;
  return `前台查进度（路由判定）：${line}${basis !== undefined && basis !== '' ? `——${basis}` : ''}`;
}

/**
 * 到期没查的处置：spoken=已经由通知器递给前台；unsupported=语音通道不支持独立通知（v3 / realtime-plain / 总开关关）；
 * disabled=interaction.noticeOnUnqueriedProgress 关着；answered=提问前后前台刚收到过回填 / 通知（任务恰好收尾、结论正在念），
 * 不再补报免得撞车；repeated=同样的进度刚递给过前台（查询回填 / 上次补报），不再重复。
 */
export type UnqueriedOutcome = 'spoken' | 'unsupported' | 'disabled' | 'answered' | 'repeated';

/** 到期没查的 control 行：记录进度兜底发生情况，方便复盘。 */
export function unqueriedControlText(line: string, outcome: UnqueriedOutcome): string {
  const said = controlLineOf(line);
  switch (outcome) {
    case 'spoken':
      return `进度兜底补报：${said}`;
    case 'unsupported':
      return `进度兜底（语音通道不支持，仅记录）：${said}`;
    case 'disabled':
      return `进度兜底（补报开关已关，仅记录）：${said}`;
    case 'answered':
      return `进度兜底（前台刚收到回填，不再重复）：${said}`;
    case 'repeated':
      return `进度兜底（同内容刚递给过前台，不再重复）：${said}`;
  }
}

/** 补报通知正文（通知器再截到 ≤60 字）：口吻同主动进度的【后台进度】。 */
export function unqueriedNoticeText(line: string): string {
  return `【后台进度】${line}`;
}
