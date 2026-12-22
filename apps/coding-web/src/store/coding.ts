/**
 * Coding 前台 store：工作区 / agent 档位（CodingFrontState）、agent 会话列表，以及「后台任务 → agent 会话」映射
 * （对话流里的委派芯片据此跳到对应会话）。由 hooks/useCodingSync 灌数（GET + 管理 WS coding.event）。
 * 新建会话 / 管理工作区两个弹窗的开关也在这里（侧栏展开态、收起态图标栏都能打开，弹窗在外壳里只挂一次）。
 */
import { create } from 'zustand';
import type { CodingEvent, CodingFrontState, CodingSession, CodingSessionStatus, CodingTurn, CodingWorkspace } from '@cpmo/protocol';

export type CodingLoadState = 'loading' | 'ready' | 'unavailable' | 'error';

export interface CodingState {
  front: CodingFrontState | null;
  sessions: CodingSession[];
  load: CodingLoadState;
  /** 后台任务 id → agent 会话 id（会话的 activeTaskId、各轮的 taskId、界面新建时的回包）。 */
  taskSessions: Record<string, string>;
  newSessionOpen: boolean;
  /** 新建会话弹窗预选的工作区（左栏工作区组头的「+」）。 */
  newSessionWorkspaceId: string | undefined;
  workspacesOpen: boolean;
  /**
   * 选中但没展开的会话（新建会话后：左栏高亮、语音委派交给它，右侧不自动展开）。打开 / 关上抽屉时清掉，
   * 抽屉开着时以抽屉里的会话为准。
   */
  selectedSessionId: string | undefined;
  /**
   * 左栏点了某个 Agent 会话子行：抽屉按它聚焦（只看它的轮次、下一句交给它）；点会话行本身 = 不带 agentSessionId（清掉聚焦）。
   * at 让同一个再点一次也生效。
   */
  agentFocus: { sessionId: string; agentSessionId?: string; at: number } | undefined;
  focusAgentSession(sessionId: string, agentSessionId?: string): void;
  /** 最近一轮语音委派落到哪个会话（本次通话的活落到哪，没开抽屉时左栏就选中哪个）。 */
  lastVoiceTurn: { sessionId: string; voiceSessionId: string; startedAt: number } | undefined;
  setFront(front: CodingFrontState): void;
  setSessions(sessions: CodingSession[]): void;
  setLoad(load: CodingLoadState): void;
  apply(event: CodingEvent): void;
  linkTask(taskId: string, sessionId: string): void;
  linkTurns(turns: readonly CodingTurn[]): void;
  setNewSessionOpen(open: boolean, workspaceId?: string): void;
  setWorkspacesOpen(open: boolean): void;
  selectSession(id: string | undefined): void;
}

const byUpdated = (a: CodingSession, b: CodingSession): number => b.updatedAt - a.updatedAt;

function withSessionTasks(map: Record<string, string>, sessions: readonly CodingSession[]): Record<string, string> {
  let next = map;
  for (const session of sessions) {
    if (session.activeTaskId !== undefined && next[session.activeTaskId] !== session.id) {
      if (next === map) next = { ...map };
      next[session.activeTaskId] = session.id;
    }
  }
  return next;
}

export const useCoding = create<CodingState>()((set) => ({
  front: null,
  sessions: [],
  load: 'loading',
  taskSessions: {},
  newSessionOpen: false,
  newSessionWorkspaceId: undefined,
  workspacesOpen: false,
  selectedSessionId: undefined,
  agentFocus: undefined,
  focusAgentSession: (sessionId, agentSessionId) => set({ agentFocus: { sessionId, ...(agentSessionId !== undefined ? { agentSessionId } : {}), at: Date.now() } }),
  lastVoiceTurn: undefined,
  setFront: (front) => set({ front }),
  setSessions: (sessions) => set((state) => ({ sessions: [...sessions].sort(byUpdated), taskSessions: withSessionTasks(state.taskSessions, sessions), load: 'ready' })),
  setLoad: (load) => set({ load }),
  apply: (event) =>
    set((state) => {
      switch (event.type) {
        case 'session': {
          const rest = state.sessions.filter((item) => item.id !== event.session.id);
          return { sessions: [event.session, ...rest].sort(byUpdated), taskSessions: withSessionTasks(state.taskSessions, [event.session]) };
        }
        case 'session_removed':
          return { sessions: state.sessions.filter((item) => item.id !== event.sessionId), ...(state.selectedSessionId === event.sessionId ? { selectedSessionId: undefined } : {}) };
        case 'turn': {
          const turn = event.turn;
          const voiceTurn =
            turn.voiceSessionId !== undefined && (state.lastVoiceTurn === undefined || turn.startedAt >= state.lastVoiceTurn.startedAt)
              ? { lastVoiceTurn: { sessionId: turn.sessionId, voiceSessionId: turn.voiceSessionId, startedAt: turn.startedAt } }
              : {};
          return state.taskSessions[turn.taskId] === turn.sessionId ? voiceTurn : { ...voiceTurn, taskSessions: { ...state.taskSessions, [turn.taskId]: turn.sessionId } };
        }
        case 'workspaces':
          return { front: event.state };
      }
      return {};
    }),
  linkTask: (taskId, sessionId) => set((state) => (state.taskSessions[taskId] === sessionId ? {} : { taskSessions: { ...state.taskSessions, [taskId]: sessionId } })),
  linkTurns: (turns) =>
    set((state) => {
      const missing = turns.filter((turn) => state.taskSessions[turn.taskId] !== turn.sessionId);
      if (missing.length === 0) return {};
      const next = { ...state.taskSessions };
      for (const turn of missing) next[turn.taskId] = turn.sessionId;
      return { taskSessions: next };
    }),
  selectSession: (selectedSessionId) => set((state) => (state.selectedSessionId === selectedSessionId ? {} : { selectedSessionId })),
  setNewSessionOpen: (newSessionOpen, workspaceId) => set({ newSessionOpen, newSessionWorkspaceId: newSessionOpen ? workspaceId : undefined }),
  setWorkspacesOpen: (workspacesOpen) => set({ workspacesOpen }),
}));

