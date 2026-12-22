/**
 * 对外委派会话（Brain-as-a-Service 会话版，§brain-api）。
 *
 * 语义：一个会话 = 多轮委派共享上下文。上下文只存每轮的 user 请求与 assistant
 * 最终结论（ReAct 内部的工具调用轨迹是单任务瞬态，不进跨轮上下文）；提交新一轮时
 * 把既往轮按预算（apiSessionContextMaxChars，最旧先丢）注入 ReAct 消息列表。
 *
 * 持久化：brain_api_sessions / brain_api_session_messages（v15）——上下文落库，
 * 进程重启后会话可继续。进行中标记（activeTaskId）是内存态：重启即清（委派任务
 * 台账本身是内存态，重启后旧任务必然丢失），该轮只留 user 行无 assistant 回填，
 * 下一轮上下文里表现为一条未答请求，无静默丢失。
 *
 * 并发纪律：单会话同时只允许一轮 in-flight（busy 拒收防上下文交错）；
 * 轮数上限 apiSessionMaxTurns 用尽后拒收（转新会话）。
 * 保留期：距 lastActiveAt 超过 apiSessionRetentionDays 的会话连同上下文整体清理
 * （每小时巡检 + 提交时顺带）。
 */
import { randomUUID } from 'node:crypto';
import type { Context } from 'cordis';
import type {
  BrainApiSessionMessageView,
  BrainApiSessionPostOutcome,
  BrainApiSessionView,
} from '@cpmo/protocol';
import { BRAIN_API_SESSION_PURGE_INTERVAL_MS } from '../../constants';
import type { DelegateTask, DelegateTaskStatus, LlmMessage } from './index';

/** 会话管理器对 BrainCenter 的窄依赖（闭包注入，避免双向 import）。 */
export interface SessionRuntime {
  /**
   * 携带上下文发起委派（context 注入在 system 之后、本轮请求之前；memoryNamespace=会话级记忆域；
   * sessionStartedAt=会话创建时间，进本轮正文尾部的会话运行时上下文）。
   */
  delegate(request: string, sessionId: string, context: LlmMessage[], memoryNamespace?: string, sessionStartedAt?: number): DelegateTask;
  /** 等任务终态（超时返回当前快照）。 */
  wait(taskId: string, timeoutMs: number): Promise<DelegateTask | undefined>;
  /** 当前生效档位（配置中心热生效，按次现取）。 */
  limits(): { maxTurns: number; contextMaxChars: number; retentionDays: number; totalTimeoutMs: number };
}

interface SessionRow {
  id: string;
  title: string;
  memory_namespace: string;
  created_at: number;
  last_active_at: number;
}

interface MessageRow {
  seq: number;
  role: string;
  content: string;
  task_id: string;
  created_at: number;
}

/** finalize 等待终态的兜底轮数（totalTimeoutMs+缓冲 × 3 仍未终态则判该轮损坏）。 */
const FINALIZE_WAIT_ATTEMPTS = 3;
const FINALIZE_WAIT_SLACK_MS = 60_000;

const TERMINAL: readonly DelegateTaskStatus[] = ['done', 'failed', 'cancelled', 'destroyed'];

/** 对外会话 id 前缀（bsess_xxxxxxxx；语音会话是 sess_xxxxxxxx）。终态淘汰据此把对外会话的任务算作程序发起的任务。 */
export const API_SESSION_ID_PREFIX = 'bsess_';

/** 是不是对外会话的 id（任务的 sessionId 也可能是它：对外会话每一轮的任务带会话号）。 */
export function isApiSessionId(id: string): boolean {
  return id.startsWith(API_SESSION_ID_PREFIX);
}

export class BrainApiSessions {
  /** 会话 → 进行中任务号（内存态：重启即清，见头注释）。 */
  private readonly activeTasks = new Map<string, string>();
  private readonly purgeTimer: NodeJS.Timeout;

  constructor(
    private readonly ctx: Context,
    private readonly runtime: SessionRuntime,
  ) {
    this.purgeTimer = setInterval(() => this.purgeExpired(), BRAIN_API_SESSION_PURGE_INTERVAL_MS);
    this.purgeTimer.unref?.();
    ctx.on('dispose', () => clearInterval(this.purgeTimer));
  }

