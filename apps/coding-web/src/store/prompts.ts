/**
 * 「需要你回应」队列（授权 / 提问）——与 core user-prompt 中心同步：
 * - 交互 WS `prompt.request` / `prompt.closed`（会话内即时）；
 * - 管理 WS `/ws` `prompt.event`（任意页面、会话已结束的后台任务也能收到）；
 * - 挂载时 GET /prompts 拉一次存量。
 * 同一时刻只展示队首；回应走 POST /prompts/:id/respond（对话页也可经交互 WS，同语义）。
 */
import { create } from 'zustand';
import type { UserPrompt, UserPromptEvent, UserPromptResponse } from '@cpmo/protocol';
import { apiGet, apiPost } from '../api/http';

export type { UserPrompt, UserPromptResponse };

export interface PromptsState {
  queue: UserPrompt[];
  /** 服务端事件（opened/closed）。 */
  apply(event: UserPromptEvent): void;
  /** WS prompt.request（服务端保证同一 id 只推一次；重复入队去重）。 */
  enqueue(prompt: UserPrompt): void;
  remove(id: string): void;
  /** 回应并出队（乐观出队；服务端 404=已关闭，同样出队）。 */
  respond(id: string, response: UserPromptResponse): Promise<void>;
  /** 拉存量（挂载 / WS 重连）。 */
  refresh(): Promise<void>;
}

export const usePrompts = create<PromptsState>()((set, get) => ({
  queue: [],
  apply: (event) => {
    if (event.type === 'opened') get().enqueue(event.prompt);
    else get().remove(event.prompt.id);
  },
  enqueue: (prompt) =>
    set((state) => (state.queue.some((item) => item.id === prompt.id) ? state : { queue: [...state.queue, prompt].sort((a, b) => a.createdAt - b.createdAt) })),
  remove: (id) => set((state) => (state.queue.some((item) => item.id === id) ? { queue: state.queue.filter((item) => item.id !== id) } : state)),
  respond: async (id, response) => {
    get().remove(id);
    try {
      await apiPost(`/prompts/${encodeURIComponent(id)}/respond`, response);
    } catch {
      // 已关闭（超时/取消）或网关缺席：出队即可，不打扰
    }
  },
  refresh: async () => {
    try {
      const list = await apiGet<UserPrompt[]>('/prompts');
      set({ queue: [...list].sort((a, b) => a.createdAt - b.createdAt) });
    } catch {
      // 网关缺席（未随 core 启动）：保持现状
    }
  },
}));

/** 队首预告文案。 */
export function promptPreview(prompt: UserPrompt): string {
  if (prompt.kind === 'authorize') return prompt.notice !== undefined && prompt.notice !== '' ? `授权「${prompt.notice}；${prompt.action}」` : `授权「${prompt.action}」`;
  return `后台提问「${prompt.question}」`;
}

// dev 调试口：不触发高风险工具也能演练弹卡（仅 dev 构建暴露，生产 bundle 不含）
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).__cpmPrompts = usePrompts;
}
