/**
 * 任务过程 / 会话转写的保留期清理（brain.eventRetentionDays，默认 30 天）。
 *
 * 删什么（按「单元」整体判断，不按行）：
 * - 有会话归属的行以**会话**为单元：会话的最后活动时间（sessions.updated_at、本会话最新一行任务事件 / 转写的时刻
 *   取最晚）早于截止时刻，才把它在两张表里的行整段删掉——跨过截止日期的长会话不会被删成只剩后半段；
 * - 无会话归属的任务事件（对外 API 任务）以**任务**为单元：最新一条事件早于截止时刻才整段删；
 * - 「保留」的会话（sessions.pinned=1）与本进程里还开着的会话（task-session 的实时状态）一律不删；
 * - 单任务事件超过上限的 1.1 倍（默认 2200 条，滞回）才裁，裁回最新的上限条数（默认 2000）；保留会话的任务不裁。
 *
 * 怎么删（每一拍的耗时上限要真实成立）：
 * - 候选发现不扫行：在 (session_id, id) / (task_id, seq) 索引上按键跳着走，每个会话 / 任务一次 O(log n) 定位，
 *   判定所需的「最新一行」「最旧一条」也都是索引端点查找；游标在同一轮的各拍之间保留——保留会话、没到期的会话
 *   每轮只判一次，不会每批重扫它们的老行；判定不用 NOT IN 子查询（sessions 里混进 NULL id 也不会让清理静默失效）；
 * - 删除分批（DELETE … WHERE id IN (SELECT id … LIMIT n)），每批行数按实测的每行耗时和剩余预算自适应，
 *   批与批、候选与候选之间都看时限；WAL 落盘（checkpoint）由拍子自己「删一批落一批」、计入预算（见 step）；
 * - 「删完」只看还有没有没看过的候选，与这一拍超没超时无关。
 *
 * 时机：启动后稍候跑一次（等 task-session 把上次进程遗留的会话收口），之后每日一次；遇到进行中的语音会话
 * （task-session 实时状态，不看库里的 status——库里的 active 可能是没收口的僵尸）或后台任务就推迟 10 分钟再试
 * （红线 1：清理绝不和音频时钟抢）。一拍 ≤200ms，没删完 1 秒后接着删。
 * 连续忙满 24 小时（常驻会话）改低预算分拍：单拍 ≤20ms、每批 ≤500 行，每秒一拍直到删完——不让库无界增长。
 * 一拍抛错不算删完：丢掉这一轮的游标，10 分钟后重来（强制模式的「忙满一天」计时不清零）。
 */
import type Database from 'better-sqlite3';
import { Context } from 'cordis';
import {
  BRAIN_TASK_EVENTS_PER_TASK_MAX,
  PERSIST_RETENTION_BATCH_ROWS,
  PERSIST_RETENTION_BUDGET_MS,
  PERSIST_RETENTION_FORCE_AFTER_MS,
  PERSIST_RETENTION_INTERVAL_MS,
  PERSIST_RETENTION_LOW_BATCH_ROWS,
  PERSIST_RETENTION_LOW_BUDGET_MS,
  PERSIST_RETENTION_RETRY_MS,
} from '../../constants';
// 类型侧引入以激活 Context 模块增强（ctx.get('taskSession') 取会话实时状态）
import type {} from '../task-session';

