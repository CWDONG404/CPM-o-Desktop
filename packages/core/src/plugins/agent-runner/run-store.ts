/**
 * 子智能体运行的持久化（executor_runs 的 agent_* 列）：每次 run_agent 一行，id = 运行 id（ar_xxxxxxxx）。
 *
 * - 受理即落一行（排队中也算，driver=agent-runner 占位：执行器的审计查询不返回它）；CLI 进程起来后，executor 的审计按同一 id
 *   upsert 进这行（真实驱动 / 命令行 / 退出码 / 输出开头），agent_* 列只由这里写——两边各管各的列，互不覆盖；
 * - 列按存在性补（不占 user_version，与 executor 的存活组列同口径），老库直接可用；
 * - 升级前写入的旧行（agent_profile 为空）按命令行推断档位，只读展示（legacy）；
 * - 启动时把「上次 CPM-o Desktop 意外退出时还没结束」的行标成 interrupted（登记它的宿主进程还活着的除外——那是另一个实例在跑）。
 * 旁路纪律：库不可用 / 写失败只丢这一条，不反噬运行。
 */
import fs from 'node:fs';
import type Database from 'better-sqlite3';
import type { AgentRunCancelInfo, AgentRunOrigin, AgentRunStats, AgentRunStatus, AgentRunTaskCounts } from '@cpmo/protocol';
import { EXEC_AGENT_PENDING_DRIVER } from '../../constants';

/** executor_runs 上补的列（顺序即补列顺序）。session_id = 所属会话；agent_session_id = CLI 自己的会话（续接用）。 */
export const AGENT_RUN_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['agent_profile', 'TEXT'],
  ['session_id', 'TEXT'],
  ['agent_status', 'TEXT'],
  ['agent_task', 'TEXT'],
  ['agent_workdir', 'TEXT'],
  ['agent_session_id', 'TEXT'],
  ['agent_result', 'TEXT'],
  ['agent_error', 'TEXT'],
  ['agent_started_at', 'INTEGER'],
  ['agent_ended_at', 'INTEGER'],
  ['agent_last_progress', 'TEXT'],
  ['agent_last_progress_at', 'INTEGER'],
  ['agent_host_pid', 'INTEGER'],
  ['agent_meta', 'TEXT'],
];

/** 不常查询的附带信息（JSON 存 agent_meta）。 */
export interface AgentRunMeta {
  label?: string;
  driver?: string;
  mode?: string;
  policy?: string;
  workdirAbs?: string;
  logPath?: string;
  usage?: { inputTokens?: number; outputTokens?: number; costUsd?: number };
  notes?: string[];
  cancel?: AgentRunCancelInfo;
  resumedFrom?: string;
  /** 结果正文入库时被截断过。 */
  resultTruncated?: boolean;
  /** 收尾时的进度时间线（最近若干条，旧→新；意外中断的运行没有，只剩 agent_last_progress）。 */
  timeline?: Array<{ at: number; text: string }>;
  /** 委派上下文（受理时写入）。 */
  origin?: AgentRunOrigin;
  /** 工具调用 / 失败 / 进度计数（收尾时写入）。 */
  stats?: AgentRunStats;
}

/** 库里的一行（新行 + 旧行统一形状）。 */
export interface StoredAgentRun {
  runId: string;
  taskId: string;
  profile: string;
  sessionId?: string;
  status: AgentRunStatus;
  task: string;
  workdir?: string;
  agentSessionId?: string;
  result?: string;
  error?: string;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  lastProgress?: { at: number; text: string };
  hostPid?: number;
  meta: AgentRunMeta;
  /** 所属后台任务的请求原文（JOIN brain_tasks；表不在 / 任务不在台账里时缺省）。 */
  taskRequest?: string;
  exitCode: number | null;
  /** 旧行：executor 记的进程用时。 */
  execDurationMs: number;
  /** executor 审计的命令行（已脱敏）。 */
  cmd: string;
  legacy?: boolean;
}

interface Row {
  id: string;
  task_id: string;
  cmd: string;
  exit_code: number | null;
  duration_ms: number;
  created_at: number;
  agent_profile: string | null;
  session_id: string | null;
  agent_status: string | null;
  agent_task: string | null;
  agent_workdir: string | null;
  agent_session_id: string | null;
  agent_result: string | null;
  agent_error: string | null;
  agent_started_at: number | null;
  agent_ended_at: number | null;
  agent_last_progress: string | null;
  agent_last_progress_at: number | null;
  agent_host_pid: number | null;
  agent_meta: string | null;
  /** JOIN brain_tasks.request（brain_tasks 表不在时该列缺省）。 */
  task_request?: string | null;
}

