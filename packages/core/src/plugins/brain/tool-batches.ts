/**
 * 同轮并行工具调用的纯函数部分（brain.parallelToolCalls；执行与副作用在 index.ts 的 runToolCall / runParallelBatch）。
 *
 * - planToolSegments：一次回复里的工具调用按「连续可并行段」切分。不可并行的调用（清单外、MCP、未知工具、ask_user）
 *   单独成段，并把前后的并行批次隔开——「先写文件、再读它」这类先后关系不会因为并行而乱序；
 *   开关关闭时每个调用各自成段，完全回到逐个串行。
 * - runWithLimit：有上限的并发执行，Promise.allSettled 语义（单个失败不影响其他，全部落定才返回）。
 * - parallelProgressWords：并行批次的一句进度描述（progress 中间消息的人话摘要）。
 */
import type { BrainTaskProgress } from '@cpmo/protocol';

/** 规划所需的最小调用形状（与 LlmToolCall 同构；不反向依赖 index.ts）。 */
export interface PlannedToolCall {
  id: string;
  name: string;
  arguments: string;
}

/**
 * 切分工具调用：返回按原顺序排列的段，长度 ≥2 的段并发执行，长度 1 的段走串行路径。
 * enabled=false（brain.parallelToolCalls 关闭）时每个调用各成一段。
 */
export function planToolSegments<T extends PlannedToolCall>(
  calls: readonly T[],
  isParallelSafe: (call: T) => boolean,
  enabled: boolean,
): T[][] {
  if (!enabled) return calls.map((call) => [call]);
  const segments: T[][] = [];
  let batch: T[] = [];
  const flush = (): void => {
    if (batch.length > 0) segments.push(batch);
    batch = [];
  };
  for (const call of calls) {
    if (isParallelSafe(call)) {
      batch.push(call);
      continue;
    }
    flush();
    segments.push([call]);
  }
  flush();
  return segments;
}

/**
 * 有上限的并发执行：最多 limit 个 worker 同时在跑，前面的落定后接着起下一个（不丢）。
 * 每个下标的结果按 Promise.allSettled 形状返回——worker 抛错只记在它自己的槽位里。
 */
export async function runWithLimit(
  count: number,
  limit: number,
  worker: (index: number) => Promise<void>,
): Promise<Array<PromiseSettledResult<void>>> {
  const results: Array<PromiseSettledResult<void>> = new Array<PromiseSettledResult<void>>(count);
  let next = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(Math.floor(limit), count)) }, async () => {
    while (next < count) {
      const index = next;
      next += 1;
      try {
        await worker(index);
        results[index] = { status: 'fulfilled', value: undefined };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  });
  await Promise.allSettled(lanes);
  return results;
}

/** 并行批次的进度描述：「并行执行 3 个工具（已完成 1）：read_web、calculate」。 */
export function parallelProgressWords(parallel: NonNullable<BrainTaskProgress['parallel']>): string {
  const done = parallel.done > 0 ? `（已完成 ${parallel.done}）` : '';
  const running = parallel.tools.length > 0 ? `：${parallel.tools.join('、')}` : '';
  return `并行执行 ${parallel.total} 个工具${done}${running}`;
}