const MS_PER_DAY = 86_400_000;
/** 启动后首轮清理的延迟（ms）：让插件装载与会话收口先完成。 */
const STARTUP_DELAY_MS = 15_000;
/** 一轮没删完时，下一拍的间隔（ms）。 */
const CONTINUE_DELAY_MS = 1_000;
/** 单任务裁剪的滞回：超过上限的这个倍数才裁（默认 2000 × 1.1 = 2200），裁回上限。 */
export const PER_TASK_TRIM_TRIGGER_RATIO = 1.1;
/** 自适应批量：每行删除（含这批的 WAL 落盘）耗时的初始估计（ms；偏保守——冷缓存下带溢出页的大行实测约 40µs/行）。 */
const INITIAL_DELETE_MS_PER_ROW = 0.05;
/** 估计值的下限（ms/行）：一次异常快的批次不至于把下一批放大到吃掉整拍预算。 */
const MIN_DELETE_MS_PER_ROW = 0.002;
/** 一批至少删这么多行（不超过 batchRows），保证每批都有实际进展。 */
const MIN_BATCH_ROWS = 16;
/** 一批按剩余预算的这个比例估算行数（给估计误差留余量）。 */
const BATCH_BUDGET_SHARE = 0.5;
/** 每行耗时估计往快的方向跟的速度（变慢则立即采信）。 */
const ESTIMATE_DECAY = 0.3;
/**
 * 停顿余量的衰减（每做完一件事乘一次）：冷缓存时一批删除会撞上几毫秒、与行数无关的读盘停顿，
 * 余量记着近来「实际比预计多出的」最大值，拍尾留出这么多时间不再开新活，偶发一次的停顿则慢慢淡出。
 */
const STALL_DECAY = 0.97;

export interface PruneResult {
  taskEvents: number;
  transcripts: number;
  /** false = 这一拍到了时限、还有没看过的候选（调度器会接着跑）。 */
  complete: boolean;
}

export interface PruneOptions {
  retentionDays: number;
  now?: number;
  /** 单任务保留条数（默认 2000）。 */
  perTaskMax?: number;
  /** 单任务超过多少条才裁（默认上限 × 1.1，至少上限 + 1）。 */
  perTaskTrigger?: number;
  batchRows?: number;
  budgetMs?: number;
  /** 本进程里还开着的会话（实时状态；缺省视为没有）。开着的会话不删。 */
  isLive?: (sessionId: string) => boolean;
}

/** 任务事件清理参数（同 PruneOptions；deadline 给了就沿用调用方的单轮时间预算）。 */
export interface TaskEventPruneOptions extends PruneOptions {
  deadline?: number;
}

/** 单任务裁剪的触发条数：上限 × 1.1（向下取整），且至少比上限多 1 条。 */
export function perTaskTrimTrigger(perTaskMax: number): number {
  return Math.max(perTaskMax + 1, Math.floor(perTaskMax * PER_TASK_TRIM_TRIGGER_RATIO));
}

type Phase = 'eventSessions' | 'tasks' | 'transcriptSessions' | 'done';

interface SessionVerdict {
  pinned: boolean;
  /** 整段到期：可以删这个会话在两张表里的全部行。 */
  expired: boolean;
}

interface PendingDelete {
  statement: Database.Statement;
  /** 这个单元还有没有没删的行（一次索引定位；时限到时用它判「删完没有」）。 */
  remains: Database.Statement;
  params: unknown[];
  table: 'events' | 'transcripts';
}

const SQL = {
  firstEventSession: 'SELECT session_id AS k FROM brain_task_events WHERE session_id IS NOT NULL ORDER BY session_id LIMIT 1',
  nextEventSession: 'SELECT session_id AS k FROM brain_task_events WHERE session_id > ? ORDER BY session_id LIMIT 1',
  firstTask: 'SELECT task_id AS k FROM brain_task_events ORDER BY task_id LIMIT 1',
  nextTask: 'SELECT task_id AS k FROM brain_task_events WHERE task_id > ? ORDER BY task_id LIMIT 1',
  firstTranscriptSession: 'SELECT session_id AS k FROM session_transcript ORDER BY session_id LIMIT 1',
  nextTranscriptSession: 'SELECT session_id AS k FROM session_transcript WHERE session_id > ? ORDER BY session_id LIMIT 1',
  sessionRow: 'SELECT pinned, updated_at FROM sessions WHERE id = ?',
  lastEventOfSession: 'SELECT ts FROM brain_task_events WHERE session_id = ? ORDER BY id DESC LIMIT 1',
  lastTranscriptOfSession: 'SELECT ts FROM session_transcript WHERE session_id = ? ORDER BY id DESC LIMIT 1',
  taskHead: 'SELECT seq, ts, session_id FROM brain_task_events WHERE task_id = ? ORDER BY seq DESC LIMIT 1',
  taskTail: 'SELECT seq FROM brain_task_events WHERE task_id = ? ORDER BY seq ASC LIMIT 1',
  taskSeqFromTop: 'SELECT seq FROM brain_task_events WHERE task_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?',
  deleteEventsOfSession: 'DELETE FROM brain_task_events WHERE id IN (SELECT id FROM brain_task_events WHERE session_id = ? LIMIT ?)',
  deleteEventsOfTask: 'DELETE FROM brain_task_events WHERE id IN (SELECT id FROM brain_task_events WHERE task_id = ? LIMIT ?)',
  trimTask:
    'DELETE FROM brain_task_events WHERE id IN (SELECT id FROM brain_task_events WHERE task_id = ? AND seq < ? ORDER BY seq LIMIT ?)',
  deleteTranscriptsOfSession:
    'DELETE FROM session_transcript WHERE id IN (SELECT id FROM session_transcript WHERE session_id = ? LIMIT ?)',
  eventsOfSessionRemain: 'SELECT 1 FROM brain_task_events WHERE session_id = ? LIMIT 1',
  eventsOfTaskRemain: 'SELECT 1 FROM brain_task_events WHERE task_id = ? LIMIT 1',
  trimRemains: 'SELECT 1 FROM brain_task_events WHERE task_id = ? AND seq < ? LIMIT 1',
  transcriptsOfSessionRemain: 'SELECT 1 FROM session_transcript WHERE session_id = ? LIMIT 1',
} as const;

