/**
 * W3C Trace Context 工具（纯函数，无插件依赖——o5-adapter 握手注入也用它）。
 *
 * traceparent: 00-<32 hex traceId>-<16 hex spanId>-<flags>
 * 参考 Go 版 agent-service 的先例：模型 WS 握手带 traceparent header，
 * 真机网关若透传即可在 Tempo 把 CPM-o Desktop 侧与模型侧串起来。
 */
import crypto from 'node:crypto';

/** 采样标志：本项目导出的 trace 一律标记 sampled。 */
const TRACE_FLAGS_SAMPLED = '01';

/** 32 hex traceId（全零非法，crypto 随机满足）。 */
export function newTraceId(): string {
  return crypto.randomBytes(16).toString('hex');
}

/** 16 hex spanId。 */
export function newSpanId(): string {
  return crypto.randomBytes(8).toString('hex');
}

/** 组装 traceparent header 值。 */
export function formatTraceparent(traceId: string, spanId: string): string {
  return `00-${traceId}-${spanId}-${TRACE_FLAGS_SAMPLED}`;
}

/** traceparent → traceId（形状不合法回 undefined）。 */
export function traceIdOfTraceparent(traceparent: string): string | undefined {
  return parseTraceparent(traceparent)?.traceId;
}

/** traceparent → { traceId, spanId }（形状不合法回 undefined）。 */
export function parseTraceparent(traceparent: string): { traceId: string; spanId: string } | undefined {
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(traceparent);
  if (match === null) return undefined;
  const [, traceId, spanId] = match;
  if (traceId === undefined || spanId === undefined || /^0+$/.test(traceId) || /^0+$/.test(spanId)) return undefined;
  return { traceId, spanId };
}
