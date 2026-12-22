/**
 * 主动进度（interaction.proactiveProgress = standalone）：后台任务跑得久时，按时间节奏经文本通道（input.standalone）
 * 给语音模型一句有信息量的阶段进度，让长任务不至于「半天没动静」。句子与查进度共用 speakTaskProgress
 * （progress-report.ts：正在做什么 + 关键参数、最近发现、做了多少、已用多久），本模块只管节奏与撞车。
 *
 * 为什么按时间、不按步骤（2026-10-15 体验反馈「大量空白片段 / 后台执行时没有阶段性汇报」）：旧版每进入一个工具步骤报一句、
 * 会话内 20 秒节流——工具密集的任务一句接一句，一步跑两分钟（写网页、子智能体）或长推理时反而一句不报；而且默认关、
 * 句子只有「第2轮，正在联网搜索」。现在：
 * - 首报：任务开跑 firstDelayMs（默认 20 s）还没收尾、前台这段时间没听到它的进度；
 * - 之后：距前台上次听到它的进度（上一句主动进度 / 查询回填 / 补报）满一个间隔再报；间隔从 intervalMs（默认 40 s）起，
 *   每报一次 ×1.5，封顶 3 倍——任务越长报得越疏；
 * - 只在内容变了时报（内容键 = 进度句去掉用时）；内容一直没变但已沉默满两个间隔，照报一句（带用时，说明没卡死）；
 * - 不撞车：用户正在说 / 刚说完（quietAfterUserMs）、模型在说或回路不能说（canSpeak）、前台刚收到回填 / 通知
 *   （frontQuietMs，多半正在念结论）时顺延；任务在收尾（结论马上回）、在等用户回答 / 授权时 compose 回 undefined，过一会再看；
 *   会话内两句主动进度至少隔 minGapMs；
 * - 任务完成 / 失败 / 进入停止即撤（clearTask）；用户打断 → 所有任务顺延一个间隔（hush）；会话结束清空（clearAll）。
 *
 * 通道（红线 §14.8）：deliver 只在 adapter.textChannelSupported（standaloneEnabled × 方言支持）时真正发并回 true；
 * semantic-v3 / realtime-plain / 总开关关着时回 false——首报到点时经 onUnsupported 如实留痕（每任务一次），
 * 此后不再尝试；绝不借 tool_result 回填硬塞（无主回填会被掐会话，借未闭合管道会提前闭合它）。
 */

/** 一句候选主动进度：text = 念给前台的正文（不含标记与口播要求），key = 去掉用时的内容键。 */
export interface ProactiveLine {
  text: string;
  key: string;
}

/** 首报：任务开跑后多久还没收尾就报第一句。 */
export const PROACTIVE_PROGRESS_FIRST_MS = 20_000;
/** 两句主动进度（同一任务）的起始间隔；每报一次 ×1.5，封顶 3 倍。 */
export const PROACTIVE_PROGRESS_INTERVAL_MS = 40_000;
/** 用户最近一次出声后这么久内不插话。 */
export const PROACTIVE_QUIET_AFTER_USER_MS = 2_500;
/** 前台刚收到回填 / 通知（多半正在念）后这么久内不插话。 */
export const PROACTIVE_FRONT_QUIET_MS = 8_000;
/** 会话内两句主动进度（不论哪个任务）的最小间隔。 */
export const PROACTIVE_MIN_GAP_MS = 15_000;
/** 间隔增长倍数与封顶倍数。 */
const INTERVAL_GROWTH = 1.5;
const INTERVAL_CAP_FACTOR = 3;
/** 到点了但此刻不宜报（收尾中 / 在等用户 / 内容没变）：过这么久再看。 */
const RECHECK_MS = 10_000;
/** 回路此刻不能说（模型在说 / 用户在说）时的重试间隔。 */
const RETRY_MS = 1_000;