type Statements = Record<keyof typeof SQL, Database.Statement>;

export interface RetentionPassOptions {
  /** 截止时刻（ms）：最后活动早于它的单元整段删除。 */
  cutoff: number;
  perTaskMax?: number;
  perTaskTrigger?: number;
  /** false = 只清任务事件（会话转写不动）。 */
  includeTranscripts?: boolean;
  isLive?: (sessionId: string) => boolean;
}

/**
 * 一轮清理（有状态）：按「事件里的会话 → 任务（无会话归属的到期 + 单任务上限）→ 转写里的会话」三段走，
 * 游标、会话判定缓存、删到一半的单元都留在对象里，step() 每调用一次推进到时限为止。
 */
export class RetentionPass {
  private phase: Phase = 'eventSessions';
  private cursor: string | undefined;
  private pending: PendingDelete | undefined;
  private readonly verdicts = new Map<string, SessionVerdict>();
  private readonly stmts: Statements;
  private readonly perTaskMax: number;
  private readonly trigger: number;
  /** 每行删除（含落盘）耗时的估计（ms），决定下一批删多少行。 */
  private msPerRow = INITIAL_DELETE_MS_PER_ROW;
  /** 停顿余量（ms）：近来一批删除实际比预计多花的最大值（衰减中），拍尾留出来不开新活。 */
  private stallMs = 0;
  /** 库是 WAL 模式（内存库 / 回滚日志模式没有 checkpoint 一说）。 */
  private readonly wal: boolean;

  constructor(
    private readonly db: Database.Database,
    private readonly options: RetentionPassOptions,
  ) {
    const includeTranscripts = options.includeTranscripts !== false;
    const stmts: Partial<Statements> = {};
    for (const key of Object.keys(SQL) as Array<keyof typeof SQL>) {
      try {
        stmts[key] = db.prepare(SQL[key]);
      } catch (error) {
        // 只清任务事件时转写表可以不在（残缺库）：会话判定少一个来源；其余语句缺表照常抛给调用方
        if (includeTranscripts || !/Transcript/.test(key)) throw error;
      }
    }
    this.stmts = stmts as Statements;
    this.wal = String(db.pragma('journal_mode', { simple: true })).toLowerCase() === 'wal';
    this.perTaskMax = options.perTaskMax ?? BRAIN_TASK_EVENTS_PER_TASK_MAX;
    this.trigger = options.perTaskTrigger ?? perTaskTrimTrigger(this.perTaskMax);
  }

  get done(): boolean {
    return this.phase === 'done';
  }

