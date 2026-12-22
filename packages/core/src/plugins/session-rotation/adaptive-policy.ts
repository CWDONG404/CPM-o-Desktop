import type { RotationConfig } from './spec';

export const UNREPORTED_UNIT_RESERVE = 128;

export interface AdaptiveRotationPlan {
  triggerTokens: number;
  forceTokens: number;
  reservedTokens: number;
  tokensPerSecond: number;
  compressionLeadSec: number;
  forceWaitSec: number;
}

export function adaptiveRotationPlan(input: {
  config: RotationConfig;
  capacity: number;
  tokens: number;
  tokensPerSecond: number;
  compressionSec: number;
  cutoverSec: number;
}): AdaptiveRotationPlan {
  const { config, capacity, tokens } = input;
  const rate = Number.isFinite(input.tokensPerSecond) ? Math.max(0, input.tokensPerSecond) : 0;
  const compressionLeadSec = Math.min(180, Math.max(config.forceWaitSec, 5, input.compressionSec * 1.5));
  const cutoverSec = Math.min(90, Math.max(3, input.cutoverSec * 1.5));
  // Reserve a complete in-flight unit and room to stop/drain before retiring the old connection.
  const reservedTokens = Math.ceil(Math.min(capacity * .2, Math.max(256, capacity * .02, rate * 10)));
  const forceTokens = Math.floor(Math.min(config.forceRatio * capacity, capacity - reservedTokens));
  const triggerTokens = Math.max(0, Math.floor(Math.min(config.triggerRatio * capacity,
    forceTokens - rate * (compressionLeadSec + config.maxWaitBoundarySec + cutoverSec))));
  const forceWaitSec = rate > 0
    ? Math.max(0, Math.min(config.forceWaitSec, (capacity - tokens - reservedTokens) / rate))
    : config.forceWaitSec;
  return { triggerTokens, forceTokens, reservedTokens, tokensPerSecond: rate, compressionLeadSec, forceWaitSec };
}
