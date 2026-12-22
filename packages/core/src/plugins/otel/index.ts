/**
 * otel 插件 —— 端到端回合 trace 的 OpenTelemetry 导出（默认关）。
 *
 * - 配置 namespace 'otel'：enabled（默认 false——不内置任何收集器，要导出就自己开开关、填端点）/
 *   otlpEndpoint（默认留空，填自己的 OTLP HTTP 入口根地址）/ serviceName / grafanaBaseUrl /
 *   tempoDatasourceUid；
 * - 开关开着但 otlpEndpoint 留空时同样不导出（没有去处，静默短路）；
 * - enabled 时以 @opentelemetry/sdk-trace-node + OTLP HTTP exporter 把 turn-trace
 *   闭合的回合 span 树同步导出：traceId / 根 spanId 用 PinnedIdGenerator 钉成 CPM-o Desktop 侧
 *   同一对 id——Tempo 里直接用监控页展示的 traceId 查询；回合带 parentSpanId（O5 WS 握手
 *   traceparent 的 spanId）时根 span 挂在该远端父节点下，与网关 model.gateway.session 同父同树；
 * - 失败静默降级：只打一次告警（traceLog + console.warn），后续失败不再刷屏，
 *   绝不反噬业务路径（旁路纪律，同 MetricsCenter.record）；
 * - 配置热生效：变更即弃旧 provider，下个回合按新配置重建。
 */
import { Context } from 'cordis';
import { z } from 'zod';
import {
  ROOT_CONTEXT,
  SpanStatusCode,
  TraceFlags,
  trace as otelTraceApi,
  type AttributeValue,
  type Context as OtelContext,
} from '@opentelemetry/api';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  type IdGenerator,
  type ReadableSpan,
  type SpanExporter,
} from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import type { TurnTrace, TurnTraceOtelInfo } from '@cpmo/protocol';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';
import { newSpanId, newTraceId } from '../turn-trace/w3c';
// 类型侧引入以激活 Context 模块增强（ctx.traceLog 可选告警落账）
import type {} from '../trace-log';

declare module 'cordis' {
  interface Context {
    otel: OtelExportCenter;
  }
}

/**
 * 观测后端地址缺省留空：不内置任何收集器，由使用方在设置页 / 配置文件里填自己的。
 * （装好 Tempo + Grafana 的部署可以在预置配置里把这三项一次填好，见 otlpEndpoint 的说明。）
 */
const DEFAULT_OTLP_ENDPOINT = '';
const DEFAULT_GRAFANA_BASE_URL = '';
const DEFAULT_SERVICE_NAME = 'cpm-harness';
const DEFAULT_TEMPO_DATASOURCE_UID = 'tempo';

/** OTLP HTTP traces 路径（exporter url = otlpEndpoint + 此路径）。 */
const OTLP_TRACES_PATH = '/v1/traces';

/** instrumentation scope 名。 */
const TRACER_NAME = 'cpm-harness.turn-trace';

export const otelConfigSpec = defineConfigSpec({
  namespace: 'otel',
  label: '链路追踪导出（OTel）',
  description:
    '端到端回合 trace 导出到 Tempo 或任意 OTLP HTTP 收集器。默认关闭，也不内置收集器地址：要用就先填「OTLP HTTP 端点」再打开开关。失败静默降级，不影响交互链路。监控页「端到端回合」每行可一键在 Grafana 打开同一 traceId。',
  schema: z.object({
    enabled: z.boolean(),
    otlpEndpoint: z.string(),
    serviceName: z.string().min(1),
    grafanaBaseUrl: z.string(),
    tempoDatasourceUid: z.string().min(1),
  }),
  defaults: {
    enabled: false,
    otlpEndpoint: DEFAULT_OTLP_ENDPOINT,
    serviceName: DEFAULT_SERVICE_NAME,
    grafanaBaseUrl: DEFAULT_GRAFANA_BASE_URL,
    tempoDatasourceUid: DEFAULT_TEMPO_DATASOURCE_UID,
  },
  blankMeansUnset: ['otlpEndpoint', 'grafanaBaseUrl'],
  uiHints: {
    enabled: {
      label: '导出开关',
      help: '默认关闭。打开后，每个闭合回合的 span 树实时发往下面填的 OTLP 端点；端点留空则仍然不发。失败静默降级（只告警一次），不影响交互链路。',
      tier: 'common',
    },
    otlpEndpoint: {
      label: 'OTLP HTTP 端点',
      help: '收集器的根地址，不带 /v1/traces（形如 https://你的收集器:4318）。默认留空＝不导出，填好并打开上面的开关才会发送。',
      tier: 'common',
    },
    serviceName: { label: '服务名', help: 'Tempo/Grafana 里的 service.name 资源属性。', tier: 'common' },
    grafanaBaseUrl: {
      label: 'Grafana 地址',
      help: '监控页「在 Grafana 打开」外链的根地址；留空则不出外链。',
      tier: 'common',
    },
    tempoDatasourceUid: {
      label: 'Tempo 数据源 uid',
      help: 'Grafana Explore 外链指向的数据源 uid（问你的观测栈管理员；Tempo 数据源多数沿用 tempo 这个名字，所以缺省就是它）。',
      tier: 'advanced',
    },
  },
});