  /**
   * 推进到 deadline（ms 时间戳）。每次至少做一件事（一次定位 + 判定，或删一批）；
   * untilProgress=true 时至少删掉一批或走完整轮才看时限（无状态调用方每次从头来，用它保证不原地打转）。
   *
   * WAL 落盘也算进这一拍：删除会攒下大量 WAL 帧，默认的自动 checkpoint（满 1000 页）会在某次提交里突然
   * 落盘几 MB——实测正是它把 20ms 的拍子拖到 100ms+。所以拍内关掉自动 checkpoint，改成「删一批、落一批」：
   * 拍首先落掉别的写入攒下的帧，之后每批删完立即 PASSIVE checkpoint（不等读者），落盘耗时跟着这一批计入预算、
   * 一起估下一批的大小；拍子结束恢复原设置——WAL 不会越攒越多，也不会把落盘甩给音频链路上的下一次写入。
   */
  step(deadline: number, batchRows: number, untilProgress = false): PruneResult {
    let taskEvents = 0;
    let transcripts = 0;
    let worked = false;
    let deleted = false;
    // 拍内一律用单调时钟（Date.now() 只有毫秒精度）；deadline 是调用方给的墙钟时间戳
    const end = performance.now() + (deadline - Date.now());
    const restoreCheckpoint = this.suspendAutoCheckpoint();
    try {
      this.checkpoint();
      while (this.phase !== 'done') {
        // 剩下的时间不够「两倍停顿余量 + 最小一批」就不再开新活：冷缓存下的读盘停顿忽大忽小，留双份才压得住
        const remaining = end - performance.now();
        const outOfTime = remaining <= 2 * this.stallMs + this.msPerRow * MIN_BATCH_ROWS;
        if (worked && (!untilProgress || deleted) && outOfTime) {
          // 时限到了：「删完没有」看还有没有没看过的候选（几次索引端点查找），不看这一拍超没超时
          if (this.nothingLeft()) this.enter('done');
          return { taskEvents, transcripts, complete: this.done };
        }
        worked = true;
        const pending = this.pending;
        if (pending !== undefined) {
          const removed = this.deleteBatch(pending, end, batchRows);
          if (pending.table === 'events') taskEvents += removed;
          else transcripts += removed;
          deleted = true;
          continue;
        }
        this.advance();
      }
      return { taskEvents, transcripts, complete: true };
    } finally {
      try {
        restoreCheckpoint?.();
      } catch {
        // 库已关闭等：没有可恢复的
      }
    }
  }

  /** 拍内关掉自动 checkpoint，返回恢复原设置的函数（非 WAL 库什么都不做）。 */
  private suspendAutoCheckpoint(): (() => void) | undefined {
    if (!this.wal) return undefined;
    const previous = Number(this.db.pragma('wal_autocheckpoint', { simple: true }));
    this.db.pragma('wal_autocheckpoint = 0');
    return () => {
      this.db.pragma(`wal_autocheckpoint = ${Number.isFinite(previous) ? previous : 1000}`);
    };
  }

  /** 把 WAL 里能落的帧落掉（PASSIVE：不等读者、不阻塞写者）。 */
  private checkpoint(): void {
    if (this.wal) this.db.pragma('wal_checkpoint(PASSIVE)');
  }

  /**
   * 删一批并把这批产生的 WAL 帧落盘（行数按剩余预算自适应）；删不满一批 = 这个单元删完了。
   * 每行耗时估计含落盘、偏保守：变慢立即采信，变快慢慢跟（一次偶发的快批不至于把下一批放大到吃掉整拍预算）。
   */
  private deleteBatch(pending: PendingDelete, end: number, batchRows: number): number {
    const started = performance.now();
    const usable = Math.max(0, end - started - this.stallMs);
    const fit = Math.floor((usable * BATCH_BUDGET_SHARE) / this.msPerRow);
    const limit = Math.max(1, Math.min(batchRows, Math.max(MIN_BATCH_ROWS, fit)));
    const expectedPerRow = this.msPerRow;
    const removed = pending.statement.run(...pending.params, limit).changes;
    if (removed > 0) this.checkpoint();
    const elapsed = performance.now() - started;
    if (removed > 0) {
      const sample = Math.max(MIN_DELETE_MS_PER_ROW, elapsed / removed);
      this.msPerRow = sample > this.msPerRow ? sample : this.msPerRow * (1 - ESTIMATE_DECAY) + sample * ESTIMATE_DECAY;
    }
    this.stallMs = Math.max(elapsed - Math.max(removed, 1) * expectedPerRow, this.stallMs * STALL_DECAY);
    if (removed < limit) this.pending = undefined;
    return removed;
  }

