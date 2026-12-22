/**
 * 口播回放的纯函数层：活动流话语条目 ↔ utterance（录音段）关联。
 *
 * 关联口径（数据两侧无共享 id，只能按事实对齐）：
 * - 角色必须一致（user/assistant）；
 * - 时间窗：条目起点 ts 落在 [startedAt - TOLERANCE, startedAt + durationMs + TOLERANCE]
 *   内才算候选（转写首条增量与录音段起点来自同一链路的相邻时刻，正常偏差 <1s；
 *   TOLERANCE 放宽到 5s 容纳 ASR 回填/收段延迟）；
 * - 多候选取起点差最小者；无候选返回 undefined（UI 显示禁用态「未收段」）。
 *
 * 单测：apps/admin-web/test/replay-match.test.ts
 */

/** 匹配所需的 utterance 最小面（与 GET /sessions/:id/utterances 的 UtteranceItem 兼容）。 */
export interface ReplayUtterance {
  id: string;
  role: 'user' | 'assistant';
  /** 段起始墙钟（ms epoch）。 */
  startedAt: number;
  durationMs: number;
  /**
   * 段结束墙钟（缺省 startedAt + durationMs）。显示时合并出的条目（store/utteranceMerge.ts）由多段组成，
   * 区间终点取最后一段的结束——累加的音频时长和墙钟跨度不一定相等。
   */
  endedAt?: number;
  /** 是否有音频文件可播（GET /api/v1/recordings/:id.wav）。 */
  hasAudio: boolean;
}

/** 录音段区间终点（墙钟）。 */
export function utteranceEnd(utterance: ReplayUtterance): number {
  return utterance.endedAt ?? utterance.startedAt + Math.max(utterance.durationMs, 0);
}

/** 时间窗容差（ms）：容纳 VAD 收段/转写增量/落库的正常错位。 */
export const REPLAY_MATCH_TOLERANCE_MS = 5_000;

/** 话语条目 → 最匹配的录音段（角色一致 + 时间窗内起点差最近；无候选 undefined）。 */
export function matchUtterance<T extends ReplayUtterance>(
  entry: { role: 'user' | 'assistant'; ts: number },
  utterances: readonly T[],
): T | undefined {
  let best: T | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const utterance of utterances) {
    if (utterance.role !== entry.role) continue;
    const windowStart = utterance.startedAt - REPLAY_MATCH_TOLERANCE_MS;
    const windowEnd = utteranceEnd(utterance) + REPLAY_MATCH_TOLERANCE_MS;
    if (entry.ts < windowStart || entry.ts > windowEnd) continue;
    const distance = Math.abs(utterance.startedAt - entry.ts);
    if (distance < bestDistance) {
      best = utterance;
      bestDistance = distance;
    }
  }
  return best;
}
