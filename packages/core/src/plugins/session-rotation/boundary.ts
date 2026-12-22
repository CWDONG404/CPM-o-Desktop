/**
 * 稳定边界判定（纯函数，orchestrator ready 期间每 250ms 调一次）：
 * 用户静默 ≥ idleMs 且 AI 不在说话 且 无未闭合 tool_call 且 语音模型侧就绪 且（waitDelegations 时）无运行中委派；
 * ready 之后等待超过 maxWaitBoundarySec 则放宽委派条件（取「下一个可行边界」）。
 * 不等后台任务时（配置关 / 已放宽 / 中途启用视频由调用方把 waitDelegations 置 false），等待回填的委派管道也不算
 * 未闭合调用（只看 pendingForegroundToolCall）：这些调用在切换时进 keptToolCalls、任务照跑，否则放宽永远等不到。
 */
import type { RotationBoundarySnapshot } from '@cpmo/protocol';
import type { RotationConfig } from './spec';

const MS_PER_SEC = 1_000;

export interface BoundaryInput {
  snapshot: RotationBoundarySnapshot;
  config: Pick<RotationConfig, 'idleMs' | 'maxWaitBoundarySec' | 'waitDelegations'>;
  now: number;
  /** 进入 ready 的时刻（放宽计时起点）。 */
  readyAt: number;
}

export function isStableBoundary({ snapshot, config, now, readyAt }: BoundaryInput): boolean {
  const lastUser = Math.max(snapshot.lastUserSpeechAt ?? 0, snapshot.lastUserInputAt ?? 0);
  const quiet = now - lastUser >= config.idleMs;
  const relaxed = now - readyAt >= config.maxWaitBoundarySec * MS_PER_SEC;
  const waitingDelegations = config.waitDelegations && !relaxed;
  const delegationsOk = !waitingDelegations || snapshot.runningDelegations.length === 0;
  const toolCallsOk = waitingDelegations ? !snapshot.pendingToolCall : !snapshot.pendingForegroundToolCall;
  return quiet && !snapshot.aiSpeaking && toolCallsOk && snapshot.backendReady && delegationsOk;
}
