/**
 * 会话推送扩展点的消费面（公共代码只从这里取东西，不直接碰任何目标文件）。
 *
 * 自带目标的装载：`import.meta.glob('./providers/*.tsx', { eager: true })` —— 目录里有文件就在模块求值期
 * 被静态引入并自行注册；目录空着 / 整个目录不在（公开发行）时 glob 返回空集，构建与类型检查都不会出错。
 */
import { sessionPushTarget, type SessionPushResult, type SessionPushWords } from './registry';

// 自带目标（公开发行里这个目录不存在，glob 得到空集）。只要副作用，不要返回值。
void import.meta.glob('./providers/*.tsx', { eager: true });

export { registerSessionPushTarget, sessionPushNamespaces, sessionPushTarget, type SessionPushResult, type SessionPushTarget, type SessionPushWords } from './registry';

/** 现在能不能推（没有目标 → false，入口整体隐藏）。 */
export function useSessionPushAvailable(): boolean {
  return sessionPushTarget()?.useAvailable() === true;
}

/** 目标的文案（没有目标 → undefined）。 */
export function useSessionPushWords(): SessionPushWords | undefined {
  return sessionPushTarget()?.useWords();
}

/** 发起一次推送；没有目标时是编程错误（入口本该已经隐藏），显式抛错而不是静默成功。 */
export async function pushSession(sessionId: string): Promise<SessionPushResult> {
  const target = sessionPushTarget();
  if (target === undefined) throw new Error('session push: no target registered');
  return target.push(sessionId);
}
