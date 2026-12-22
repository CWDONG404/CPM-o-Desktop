/**
 * Coding 前台的持久化：工作区 / Coding 会话 / Agent 会话 / 会话轮次 / 通话接续（五张表，CREATE IF NOT EXISTS，不占 user_version）。
 * 库不可用（精简测试上下文）时所有写入静默跳过、读取回空。
 */
import type Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import type {
  CodingAgentSession,
  CodingAgentSessionStatus,
  CodingIsolationMode,
  CodingSession,
  CodingSessionStatus,
  CodingTurn,
  CodingTurnPhoto,
  CodingTurnStatus,
  CodingWorkspace,
  CodingWorkspaceKind,
} from '@cpmo/protocol';

/** 会话行（不含展示用的派生字段：workspaceName / profileLabel / Agent 会话清单 / 运行中的进度与等待）。 */
export type StoredSession = Omit<CodingSession, 'workspaceName' | 'profileLabel' | 'agents' | 'agentSessions' | 'agentSessionList' | 'activeTaskId' | 'activeRunId' | 'waiting' | 'progress'>;

/** Agent 会话行（展示名由会话里同种 agent 的个数现算）。 */
export type StoredAgentSession = Omit<CodingAgentSession, 'label'>;

export function newAgentSessionId(): string {
  return `as_${randomUUID().slice(0, 8)}`;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS coding_workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]',
  path TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  default_profile TEXT,
  isolation TEXT NOT NULL DEFAULT 'direct',
  permission_tier TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS coding_sessions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT,
  profile TEXT NOT NULL,
  cwd TEXT NOT NULL,
  isolation TEXT NOT NULL,
  branch TEXT,
  provider_session_id TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  last_summary TEXT,
  last_error TEXT,
  origin_voice_session_id TEXT,
  turn_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coding_sessions_updated ON coding_sessions(updated_at DESC);
CREATE TABLE IF NOT EXISTS coding_turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  run_ids TEXT NOT NULL DEFAULT '[]',
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT,
  result TEXT,
  error TEXT,
  source TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_coding_turns_session ON coding_turns(session_id, started_at);