const STATUSES = new Set<AgentRunStatus>(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'timeout', 'interrupted']);
const ACTIVE_SQL = "('queued','running')";

/** 旧行（升级前写入）的命令行特征 → 档位：只认各驱动生成的启动形状（brain 的 shell 工具随手跑的 `claude --help` 不算）。 */
const LEGACY_SIGNATURES: ReadonlyArray<readonly [RegExp, string]> = [
  [/claude-agent-acp/, 'claude'],
  [/codex-acp/, 'codex'],
  [/(?:^|[/\s])claude\s+-p(?:\s|$)/, 'claude'],
  [/(?:^|[/\s])codex\s+exec\s/, 'codex'],
  [/(?:^|[/\s])grok\s.*(?:\sagent\s.*\sstdio(?:\s|$)|--output-format\s+streaming-messages-json)/, 'grok'],
  [/(?:^|[/\s])opencode\s+(?:acp(?:\s|$)|run\s.*--format\s+json)/, 'opencode'],
  [/(?:^|[/\s])openhands\s+(?:acp(?:\s|$)|--headless\s)/, 'openhands'],
  [/(?:^|[/\s])dsh\s+--profile\s+(?:acp|headless)(?:\s|$)/, 'dsh'],
];

/** 旧行命令行 → 档位（认不出 = 不是子智能体运行）。 */
export function inferLegacyProfile(cmd: string): string | undefined {
  for (const [pattern, profile] of LEGACY_SIGNATURES) if (pattern.test(cmd)) return profile;
  return undefined;
}

function parseMeta(raw: string | null): AgentRunMeta {
  if (raw === null || raw === '') return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as AgentRunMeta) : {};
  } catch {
    return {};
  }
}

function present<T>(value: T | null): T | undefined {
  return value === null ? undefined : value;
}

function fromRow(row: Row): StoredAgentRun | undefined {
  const base = { runId: row.id, taskId: row.task_id, createdAt: row.created_at, exitCode: row.exit_code, execDurationMs: row.duration_ms, cmd: row.cmd };
  if (row.agent_profile === null) {
    const profile = inferLegacyProfile(row.cmd);
    if (profile === undefined) return undefined;
    // 旧行不区分取消 / 超时 / 意外退出：退出码 0 = 成功，其余如实说「没有正常退出」
    const status: AgentRunStatus = row.exit_code === 0 ? 'succeeded' : 'failed';
    return withTaskRequest(
      {
        ...base,
        profile,
        status,
        task: '',
        meta: {},
        startedAt: row.created_at,
        endedAt: row.created_at + row.duration_ms,
        legacy: true,
        ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
        ...(status === 'failed'
          ? { error: row.exit_code === null ? '没有正常退出（旧版记录不区分取消、超时与意外退出，详情看运行日志）' : `退出码 ${row.exit_code}` }
          : {}),
      },
      row,
    );
  }
  const status = STATUSES.has(row.agent_status as AgentRunStatus) ? (row.agent_status as AgentRunStatus) : 'interrupted';
  const optional = {
    sessionId: present(row.session_id),
    workdir: present(row.agent_workdir),
    agentSessionId: present(row.agent_session_id),
    result: present(row.agent_result),
    error: present(row.agent_error),
    startedAt: present(row.agent_started_at),
    endedAt: present(row.agent_ended_at),
    hostPid: present(row.agent_host_pid),
    lastProgress: row.agent_last_progress !== null ? { at: row.agent_last_progress_at ?? row.created_at, text: row.agent_last_progress } : undefined,
  };
  const run: StoredAgentRun = { ...base, profile: row.agent_profile, status, task: row.agent_task ?? '', meta: parseMeta(row.agent_meta) };
  for (const [key, value] of Object.entries(optional)) if (value !== undefined) (run as unknown as Record<string, unknown>)[key] = value;
  return withTaskRequest(run, row);
}

