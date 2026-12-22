/**
 * tool_call_id 跨代映射（会话切换：一个 core 会话串行承载多条 O5 连接，每条连接 = 一代）。
 *
 * O5 每条连接的 tool_call_id 都从 tc_000001 重新编号：新一代（B）下发的 tc_000001 与上一代（A）的同名——
 * 不映射的话会被管道台账当成重复下发直接吞掉（PipeLedger.open 对已知 id 返回 false），brain 的 toolCallKey /
 * tool_call_log / 内容块反查也全部撞号。在 bridge 边界统一做映射：
 *
 *   wire（O5 原文）            internal（bridge / brain / 台账 / 内容块）
 *   第 1 代  tc_000001    ⇄    tc_000001                 （首代原样，老库 / 老导出口径不变）
 *   第 2 代  tc_000001    ⇄    tc_000001.g2
 *
 * 检出（handleToolCall / handleToolCallAborted）入口即映射成 internal；只有 pushToolResult 之前还原成 wire id，
 * 且 internal 所属代次 ≠ 当前代次时绝不回填（无主 tool_result 会让 O5 当场断会话——architecture §14.8）。
 *
 * 后缀分隔符用 `.`（方案文稿写的是 `#`）：内部 id 会原样出现在后台模型的 mailbox / 【新管道】文案里，后台模型按
 * 【回复:id】标记路由多管道结论（brain/reply-routing.ts，id 字符集 `[A-Za-z0-9_.-]`），`#` 不在字符集内——带 `#` 的
 * 标记匹配失败，不但路由错管道，标记本身还会被念出来；`.` 在字符集内且真实 id（tc_%06d / call_xxx）里不会以 `.g<n>` 结尾。
 */

/** 代次后缀：`.g<n>`（n ≥ 2；第 1 代不带后缀）。 */
const GENERATION_SUFFIX = /\.g(\d+)$/;

/** 首代（无后缀）的代次。 */
export const FIRST_GENERATION = 1;

/** MiniCPM-o 5.5 下发的 tool_call_id → bridge 内部 id（首代原样；其余代次加 `.g<n>` 后缀）。 */
export function toInternalToolCallId(raw: string, generation: number): string {
  return generation <= FIRST_GENERATION ? raw : `${raw}.g${generation}`;
}

/** bridge 内部 id → 发回 O5 的原始 tool_call_id（去掉代次后缀）。 */
export function toWireToolCallId(internal: string): string {
  return internal.replace(GENERATION_SUFFIX, '');
}

/** bridge 内部 id 所属的代次（无后缀 = 首代）。 */
export function generationOfToolCallId(internal: string): number {
  const match = GENERATION_SUFFIX.exec(internal);
  if (match === null) return FIRST_GENERATION;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed >= FIRST_GENERATION ? parsed : FIRST_GENERATION;
}
