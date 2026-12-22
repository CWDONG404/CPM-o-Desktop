/**
 * task-session 插件 —— 任务会话管理中心（会话生命周期 / fork 树 / 状态）。
 *
 * 会话 ID + 会话副本 ID；fork 派生如 A11110-2 → A1110-2（Cordis ctx.fork 承载）。
 * 会话树落库（sessions 表）；create/fork 时经 ctx.plugin() 建立真实 Cordis fork scope
 * （子会话 scope 挂在父会话 scope 下，父 dispose 级联子），setStatus('closed') 时
 * dispose 对应 scope——scope 内注册的服务随之不可达。泄漏防护：dispose 幂等，
 * scope 侧销毁（级联/ctx.stop）经 dispose 钩子同步清理绑定映射。
 * scope 绑定为内存态：进程重启后落库的会话树仍可查询，但不再有对应 scope。
 * 启动收口（recovery.ts）：上次进程遗留的 active/paused 会话改为 closed（endedAt=最后活动时间，end_reason=interrupted）；
 * 按旧口径收口、结束时间被「重启收口的任务」撑到启动时刻的历史会话顺带按新口径重算（幂等）。
 */
import { randomUUID } from 'node:crypto';
import { Context } from 'cordis';
import type { ForkScope } from 'cordis';
import { closeInterruptedSessions, closeInterruptedToolCalls, repairRestartInflatedSessionEnds } from './recovery';

export {
  closeInterruptedSessions,
  closeInterruptedToolCalls,
  lastActivityAt,
  LEGACY_RESTART_NOTICE,
  repairRestartInflatedSessionEnds,
  SESSION_END_REASON_INTERRUPTED,
} from './recovery';

declare module 'cordis' {
  interface Context {
    taskSession: TaskSessionCenter;
  }
}

export type SessionStatus = 'active' | 'paused' | 'closed';

export interface SessionRecord {
  id: string;
  copyId: string;
  parentId: string | null;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
}

interface SessionRow {
  id: string;
  copy_id: string;
  parent_id: string | null;
  status: SessionStatus;
  created_at: number;
  updated_at: number;
}

