/**
 * session-rotation 插件：会话切换与记忆压缩的装配中心。
 *
 * - 配置面 namespace 'rotation'（spec.ts；默认 enabled=false：关闭时不装编排、不计量、不发帧，热切换即启停）；
 * - 每个会话一个 UsageMeter + RotationOrchestrator：bridge 经 onRotationHost 把 RotationHost 交进来（attach / detach），
 *   o5 adapter 的上下行事件转给计量；单测直接调 attachHost / observe*；
 * - 不论开关都记着每个会话的 RotationHost：用户中途启用视频（switchMedia）在插件关着时也要能切——临时装一套只走
 *   recent 的编排（不调模型、带最近原文、不等后台任务），随会话结束或插件开启拆掉；
 * - 服务 ctx.sessionRotation：status / list / trigger（admin-server 网关 createSessionRotationGateway 只经这三个方法）
 *   + switchMedia（bridge 收到 control media.video.on 时调）+ generationOf（session-transcript / recording 写行时取代次）；
 * - 压缩调模型经 brain.completeOnce；切换前经 recording.drainTranscripts + sessionTranscript.flush 收齐最近原文。
 */
import { Context } from 'cordis';
import type {
  O5ClientEvent,
  O5ServerEvent,
  RotationHost,
  RotationHostListener,
  RotationStatusView,
  RotationStrategy,
  RotationTriggerResult,
  SessionRotationRecord,
  SessionInitEvent,
} from '@cpmo/protocol';
import { ConfigurablePlugin } from '../../services/configurable';
import type { CompleteOnceOptions, LlmMessage } from '../brain';
import { DRAIN_TRANSCRIPTS_TIMEOUT_MS } from './constants';
import { RotationOrchestrator } from './orchestrator';
import { ROTATION_NAMESPACE, rotationConfigSpec, type RotationConfig } from './spec';
import { RotationStore } from './store';
import { RecentStrategy } from './strategies/recent';
import { TextStrategy } from './strategies/text';
import type { MemoryStrategy } from './strategies/types';
import { readTimeline } from './timeline';
import { UsageMeter, type RotationContextLimits, type RotationExternalUsage } from './usage-meter';
// 类型侧引入以激活 Context 模块增强（ctx.brain / ctx.o5 / ctx.interactionBridge / ctx.recording / ctx.sessionTranscript / ctx.traceLog）
import type {} from '../brain';
import type {} from '../o5-adapter';
import type {} from '../interaction-bridge';
import type {} from '../recording';
import type {} from '../session-transcript';
import type {} from '../../services/trace-log';

export { ROTATION_NAMESPACE, rotationConfigSpec, type RotationConfig } from './spec';
export { createSessionRotationGateway } from './gateway';

declare module 'cordis' {
  interface Context {
    sessionRotation: SessionRotationCenter;
  }
}

/** 插件服务面（admin-server 网关与诊断页只经前三个方法；switchMedia 给 bridge）。 */
export interface SessionRotationService {
  status(sessionId?: string): RotationStatusView | undefined;
  list(sessionId: string): SessionRotationRecord[];
  trigger(sessionId?: string): Promise<RotationTriggerResult>;
  /**
   * 会话中途改媒体模式（纯音频 → 视频）：经一次切换换一代该模式的连接（trigger=media）。插件开着走该会话的编排与
   * 配置的记忆方案；关着临时装一套只走 recent 的编排。两种情况都不等后台任务。sessionId 缺省 = 当前活跃会话。
   * 已是该模式 / 正在切换中 / 没有会话 → accepted=false + reason（调用方如实报给浏览器）。
   */
  switchMedia(sessionId: string | undefined, mediaMode: 'audio' | 'video'): Promise<RotationTriggerResult>;
}

interface SessionBinding {
  host: RotationHost;
  meter: UsageMeter;
  orchestrator: RotationOrchestrator;
}