  private get db() {
    return this.ctx.sqlite.db;
  }

  /** 建会话；memoryNamespace=会话级记忆域（各轮任务继承），空/缺省=走 memory.namespace 配置域（共同记忆）。 */
  create(title = '', memoryNamespace = ''): BrainApiSessionView {
    const now = Date.now();
    const id = `${API_SESSION_ID_PREFIX}${randomUUID().slice(0, 8)}`;
    const ns = memoryNamespace.trim();
    this.db
      .prepare('INSERT INTO brain_api_sessions (id, title, memory_namespace, created_at, last_active_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, title, ns, now, now);
    return { id, title, turns: 0, ...(ns !== '' ? { memoryNamespace: ns } : {}), createdAt: now, lastActiveAt: now };
  }

  list(): BrainApiSessionView[] {
    const rows = this.db
      .prepare('SELECT * FROM brain_api_sessions ORDER BY last_active_at DESC')
      .all() as SessionRow[];
    return rows.map((row) => this.toView(row));
  }

  get(id: string): BrainApiSessionView | undefined {
    const row = this.db.prepare('SELECT * FROM brain_api_sessions WHERE id = ?').get(id) as SessionRow | undefined;
    return row !== undefined ? this.toView(row) : undefined;
  }

  messages(id: string, after = 0): BrainApiSessionMessageView[] | undefined {
    if (this.get(id) === undefined) return undefined;
    const rows = this.db
      .prepare('SELECT * FROM brain_api_session_messages WHERE session_id = ? AND seq > ? ORDER BY seq ASC')
      .all(id, after) as MessageRow[];
    return rows.map((row) => ({
      seq: row.seq,
      role: row.role === 'assistant' ? 'assistant' : 'user',
      content: row.content,
      ...(row.task_id !== '' ? { taskId: row.task_id } : {}),
      createdAt: row.created_at,
    }));
  }

  post(id: string, request: string): BrainApiSessionPostOutcome {
    this.purgeExpired(); // 顺带巡检：过期会话不该还能续
    const session = this.get(id);
    if (session === undefined) {
      return { accepted: false, code: 'not_found', reason: `会话不存在或已过保留期：${id}` };
    }
    if (session.activeTaskId !== undefined) {
      return {
        accepted: false,
        code: 'busy',
        reason: `上一轮仍在执行（task ${session.activeTaskId}）：等它终态（GET /brain/tasks/${session.activeTaskId}/wait）后再提交`,
      };
    }
    const { maxTurns, contextMaxChars } = this.runtime.limits();
    if (session.turns >= maxTurns) {
      return {
        accepted: false,
        code: 'turns_exhausted',
        reason: `会话轮数已达上限（${maxTurns}）：请开新会话（可把需要延续的背景写进首条请求）`,
      };
    }
    const context = this.buildContext(id, contextMaxChars);
    const row = this.db.prepare('SELECT memory_namespace FROM brain_api_sessions WHERE id = ?').get(id) as
      | { memory_namespace: string }
      | undefined;
    const memoryNamespace = row?.memory_namespace.trim();
    const task = this.runtime.delegate(
      request,
      id,
      context,
      memoryNamespace !== undefined && memoryNamespace !== '' ? memoryNamespace : undefined,
      session.createdAt,
    );
    const now = Date.now();
    this.appendMessage(id, 'user', request, task.id, now);
    this.touch(id, now);
    this.activeTasks.set(id, task.id);
    void this.finalize(id, task.id);
    return { accepted: true, task: toResult(task) };
  }

  delete(id: string): boolean {
    const existed = this.db.prepare('DELETE FROM brain_api_sessions WHERE id = ?').run(id).changes > 0;
    this.db.prepare('DELETE FROM brain_api_session_messages WHERE session_id = ?').run(id);
    this.activeTasks.delete(id); // 进行中任务照常跑完，finalize 因会话已删而不写回
    return existed;
  }

  /** 上下文构建：按 seq 从新到旧累计到预算即止，再翻回时间序（当轮新请求由调用方另加）。 */
  private buildContext(id: string, maxChars: number): LlmMessage[] {
    const rows = this.db
      .prepare('SELECT * FROM brain_api_session_messages WHERE session_id = ? ORDER BY seq DESC')
      .all(id) as MessageRow[];
    const picked: LlmMessage[] = [];
    let used = 0;
    for (const row of rows) {
      used += row.content.length;
      if (picked.length > 0 && used > maxChars) break; // 至少保最近一条，防预算过小空上下文
      picked.push({ role: row.role === 'assistant' ? 'assistant' : 'user', content: row.content });
    }
    return picked.reverse();
  }

  /** 等本轮任务终态并把结论写回会话（fire-and-forget；会话已删/被清理则不写回）。 */
  private async finalize(sessionId: string, taskId: string): Promise<void> {
    try {
      const { totalTimeoutMs } = this.runtime.limits();
      let task: DelegateTask | undefined;
      for (let attempt = 0; attempt < FINALIZE_WAIT_ATTEMPTS; attempt++) {
        task = await this.runtime.wait(taskId, totalTimeoutMs + FINALIZE_WAIT_SLACK_MS);
        if (task === undefined || TERMINAL.includes(task.status)) break;
      }
      if (this.activeTasks.get(sessionId) !== taskId) return; // 会话已删或被顶替
      this.activeTasks.delete(sessionId);
      if (this.get(sessionId) === undefined) return;
      const content =
        task === undefined
          ? '（本轮委派任务丢失：进程可能已重启，该轮无结论）'
          : task.status === 'done'
            ? task.result ?? ''
            : `（本轮委派${task.status === 'cancelled' ? '被取消' : '失败'}：${task.error ?? '未知原因'}）`;
      const now = Date.now();
      this.appendMessage(sessionId, 'assistant', content, taskId, now);
      this.touch(sessionId, now);
    } catch {
      // 写回失败不反噬任务本身（任务结果仍可经 /brain/tasks/:id 拿到）
      this.activeTasks.delete(sessionId);
    }
  }

  private appendMessage(sessionId: string, role: 'user' | 'assistant', content: string, taskId: string, at: number): void {
    this.db.transaction(() => {
      const next =
        (this.db
          .prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM brain_api_session_messages WHERE session_id = ?')
          .get(sessionId) as { next: number }).next;
      this.db
        .prepare(
          'INSERT INTO brain_api_session_messages (session_id, seq, role, content, task_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(sessionId, next, role, content, taskId, at);
    })();
  }

  private touch(id: string, at: number): void {
    this.db.prepare('UPDATE brain_api_sessions SET last_active_at = ? WHERE id = ?').run(at, id);
  }

  private purgeExpired(): void {
    try {
      const { retentionDays } = this.runtime.limits();
      const cutoff = Date.now() - retentionDays * 24 * 60 * 60_000;
      const stale = this.db
        .prepare('SELECT id FROM brain_api_sessions WHERE last_active_at < ?')
        .all(cutoff) as Array<{ id: string }>;
      for (const { id } of stale) this.delete(id);
    } catch {
      /* 巡检失败下轮再试 */
    }
  }

  private toView(row: SessionRow): BrainApiSessionView {
    const turns = (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM brain_api_session_messages WHERE session_id = ? AND role = 'assistant'")
        .get(row.id) as { n: number }
    ).n;
    const activeTaskId = this.activeTasks.get(row.id);
    const ns = row.memory_namespace.trim();
    return {
      id: row.id,
      title: row.title,
      turns,
      ...(activeTaskId !== undefined ? { activeTaskId } : {}),
      ...(ns !== '' ? { memoryNamespace: ns } : {}),
      createdAt: row.created_at,
      lastActiveAt: row.last_active_at,
    };
  }
}

/** DelegateTask → 对外任务形状（与 createBrainGateway.toTaskResult 同构，避免循环依赖就地实现）。 */
function toResult(task: DelegateTask): BrainApiSessionPostOutcome['task'] {
  return {
    id: task.id,
    request: task.request,
    mode: task.mode,
    status: task.status,
    rounds: task.rounds,
    ...(task.result !== undefined ? { result: task.result } : {}),
    ...(task.error !== undefined ? { error: task.error } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}