/**
 * id 钉住器：导出回合根 span 前 pin 成 CPM-o Desktop 侧同一对 traceId / spanId（子 span id 仍随机）。
 * spanId 只钉一次（取走即清）——根 span 之后的子 span 立刻回到随机。
 */
class PinnedIdGenerator implements IdGenerator {
  private pinnedTrace = '';
  private pinnedSpan = '';

  pin(traceId: string, spanId: string = ''): void {
    this.pinnedTrace = traceId;
    this.pinnedSpan = spanId;
  }

  generateTraceId(): string {
    return this.pinnedTrace !== '' ? this.pinnedTrace : newTraceId();
  }

  generateSpanId(): string {
    if (this.pinnedSpan !== '') {
      const id = this.pinnedSpan;
      this.pinnedSpan = '';
      return id;
    }
    return newSpanId();
  }
}

/** 导出结果观察壳：失败上抛给 onError（BatchSpanProcessor 自身只 diag 打日志）。 */
class GuardedExporter implements SpanExporter {
  constructor(
    private readonly inner: SpanExporter,
    private readonly onError: (error: unknown) => void,
  ) {}

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    try {
      this.inner.export(spans, (result) => {
        if (result.code !== ExportResultCode.SUCCESS) this.onError(result.error ?? new Error('otlp export failed'));
        resultCallback(result);
      });
    } catch (error) {
      this.onError(error);
      resultCallback({ code: ExportResultCode.FAILED, error: error as Error });
    }
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush?(): Promise<void> {
    return typeof this.inner.forceFlush === 'function' ? this.inner.forceFlush() : Promise.resolve();
  }
}

/** 连接级根 span 输入（turn-trace detachSession 调用）。 */
export interface ConnectionSpanInput {
  traceId: string;
  /** = O5 WS 握手 traceparent 的 spanId（网关 model.gateway.session 与本会话各回合的共同父节点）。 */
  spanId: string;
  sessionId: string;
  startedAt: number;
  endedAt: number;
}

/** 插件级注入项（测试用：替换 OTLP exporter 为内存/故障桩）。 */
export interface OtelPluginConfig {
  /** exporter 工厂（缺省按 otlpEndpoint 建 OTLP HTTP exporter）。 */
  exporterFactory?: (otlpEndpoint: string) => SpanExporter;
}

/** attrs → OTel attributes（嵌套结构折叠成 JSON 字符串，标量原样）。 */
function toOtelAttributes(attrs: Record<string, unknown> | undefined): Record<string, AttributeValue> {
  const out: Record<string, AttributeValue> = {};
  if (attrs === undefined) return out;
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    } else {
      out[key] = JSON.stringify(value);
    }
  }
  return out;
}

export class OtelExportCenter extends ConfigurablePlugin<typeof otelConfigSpec.schema> {
  private readonly options: OtelPluginConfig;
  private provider: NodeTracerProvider | null = null;
  private readonly idGenerator = new PinnedIdGenerator();
  /** 失败只告警一次（后续静默——旁路纪律，不刷屏）。 */
  private exportWarned = false;

  constructor(ctx: Context, options: OtelPluginConfig = {}) {
    super(ctx, otelConfigSpec);
    this.options = options;
    ctx.on('dispose', () => void this.teardown());
  }

  /**
   * 开着、且有去处，才导出：enabled=false 或 otlpEndpoint 留空（＝没配收集器）时静默短路。
   * 自带 exporter 的调用方（测试桩 / 内嵌 exporter）不受端点留空影响。
   */
  private get exporting(): boolean {
    if (!this.config.enabled) return false;
    return this.options.exporterFactory !== undefined || this.config.otlpEndpoint.trim() !== '';
  }

  /** 配置热生效：弃旧 provider，下个回合按新配置重建；开关重开时重置告警去重。 */
  protected override onConfigChanged(): void {
    void this.teardown();
    this.exportWarned = false;
  }

  /** 导出配置摘要（监控页外链渲染用）。 */
  info(): TurnTraceOtelInfo {
    return {
      enabled: this.config.enabled,
      serviceName: this.config.serviceName,
      grafanaBaseUrl: this.config.grafanaBaseUrl,
      tempoDatasourceUid: this.config.tempoDatasourceUid,
    };
  }

