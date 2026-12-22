/**
 * 切换准备（纯函数）：把切点、压缩产物、上一代记忆、切点之后的 delta 与进行中委派组装成 carryover 文本与
 * 切换记录的公共字段（orchestrator 只管状态机与时序）。
 */
import type { RotationBoundarySnapshot, RotationHost, RotationTrigger, RotationStrategy } from '@cpmo/protocol';
import { combineMemories, composeCarryover, type CarryoverResult } from './carryover';
import type { RotationConfig } from './spec';
import type { NewRotationRecord } from './store';
import type { StructuredMemory, Timeline, TimelineLine } from './strategies/types';

export interface CutPoint {
  ts: number;
  unitIndex: number;
  ratio: number;
  tokens: number;
}

/** 压缩完成、等边界期间挂着的产物。 */
export interface PendingMemory {
  strategy: RotationStrategy;
  memory?: StructuredMemory;
  model: string;
  compressMs: number;
  transcriptMissing: boolean;
  timeline: Timeline;
  /** 降级到 recent 的原因（text 失败 / 强制到点）。 */
  fallbackError?: string;
}

/** 上一代落定的记忆（结构化 + 渲染块原样，供 recent 复用）。 */
export interface PreviousMemory {
  memory?: StructuredMemory;
  memoryText: string;
}

export type RotationRecordBase = Omit<NewRotationRecord, 'outcome' | 'toGeneration' | 'cutoverMs'>;

export interface CutoverPlanInput {
  host: Pick<RotationHost, 'sessionId' | 'startedAt'> & { generation: number };
  snapshot: Pick<RotationBoundarySnapshot, 'runningDelegations'>;
  cut: CutPoint;
  pending: PendingMemory;
  previous: PreviousMemory;
  deltaLines: TimelineLine[];
  trigger: RotationTrigger;
  nowTs: number;
  config: RotationConfig;
}

export interface CutoverPlan {
  carry: CarryoverResult;
  /** 切换成功后应落定为「上一代记忆」的结构化记忆。 */
  memory?: StructuredMemory;
  base: RotationRecordBase;
}

const MS_PER_SEC = 1_000;

export function planCutover(input: CutoverPlanInput): CutoverPlan {
  const { host, pending, previous, cut, config } = input;
  const memory =
    pending.strategy === 'text' && pending.memory !== undefined ? combineMemories(previous.memory, pending.memory) : previous.memory;
  const carry = composeCarryover({
    ...(memory !== undefined ? { memory } : {}),
    ...(pending.strategy === 'recent' ? { memoryTextOverride: previous.memoryText } : {}),
    deltaLines: input.deltaLines,
    running: input.snapshot.runningDelegations.map((item) => ({ taskId: item.taskId, summary: item.summary, startedAt: item.startedAt })),
    startedAt: host.startedAt,
    spanEndSec: Math.max(0, (input.nowTs - host.startedAt) / MS_PER_SEC),
    currentGeneration: host.generation,
    config,
  });
  const base: RotationRecordBase = {
    sessionId: host.sessionId,
    fromGeneration: host.generation,
    trigger: input.trigger,
    strategy: pending.strategy,
    ratioAtTrigger: cut.ratio,
    tokensEstAtTrigger: cut.tokens,
    contextTokens: config.contextTokens,
    cutTs: cut.ts,
    cutUnitIndex: cut.unitIndex,
    memoryText: carry.memoryText,
    deltaText: carry.deltaText,
    tasksText: carry.tasksText,
    carryoverText: carry.text,
    memoryChars: carry.memoryChars,
    deltaChars: carry.deltaChars,
    compressMs: pending.compressMs,
    model: pending.model,
    transcriptMissing: pending.transcriptMissing,
    ...(carry.trace.length > 0 ? { trace: JSON.stringify(carry.trace) } : {}),
  };
  return { carry, base, ...(memory !== undefined ? { memory } : {}) };
}