  /** 定位下一个候选并判定（可能挂上一个待删单元）；当前段没有候选了就进下一段。 */
  private advance(): void {
    switch (this.phase) {
      case 'eventSessions': {
        const sessionId = this.nextKey(this.stmts.firstEventSession, this.stmts.nextEventSession);
        if (sessionId === undefined) return this.enter('tasks');
        if (this.verdict(sessionId).expired) {
          this.pending = { statement: this.stmts.deleteEventsOfSession, remains: this.stmts.eventsOfSessionRemain, params: [sessionId], table: 'events' };
        }
        return;
      }
      case 'tasks': {
        const taskId = this.nextKey(this.stmts.firstTask, this.stmts.nextTask);
        if (taskId === undefined) return this.enter(this.options.includeTranscripts === false ? 'done' : 'transcriptSessions');
        this.judgeTask(taskId);
        return;
      }
      case 'transcriptSessions': {
        const sessionId = this.nextKey(this.stmts.firstTranscriptSession, this.stmts.nextTranscriptSession);
        if (sessionId === undefined) return this.enter('done');
        if (this.verdict(sessionId).expired) {
          this.pending = {
            statement: this.stmts.deleteTranscriptsOfSession,
            remains: this.stmts.transcriptsOfSessionRemain,
            params: [sessionId],
            table: 'transcripts',
          };
        }
        return;
      }
      case 'done':
        return;
    }
  }

  /** 没有删到一半的单元，当前段与后面各段也都没有没看过的键了（只窥探，不挪游标）。 */
  private nothingLeft(): boolean {
    if (this.pending !== undefined) {
      // 上一批恰好删满一批：再看一眼这个单元还有没有剩
      if (this.pending.remains.get(...this.pending.params) !== undefined) return false;
      this.pending = undefined;
    }
    const peek = (first: Database.Statement | undefined, next: Database.Statement | undefined, cursor: string | undefined): boolean =>
      first !== undefined && next !== undefined && (cursor === undefined ? first.get() : next.get(cursor)) !== undefined;
    const order: Phase[] = ['eventSessions', 'tasks', ...(this.options.includeTranscripts === false ? [] : (['transcriptSessions'] as Phase[]))];
    for (const phase of order.slice(Math.max(0, order.indexOf(this.phase)))) {
      const cursor = phase === this.phase ? this.cursor : undefined;
      const [first, next] =
        phase === 'eventSessions'
          ? [this.stmts.firstEventSession, this.stmts.nextEventSession]
          : phase === 'tasks'
            ? [this.stmts.firstTask, this.stmts.nextTask]
            : [this.stmts.firstTranscriptSession, this.stmts.nextTranscriptSession];
      if (peek(first, next, cursor)) return false;
    }
    return true;
  }

  private enter(phase: Phase): void {
    this.phase = phase;
    this.cursor = undefined;
  }

  /** 索引上的下一个不同键（跳着走，不扫行）。 */
  private nextKey(first: Database.Statement, next: Database.Statement): string | undefined {
    const row = (this.cursor === undefined ? first.get() : next.get(this.cursor)) as { k: unknown } | undefined;
    if (row === undefined || typeof row.k !== 'string') return undefined;
    this.cursor = row.k;
    return row.k;
  }