export interface ProactiveProgressOptions {
  /**
   * 现算这一刻的一句：undefined = 此刻不宜报（暂停 / 在收尾 / 在等用户），过一会再看；
   * null = 任务已不在（找不到 / 已结束 / 被删），不再跟踪（终态话题没送到时的兜底）。
   */
  compose: (taskId: string) => ProactiveLine | undefined | null;
  /** 递出一句：true = 已发；false = 通道不支持（只留痕，本任务此后不再尝试）。抛错按「这次没发成」处理。 */
  deliver: (taskId: string, line: ProactiveLine) => boolean;
  /** 通道不支持时的留痕（每任务一次）。 */
  onUnsupported?: (taskId: string, line: ProactiveLine) => void;
  /** 此刻回路能不能插话：后端就绪、没在停止 / 切换 / 接力、模型没在说。 */
  canSpeak: () => boolean;
  /** 用户最近一次出声的时刻（epoch ms；从没出声为 0）。 */
  lastUserVoiceAt: () => number;
  /** 前台最近一次收到回填 / 通知的时刻（epoch ms）；缺省不看。 */
  lastFrontInformedAt?: () => number;
  firstDelayMs?: number;
  intervalMs?: number;
  quietAfterUserMs?: number;
  frontQuietMs?: number;
  minGapMs?: number;
  now?: () => number;
}

interface TrackedTask {
  startedAt: number;
  /** 前台上次听到它的进度的时刻（主动进度 / 查询回填 / 补报）；还没听到过为 undefined。 */
  lastHeardAt?: number;
  /** 已报的句数（决定间隔）。 */
  reports: number;
  /** 上一句的内容键（没变不重复报）。 */
  lastKey?: string;
  /** 到点但不宜报时的下一次再看时刻。 */
  recheckAt?: number;
  /** 通道不支持：已留痕，不再尝试。 */
  unsupported?: boolean;
}

export class ProactiveProgress {
  private readonly tasks = new Map<string, TrackedTask>();
  private timer: NodeJS.Timeout | undefined;
  private lastSentAt = Number.NEGATIVE_INFINITY;
  private readonly now: () => number;
  private readonly firstDelayMs: number;
  private readonly intervalMs: number;
  private readonly quietAfterUserMs: number;
  private readonly frontQuietMs: number;
  private readonly minGapMs: number;

  constructor(private readonly options: ProactiveProgressOptions) {
    this.now = options.now ?? Date.now;
    this.firstDelayMs = Math.max(0, options.firstDelayMs ?? PROACTIVE_PROGRESS_FIRST_MS);
    this.intervalMs = Math.max(1_000, options.intervalMs ?? PROACTIVE_PROGRESS_INTERVAL_MS);
    this.quietAfterUserMs = options.quietAfterUserMs ?? PROACTIVE_QUIET_AFTER_USER_MS;
    this.frontQuietMs = options.frontQuietMs ?? PROACTIVE_FRONT_QUIET_MS;
    this.minGapMs = options.minGapMs ?? PROACTIVE_MIN_GAP_MS;
  }

  /** 在跟踪的任务数（测试 / 诊断用）。 */
  get tracked(): number {
    return this.tasks.size;
  }

  /** 开始跟踪一个任务（幂等；startedAt = 任务创建时刻）。 */
  track(taskId: string, startedAt: number): void {
    if (this.tasks.has(taskId)) return;
    this.tasks.set(taskId, { startedAt, reports: 0 });
    this.schedule();
  }

  /** 前台刚听到这个任务的进度（查询回填 / 补报 / 提问口播）：下一句主动进度从此刻起算一个间隔。 */
  heard(taskId: string): void {
    const state = this.tasks.get(taskId);
    if (state === undefined) return;
    state.lastHeardAt = this.now();
    this.schedule();
  }

  /** 用户打断：所有任务顺延一个间隔（刚被打断就再插话不合适），不忘掉任务。 */
  hush(): void {
    const now = this.now();
    for (const state of this.tasks.values()) state.lastHeardAt = Math.max(state.lastHeardAt ?? Number.NEGATIVE_INFINITY, now);
    this.schedule();
  }

  /** 任务完成 / 失败 / 进入停止：不再报（结论自有回填）。 */
  clearTask(taskId: string): void {
    if (!this.tasks.delete(taskId)) return;
    this.schedule();
  }

  /** 会话结束：全部作废。 */
  clearAll(): void {
    this.tasks.clear();
    this.cancelTimer();
  }

  /**
   * 回路状态变了（模型说完）：到点的马上再试，不等重试定时器。走 0 ms 定时器而不是同步 tick——调用方在 O5 下行事件里，
   * 现算进度句要读任务消息，不占事件处理的同步路径（红线 §14.1）。
   */
  kick(): void {
    if (this.tasks.size > 0) this.arm(0);
  }

