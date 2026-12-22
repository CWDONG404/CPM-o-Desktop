/**
 * 单测用的假会话推送目标（ext/session-push 扩展点）。
 *
 * 公共面的用例只验「挂点有没有接对」，不依赖本发行自带的那个目标（它的开关、端点、文案都是它自己的事）。
 */
import { registerSessionPushTarget, sessionPushTarget, type SessionPushResult, type SessionPushTarget } from '../../src/ext/session-push/registry';

export const FAKE_PUSH_WORDS = {
  action: '推送到示例库',
  done: (url: string): string => (url !== '' ? `已推送：${url}` : '已推送'),
  pending: (detail: string): string => `处理中：${detail}`,
  failed: (error: string): string => `推送失败：${error}`,
} as const;

export function fakeSessionPushTarget(available: boolean, push?: (id: string) => Promise<SessionPushResult>): SessionPushTarget {
  return {
    id: 'fake',
    namespaces: ['demo-push'],
    useAvailable: () => available,
    useWords: () => FAKE_PUSH_WORDS,
    push: push ?? (async () => ({ status: 'done', url: 'https://library.example.com/s/1' })),
  };
}

/** 换上假目标，返回复原函数。 */
export function useFakeSessionPush(available = true): () => void {
  const previous = sessionPushTarget();
  registerSessionPushTarget(fakeSessionPushTarget(available));
  return () => registerSessionPushTarget(previous);
}