  /**
   * 回合闭合导出（turn-trace 在 endTurn 内同步调用；内部异步冲刷 fire-and-forget）。
   * enabled=false 时短路；任何失败静默降级并只告警一次。
   */
  exportTurn(turn: TurnTrace): void {
    if (!this.exporting) return;
    try {
      const provider = this.ensureProvider();
      const tracer = provider.getTracer(TRACER_NAME);
      // 有 parentSpanId：根 span 挂到远端父（O5 WS 握手 span——网关 model.gateway.session 同父），
      // 此时 traceId 由父 context 决定（= 连接 traceId），只需钉 spanId；否则整对钉住
      const parentContext: OtelContext =
        turn.parentSpanId !== undefined
          ? otelTraceApi.setSpanContext(ROOT_CONTEXT, {
              traceId: turn.traceId,
              spanId: turn.parentSpanId,
              traceFlags: TraceFlags.SAMPLED,
              isRemote: true,
            })
          : ROOT_CONTEXT;
      this.idGenerator.pin(turn.traceId, turn.spanId);
      const endTime = turn.startedAt + (turn.totalMs ?? 0);
      const root = tracer.startSpan(
        'turn',
        {
          startTime: turn.startedAt,
          attributes: {
            ...(turn.closure !== undefined ? { closure: turn.closure } : {}),
            ...(turn.trigger !== undefined ? { trigger: turn.trigger } : {}),
            ...(turn.sessionId !== undefined ? { 'session.id': turn.sessionId } : {}),
            ...(turn.traceparent !== undefined ? { 'o5.ws.traceparent': turn.traceparent } : {}),
          },
        },
        parentContext,
      );
      this.idGenerator.pin('');
      if (turn.closure === 'rejected') root.setStatus({ code: SpanStatusCode.ERROR, message: 'rejected' });
      const rootContext = otelTraceApi.setSpan(ROOT_CONTEXT, root);
      for (const span of turn.spans) {
        const child = tracer.startSpan(
          span.name,
          { startTime: span.startMs, attributes: toOtelAttributes(span.attrs) },
          rootContext,
        );
        child.end(span.startMs + span.durMs);
      }
      root.end(endTime > turn.startedAt ? endTime : undefined);
      // 同步触发冲刷（fire-and-forget：等待网络会阻塞闭合路径；失败走 warnOnce）
      provider.forceFlush().catch((error: unknown) => this.warnOnce(error));
    } catch (error) {
      this.warnOnce(error);
    }
  }

  /**
   * 连接级根 span（o5.connection）：spanId 钉成握手 traceparent 的 spanId，让本会话各回合 turn
   * 与网关 model.gateway.session 在 Tempo 里有真实的共同根。会话收尾时导出一次。
   */
  exportConnection(input: ConnectionSpanInput): void {
    if (!this.exporting) return;
    try {
      const provider = this.ensureProvider();
      const tracer = provider.getTracer(TRACER_NAME);
      this.idGenerator.pin(input.traceId, input.spanId);
      const root = tracer.startSpan(
        'o5.connection',
        { startTime: input.startedAt, attributes: { 'session.id': input.sessionId } },
        ROOT_CONTEXT,
      );
      this.idGenerator.pin('');
      root.end(input.endedAt > input.startedAt ? input.endedAt : undefined);
      provider.forceFlush().catch((error: unknown) => this.warnOnce(error));
    } catch (error) {
      this.warnOnce(error);
    }
  }

  /** 测试/实测用：等待在途导出全部落地。 */
  async flush(): Promise<void> {
    await this.provider?.forceFlush();
  }

  private ensureProvider(): NodeTracerProvider {
    if (this.provider !== null) return this.provider;
    const endpoint = this.config.otlpEndpoint.replace(/\/+$/, '');
    const inner =
      this.options.exporterFactory !== undefined
        ? this.options.exporterFactory(endpoint)
        : this.createOtlpExporter(`${endpoint}${OTLP_TRACES_PATH}`);
    this.provider = new NodeTracerProvider({
      resource: resourceFromAttributes({ 'service.name': this.config.serviceName }),
      idGenerator: this.idGenerator,
      spanProcessors: [new BatchSpanProcessor(new GuardedExporter(inner, (error) => this.warnOnce(error)))],
    });
    return this.provider;
  }

  /** OTLP HTTP exporter（require 延迟到首次启用：关着时零开销）。 */
  private createOtlpExporter(url: string): SpanExporter {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http') as typeof import('@opentelemetry/exporter-trace-otlp-http');
    return new OTLPTraceExporter({ url });
  }

  private warnOnce(error: unknown): void {
    if (this.exportWarned) return;
    this.exportWarned = true;
    const detail = String(error instanceof Error ? error.message : error).slice(0, 200);
    const message = `OTel 导出失败（已静默降级，本次进程内不再重复告警）：${detail}——检查 otel.otlpEndpoint 可达性与网络`;
    this.ctx.traceLog?.append('otel.export.failed', message, { endpoint: this.config.otlpEndpoint });
    // eslint-disable-next-line no-console
    console.warn(`[otel] ${message}`);
  }

  private async teardown(): Promise<void> {
    const provider = this.provider;
    this.provider = null;
    if (provider !== null) {
      try {
        await provider.shutdown();
      } catch {
        // 收尾失败不反噬
      }
    }
  }
}

export const name = 'otel';
export const inject = {
  configCenter: { required: true },
  configRegistry: { required: true },
  traceLog: { required: false },
};

export function apply(ctx: Context, config: OtelPluginConfig = {}): void {
  ctx.provide('otel', new OtelExportCenter(ctx, config));
}