  /** 单任务：无会话归属的整段到期删；否则看单任务上限（保留会话 / 整段到期的会话不在这里管）。 */
  private judgeTask(taskId: string): void {
    const head = this.stmts.taskHead.get(taskId) as { seq: number; ts: number; session_id: string | null } | undefined;
    if (head === undefined) return;
    if (head.session_id === null) {
      if (head.ts < this.options.cutoff) {
        this.pending = { statement: this.stmts.deleteEventsOfTask, remains: this.stmts.eventsOfTaskRemain, params: [taskId], table: 'events' };
        return;
      }
    } else {
      const verdict = this.verdict(head.session_id);
      if (verdict.pinned || verdict.expired) return;
    }
    // 单任务上限（滞回）：seq 区间撑不到触发线就一定没超，免得逐条数；区间超了再精确确认
    const tail = this.stmts.taskTail.get(taskId) as { seq: number } | undefined;
    if (tail === undefined || head.seq - tail.seq + 1 <= this.trigger) return;
    if (this.stmts.taskSeqFromTop.get(taskId, this.trigger) === undefined) return;
    const keepFrom = this.stmts.taskSeqFromTop.get(taskId, this.perTaskMax - 1) as { seq: number } | undefined;
    if (keepFrom === undefined) return;
    this.pending = { statement: this.stmts.trimTask, remains: this.stmts.trimRemains, params: [taskId, keepFrom.seq], table: 'events' };
  }

  /** 会话判定（本轮缓存）：保留 / 还开着的不删；最后活动早于截止时刻才算整段到期。 */
  private verdict(sessionId: string): SessionVerdict {
    const cached = this.verdicts.get(sessionId);
    if (cached !== undefined) return cached;
    const row = this.stmts.sessionRow.get(sessionId) as { pinned: number | null; updated_at: number | null } | undefined;
    const pinned = row?.pinned === 1;
    let expired = false;
    if (!pinned && this.options.isLive?.(sessionId) !== true) {
      let last = typeof row?.updated_at === 'number' ? row.updated_at : Number.NEGATIVE_INFINITY;
      const event = this.stmts.lastEventOfSession.get(sessionId) as { ts: number } | undefined;
      if (event !== undefined && event.ts > last) last = event.ts;
      // 转写表缺席（只清任务事件的残缺库）时少这一个来源
      const transcript = (this.stmts.lastTranscriptOfSession as Database.Statement | undefined)?.get(sessionId) as { ts: number } | undefined;
      if (transcript !== undefined && transcript.ts > last) last = transcript.ts;
      expired = last < this.options.cutoff;
    }
    const verdict = { pinned, expired };
    this.verdicts.set(sessionId, verdict);
    return verdict;
  }
}

function passOptions(options: PruneOptions, includeTranscripts: boolean): RetentionPassOptions {
  const now = options.now ?? Date.now();
  return {
    cutoff: now - options.retentionDays * MS_PER_DAY,
    includeTranscripts,
    ...(options.perTaskMax !== undefined ? { perTaskMax: options.perTaskMax } : {}),
    ...(options.perTaskTrigger !== undefined ? { perTaskTrigger: options.perTaskTrigger } : {}),
    ...(options.isLive !== undefined ? { isLive: options.isLive } : {}),
  };
}

/**
 * 任务事件：到期删除 + 单任务上限（保留会话豁免），无状态单拍：每次从头走一轮，至少删掉一批或走完才看时限。
 * 返回删除行数与是否删完。
 */
export function pruneTaskEventRows(db: Database.Database, options: TaskEventPruneOptions): { deleted: number; complete: boolean } {
  const deadline = options.deadline ?? Date.now() + (options.budgetMs ?? PERSIST_RETENTION_BUDGET_MS);
  const result = new RetentionPass(db, passOptions(options, false)).step(deadline, options.batchRows ?? PERSIST_RETENTION_BATCH_ROWS, true);
  return { deleted: result.taskEvents, complete: result.complete };
}

/** 一轮清理（任务事件 + 会话转写；无状态单拍，语义同上；表不存在 / 库已关闭时抛错由调用方处理）。 */
export function prunePersistedEvents(db: Database.Database, options: PruneOptions): PruneResult {
  const deadline = Date.now() + (options.budgetMs ?? PERSIST_RETENTION_BUDGET_MS);
  return new RetentionPass(db, passOptions(options, true)).step(deadline, options.batchRows ?? PERSIST_RETENTION_BATCH_ROWS, true);
}

export interface PersistRetentionOptions {
  /** 保留天数（现取：配置中心热生效）。 */
  retentionDays: () => number;
  /** 是否有进行中的后台任务。 */
  busyTasks: () => boolean;
}