  /** 第 reports 句之后的间隔：intervalMs 起，每报一次 ×1.5，封顶 3 倍。 */
  private intervalFor(reports: number): number {
    return Math.min(this.intervalMs * INTERVAL_GROWTH ** Math.max(0, reports - 1), this.intervalMs * INTERVAL_CAP_FACTOR);
  }

  private dueAt(state: TrackedTask): number {
    if (state.unsupported === true) return Number.POSITIVE_INFINITY;
    let due = state.startedAt + this.firstDelayMs;
    if (state.lastHeardAt !== undefined) due = Math.max(due, state.lastHeardAt + this.intervalFor(state.reports));
    if (state.recheckAt !== undefined) due = Math.max(due, state.recheckAt);
    return due;
  }

  private tick(): void {
    this.cancelTimer();
    const now = this.now();
    const due = [...this.tasks.entries()]
      .map(([taskId, state]) => ({ taskId, state, at: this.dueAt(state) }))
      .filter((item) => item.at <= now)
      .sort((a, b) => a.at - b.at);
    if (due.length === 0) {
      this.schedule();
      return;
    }
    const waitGap = this.lastSentAt + this.minGapMs - now;
    const waitUser = this.options.lastUserVoiceAt() + this.quietAfterUserMs - now;
    const waitFront = (this.options.lastFrontInformedAt?.() ?? Number.NEGATIVE_INFINITY) + this.frontQuietMs - now;
    if (waitGap > 0 || waitUser > 0 || waitFront > 0 || !this.options.canSpeak()) {
      this.arm(Math.max(waitGap, waitUser, waitFront, RETRY_MS));
      return;
    }
    for (const { taskId, state } of due) {
      let line: ProactiveLine | undefined | null;
      try {
        line = this.options.compose(taskId);
      } catch {
        line = undefined; // 旁路纪律：算不出来就当此刻不宜报
      }
      if (line === null) {
        this.tasks.delete(taskId);
        continue;
      }
      const silentFor = now - (state.lastHeardAt ?? state.startedAt);
      if (line === undefined || (line.key === state.lastKey && silentFor < 2 * this.intervalFor(state.reports))) {
        state.recheckAt = now + RECHECK_MS;
        continue;
      }
      let delivered: boolean;
      try {
        delivered = this.options.deliver(taskId, line);
      } catch {
        state.recheckAt = now + RECHECK_MS; // 发送失败（连接刚断）：过一会再看，不算一句
        continue;
      }
      if (!delivered) {
        state.unsupported = true;
        try {
          this.options.onUnsupported?.(taskId, line);
        } catch {
          // 留痕失败不反噬
        }
        continue;
      }
      state.reports += 1;
      state.lastHeardAt = now;
      state.lastKey = line.key;
      state.recheckAt = undefined;
      this.lastSentAt = now;
      break; // 一次只报一句（多任务靠 minGapMs 错开）
    }
    this.schedule();
  }

  /** 按最早的到点时刻挂定时器（没有在跟踪的任务就不挂）。 */
  private schedule(): void {
    let next = Number.POSITIVE_INFINITY;
    for (const state of this.tasks.values()) next = Math.min(next, this.dueAt(state));
    if (!Number.isFinite(next)) {
      this.cancelTimer();
      return;
    }
    this.arm(Math.max(0, next - this.now()));
  }

  private arm(ms: number): void {
    this.cancelTimer();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.tick();
    }, ms);
    this.timer.unref?.();
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

/**
 * 经文本通道发给语音模型的那句：【后台进度】+ 能直接念的进度句 + 口播要求（2026-10-13 v4 真机实测模型会把这种事件念出来；
 * gpt-live 方言按 origin=progress 译成 thinking.append，只进上下文——那里的【…】标记由方言去掉）。
 */
export function proactiveStandaloneText(line: string, locale: 'zh' | 'en' = 'zh'): string {
  return locale === 'en'
    ? `【后台进度】${line} If it helps, tell the user in one short sentence; don't interrupt them.`
    : `【后台进度】${line}需要时用一句话简短告诉用户，不要打断用户。`;
}
