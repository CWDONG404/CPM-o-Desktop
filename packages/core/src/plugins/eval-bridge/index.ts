/**
 * eval-bridge 插件 —— 让 CPM-o Desktop 作为「被评测的 Agent」接入外部评测 harness。
 *
 * harness 主动反连平台 WebSocket（eval_bridge_v1 hello/ready 握手），之后按 hello 里协商的协议讲话（faces/）：
 * - eval_bridge_v1（默认）：平台发用户音频帧当麦克风输入，harness 上报模型音频、回合边界、转写、前台工具调用与内部耗时（span）；
 * - o5_semantic_v3 / gpt_live（隧道模式）：ready 之后这条 WS 切换为所协商的协议，harness 当服务端、平台当客户端，
 *   帧形状与直连真实 O5 网关 / GPT-Live 一样（平台的 adapter 零改动可用）。
 * 协议：eval_bridge_v1 的帧形状见 frames.ts，隧道模式两种协议的帧形状见 faces/ 下各文件头；
 * 平台侧的桥协议规范由评测平台自己维护（对接时以其规范为准）。
 *
 * 启用方式（三选一）：CLI `cpm-harness eval-bridge --url <wss> [--protocol …] [--profile …]`、环境变量 `CPMO_MODE=eval-bridge`（旧名 `CPM_HARNESS_MODE` 仍识别）、
 * 配置 `evalBridge.enabled=true` + `evalBridge.url`。
 * 分层：connection.ts（连接 / 握手 / 心跳 / 重连 / 有界下行队列）→ 本文件（编排与收尾）→ relay-core.ts（回路中继核心）+ faces/（协议 codec）。
 */
import { Context } from 'cordis';
import { ConfigurablePlugin } from '../../services/configurable';
import type {} from '../../services/trace-log';
import type {} from '../interaction-bridge';
import type {} from '../o5-adapter';
import type { EvalProfile } from '../interaction-bridge/eval-profiles';
import { BridgeClock } from './clock';
import {
  EVAL_BRIDGE_EXIT,
  EVAL_BRIDGE_NAMESPACE,
  ENV_EVAL_BRIDGE_URL,
  evalBridgeConfigSpec,
  isEvalBridgeMode,
  resolveEvalBridgeOptions,
  type EvalBridgeOutcome,
  type EvalBridgeResolvedOptions,
  type EvalBridgeStartOptions,
} from './config';
import { BridgeConnection, type ConnectionClosed } from './connection';
import { resolveEvalFaceOptions, type EvalFaceOptions } from './face-options';
import { createFace, SERVER_FACE_PROTOCOLS, type FaceDeps, type FaceEnd, type RelayFace, type WireFrame } from './faces';
import type { HelloFrame, InboundFrame, ReadyFrame } from './frames';
import { HARNESS_NAME, resolveHarnessVersion } from './harness-info';
import { DEFAULT_MAX_AUDIO_QUEUE_MS } from './out-queue';
import { RelayCore } from './relay-core';

export * from './frames';
export * from './config';
export * from './faces';
export * from './face-options';
export { BridgeClock } from './clock';
export { BridgeConnection, redactUrl } from './connection';
export { HeartbeatMonitor, DEFAULT_DEAD_AFTER_IDLE_TICKS } from './heartbeat';
export { OutQueue, DEFAULT_MAX_AUDIO_QUEUE_MS, type QueuedFrame } from './out-queue';
export { LinearResampler, pcm16DurationMs } from './resample';
export { RelayCore, type RelayCoreDeps, type RelayCoreStartOptions, type RelayCoreUsage } from './relay-core';
export { SegmentTracker, stateOfLane } from './segments';
export { spanFromMetric, toolDoneFromMetric, SPAN_SURFACE } from './span-mapper';
export { UserSpeechVad, USER_VAD_THRESHOLD_DBFS, USER_VAD_HANGOVER_MS, type UserSpeechVadOptions } from './user-vad';
export { parseEvalBridgeArgs, EVAL_BRIDGE_USAGE, type EvalBridgeCliArgs } from './cli-args';
export { resolveHarnessVersion, HARNESS_NAME, ENV_HARNESS_VERSION, ENV_HARNESS_VERSION_LEGACY } from './harness-info';
export { serveEvalFace, type ServeEvalFaceOptions, type ServedFace } from './face-server';

declare module 'cordis' {
  interface Context {
    evalBridge: EvalBridgeCenter;
  }
}

/** 收尾（bye → close 握手）的兜底上限：到点不等对端直接判结束。 */
const STOP_FAILSAFE_MS = 3_000;
/** 下行音频丢帧日志节流。 */
const DROP_LOG_INTERVAL_MS = 5_000;
const INTERNAL_INPUT_RATE = 16_000;