/** 行上带了 JOIN 出来的任务请求原文就挂上（旧行 / 新行都认）。 */
function withTaskRequest(run: StoredAgentRun, row: Row): StoredAgentRun {
  return typeof row.task_request === 'string' && row.task_request !== '' ? { ...run, taskRequest: row.task_request } : run;
}

export interface AcceptedRun {
  runId: string;
  taskId: string;
  profile: string;
  sessionId?: string;
  task: string;
  workdir: string;
  workdirAbs: string;
  createdAt: number;
  /** 进程起来之前 executor_runs.cmd 的占位（如「run_agent claude（Claude Code）」）。 */
  placeholderCmd: string;
  meta: AgentRunMeta;
}

export interface FinishedRun {
  status: AgentRunStatus;
  endedAt: number;
  startedAt?: number;
  result?: string;
  error?: string;
  agentSessionId?: string;
  meta: AgentRunMeta;
}

export interface RecentQuery {
  profile?: string;
  sessionId?: string;
  taskIds?: readonly string[];
  limit: number;
}

export class AgentRunStore {
  private ready: boolean | undefined;
  /** brain_tasks 表已存在且带 request 列（只缓存 true：brain 插件可能在本插件之后才建表）。 */
  private brainTasksSeen = false;

  constructor(
    private readonly db: () => Database.Database | undefined,
    private readonly warn: (message: string) => void = () => undefined,
  ) {}

