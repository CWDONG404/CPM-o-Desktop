/**
 * 委派中间消息流的纯函数层（增量游标合并；UI 组件只做渲染与轮询触发）。
 * 单测：apps/admin-web/test/delegation-messages.test.ts
 */
import type { BrainTaskMessage, BrainTaskProgress } from '@cpmo/protocol';

/** 前端保留的中间消息上界（服务端环形 128 条/任务，前端同界防长会话内存无限涨）。 */
export const DELEGATION_MESSAGES_MAX = 128;

/**
 * 进度一句话的文案面（= 文案包 activity 的 phases / progress 两块；纯函数不碰 React，由调用方把 useMessages().activity 递进来）。
 * progress.note / parallel / tool 各自带自己的前导分隔（中文「：」无空格、英文 ": " 等由各语言文案决定），本函数不再拼分隔符。
 */
export interface ProgressWords {
  phases: Readonly<Record<BrainTaskProgress['phase'], string>>;
  progress: {
    round(round: number, maxRounds: number): string;
    elapsed(seconds: number): string;
    note(note: string): string;
    parallel(done: number, total: number, tools: readonly string[]): string;
    tool(tool: string): string;
  };
}

/**
 * 结构化进度 → 阶段一句（"执行工具 web_search" / "等你回答：从哪个城市出发？" / "执行工具 并行 1/3（a、b）"）：
 * 对话流过程组组头用它（轮次 / 耗时另排）。
 */
export function formatPhase(p: BrainTaskProgress, words: ProgressWords): string {
  const phase = words.phases[p.phase] ?? p.phase;
  // 等你回答：直接露出问题本身（比工具名 ask_user 有用得多）；其余阶段照旧带工具名
  const detail =
    p.phase === 'awaiting_user'
      ? p.note !== undefined && p.note !== '' ? words.progress.note(p.note) : ''
      : p.parallel !== undefined
        ? words.progress.parallel(p.parallel.done, p.parallel.total, p.parallel.tools)
        : p.tool !== undefined && p.tool !== '' ? words.progress.tool(p.tool) : '';
  return `${phase}${detail}`;
}

/**
 * 结构化进度 → 一句话（"第 3/8 轮 · 执行工具 web_search · 已 12s"）。
 * 后台已给出人话 content，此处按结构化字段再组织一条更短的口径，供任务页复用。
 */
export function formatProgress(p: BrainTaskProgress, words: ProgressWords): string {
  const seconds = Math.max(0, Math.round(p.elapsedMs / 1000));
  return `${words.progress.round(p.round, p.maxRounds)} · ${formatPhase(p, words)} · ${words.progress.elapsed(seconds)}`;
}

/**
 * 增量页合并：按 seq 去重（同 seq 以新页为准——覆盖大脑重启后 seq 重来的极端情况），
 * 升序排序后尾部截断到上界（与服务端环形语义一致：只留最新的一段）。
 */
export function mergeDelegationMessages(
  prev: readonly BrainTaskMessage[],
  incoming: readonly BrainTaskMessage[],
  max: number = DELEGATION_MESSAGES_MAX,
): BrainTaskMessage[] {
  if (incoming.length === 0) return [...prev];
  const bySeq = new Map<number, BrainTaskMessage>();
  for (const item of prev) bySeq.set(item.seq, item);
  for (const item of incoming) bySeq.set(item.seq, item);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-max);
}

/** 一条中间消息列表里最新的结构化进度（渲染芯片/任务页用；无则 undefined）。 */
export function latestProgress(messages: readonly BrainTaskMessage[]): BrainTaskProgress | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const progress = messages[i]!.progress;
    if (progress !== undefined) return progress;
  }
  return undefined;
}