const STATUS_RANK: Record<CodingSessionStatus, number> = { needs_you: 0, working: 1, failed: 2, idle: 2, closed: 3 };

export interface CodingWorkspaceGroup {
  /** 组键：工作区 id；临时目录 = SCRATCH_GROUP；工作区已删但会话还在 = `gone:<id>`。 */
  key: string;
  workspace?: CodingWorkspace;
  name: string;
  current: boolean;
  /** 未关闭的会话：需要你 → 进行中 → 其余按更新时间倒序。 */
  sessions: CodingSession[];
  closed: CodingSession[];
  needsYou: number;
  working: number;
  lastActive: number;
}

export const SCRATCH_GROUP = '__scratch__';

/**
 * 侧栏一级 = 工作区：每个登记的工作区一组（没有会话也列出，方便在里面新开），临时目录 / 已删工作区的会话各成一组。
 * 组序：最近有动静的在前；没有会话的工作区排最后（按名字）。
 */
export function groupByWorkspace(sessions: readonly CodingSession[], workspaces: readonly CodingWorkspace[], currentId: string | undefined, scratchName: string): CodingWorkspaceGroup[] {
  const groups = new Map<string, CodingWorkspaceGroup>();
  const make = (key: string, name: string, workspace?: CodingWorkspace): CodingWorkspaceGroup => ({
    key,
    name,
    ...(workspace !== undefined ? { workspace } : {}),
    current: workspace !== undefined && workspace.id === currentId,
    sessions: [],
    closed: [],
    needsYou: 0,
    working: 0,
    lastActive: 0,
  });
  for (const workspace of workspaces) groups.set(workspace.id, make(workspace.id, workspace.name, workspace));
  for (const session of sessions) {
    const key = session.workspaceId === undefined ? SCRATCH_GROUP : groups.has(session.workspaceId) ? session.workspaceId : `gone:${session.workspaceId}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = make(key, key === SCRATCH_GROUP ? scratchName : (session.workspaceName ?? session.workspaceId ?? scratchName));
      groups.set(key, group);
    }
    if (session.status === 'closed') group.closed.push(session);
    else group.sessions.push(session);
    if (session.status === 'needs_you') group.needsYou += 1;
    if (session.status === 'working') group.working += 1;
    group.lastActive = Math.max(group.lastActive, session.updatedAt);
  }
  for (const group of groups.values()) {
    group.sessions.sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.updatedAt - a.updatedAt);
    group.closed.sort(byUpdated);
  }
  return [...groups.values()].sort((a, b) => {
    const emptyA = a.sessions.length + a.closed.length === 0;
    const emptyB = b.sessions.length + b.closed.length === 0;
    if (emptyA !== emptyB) return emptyA ? 1 : -1;
    if (emptyA) return a.name.localeCompare(b.name);
    return b.lastActive - a.lastActive;
  });
}

export const codingSessionPath = (id: string): string => `/coding/${encodeURIComponent(id)}`;

/** 语音会话本身就在页面上的路由（Coding 前台 / 经典对话页）：会话舱在这些页面不出。 */
export function isVoiceSurfacePath(pathname: string): boolean {
  return pathname === '/' || pathname === '/chat' || pathname === '/voice' || pathname.startsWith('/coding/');
}