CREATE INDEX IF NOT EXISTS idx_coding_turns_task ON coding_turns(task_id);
CREATE TABLE IF NOT EXISTS coding_agent_sessions (
  id TEXT PRIMARY KEY,
  coding_session_id TEXT NOT NULL,
  profile TEXT NOT NULL,
  ordinal INTEGER NOT NULL DEFAULT 1,
  provider_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  last_summary TEXT,
  turn_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_coding_agent_sessions_session ON coding_agent_sessions(coding_session_id, created_at);
CREATE TABLE IF NOT EXISTS coding_call_links (
  voice_session_id TEXT PRIMARY KEY,
  continued_from TEXT NOT NULL,
  coding_session_id TEXT,
  created_at INTEGER NOT NULL
);
`;

/** 后加的列（老库就地补；新库建表后同样补上）。 */
const ADDED_COLUMNS: Array<{ table: string; column: string; ddl: string }> = [
  { table: 'coding_sessions', column: 'agent_sessions', ddl: "TEXT NOT NULL DEFAULT '{}'" },
  { table: 'coding_sessions', column: 'last_voice_session_id', ddl: 'TEXT' },
  { table: 'coding_turns', column: 'profile', ddl: 'TEXT' },
  { table: 'coding_turns', column: 'voice_session_id', ddl: 'TEXT' },
  { table: 'coding_turns', column: 'photos_json', ddl: 'TEXT' },
  { table: 'coding_sessions', column: 'current_agent_session_id', ddl: 'TEXT' },
  { table: 'coding_turns', column: 'agent_session_id', ddl: 'TEXT' },
];

interface WorkspaceRow {
  id: string;
  name: string;
  aliases: string;
  path: string;
  kind: string;
  default_profile: string | null;
  isolation: string;
  permission_tier: string | null;
  created_at: number;
  updated_at: number;
}

interface SessionRow {
  id: string;
  workspace_id: string | null;
  profile: string;
  cwd: string;
  isolation: string;
  branch: string | null;
  provider_session_id: string | null;
  title: string;
  status: string;
  last_summary: string | null;
  last_error: string | null;
  origin_voice_session_id: string | null;
  agent_sessions: string | null;
  last_voice_session_id: string | null;
  current_agent_session_id: string | null;
  turn_count: number;
  created_at: number;
  updated_at: number;
}

interface AgentSessionRow {
  id: string;
  coding_session_id: string;
  profile: string;
  ordinal: number;
  provider_session_id: string | null;
  status: string;
  last_summary: string | null;
  turn_count: number;
  created_at: number;
  updated_at: number;
}

interface TurnRow {
  id: string;
  session_id: string;
  task_id: string;
  run_ids: string;
  prompt: string;
  status: string;
  summary: string | null;
  result: string | null;
  error: string | null;
  source: string;
  profile: string | null;
  agent_session_id: string | null;
  voice_session_id: string | null;
  photos_json: string | null;
  started_at: number;
  ended_at: number | null;
}

/** photos_json → { photos }（空 / 坏的不带）。 */
function photosOf(raw: string | null): { photos?: CodingTurnPhoto[] } {
  if (raw === null) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return {};
    const photos = value.filter(
      (item): item is CodingTurnPhoto =>
        typeof item === 'object' && item !== null && typeof item.id === 'string' && typeof item.width === 'number' && typeof item.height === 'number',
    );
    return photos.length > 0 ? { photos: photos.map(({ id, width, height }) => ({ id, width, height })) } : {};
  } catch {
    return {};
  }
}

function parseList(raw: string): string[] {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function parseMap(raw: string | null): Record<string, string> {
  if (raw === null) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    return {};
  }
}

function toWorkspace(row: WorkspaceRow): CodingWorkspace {
  return {
    id: row.id,
    name: row.name,
    aliases: parseList(row.aliases),
    path: row.path,
    kind: row.kind as CodingWorkspaceKind,
    isolation: row.isolation as CodingIsolationMode,
    ...(row.default_profile !== null ? { defaultProfile: row.default_profile } : {}),
    ...(row.permission_tier !== null ? { permissionTier: row.permission_tier as NonNullable<CodingWorkspace['permissionTier']> } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toSession(row: SessionRow): StoredSession {
  return {
    id: row.id,
    ...(row.workspace_id !== null ? { workspaceId: row.workspace_id } : {}),
    profile: row.profile,
    cwd: row.cwd,
    isolation: row.isolation as StoredSession['isolation'],
    ...(row.branch !== null ? { branch: row.branch } : {}),
    ...(row.provider_session_id !== null ? { providerSessionId: row.provider_session_id } : {}),
    title: row.title,
    status: row.status as CodingSessionStatus,
    ...(row.last_summary !== null ? { lastSummary: row.last_summary } : {}),
    ...(row.last_error !== null ? { lastError: row.last_error } : {}),
    ...(row.origin_voice_session_id !== null ? { originVoiceSessionId: row.origin_voice_session_id } : {}),
    ...(row.last_voice_session_id !== null ? { lastVoiceSessionId: row.last_voice_session_id } : {}),
    ...(row.current_agent_session_id !== null ? { currentAgentSessionId: row.current_agent_session_id } : {}),
    turnCount: row.turn_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toTurn(row: TurnRow): CodingTurn {
  return {
    id: row.id,
    sessionId: row.session_id,
    taskId: row.task_id,
    runIds: parseList(row.run_ids),
    prompt: row.prompt,
    status: row.status as CodingTurnStatus,
    ...(row.summary !== null ? { summary: row.summary } : {}),
    ...(row.result !== null ? { result: row.result } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    source: row.source === 'ui' ? 'ui' : 'voice',
    ...(row.profile !== null ? { profile: row.profile } : {}),
    ...(row.agent_session_id !== null ? { agentSessionId: row.agent_session_id } : {}),
    ...(row.voice_session_id !== null ? { voiceSessionId: row.voice_session_id } : {}),
    ...photosOf(row.photos_json),
    startedAt: row.started_at,
    ...(row.ended_at !== null ? { endedAt: row.ended_at } : {}),
  };
}

function toAgentSession(row: AgentSessionRow): StoredAgentSession {
  return {
    id: row.id,
    sessionId: row.coding_session_id,
    profile: row.profile,
    ordinal: row.ordinal,
    ...(row.provider_session_id !== null ? { providerSessionId: row.provider_session_id } : {}),
    status: row.status as CodingAgentSessionStatus,
    ...(row.last_summary !== null ? { lastSummary: row.last_summary } : {}),
    turnCount: row.turn_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * 老库迁移（还没有 Agent 会话的 Coding 会话）：每种用过的 agent 生成一个 Agent 会话（序号 1，接上它记过的会话号），
 * 老轮次按它的 agent 归过去，会话当前的 agent 那个设为当前。老列（agent_sessions / provider_session_id）不删。
 */
function migrateAgentSessions(db: Database.Database): number {
  const sessions = db
    .prepare('SELECT id, profile, provider_session_id, agent_sessions, created_at, updated_at FROM coding_sessions WHERE current_agent_session_id IS NULL')
    .all() as Array<Pick<SessionRow, 'id' | 'profile' | 'provider_session_id' | 'agent_sessions' | 'created_at' | 'updated_at'>>;
  if (sessions.length === 0) return 0;
  const turnsBy = db.prepare(
    `SELECT COALESCE(profile, ?) AS owner, COUNT(*) AS n, MIN(started_at) AS first, MAX(started_at) AS last FROM coding_turns WHERE session_id = ? GROUP BY owner`,
  );
  const lastSummary = db.prepare(
    `SELECT summary FROM coding_turns WHERE session_id = ? AND COALESCE(profile, ?) = ? AND summary IS NOT NULL ORDER BY started_at DESC LIMIT 1`,
  );
  const insert = db.prepare(
    `INSERT INTO coding_agent_sessions (id, coding_session_id, profile, ordinal, provider_session_id, status, last_summary, turn_count, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, 'idle', ?, ?, ?, ?)`,
  );
  const claimTurns = db.prepare('UPDATE coding_turns SET agent_session_id = ? WHERE session_id = ? AND agent_session_id IS NULL AND COALESCE(profile, ?) = ?');
  const setCurrent = db.prepare('UPDATE coding_sessions SET current_agent_session_id = ? WHERE id = ?');
  const run = db.transaction(() => {
    for (const session of sessions) {
      const known = parseMap(session.agent_sessions);
      if (session.provider_session_id !== null && known[session.profile] === undefined) known[session.profile] = session.provider_session_id;
      const used = turnsBy.all(session.profile, session.id) as Array<{ owner: string; n: number; first: number; last: number }>;
      const profiles = [...new Set([session.profile, ...Object.keys(known), ...used.map((item) => item.owner)])];
      let current: string | undefined;
      for (const profile of profiles) {
        const id = newAgentSessionId();
        const stats = used.find((item) => item.owner === profile);
        const summary = (lastSummary.get(session.id, session.profile, profile) as { summary: string } | undefined)?.summary ?? null;
        insert.run(id, session.id, profile, known[profile] ?? null, summary, stats?.n ?? 0, stats?.first ?? session.created_at, stats?.last ?? session.updated_at);
        claimTurns.run(id, session.id, session.profile, profile);
        if (profile === session.profile) current = id;
      }
      setCurrent.run(current ?? null, session.id);
    }
  });
  run();
  return sessions.length;
}

export const RESTART_INTERRUPTED_ERROR = 'CPM-o Desktop 重启，上一轮被中断。可以接着说，会续接 agent 的会话。';

export class CodingStore {
  constructor(
    private readonly db: () => Database.Database | undefined,
    private readonly warn: (message: string) => void,
  ) {}

  /** 建表 + 把上次意外退出时还在跑的会话 / 轮次如实标成中断。返回库是否可用。 */
  init(): boolean {
    const db = this.db();
    if (db === undefined) return false;
    try {
      db.exec(SCHEMA);
      for (const added of ADDED_COLUMNS) {
        const columns = db.prepare(`PRAGMA table_info(${added.table})`).all() as Array<{ name: string }>;
        if (!columns.some((column) => column.name === added.column)) db.exec(`ALTER TABLE ${added.table} ADD COLUMN ${added.column} ${added.ddl}`);
      }
      const now = Date.now();
      db.prepare(`UPDATE coding_turns SET status = 'failed', error = ?, ended_at = ? WHERE status = 'running'`).run(RESTART_INTERRUPTED_ERROR, now);
      db.prepare(`UPDATE coding_sessions SET status = 'failed', last_error = ?, updated_at = ? WHERE status IN ('working', 'needs_you')`).run(RESTART_INTERRUPTED_ERROR, now);
      db.prepare(`UPDATE coding_agent_sessions SET status = 'failed', updated_at = ? WHERE status IN ('working', 'needs_you')`).run(now);
      migrateAgentSessions(db);
      return true;
    } catch (error) {
      this.warn(`coding 前台建表失败：${String(error)}`);
      return false;
    }
  }

  private run(sql: string, ...params: unknown[]): void {
    const db = this.db();
    if (db === undefined) return;
    try {
      db.prepare(sql).run(...params);
    } catch (error) {
      this.warn(`coding 前台写库失败：${String(error)}`);
    }
  }

  private all<T>(sql: string, ...params: unknown[]): T[] {
    const db = this.db();
    if (db === undefined) return [];
    try {
      return db.prepare(sql).all(...params) as T[];
    } catch (error) {
      this.warn(`coding 前台读库失败：${String(error)}`);
      return [];
    }
  }

  // ─── 工作区 ───

  listWorkspaces(): CodingWorkspace[] {
    return this.all<WorkspaceRow>('SELECT * FROM coding_workspaces ORDER BY created_at ASC').map(toWorkspace);
  }

  getWorkspace(id: string): CodingWorkspace | undefined {
    const row = this.all<WorkspaceRow>('SELECT * FROM coding_workspaces WHERE id = ?', id)[0];
    return row !== undefined ? toWorkspace(row) : undefined;
  }

  workspaceByPath(dir: string): CodingWorkspace | undefined {
    const row = this.all<WorkspaceRow>('SELECT * FROM coding_workspaces WHERE path = ?', dir)[0];
    return row !== undefined ? toWorkspace(row) : undefined;
  }

  saveWorkspace(workspace: CodingWorkspace): void {
    this.run(
      `INSERT INTO coding_workspaces (id, name, aliases, path, kind, default_profile, isolation, permission_tier, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, aliases = excluded.aliases, path = excluded.path, kind = excluded.kind,
         default_profile = excluded.default_profile, isolation = excluded.isolation, permission_tier = excluded.permission_tier, updated_at = excluded.updated_at`,
      workspace.id,
      workspace.name,
      JSON.stringify(workspace.aliases),
      workspace.path,
      workspace.kind,
      workspace.defaultProfile ?? null,
      workspace.isolation,
      workspace.permissionTier ?? null,
      workspace.createdAt,
      workspace.updatedAt,
    );
  }

  deleteWorkspace(id: string): void {
    this.run('DELETE FROM coding_workspaces WHERE id = ?', id);
  }

  // ─── 会话 ───

  listSessions(limit = 200): StoredSession[] {
    return this.all<SessionRow>('SELECT * FROM coding_sessions ORDER BY updated_at DESC LIMIT ?', limit).map(toSession);
  }

  getSession(id: string): StoredSession | undefined {
    const row = this.all<SessionRow>('SELECT * FROM coding_sessions WHERE id = ?', id)[0];
    return row !== undefined ? toSession(row) : undefined;
  }

  saveSession(session: StoredSession): void {
    this.run(
      `INSERT INTO coding_sessions (id, workspace_id, profile, cwd, isolation, branch, provider_session_id, title, status, last_summary, last_error,
         origin_voice_session_id, agent_sessions, last_voice_session_id, current_agent_session_id, turn_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET workspace_id = excluded.workspace_id, profile = excluded.profile, cwd = excluded.cwd, isolation = excluded.isolation,
         branch = excluded.branch, provider_session_id = excluded.provider_session_id, title = excluded.title, status = excluded.status,
         last_summary = excluded.last_summary, last_error = excluded.last_error, origin_voice_session_id = excluded.origin_voice_session_id,
         last_voice_session_id = excluded.last_voice_session_id, current_agent_session_id = excluded.current_agent_session_id,
         turn_count = excluded.turn_count, updated_at = excluded.updated_at`,
      session.id,
      session.workspaceId ?? null,
      session.profile,
      session.cwd,
      session.isolation,
      session.branch ?? null,
      session.providerSessionId ?? null,
      session.title,
      session.status,
      session.lastSummary ?? null,
      session.lastError ?? null,
      session.originVoiceSessionId ?? null,
      '{}',
      session.lastVoiceSessionId ?? null,
      session.currentAgentSessionId ?? null,
      session.turnCount,
      session.createdAt,
      session.updatedAt,
    );
  }

  deleteSession(id: string): void {
    this.run('DELETE FROM coding_turns WHERE session_id = ?', id);
    this.run('DELETE FROM coding_agent_sessions WHERE coding_session_id = ?', id);
    this.run('DELETE FROM coding_sessions WHERE id = ?', id);
  }

  // ─── Agent 会话 ───

  agentSessionsOf(sessionId: string): StoredAgentSession[] {
    return this.all<AgentSessionRow>('SELECT * FROM coding_agent_sessions WHERE coding_session_id = ? ORDER BY created_at ASC, ordinal ASC', sessionId).map(toAgentSession);
  }

  getAgentSession(id: string): StoredAgentSession | undefined {
    const row = this.all<AgentSessionRow>('SELECT * FROM coding_agent_sessions WHERE id = ?', id)[0];
    return row !== undefined ? toAgentSession(row) : undefined;
  }

  saveAgentSession(agent: StoredAgentSession): void {
    this.run(
      `INSERT INTO coding_agent_sessions (id, coding_session_id, profile, ordinal, provider_session_id, status, last_summary, turn_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET provider_session_id = excluded.provider_session_id, status = excluded.status, last_summary = excluded.last_summary,
         turn_count = excluded.turn_count, updated_at = excluded.updated_at`,
      agent.id,
      agent.sessionId,
      agent.profile,
      agent.ordinal,
      agent.providerSessionId ?? null,
      agent.status,
      agent.lastSummary ?? null,
      agent.turnCount,
      agent.createdAt,
      agent.updatedAt,
    );
  }

  deleteAgentSession(id: string): void {
    this.run('UPDATE coding_turns SET agent_session_id = NULL WHERE agent_session_id = ?', id);
    this.run('DELETE FROM coding_agent_sessions WHERE id = ?', id);
  }

  // ─── 轮次 ───

  turnsOf(sessionId: string, limit = 100): CodingTurn[] {
    return this.all<TurnRow>('SELECT * FROM (SELECT * FROM coding_turns WHERE session_id = ? ORDER BY started_at DESC LIMIT ?) ORDER BY started_at ASC', sessionId, limit).map(toTurn);
  }

  /** 这通电话里、since 之后还没结束或结束在 since 之后的轮次（判断「这一轮跑的时候还有没有别的在跑」）。 */
  voiceTurnsSince(voiceSessionId: string, since: number): CodingTurn[] {
    return this.all<TurnRow>('SELECT * FROM coding_turns WHERE voice_session_id = ? AND (ended_at IS NULL OR ended_at >= ?) ORDER BY started_at ASC', voiceSessionId, since).map(toTurn);
  }

  turnOfTask(taskId: string): CodingTurn | undefined {
    const row = this.all<TurnRow>('SELECT * FROM coding_turns WHERE task_id = ? ORDER BY started_at DESC LIMIT 1', taskId)[0];
    return row !== undefined ? toTurn(row) : undefined;
  }

  /** 这通电话里已经交给 agent 的照片 id（各轮 photos 的并集）。 */
  photosHandedOver(voiceSessionId: string): Set<string> {
    const rows = this.all<{ photos_json: string | null }>('SELECT photos_json FROM coding_turns WHERE voice_session_id = ? AND photos_json IS NOT NULL', voiceSessionId);
    return new Set(rows.flatMap((row) => photosOf(row.photos_json).photos ?? []).map((photo) => photo.id));
  }

  saveTurn(turn: CodingTurn): void {
    this.run(
      `INSERT INTO coding_turns (id, session_id, task_id, run_ids, prompt, status, summary, result, error, source, profile, agent_session_id, voice_session_id, photos_json, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET run_ids = excluded.run_ids, prompt = excluded.prompt, status = excluded.status, summary = excluded.summary,
         result = excluded.result, error = excluded.error, agent_session_id = excluded.agent_session_id, photos_json = excluded.photos_json, ended_at = excluded.ended_at`,
      turn.id,
      turn.sessionId,
      turn.taskId,
      JSON.stringify(turn.runIds),
      turn.prompt,
      turn.status,
      turn.summary ?? null,
      turn.result ?? null,
      turn.error ?? null,
      turn.source,
      turn.profile ?? null,
      turn.agentSessionId ?? null,
      turn.voiceSessionId ?? null,
      turn.photos !== undefined && turn.photos.length > 0 ? JSON.stringify(turn.photos) : null,
      turn.startedAt,
      turn.endedAt ?? null,
    );
  }

  // ─── 通话接续（session.start.continueCall）───

  /** 这一通电话是接着哪一通开的（没有 = undefined）。 */
  continuedFrom(voiceSessionId: string): string | undefined {
    return this.all<{ continued_from: string }>('SELECT continued_from FROM coding_call_links WHERE voice_session_id = ?', voiceSessionId)[0]?.continued_from;
  }

  linkCall(voiceSessionId: string, continuedFrom: string, codingSessionId: string | undefined): void {
    this.run(
      `INSERT INTO coding_call_links (voice_session_id, continued_from, coding_session_id, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(voice_session_id) DO UPDATE SET continued_from = excluded.continued_from, coding_session_id = excluded.coding_session_id`,
      voiceSessionId,
      continuedFrom,
      codingSessionId ?? null,
      Date.now(),
    );
  }

  /** 语音会话表里有没有这一通（sessions 是 task-session 的表）。 */
  voiceSessionExists(voiceSessionId: string): boolean {
    return this.all<{ id: string }>('SELECT id FROM sessions WHERE id = ?', voiceSessionId).length > 0;
  }

  /** 这通电话里有没有一次 since 之后发起、还在拍的 take_photo（交互桥的 tool_call_log：发起时记 running，回填时改终态）。 */
  photoCallInFlight(voiceSessionId: string, since: number): boolean {
    try {
      return (
        this.all<{ id: number }>(
          "SELECT 1 AS id FROM tool_call_log WHERE session_id = ? AND name = 'take_photo' AND status = 'running' AND created_at >= ? LIMIT 1",
          voiceSessionId,
          since,
        ).length > 0
      );
    } catch {
      return false;
    }
  }
}
