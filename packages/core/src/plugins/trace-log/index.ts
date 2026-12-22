/**
 * trace-log 插件 —— JSONL 流水账（实现见 services/trace-log.ts）。
 *
 * 提供 ctx.traceLog：构造时订阅 AgentBus 全 topic 落账；
 * 其他插件可直接 ctx.traceLog.append(kind, summary, data) 记自定义条目。
 * 开关走配置中心 namespace 'developer'（enabled && traceLog）。
 */
import { Context } from 'cordis';
import { TraceLogService, type TraceLogOptions } from '../../services/trace-log';

export {
  compactTraceValue,
  developerConfigSpec,
  DEFAULT_TRACE_DIR,
  TraceLogService,
  type TraceLogOptions,
} from '../../services/trace-log';

export const name = 'trace-log';
export const inject = ['bus', 'configCenter', 'configRegistry'];

export function apply(ctx: Context, config: TraceLogOptions = {}): void {
  ctx.provide('traceLog', new TraceLogService(ctx, config));
}