  /** 补列 + 索引（幂等）；表不在 / 库不可用返回 false（读写空操作）。库还没装配时不记结论，下次再试。 */
  ensureSchema(): boolean {
    if (this.ready !== undefined) return this.ready;
    const db = this.db();
    try {
      if (db === undefined) return false;
      const columns = new Set((db.prepare('PRAGMA table_info(executor_runs)').all() as Array<{ name: string }>).map((column) => column.name));
      if (columns.size === 0) return (this.ready = false);
      for (const [name, type] of AGENT_RUN_COLUMNS) if (!columns.has(name)) db.exec(`ALTER TABLE executor_runs ADD COLUMN ${name} ${type}`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_executor_runs_agent ON executor_runs(agent_profile, created_at) WHERE agent_profile IS NOT NULL');
      db.exec(`CREATE INDEX IF NOT EXISTS idx_executor_runs_agent_active ON executor_runs(agent_status) WHERE agent_status IN ${ACTIVE_SQL}`);
      return (this.ready = true);
    } catch (error) {
      this.warn(`executor_runs 补子智能体列失败：${String(error)}`);
      return (this.ready = false);
    }
  }

  /**
   * 读 executor_runs 的 SELECT 头：brain_tasks 表在时 LEFT JOIN 出所属任务的请求原文（task_request），
   * 列表 / 详情据此给出「由哪个任务委派」的短名；表不在（没装 brain 的进程）就只读本表。
   */
  private selectSql(db: Database.Database): string {
    if (!this.brainTasksSeen) {
      try {
        const columns = db.prepare('PRAGMA table_info(brain_tasks)').all() as Array<{ name: string }>;
        this.brainTasksSeen = columns.some((column) => column.name === 'request');
      } catch {
        this.brainTasksSeen = false;
      }
    }
    return this.brainTasksSeen ? 'SELECT r.*, t.request AS task_request FROM executor_runs r LEFT JOIN brain_tasks t ON t.id = r.task_id' : 'SELECT r.* FROM executor_runs r';
  }

  private write(label: string, fn: (db: Database.Database) => void): void {
    if (!this.ensureSchema()) return;
    const db = this.db();
    if (db === undefined) return;
    try {
      fn(db);
    } catch (error) {
      this.warn(`子智能体运行记录${label}失败：${String(error)}`);
    }
  }

  insertAccepted(run: AcceptedRun): void {
    this.write('落库', (db) =>
      db
        .prepare(
          `INSERT INTO executor_runs (id, task_id, driver, cmd, cwd, exit_code, duration_ms, output_head, created_at,
             agent_profile, session_id, agent_status, agent_task, agent_workdir, agent_host_pid, agent_meta)
           VALUES (?, ?, ?, ?, ?, NULL, 0, '', ?, ?, ?, 'queued', ?, ?, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
        )
        .run(run.runId, run.taskId, EXEC_AGENT_PENDING_DRIVER, run.placeholderCmd, run.workdirAbs, run.createdAt, run.profile, run.sessionId ?? null, run.task, run.workdir, process.pid, JSON.stringify(run.meta)),
    );
  }

  markRunning(runId: string, startedAt: number): void {
    this.write('更新', (db) => db.prepare(`UPDATE executor_runs SET agent_status = 'running', agent_started_at = ? WHERE id = ? AND agent_status = 'queued'`).run(startedAt, runId));
  }

  noteProgress(runId: string, text: string, at: number): void {
    this.write('更新', (db) => db.prepare('UPDATE executor_runs SET agent_last_progress = ?, agent_last_progress_at = ? WHERE id = ?').run(text, at, runId));
  }

  finish(runId: string, run: FinishedRun): void {
    this.write('收尾', (db) =>
      db
        .prepare(
          `UPDATE executor_runs SET agent_status = ?, agent_ended_at = ?, agent_started_at = COALESCE(agent_started_at, ?), agent_result = ?,
             agent_error = ?, agent_session_id = COALESCE(?, agent_session_id), agent_meta = ? WHERE id = ?`,
        )
        .run(run.status, run.endedAt, run.startedAt ?? null, run.result ?? null, run.error ?? null, run.agentSessionId ?? null, JSON.stringify(run.meta), runId),
    );
  }

  get(runId: string): StoredAgentRun | undefined {
    if (!this.ensureSchema()) return undefined;
    try {
      const db = this.db();
      if (db === undefined) return undefined;
      const row = db.prepare(`${this.selectSql(db)} WHERE r.id = ?`).get(runId) as Row | undefined;
      const run = row !== undefined ? fromRow(row) : undefined;
      return run?.legacy === true ? this.withTaskSession(run) : run;
    } catch {
      return undefined;
    }
  }

  /**
   * 按所属任务聚合计数（一条 GROUP BY；只算新行 agent_profile IS NOT NULL，旧行没有任务归属意义）。
   * 库不可用返回 undefined（调用方回落到进程内登记）。
   */
  countsByTask(): Map<string, AgentRunTaskCounts> | undefined {
    if (!this.ensureSchema()) return undefined;
    const db = this.db();
    if (db === undefined) return undefined;
    try {
      const rows = db
        .prepare('SELECT task_id, agent_status, COUNT(*) AS n FROM executor_runs WHERE agent_profile IS NOT NULL GROUP BY task_id, agent_status')
        .all() as Array<{ task_id: string; agent_status: string | null; n: number }>;
      const counts = new Map<string, AgentRunTaskCounts>();
      for (const row of rows) {
        const entry = counts.get(row.task_id) ?? { active: 0, total: 0, failed: 0 };
        entry.total += row.n;
        if (row.agent_status === 'queued' || row.agent_status === 'running') entry.active += row.n;
        if (row.agent_status === 'failed' || row.agent_status === 'timeout') entry.failed += row.n;
        counts.set(row.task_id, entry);
      }
      return counts;
    } catch {
      return undefined;
    }
  }

  /** 库里还没结束的行（排队中 / 运行中）。 */
  listActive(): StoredAgentRun[] {
    if (!this.ensureSchema()) return [];
    try {
      const db = this.db();
      if (db === undefined) return [];
      const rows = db.prepare(`${this.selectSql(db)} WHERE r.agent_status IN ${ACTIVE_SQL} ORDER BY r.created_at`).all() as Row[];
      return rows.map(fromRow).filter((run): run is StoredAgentRun => run !== undefined);
    } catch {
      return [];
    }
  }

  /** 最近结束（新→旧）：新行按结束时间，旧行按启动时间推断的结束时间，合并后取 limit 条。 */
  listRecent(query: RecentQuery): StoredAgentRun[] {
    if (!this.ensureSchema()) return [];
    const db = this.db();
    if (db === undefined) return [];
    const where = [`r.agent_profile IS NOT NULL`, `r.agent_status NOT IN ${ACTIVE_SQL}`];
    const params: unknown[] = [];
    if (query.profile !== undefined) {
      where.push('r.agent_profile = ?');
      params.push(query.profile);
    }
    if (query.sessionId !== undefined) {
      where.push('r.session_id = ?');
      params.push(query.sessionId);
    }
    if (query.taskIds !== undefined) {
      if (query.taskIds.length === 0) return [];
      where.push(`r.task_id IN (${query.taskIds.map(() => '?').join(', ')})`);
      params.push(...query.taskIds);
    }
    try {
      const rows = db.prepare(`${this.selectSql(db)} WHERE ${where.join(' AND ')} ORDER BY COALESCE(r.agent_ended_at, r.created_at) DESC LIMIT ?`).all(...params, query.limit) as Row[];
      const fresh = rows.map(fromRow).filter((run): run is StoredAgentRun => run !== undefined);
      const legacy = this.listLegacy(db, query);
      const endOf = (run: StoredAgentRun): number => run.endedAt ?? run.createdAt;
      return [...fresh, ...legacy].sort((a, b) => endOf(b) - endOf(a)).slice(0, query.limit);
    } catch {
      return [];
    }
  }

  private listLegacy(db: Database.Database, query: RecentQuery): StoredAgentRun[] {
    const names = ['claude', 'codex', 'grok', 'opencode', 'openhands', 'dsh'];
    const like = names.map(() => 'r.cmd LIKE ?').join(' OR ');
    const params: unknown[] = names.map((name) => `%${name}%`);
    let taskFilter = '';
    if (query.taskIds !== undefined) {
      taskFilter = ` AND r.task_id IN (${query.taskIds.map(() => '?').join(', ')})`;
      params.push(...query.taskIds);
    }
    const rows = db
      .prepare(`${this.selectSql(db)} WHERE r.agent_profile IS NULL AND (${like})${taskFilter} ORDER BY r.created_at DESC LIMIT ?`)
      .all(...params, Math.max(query.limit * 4, 40)) as Row[];
    return rows
      .map(fromRow)
      .filter((run): run is StoredAgentRun => run !== undefined && (query.profile === undefined || run.profile === query.profile))
      .map((run) => this.withTaskSession(run))
      .filter((run) => query.sessionId === undefined || run.sessionId === query.sessionId)
      .slice(0, query.limit);
  }

  /** 旧行没有 session_id：按后台任务反查会话（brain_tasks.session_id；表不在就算了）。 */
  private withTaskSession(run: StoredAgentRun): StoredAgentRun {
    if (run.sessionId !== undefined) return run;
    try {
      const row = this.db()?.prepare('SELECT session_id FROM brain_tasks WHERE id = ?').get(run.taskId) as { session_id: string | null } | undefined;
      return row?.session_id !== undefined && row.session_id !== null ? { ...run, sessionId: row.session_id } : run;
    } catch {
      return run;
    }
  }

  /**
   * 把「登记它的宿主已经不在」的排队中 / 运行中行标成 interrupted（启动时调；运行期间列表也会顺手核对一次）。
   * owned(runId) = 本进程登记里还有它（正常在跑）；登记宿主是另一个还活着的进程 = 另一个实例，不动。返回标记了几行。
   */
  sweepInterrupted(owned: (runId: string) => boolean, alive: (pid: number) => boolean, now = Date.now()): number {
    let marked = 0;
    for (const run of this.listActive()) {
      if (owned(run.runId)) continue;
      if (run.hostPid !== undefined && run.hostPid !== process.pid && alive(run.hostPid)) continue;
      // 结束时刻尽量贴近真实：运行日志最后写入的时间 > 最后一条进度 > 未知
      let endedAt: number | null = run.lastProgress?.at ?? null;
      if (run.meta.logPath !== undefined) {
        try {
          endedAt = Math.max(endedAt ?? 0, Math.floor(fs.statSync(run.meta.logPath).mtimeMs));
        } catch {
          // 日志不在（没起进程 / 被删）
        }
      }
      const reason =
        run.status === 'queued'
          ? 'CPM-o Desktop 上次意外退出（被强杀 / 崩溃 / 断电）时它还在排队，没有开始运行。'
          : 'CPM-o Desktop 上次意外退出（被强杀 / 崩溃 / 断电）时它还在运行，没有正常结束，结果未知；残留进程在下次启动时按登记清理。';
      this.write('标记中断', (db) =>
        db
          .prepare(`UPDATE executor_runs SET agent_status = 'interrupted', agent_ended_at = COALESCE(agent_ended_at, ?), agent_error = COALESCE(agent_error, ?) WHERE id = ? AND agent_status IN ${ACTIVE_SQL}`)
          .run(endedAt !== null && endedAt > 0 ? Math.min(endedAt, now) : null, reason, run.runId),
      );
      marked += 1;
    }
    return marked;
  }
}
