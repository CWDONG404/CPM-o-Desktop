/**
 * 指标事件 → eval-bridge span / tool.done（纯函数，bridge-v1 face 调用）。
 *
 * 复用既有埋点，不改 brain / interaction-bridge / o5-adapter 的插桩：
 * - delegation_llm_ms（后台大脑一次 LLM 调用）→ span model_call{surface:background}；
 * - unit_rtt_ms（前台语音模型：input.append 发出 → unit.committed 收到）→ span model_call{surface:frontend, kind:unit_rtt}；
 *   （平台约定 model_call 必带 attrs.surface，否则前台模型时延会被算进 harness 开销）；
 * - first_response_ms（回填完成 → 首个 spoken token）→ span planning{phase:backfill_to_speech}：**不再报成 model_call**——
 *   逐回合的 model_call{kind:first_response}（用户说完 → 首个 spoken delta）由 bridge-v1 face 自己报（faces/bridge-v1.ts），
 *   这段窗口若也报 model_call 会与之重叠，平台按求和扣减（平台侧指标口径：overhead = e2e − Σmodel_call − Σtool_exec）
 *   就会双重扣减；planning 不参与扣减，只留可观测性；
 * - delegation_tool_ms（后台工具执行）/ tool_call_ms（前台工具从检出到回填）→ span tool_exec（attrs.surface 区分）；
 * - delegation_route_ms（委派路由判定）/ delegation_queue_ms（任务排队到开跑）→ span planning（attrs.phase 区分）；
 * - tool_call_ms 同时给出前台调用的终态：payload.status ok / cancelled / error，value 即时延。
 * 指标 ts 是段终点（epoch ms）、value 是时长，换算到桥时钟：end = clock(ts)，start = end - value。
 */
import { METRIC_KIND, type MetricEvent } from '@cpmo/protocol';
import { METRIC_KIND_DELEGATION_ROUTE } from '../interaction-bridge/delegation-router';
import { toWireToolCallId } from '../interaction-bridge/tool-call-id';
import type { BridgeClock } from './clock';
import type { SpanFrame, SpanName, ToolDoneStatus } from './frames';

export interface ToolDoneHint {
  /** O5 原文 tool_call_id（已去掉跨代后缀）。 */
  callId: string;
  status: ToolDoneStatus;
  latencyMs: number;
}

/** span.attrs.surface 取值：前台语音模型 / 后台大脑。 */
export const SPAN_SURFACE = { frontend: 'frontend', background: 'background' } as const;

function spanOf(name: SpanName, event: MetricEvent, clock: BridgeClock, attrs: Record<string, unknown>): SpanFrame {
  const endMs = clock.fromEpochMs(event.ts);
  const startMs = Math.max(0, endMs - Math.max(0, Math.round(event.value ?? 0)));
  const cleanAttrs = Object.fromEntries(Object.entries(attrs).filter(([, value]) => value !== undefined));
  return { type: 'span', name, start_ms: startMs, end_ms: endMs, attrs: cleanAttrs };
}

/** 指标事件 → span 帧；不在白名单的 kind 返回 undefined。 */
export function spanFromMetric(event: MetricEvent, clock: BridgeClock): SpanFrame | undefined {
  const payload = event.payload ?? {};
  switch (event.kind) {
    case METRIC_KIND.DELEGATION_LLM:
      return spanOf('model_call', event, clock, { task_id: event.refId, round: payload.round, surface: SPAN_SURFACE.background });
    case METRIC_KIND.UNIT_RTT:
      return spanOf('model_call', event, clock, { surface: SPAN_SURFACE.frontend, kind: 'unit_rtt', input_id: event.refId });
    case METRIC_KIND.FIRST_RESPONSE:
      return spanOf('planning', event, clock, { phase: 'backfill_to_speech', trigger: payload.trigger });
    case METRIC_KIND.DELEGATION_TOOL:
      return spanOf('tool_exec', event, clock, { task_id: event.refId, name: payload.name, surface: SPAN_SURFACE.background });
    case METRIC_KIND.TOOL_CALL:
      return spanOf('tool_exec', event, clock, { name: payload.name, status: payload.status, surface: SPAN_SURFACE.frontend });
    case METRIC_KIND_DELEGATION_ROUTE:
      return spanOf('planning', event, clock, { phase: 'route', ...payload });
    case METRIC_KIND.DELEGATION_QUEUE:
      return spanOf('planning', event, clock, { phase: 'queue', task_id: event.refId });
    default:
      return undefined;
  }
}

export function toolDoneStatusOf(raw: unknown): ToolDoneStatus {
  if (raw === 'ok') return 'ok';
  if (raw === 'cancelled') return 'cancelled';
  return 'error';
}

/** tool_call_ms 指标 → 前台调用终态提示；其它 kind 返回 undefined。 */
export function toolDoneFromMetric(event: MetricEvent): ToolDoneHint | undefined {
  if (event.kind !== METRIC_KIND.TOOL_CALL) return undefined;
  const payload = event.payload ?? {};
  const rawId = typeof payload.toolCallId === 'string' ? payload.toolCallId : event.refId;
  if (rawId === undefined) return undefined;
  return { callId: toWireToolCallId(rawId), status: toolDoneStatusOf(payload.status), latencyMs: Math.max(0, Math.round(event.value ?? 0)) };
}