export class EvalBridgeCenter extends ConfigurablePlugin<typeof evalBridgeConfigSpec.schema> {
  private started = false;
  private stopping = false;
  private finished = false;
  private outcome: EvalBridgeOutcome | undefined;
  private resolveFinished: ((outcome: EvalBridgeOutcome) => void) | undefined;
  private readonly finishedPromise = new Promise<EvalBridgeOutcome>((resolve) => {
    this.resolveFinished = resolve;
  });
  private readonly clock = new BridgeClock();
  private connection: BridgeConnection | undefined;
  private face: RelayFace | undefined;
  private resolved: EvalBridgeResolvedOptions | undefined;
  private faceOptions: EvalFaceOptions | undefined;
  private profile: EvalProfile | undefined;
  private platformSessionId: string | undefined;
  private peerCloseTimer: NodeJS.Timeout | undefined;
  private dropLogAt = 0;

  constructor(
    ctx: Context,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    super(ctx, evalBridgeConfigSpec);
  }

  get isStarted(): boolean {
    return this.started;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  /** 当前生效的运行参数（start 之后才有）。 */
  get options(): EvalBridgeResolvedOptions | undefined {
    return this.resolved;
  }

  /** 协商到的协议与档位（start 之后才有）。 */
  get negotiated(): EvalFaceOptions | undefined {
    return this.faceOptions;
  }

  /** 显式入参 > 环境变量 > 配置（文件 > 设置页 > 默认）。 */
  resolveOptions(overrides: EvalBridgeStartOptions = {}): EvalBridgeResolvedOptions {
    return resolveEvalBridgeOptions(this.config, this.env, overrides);
  }

  /** 进程启动时该不该自动反连：eval-bridge 模式，或配置开关开着。 */
  shouldAutoStart(): boolean {
    return isEvalBridgeMode(this.env) || this.config.enabled;
  }

  /** 发起反连（幂等；不等 ready）。参数缺失 / 依赖缺席 / 未知协议或档位直接以退出码 2 结束。 */
  start(overrides: EvalBridgeStartOptions = {}): void {
    if (this.started) return;
    this.started = true;
    const resolved = this.resolveOptions(overrides);
    this.resolved = resolved;
    if (resolved.url === '') {
      this.log(`缺少评测平台地址：请给 --url、设置 ${ENV_EVAL_BRIDGE_URL} 或配置 ${EVAL_BRIDGE_NAMESPACE}.url`);
      this.finish({ code: EVAL_BRIDGE_EXIT.MISCONFIGURED, reason: 'missing_url' });
      return;
    }
    if (!this.ctx.interactionBridge || !this.ctx.o5) {
      this.log('会话接入（interaction-bridge）或语音模型适配器（o5-adapter）未装载，无法作为被评测 Agent 运行');
      this.finish({ code: EVAL_BRIDGE_EXIT.MISCONFIGURED, reason: 'core_unavailable' });
      return;
    }
    const faceResolution = resolveEvalFaceOptions(this.config, this.env, {
      ...(overrides.protocol !== undefined ? { protocol: overrides.protocol } : {}),
      ...(overrides.profile !== undefined ? { profile: overrides.profile } : {}),
    });
    if (!faceResolution.ok) {
      this.log(faceResolution.error);
      this.finish({ code: EVAL_BRIDGE_EXIT.MISCONFIGURED, reason: 'bad_face_options' });
      return;
    }
    const profile = this.ctx.interactionBridge.resolveProfile(faceResolution.options.profile);
    if (profile === undefined) {
      const available = this.ctx.interactionBridge.listProfiles().map((item) => item.name).join(' / ');
      this.log(`未知的评测档位「${faceResolution.options.profile}」（可用：${available}）`);
      this.finish({ code: EVAL_BRIDGE_EXIT.MISCONFIGURED, reason: 'unknown_profile' });
      return;
    }
    this.faceOptions = faceResolution.options;
    this.profile = profile;
    const serverFace = SERVER_FACE_PROTOCOLS.includes(faceResolution.options.protocol);
    if (resolved.toolGatewayUrl !== '') this.log('平台给了工具网关地址；本 harness 自己执行工具（tools=self），网关只记录不调用');
    if (serverFace && resolved.reconnect) this.log('隧道模式（服务端形态）下重连没有意义：断开即以退出码 3 结束');
    const hello: HelloFrame = {
      type: 'hello',
      protocol: faceResolution.options.protocol,
      harness: { name: HARNESS_NAME, version: resolveHarnessVersion(), mode: profile.mode, profile: profile.name },
      capabilities: { tools: 'self', transcript: true, spans: true, speech_boundary: true },
      audio: { in_rate: resolved.inRate, out_rate: resolved.outRate, format: 'pcm_s16le' },
    };
    this.connection = new BridgeConnection(
      {
        url: resolved.url,
        hello,
        reconnect: serverFace ? false : resolved.reconnect,
        maxAudioQueueMs: DEFAULT_MAX_AUDIO_QUEUE_MS,
        log: (line) => this.log(line),
      },
      {
        onReady: (ready, attempt) => this.onReady(ready, attempt),
        onRejected: (frame) => this.onRejected(frame),
        onFrame: (frame) => this.onFrame(frame),
        onClosed: (info) => this.onClosed(info),
        onAudioDropped: (droppedMs, queuedMs) => this.onAudioDropped(droppedMs, queuedMs),
      },
    );
    this.connection.connect();
  }

  /** 终态（退出码 + 原因）；没 start 过则永远挂起。 */
  whenFinished(): Promise<EvalBridgeOutcome> {
    return this.finishedPromise;
  }

  /** 优雅收尾：face 停回路并发告别帧（bye / session.closed）→ 关连接；对端不回 close 到点也结束。 */
  stop(reason: string, code: number = EVAL_BRIDGE_EXIT.OK): void {
    if (this.stopping || this.finished) return;
    this.stopping = true;
    this.outcome = { code, reason };
    this.clearPeerCloseTimer();
    this.face?.stop(reason);
    const connection = this.connection;
    if (connection === undefined) {
      this.finish(this.outcome);
      return;
    }
    connection.close(1000, reason);
    const failsafe = setTimeout(() => this.finish(this.outcome ?? { code, reason }), STOP_FAILSAFE_MS);
    failsafe.unref?.();
  }

  /** 进程收尾（插件卸载）：不握手，直接销毁；whenFinished 不悬空。 */
  dispose(): void {
    this.clearPeerCloseTimer();
    this.face?.stop('disposed');
    this.connection?.destroy();
    this.finish({ code: EVAL_BRIDGE_EXIT.OK, reason: 'disposed' });
  }

  /** 用量（face 用量 + 宿主侧丢帧 / 重连 / 桥时钟 / 平台会话 id）。 */
  usage(): Record<string, unknown> {
    return { ...(this.face?.usage() ?? this.hostUsage()) };
  }

  private hostUsage(): Record<string, unknown> {
    return {
      dropped_audio_ms: this.connection?.queue.droppedAudioMs ?? 0,
      reconnects: Math.max(0, (this.connection?.attempts ?? 1) - 1),
      harness_t_ms: this.clock.nowMs(),
      ...(this.platformSessionId !== undefined ? { session_id: this.platformSessionId } : {}),
    };
  }

  private onReady(ready: ReadyFrame, attempt: number): void {
    const resolved = this.resolved!;
    const faceOptions = this.faceOptions!;
    const profile = this.profile!;
    this.platformSessionId = ready.session_id ?? (resolved.sessionId !== '' ? resolved.sessionId : undefined);
    if (this.face !== undefined) {
      this.log(`重连成功（第 ${attempt} 次连接），会话继续`);
      return;
    }
    this.clock.reset();
    this.log(`已就绪：session=${this.platformSessionId ?? '-'} protocol=${faceOptions.protocol} profile=${profile.name}（${profile.mode}） frame_ms=${ready.frame_ms ?? resolved.frameMs}`);
    const locale = ready.context?.locale?.trim();
    const deps: FaceDeps = {
      transport: {
        sendControl: (frame) => this.connection?.sendControl(frame),
        sendAudio: (frame, durationMs) => this.connection?.sendAudio(frame, durationMs),
        close: (code, reason) => this.connection?.close(code, reason),
        log: (line) => this.log(line),
      },
      clock: this.clock,
      harness: { name: HARNESS_NAME, version: resolveHarnessVersion(), profile: profile.name, mode: profile.mode },
      createCore: () =>
        new RelayCore({
          ctx: this.ctx,
          log: (line) => this.log(line),
          inRate: faceOptions.protocol === 'eval_bridge_v1' ? resolved.inRate : INTERNAL_INPUT_RATE,
          profile: profile.name,
          ...(locale !== undefined && locale !== '' ? { locale } : {}),
        }),
      textChannel: this.ctx.o5.textChannelSupported,
      hostUsage: () => this.hostUsage(),
      onEnd: (end) => this.onFaceEnd(end),
    };
    this.face = createFace(faceOptions.protocol, deps, { outRate: resolved.outRate });
    this.face.open(ready as unknown as WireFrame);
  }

  /** 平台在 ready 之前拒绝握手（如 hello.protocol 与 Target.protocol 不符 → protocol_mismatch + 1008）：退出码 1，不重连。 */
  private onRejected(frame: InboundFrame): void {
    const rawCode = (frame as unknown as { code?: unknown }).code;
    const code = typeof rawCode === 'string' && rawCode !== '' ? rawCode : 'rejected';
    this.face?.stop('handshake_rejected');
    this.finish({ code: EVAL_BRIDGE_EXIT.FATAL, reason: `handshake_rejected:${code}` });
  }

  private onFrame(frame: InboundFrame): void {
    this.face?.onInbound(frame as unknown as WireFrame);
  }

  /** face 宣告会话结束：致命 → 退出码 1；否则按 face 要求等对端先关 socket（服务端形态）或立即关。 */
  private onFaceEnd(end: FaceEnd): void {
    if (this.stopping || this.finished) return;
    if (end.fatal) {
      this.stop(end.reason, EVAL_BRIDGE_EXIT.FATAL);
      return;
    }
    if (end.waitPeerCloseMs <= 0) {
      this.stop(end.reason);
      return;
    }
    this.stopping = true;
    this.outcome = { code: EVAL_BRIDGE_EXIT.OK, reason: end.reason };
    this.peerCloseTimer = setTimeout(() => {
      this.peerCloseTimer = undefined;
      this.log(`对端 ${end.waitPeerCloseMs}ms 内未关连接，由我方关闭`);
      this.connection?.close(1000, end.reason);
      const failsafe = setTimeout(() => this.finish(this.outcome ?? { code: EVAL_BRIDGE_EXIT.OK, reason: end.reason }), STOP_FAILSAFE_MS);
      failsafe.unref?.();
    }, end.waitPeerCloseMs);
    this.peerCloseTimer.unref?.();
  }

  private onClosed(info: ConnectionClosed): void {
    this.clearPeerCloseTimer();
    if (info.byUs || this.stopping) {
      this.face?.stop('closed');
      this.finish(this.outcome ?? { code: EVAL_BRIDGE_EXIT.OK, reason: 'closed' });
      return;
    }
    this.face?.stop('connection_lost');
    this.finish({ code: EVAL_BRIDGE_EXIT.CONNECTION_LOST, reason: `connection_lost code=${info.code}${info.reason !== '' ? ` ${info.reason}` : ''}` });
  }

  private onAudioDropped(droppedMs: number, queuedMs: number): void {
    const now = Date.now();
    if (now - this.dropLogAt < DROP_LOG_INTERVAL_MS) return;
    this.dropLogAt = now;
    this.log(`下行音频积压超过 ${DEFAULT_MAX_AUDIO_QUEUE_MS}ms，丢最旧 ${Math.round(droppedMs)}ms（仍排队 ${Math.round(queuedMs)}ms）`);
  }

  private clearPeerCloseTimer(): void {
    if (this.peerCloseTimer !== undefined) clearTimeout(this.peerCloseTimer);
    this.peerCloseTimer = undefined;
  }

  private finish(outcome: EvalBridgeOutcome): void {
    if (this.finished) return;
    this.finished = true;
    this.outcome = outcome;
    this.log(`结束：${outcome.reason}（退出码 ${outcome.code}）`);
    this.resolveFinished?.(outcome);
  }

  private log(line: string): void {
    // eslint-disable-next-line no-console
    console.log(`[eval-bridge] ${line}`);
    this.ctx.traceLog?.append('eval-bridge', line);
  }
}

export const name = 'eval-bridge';
/**
 * interactionBridge / o5 / metrics / traceLog 声明为可选注入：它们经 ctx.provide 注册（不广播、不唤醒等待中的 required 注入），
 * 且本插件目录序在它们之前；start() 时再校验就位（自动启动排在本轮装载之后）。
 */
export const inject = {
  configCenter: { required: true },
  configRegistry: { required: true },
  interactionBridge: { required: false },
  o5: { required: false },
  metrics: { required: false },
  traceLog: { required: false },
};

export function apply(ctx: Context): void {
  const center = new EvalBridgeCenter(ctx);
  ctx.provide('evalBridge', center);
  ctx.on('dispose', () => center.dispose());
  // 自动启动排到本轮同步装载之后（其余插件都已 provide）；CLI 入口随后调用的 start() 幂等
  setImmediate(() => {
    if (center.shouldAutoStart() && !center.isStarted) center.start();
  });
}
