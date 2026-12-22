/**
 * recent 策略：不调模型。记忆块沿用上一代的（原样，已在预算内），只把最近原文（delta）带过去。
 * 用于兜底（text 策略失败）与强制切换（等不及压缩）。
 */
import type { CompressInput, CompressOutput, MemoryStrategy } from './types';

export class RecentStrategy implements MemoryStrategy {
  readonly name = 'recent' as const;

  async compress(_input: CompressInput): Promise<CompressOutput> {
    return { model: '' };
  }
}