/** 调度器：启动后一轮 + 每日一轮；忙时推迟、超预算分拍续跑（游标跨拍保留）；全程吞错（清理是旁路）。 */
export class PersistRetention {
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** 连续忙的起点（空闲一次即清；忙满 24 小时转低预算分拍）。 */
  private busySince: number | undefined;
  /** 进行中的一轮：没删完时下一拍从游标接着走；删完 / 抛错即丢弃。 */
  private pass: RetentionPass | undefined;

  constructor(
    private readonly ctx: Context,
    private readonly options: PersistRetentionOptions,
  ) {
    ctx.on('dispose', () => this.stop());
  }

  start(): void {
    this.schedule(STARTUP_DELAY_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.pass = undefined;
  }

  /** 本进程里还开着的会话（task-session 实时状态；task-session 缺席 = 没有语音会话）。 */
  private liveSessionIds(): string[] {
    try {
      return this.ctx.get('taskSession')?.liveSessionIds() ?? [];
    } catch {
      return [];
    }
  }

  /** 有进行中的语音会话（实时状态，不看库里的 status）或后台任务。 */
  busy(): boolean {
    return this.options.busyTasks() || this.liveSessionIds().length > 0;
  }

  /** 立即跑一拍（不看忙闲、不续上调度器的游标；测试与手动触发用；tuning 覆盖单拍预算 / 批量）。库缺席返回 undefined。 */
  runOnce(now?: number, tuning: { budgetMs?: number; batchRows?: number } = {}): PruneResult | undefined {
    const db = this.ctx.sqlite?.db;
    if (db === undefined) return undefined;
    return prunePersistedEvents(db, {
      retentionDays: this.options.retentionDays(),
      ...(now !== undefined ? { now } : {}),
      ...tuning,
      isLive: this.isLive,
    });
  }

  private readonly isLive = (sessionId: string): boolean => {
    try {
      return this.ctx.get('taskSession')?.isLive(sessionId) === true;
    } catch {
      return false;
    }
  };

  private schedule(delayMs: number): void {
    if (this.stopped) return;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), delayMs);
    this.timer.unref?.();
  }

  private tick(): void {
    this.timer = null;
    if (this.stopped) return;
    let forced = false;
    if (this.busy()) {
      const now = Date.now();
      this.busySince ??= now;
      if (now - this.busySince < PERSIST_RETENTION_FORCE_AFTER_MS) {
        this.schedule(PERSIST_RETENTION_RETRY_MS);
        return;
      }
      forced = true; // 忙满一整天：低预算分拍清理
    } else {
      this.busySince = undefined;
    }
    const budgetMs = forced ? PERSIST_RETENTION_LOW_BUDGET_MS : PERSIST_RETENTION_BUDGET_MS;
    const batchRows = forced ? PERSIST_RETENTION_LOW_BATCH_ROWS : PERSIST_RETENTION_BATCH_ROWS;
    let result: PruneResult;
    try {
      const deadline = Date.now() + budgetMs;
      const db = this.ctx.sqlite?.db;
      if (db === undefined) {
        this.schedule(PERSIST_RETENTION_RETRY_MS);
        return;
      }
      this.pass ??= new RetentionPass(db, {
        cutoff: Date.now() - this.options.retentionDays() * MS_PER_DAY,
        isLive: this.isLive,
      });
      result = this.pass.step(deadline, batchRows);
    } catch {
      // 旁路纪律：吞掉；但抛错不等于删完——丢掉这一轮的游标，10 分钟后重来，
      // 强制模式的「忙满一天」计时也不清零（否则会再等一整天才重试）
      this.pass = undefined;
      this.schedule(PERSIST_RETENTION_RETRY_MS);
      return;
    }
    if (!result.complete) {
      this.schedule(CONTINUE_DELAY_MS);
      return;
    }
    this.pass = undefined;
    if (forced) this.busySince = Date.now(); // 本轮强制清完：再忙满一天才强制下一轮
    this.schedule(forced ? PERSIST_RETENTION_RETRY_MS : PERSIST_RETENTION_INTERVAL_MS);
  }
}