function toRecord(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    copyId: row.copy_id,
    parentId: row.parent_id,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class TaskSessionCenter {
  /** 会话 → Cordis fork scope 绑定（内存态；scope dispose 时经钩子自清理）。 */
  private readonly scopes = new Map<string, ForkScope<Context>>();

  constructor(private readonly ctx: Context) {
    // 启动收口僵尸会话：本进程刚起，库里仍 active 的会话都是上次退出时没收口的
    try {
      closeInterruptedSessions(ctx.sqlite.db);
      // 同一时刻收口上次没闭合的前台工具调用（会话都收口了，它们不可能再被回填）
      closeInterruptedToolCalls(ctx.sqlite.db);
    } catch {
      // 旁路纪律：收口失败只影响历史会话的显示状态，不影响新会话
    }
    // 存量修复：旧口径把结束时间算到某次启动时刻的会话按新口径重算（指纹修好即消失，每次启动跑也幂等）
    try {
      repairRestartInflatedSessionEnds(ctx.sqlite.db);
    } catch {
      // 旁路纪律：同上
    }
  }

  create(parentId?: string): SessionRecord {
    const now = Date.now();
    const record: SessionRecord = {
      id: `sess_${randomUUID().slice(0, 8)}`,
      copyId: '0',
      parentId: parentId ?? null,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    this.ctx.sqlite.db
      .prepare('INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(record.id, record.copyId, record.parentId, record.status, record.createdAt, record.updatedAt);
    this.bindScope(record);
    return record;
  }

  /** fork 派生副本：copy_id 自增，父子关系入 fork 树，并建立挂在父 scope 下的子 scope。 */
  fork(sessionId: string): SessionRecord | undefined {
    const parent = this.get(sessionId);
    if (!parent) return undefined;
    const siblings = this.ctx.sqlite.db
      .prepare('SELECT COUNT(*) AS n FROM sessions WHERE parent_id = ?')
      .get(sessionId) as { n: number };
    const now = Date.now();
    const record: SessionRecord = {
      id: `${parent.id}-${siblings.n + 1}`,
      copyId: String(siblings.n + 1),
      parentId: parent.id,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    this.ctx.sqlite.db
      .prepare('INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(record.id, record.copyId, record.parentId, record.status, record.createdAt, record.updatedAt);
    // 会话分组线：fork 副本继承父会话的分组（sessions.group_id；列由 sqlite 迁移按存在性补齐，残缺库缺列时跳过）
    try {
      this.ctx.sqlite.db
        .prepare('UPDATE sessions SET group_id = (SELECT group_id FROM sessions WHERE id = ?) WHERE id = ?')
        .run(parent.id, record.id);
    } catch {
      // 旁路：分组继承不上只影响侧栏归类
    }
    this.bindScope(record);
    return record;
  }

  get(id: string): SessionRecord | undefined {
    const row = this.ctx.sqlite.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as SessionRow | undefined;
    return row ? toRecord(row) : undefined;
  }

  setStatus(id: string, status: SessionStatus): boolean {
    const changed =
      this.ctx.sqlite.db.prepare('UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?').run(status, Date.now(), id)
        .changes > 0;
    // 会话销毁 → dispose 对应 scope（Cordis 级联 dispose 子会话 scope；重复 closed 为 no-op）
    if (changed && status === 'closed') this.disposeScope(id);
    return changed;
  }

  /**
   * 本进程里还开着的会话（建了 scope、还没 closed）——会话的**实时状态**。库里的 status='active' 不等于开着：
   * 上次进程没收口的僵尸行、别的进程写的行都可能是 active；要判「现在有没有语音会话在跑」看这里。
   */
  liveSessionIds(): string[] {
    return [...this.scopes.keys()];
  }

  /** 该会话此刻是否开着（实时状态，见 liveSessionIds）。 */
  isLive(id: string): boolean {
    return this.scopes.has(id);
  }

  /** 会话绑定的子作用域上下文（大脑/子 Agent 在其上注册会话内服务；无绑定返回 undefined）。 */
  contextOf(id: string): Context | undefined {
    return this.scopes.get(id)?.ctx;
  }

  /** 为会话建立 Cordis fork scope：父会话有 scope 则挂其下（父 dispose 级联），否则挂根 ctx。 */
  private bindScope(record: SessionRecord): void {
    const base = (record.parentId !== null ? this.scopes.get(record.parentId)?.ctx : undefined) ?? this.ctx;
    // 每会话新建独立 plugin 对象 → 独立 runtime，会话间 scope 互不干扰
    const scope = base.plugin({
      name: `task-session:${record.id}`,
      apply: () => {},
    });
    this.scopes.set(record.id, scope);
    // scope 侧销毁（父级级联 / ctx.stop）时同步清理映射，防泄漏
    scope.ctx.on('dispose', () => {
      this.scopes.delete(record.id);
    });
  }

  /** dispose 幂等：无绑定即 no-op；先摘除映射再 dispose，重复调用不炸。 */
  private disposeScope(id: string): void {
    const scope = this.scopes.get(id);
    if (!scope) return;
    this.scopes.delete(id);
    scope.dispose();
  }

  /** fork 树（管理界面会话管理页数据源）。 */
  tree(rootId: string): SessionRecord[] {
    const all = this.ctx.sqlite.db.prepare('SELECT * FROM sessions').all() as SessionRow[];
    const records = all.map(toRecord);
    const result: SessionRecord[] = [];
    const walk = (id: string): void => {
      const node = records.find((record) => record.id === id);
      if (!node) return;
      result.push(node);
      for (const child of records.filter((record) => record.parentId === id)) walk(child.id);
    };
    walk(rootId);
    return result;
  }
}

export const name = 'task-session';
export const inject = ['sqlite'];

export function apply(ctx: Context): void {
  ctx.provide('taskSession', new TaskSessionCenter(ctx));
}
