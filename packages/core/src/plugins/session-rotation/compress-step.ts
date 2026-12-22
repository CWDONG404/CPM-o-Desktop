/**
 * 压缩一步（orchestrator 的 compressing 阶段）：跑配置的策略；失败（且不是被中止）降级 recent，并把原因带在产物上。
 * 调用方负责中止 / 换代守卫（本函数只在被中止时原样抛出，让调用方识别）。
 */
import type { RotationStrategy } from '@cpmo/protocol';
import type { PendingMemory } from './cutover';
import type { CompressInput, MemoryStrategy } from './strategies/types';

export interface CompressStepDeps {
  strategies: Record<RotationStrategy, MemoryStrategy>;
  trace: (summary: string, data?: unknown) => void;
  now: () => number;
}

export async function compressWindow(deps: CompressStepDeps, strategyName: RotationStrategy, input: CompressInput): Promise<PendingMemory> {
  const started = deps.now();
  const strategy = deps.strategies[strategyName];
  const transcriptMissing = input.timeline.userLines === 0;
  try {
    const output = await strategy.compress(input);
    return {
      strategy: strategy.name,
      model: output.model,
      compressMs: deps.now() - started,
      transcriptMissing,
      timeline: input.timeline,
      ...(output.memory !== undefined ? { memory: output.memory } : {}),
    };
  } catch (error) {
    if (input.signal?.aborted === true || strategy.name === 'recent') throw error;
    const message = error instanceof Error ? error.message : String(error);
    deps.trace('compress-fallback', { sessionId: input.sessionId, strategy: strategy.name, error: message });
    const output = await deps.strategies.recent.compress(input);
    return {
      strategy: 'recent',
      model: output.model,
      compressMs: deps.now() - started,
      transcriptMissing,
      timeline: input.timeline,
      fallbackError: message,
      ...(output.memory !== undefined ? { memory: output.memory } : {}),
    };
  }
}
