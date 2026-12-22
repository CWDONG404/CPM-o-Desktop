/**
 * 会话切换（RotationHost）在 bridge 侧的状态与辅助——每个 CoreInteractionDuplex 一份。
 *
 * duplex 实现 RotationHost（protocol/rotation.ts）：generation() / snapshot() / cutover() / emit()。
 * 这里只放跨代的状态（代次、切换中标记、全局 unit 号、用户活动时刻、服务端会话号）与纯函数，
 * 切换本身要动 duplex 的一堆私有状态，留在 index.ts 的 cutover() 里按 IMPL-SPEC §9 的顺序执行。
 */
import type { RotationBoundarySnapshot, RotationTrigger } from '@cpmo/protocol';

/** 写进 snapshot().runningDelegations[].summary 的任务摘要长度上限。 */
export const DELEGATION_SNAPSHOT_SUMMARY_CHARS = 80;

/** 一次切换的运行记录（wire 台账 bridge.rotation 行 / 流水）。 */
export interface RotationNote {
  fromGeneration: number;
  toGeneration: number;
  trigger: RotationTrigger;
  carryoverChars: number;
  keptToolCalls: string[];
  lastUnitIndex: number;
}

export class RotationTracker {
  /** 当前代次（从 1 起；一个 core 会话串行承载的第几条 O5 连接）。 */
  generation = 1;
  /** 切换进行中（关 A → 开 B → 等就绪）。 */
  rotating = false;
  /** 最近一拍的全局 unit 号（跨代单调；新一代分帧器从这里接着编）。 */
  lastUnitIndex = 0;
  /** 最近一次检测到用户出声（上行电平过阈值 / ASR 临时字）；0 = 尚无。 */
  lastUserSpeechAt = 0;
  /** 最近一次用户文字输入或 ASR 定稿；0 = 尚无。 */
  lastUserInputAt = 0;
  /** 本代服务端 O5 会话号（session.created.session_id；排障用）。 */
  serverSessionId: string | undefined;

  noteUnit(unitIndex: number): void {
    if (unitIndex > this.lastUnitIndex) this.lastUnitIndex = unitIndex;
  }

  noteUserSpeech(ts = Date.now()): void {
    if (ts > this.lastUserSpeechAt) this.lastUserSpeechAt = ts;
  }

  noteUserInput(ts = Date.now()): void {
    if (ts > this.lastUserInputAt) this.lastUserInputAt = ts;
  }

  /** 进入新一代：代次 +1、服务端会话号清空（切换中标记由 cutover 自己管）。 */
  advance(): number {
    this.generation += 1;
    this.serverSessionId = undefined;
    return this.generation;
  }
}

/** 任务请求原文 → snapshot 摘要（按 Unicode 字符截，不切半个代理对）。 */
export function summarizeDelegation(request: string | undefined): string {
  const text = (request ?? '').replace(/\s+/g, ' ').trim();
  const characters = Array.from(text);
  return characters.length <= DELEGATION_SNAPSHOT_SUMMARY_CHARS
    ? text
    : `${characters.slice(0, DELEGATION_SNAPSHOT_SUMMARY_CHARS).join('')}…`;
}

/** 0 时刻（尚无）→ null，否则原样（snapshot 的 lastUserSpeechAt / lastUserInputAt 口径）。 */
export function tsOrNull(ts: number): number | null {
  return ts > 0 ? ts : null;
}

/** 切换失败时写进 session.state.error 的说明（原因原文透出，不概括）。 */
export function describeCutoverFailure(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `会话切换失败，语音模型连接已断开：${reason.slice(0, 200)}（请重新开始会话；这次整理好的记忆可在回放页「切换记录」里查看）`;
}

export type { RotationBoundarySnapshot };