/** bridge / adapter 在本树里可能还没有这些方法（W2 提供）：结构化可选访问，合并后即为真。 */
interface RotationHostSource {
  onRotationHost?: (listener: RotationHostListener) => () => void;
}
interface O5EventSource {
  onOutbound?: (handler: (event: O5ClientEvent) => void) => () => void;
  onServerEvent?: (handler: (event: O5ServerEvent) => void) => () => void;
  onContextUsage?: (handler: () => void) => () => void;
  readonly contextUsage?: RotationExternalUsage;
  readonly contextLimits?: RotationContextLimits;
  readonly lastInit?: SessionInitEvent;
}

const TRACE_KIND = 'session-rotation';

export class SessionRotationCenter
  extends ConfigurablePlugin<typeof rotationConfigSpec.schema>
  implements SessionRotationService
{
  private readonly sessions = new Map<string, SessionBinding>();
  /** 每个进行中会话的 RotationHost（不论开关都记：中途启用视频要用）。 */
  private readonly hosts = new Map<string, RotationHost>();
  /** 插件关着时为「中途启用视频」临时装的编排（只走 recent）；会话结束或插件开启时拆。 */
  private readonly adHoc = new Map<string, SessionBinding>();
  private readonly store: RotationStore;
  private readonly strategies: Record<RotationStrategy, MemoryStrategy>;
  private readonly unsubscribes: Array<() => void> = [];
  private hostUnsubscribe: (() => void) | undefined;
  private installed = false;

  constructor(ctx: Context) {
    super(ctx, rotationConfigSpec);
    this.store = new RotationStore(ctx.sqlite.db);
    this.strategies = {
      recent: new RecentStrategy(),
      text: new TextStrategy({
        complete: (messages, options) => this.completeOnce(messages, options),
        overrides: () => ({ model: this.config.compressModel, endpoint: this.config.compressEndpoint, apiKey: this.config.compressApiKey }),
        modelLabel: () => this.config.compressModel.trim() || this.ctx.brain?.config.model || '',
      }),
    };
    this.subscribeHosts();
    if (this.enabled) this.install();
    ctx.on('dispose', () => {
      this.uninstall();
      this.hostUnsubscribe?.();
      this.hostUnsubscribe = undefined;
      for (const sessionId of [...this.hosts.keys()]) this.detachHost(sessionId);
    });
  }

  protected override onConfigChanged(): void {
    if (this.store === undefined) return; // 构造期基类可能在字段就位前回调
    if (this.enabled) this.install();
    else this.uninstall();
  }

  // ─── 服务面 ─────────────────────────────────────────────

  status(sessionId?: string): RotationStatusView | undefined {
    const binding = this.pick(sessionId);
    if (binding === undefined) {
      if (sessionId !== undefined) return undefined;
      return {
        enabled: this.enabled,
        generation: 1,
        phase: 'idle',
        ratio: 0,
        tokensEst: 0,
        contextTokens: this.config.contextTokens,
        elapsedSec: 0,
        strategy: this.config.strategy,
      };
    }
    return { ...binding.orchestrator.status(), enabled: this.enabled };
  }

  list(sessionId: string): SessionRotationRecord[] {
    return this.store.list(sessionId);
  }

  async trigger(sessionId?: string): Promise<RotationTriggerResult> {
    if (!this.enabled) return { accepted: false, phase: 'idle', reason: this.disabledNotice() };
    const binding = this.pick(sessionId);
    if (binding === undefined) return { accepted: false, phase: 'idle', reason: noSessionReason(sessionId) };
    return binding.orchestrator.triggerManual();
  }

  async switchMedia(sessionId: string | undefined, mediaMode: 'audio' | 'video'): Promise<RotationTriggerResult> {
    const host = this.pickHost(sessionId);
    if (host === undefined) return { accepted: false, phase: 'idle', reason: noSessionReason(sessionId) };
    if (host.mediaMode === mediaMode) {
      return { accepted: false, phase: 'idle', reason: mediaMode === 'video' ? '本会话已经是视频会话' : '本会话已经是纯音频会话' };
    }
    const binding = this.sessions.get(host.sessionId) ?? this.adHocBinding(host);
    const result = binding.orchestrator.triggerManual({ mediaMode });
    this.trace('switch-media', { sessionId: host.sessionId, from: host.mediaMode, to: mediaMode, adHoc: !this.sessions.has(host.sessionId), ...result });
    return result;
  }

  /** 会话当前代次（写 units / utterances / session_transcript 行用；未挂载 = 首代 1）。 */
  generationOf(sessionId: string): number {
    return this.hosts.get(sessionId)?.generation() ?? 1;
  }

  /** 最近一次切换失败时未能带过去的 carryover（bridge 重连时可取用）。 */
  failedCarryover(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.orchestrator.failedCarryover;
  }

  // ─── 会话挂载 ───────────────────────────────────────────

  /** bridge 每个会话 startSession 成功后交来的 host：不论开关都记下；开着时再装计量与编排（停用时只记）。 */
  attachHost(host: RotationHost): void {
    this.hosts.set(host.sessionId, host);
    this.dropAdHoc(host.sessionId);
    this.detachBinding(host.sessionId);
    if (!this.enabled) return;
    this.sessions.set(host.sessionId, this.bind(host, () => this.config));
    this.trace('attach', { sessionId: host.sessionId, mediaMode: host.mediaMode, generation: host.generation() });
  }

  detachHost(sessionId: string): void {
    this.hosts.delete(sessionId);
    this.dropAdHoc(sessionId);
    this.detachBinding(sessionId);
  }

  /** 上行 / 下行事件转给计量（adapter 单例、单活跃会话：挂着的都喂）。 */
  observeOutbound(event: O5ClientEvent): void {
    for (const binding of this.sessions.values()) binding.meter.observeOutbound(event);
  }

  observeServerEvent(event: O5ServerEvent): void {
    for (const binding of this.sessions.values()) binding.meter.observeServerEvent(event);
  }

  // ─── 内部 ───────────────────────────────────────────────

  private pick(sessionId?: string): SessionBinding | undefined {
    if (sessionId !== undefined) return this.sessions.get(sessionId);
    let latest: SessionBinding | undefined;
    for (const binding of this.sessions.values()) latest = binding;
    return latest;
  }

  private pickHost(sessionId?: string): RotationHost | undefined {
    if (sessionId !== undefined) return this.hosts.get(sessionId);
    let latest: RotationHost | undefined;
    for (const host of this.hosts.values()) latest = host;
    return latest;
  }

  /** 一个会话的计量 + 编排（配置取值由调用方给：常规用 this.config；临时编排把方案钉成 recent）。 */
  private bind(host: RotationHost, config: () => RotationConfig): SessionBinding {
    const o5 = this.ctx.o5 as unknown as O5EventSource | undefined;
    const meter = new UsageMeter({ config, mediaMode: () => host.mediaMode,
      externalUsage: () => o5?.contextUsage, contextLimits: () => o5?.contextLimits,
      initialEvent: () => o5?.lastInit });
    if (o5?.lastInit !== undefined) meter.observeOutbound(o5.lastInit);
    const orchestrator = new RotationOrchestrator({
      host,
      config,
      meter,
      strategies: this.strategies,
      readTimeline: (range) =>
        readTimeline({ db: this.ctx.sqlite.db, flush: (sessionId) => this.ctx.sessionTranscript?.flush(sessionId) }, range),
      drain: (sessionId) => this.drain(sessionId),
      store: this.store,
      trace: (summary, data) => this.trace(summary, data),
    });
    return { host, meter, orchestrator };
  }

  private detachBinding(sessionId: string): void {
    const binding = this.sessions.get(sessionId);
    if (binding === undefined) return;
    this.sessions.delete(sessionId);
    binding.orchestrator.dispose();
    this.trace('detach', { sessionId });
  }

  /**
   * 插件关着时「中途启用视频」用的临时编排：方案钉成 recent（不调模型，最近原文从窗口起点按预算保尾），计量不喂事件
   * （没有阈值触发），同一会话再切复用；随会话结束 / 插件开启（正式编排接管）拆掉。
   */
  private adHocBinding(host: RotationHost): SessionBinding {
    const existing = this.adHoc.get(host.sessionId);
    if (existing !== undefined) return existing;
    const binding = this.bind(host, () => ({ ...this.config, strategy: 'recent' }));
    this.adHoc.set(host.sessionId, binding);
    return binding;
  }

  private dropAdHoc(sessionId: string): void {
    const binding = this.adHoc.get(sessionId);
    if (binding === undefined) return;
    this.adHoc.delete(sessionId);
    binding.orchestrator.dispose();
  }

  /** 不论开关都订 bridge 的 RotationHost 挂出 / 失效（bridge 缺席 = 测试里直接调 attachHost）。 */
  private subscribeHosts(): void {
    const bridge = this.ctx.interactionBridge as unknown as RotationHostSource | undefined;
    this.hostUnsubscribe = bridge?.onRotationHost?.((event) => {
      if (event.type === 'attach') this.attachHost(event.host);
      else this.detachHost(event.sessionId);
    });
  }

  private install(): void {
    if (this.installed) return;
    this.installed = true;
    // 开启时已有进行中的会话：补装编排（临时编排随之拆掉）
    for (const host of this.hosts.values()) this.attachHost(host);
    const o5 = this.ctx.o5 as unknown as O5EventSource | undefined;
    const offOutbound = o5?.onOutbound?.((event) => this.observeOutbound(event));
    if (offOutbound !== undefined) this.unsubscribes.push(offOutbound);
    const offUsage = o5?.onContextUsage?.(() => {
      for (const binding of this.sessions.values()) binding.meter.refresh();
    });
    if (offUsage !== undefined) this.unsubscribes.push(offUsage);
    const offServer = o5?.onServerEvent?.((event) => this.observeServerEvent(event));
    if (offServer !== undefined) this.unsubscribes.push(offServer);
    this.trace('installed', { hostSource: this.hostUnsubscribe !== undefined, outbound: offOutbound !== undefined, server: offServer !== undefined });
  }

  private uninstall(): void {
    if (!this.installed) return;
    this.installed = false;
    for (const off of this.unsubscribes.splice(0)) {
      try {
        off();
      } catch {
        // 退订失败不影响停用
      }
    }
    // 关闭只拆编排；host 仍记着（中途启用视频还要用）
    for (const sessionId of [...this.sessions.keys()]) this.detachBinding(sessionId);
    this.trace('uninstalled');
  }

  private async completeOnce(messages: LlmMessage[], options: CompleteOnceOptions): Promise<string> {
    const brain = this.ctx.brain;
    if (brain === undefined) throw new Error('后台模型未就绪，无法整理记忆');
    return brain.completeOnce(messages, options);
  }

  private async drain(sessionId: string): Promise<void> {
    try {
      await this.ctx.recording?.drainTranscripts(sessionId, DRAIN_TRANSCRIPTS_TIMEOUT_MS);
    } catch {
      // 收齐是尽力而为
    }
    try {
      this.ctx.sessionTranscript?.flush(sessionId);
    } catch {
      // 同上
    }
  }

  private trace(summary: string, data?: unknown): void {
    try {
      this.ctx.traceLog?.append(TRACE_KIND, summary, data);
    } catch {
      // trace 是旁路
    }
  }
}

function noSessionReason(sessionId: string | undefined): string {
  return sessionId !== undefined ? '该会话不在进行中' : '当前没有进行中的会话';
}

export const name = 'session-rotation';
/**
 * 必需：配置中心 / 注册表 / 库。其余按目录序可能在本插件之后装载（provide 不广播，required 会永久挂起）
 * 或在测试里缺席：一律 required:false + 运行期判空。
 */
export const inject = {
  configCenter: { required: true },
  configRegistry: { required: true },
  sqlite: { required: true },
  traceLog: { required: false },
  interactionBridge: { required: false },
  o5: { required: false },
  brain: { required: false },
  recording: { required: false },
  sessionTranscript: { required: false },
};

export function apply(ctx: Context): void {
  ctx.provide('sessionRotation', new SessionRotationCenter(ctx));
}

// 让 namespace 常量在类型层也可引用（避免未使用导入告警）
void ROTATION_NAMESPACE;
