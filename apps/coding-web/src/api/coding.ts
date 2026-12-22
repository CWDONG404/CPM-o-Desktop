/**
 * Coding 前台接口（/api/v1/coding/*，见 packages/admin-server/src/routes-coding.ts 头注释）。
 */
import type {
  CodingCallChain,
  CodingDiff,
  CodingDirListing,
  CodingFrontState,
  CodingNewSession,
  CodingSession,
  CodingSessionDetail,
  CodingTurnTimeline,
  CodingWorkspace,
  CodingWorkspaceCreate,
  CodingWorkspaceUpdate,
} from '@cpmo/protocol';
import { useLocaleStore } from '../i18n/locale';
import { apiDelete, apiGet, apiPatch, apiPost, apiPut } from './http';

/** 界面语言 → agent 口播总结的语言（语音委派那条路走 session.start.locale，这里管界面直接发的）。 */
const summaryLanguage = (): 'zh-CN' | 'en' => (useLocaleStore.getState().locale === 'en' ? 'en' : 'zh-CN');

const sessionPath = (id: string): string => `/coding/sessions/${encodeURIComponent(id)}`;

export const fetchCodingState = (): Promise<CodingFrontState> => apiGet('/coding/state');
export const setCurrentCodingWorkspace = (workspaceId: string | null): Promise<CodingFrontState> => apiPut('/coding/current-workspace', { workspaceId });
export const createCodingWorkspace = (input: CodingWorkspaceCreate): Promise<{ workspace: CodingWorkspace }> => apiPost('/coding/workspaces', input);
export const updateCodingWorkspace = (id: string, patch: CodingWorkspaceUpdate): Promise<{ workspace: CodingWorkspace }> =>
  apiPatch(`/coding/workspaces/${encodeURIComponent(id)}`, patch);
/** 普通文件夹初始化成 git 仓库（worktree=true 同时切到 worktree 隔离）。 */
export const initCodingWorkspaceGit = (id: string, worktree = true): Promise<{ workspace: CodingWorkspace; created: boolean }> =>
  apiPost(`/coding/workspaces/${encodeURIComponent(id)}/git-init`, { worktree });
export const deleteCodingWorkspace = (id: string): Promise<{ deleted: true }> => apiDelete(`/coding/workspaces/${encodeURIComponent(id)}`);

export const fetchCodingSessions = (limit = 200): Promise<{ sessions: CodingSession[] }> => apiGet(`/coding/sessions?limit=${limit}`);
export const createCodingSession = (input: CodingNewSession): Promise<{ taskId?: string; sessionId?: string }> => apiPost('/coding/sessions', { language: summaryLanguage(), ...input });
export const fetchCodingSession = (id: string): Promise<CodingSessionDetail> => apiGet(sessionPath(id));
/** 一轮里 agent 的过程（说的话 / 思考 / 工具调用与输出 / 计划）。 */
export const fetchTurnTimeline = (sessionId: string, turnId: string): Promise<CodingTurnTimeline> => apiGet(`${sessionPath(sessionId)}/turns/${encodeURIComponent(turnId)}/timeline`);
/** 交给谁：agentSessionId = 会话里这个 Agent 会话；newAgent = 新开一个这种 agent；profile = 这种 agent 最近那个；都不给 = 当前。 */
export interface CodingSendTarget {
  agentSessionId?: string;
  newAgent?: string;
  profile?: string;
}
export const sendToCodingSession = (id: string, message: string, target: CodingSendTarget = {}): Promise<{ taskId: string; appended: boolean }> =>
  apiPost(`${sessionPath(id)}/send`, { message, ...target, language: summaryLanguage() });
export const setCurrentAgentSession = (id: string, agentSessionId: string): Promise<unknown> =>
  apiPost(`${sessionPath(id)}/agents/${encodeURIComponent(agentSessionId)}/current`);
/** 「合回主目录」：失败（冲突 / 主目录不干净）抛 ApiError，消息里写明原因。 */
export const mergeCodingSession = (id: string): Promise<{ merged: boolean; target: string; commits: number }> => apiPost(`${sessionPath(id)}/merge`);
export const stopCodingSession = (id: string): Promise<unknown> => apiPost(`${sessionPath(id)}/stop`);
export const closeCodingSession = (id: string, removeWorktree?: boolean): Promise<{ note?: string }> =>
  apiPost(`${sessionPath(id)}/close`, removeWorktree === true ? { removeWorktree: true } : {});
export const deleteCodingSession = (id: string): Promise<unknown> => apiDelete(sessionPath(id));
export const fetchCodingDiff = (id: string): Promise<CodingDiff> => apiGet(`${sessionPath(id)}/diff`);

export const browseCodingDirectory = (dir?: string): Promise<CodingDirListing> =>
  apiGet(dir === undefined ? '/coding/browse' : `/coding/browse?path=${encodeURIComponent(dir)}`);

export const codingSessionKey = (id: string) => ['coding', 'session', id] as const;
export const codingDiffKey = (id: string) => ['coding', 'diff', id] as const;
export const codingTimelineKey = (sessionId: string, turnId: string) => ['coding', 'timeline', sessionId, turnId] as const;
/** 一通电话的接续链（从最早到它自己）。 */
export const fetchCallChain = (voiceSessionId: string): Promise<CodingCallChain> => apiGet(`/coding/calls/${encodeURIComponent(voiceSessionId)}/chain`);

/** 弹系统原生的「选择文件夹」对话框（由本机 admin-server 弹；用户取消 = cancelled）。 */
/** 告诉服务端右侧开着哪个会话（null = 没开）：没点名工作区的语音委派交给它。 */
export const setCodingFocus = (sessionId: string | null): Promise<unknown> => apiPost('/coding/focus', { sessionId });
/** 页面关掉 / 进后台缓存时报「没开会话」：keepalive 让卸载中的请求也发得出去（失败无所谓）。 */
export function clearCodingFocusOnUnload(): void {
  void fetch('/api/v1/coding/focus', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: null }) }).catch(() => undefined);
}
export const pickNativeFolder = (input: { prompt?: string; startDir?: string }): Promise<{ path?: string; cancelled?: true }> => apiPost('/coding/pick-folder', input);
export const pickNativeFile = (input: { prompt?: string; startDir?: string }): Promise<{ path?: string; cancelled?: true }> => apiPost('/coding/pick-file', input);
