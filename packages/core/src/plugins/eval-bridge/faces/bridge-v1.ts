/**
 * bridge-v1 face：eval_bridge_v1 原有行为（帧形状见 ../frames.ts）。
 *
 * 入站：audio.frame → 麦克风帧；text → 文本通道；tool.result 只记日志（tools=self）；control{close} → 收尾。
 * 出站：回路音频 → audio.out；回合边界 / 状态（segments.ts）；转写；前台 tool.call{mode:self} / tool.done；指标 → span（span-mapper.ts）；
 *       逐回合前台首响 span（下文）；回路致命错误 → error 帧；收尾 → bye{usage}。
 *
 * 逐回合前台首响（平台侧需求 D25）：平台算 harness_overhead_ms = 端到端响应时延 − Σmodel_call − Σtool_exec，前台语音模型的
 * 生成等待（用户说完 → 该回合首个 spoken delta）必须由 harness 每回合报一条 `model_call{surface:frontend, kind:first_response}`，
 * 否则 1 s unit 节拍的等待全算成 harness 开销（10-13 联调 T3：8.4 s）。起点 = 入站 audio.frame 的能量 VAD 判出的用户说完时刻
 * （user-vad.ts），终点 = 该回合 speech.start（SegmentTracker 识别的首个 audio.out / 口播文字）。只有「本回合开口前存在一次已结束、
 * 尚未被消费的用户语音段」才报——回填触发的口播 / 主动口播没有用户锚，不报；前台 tool_call 检出也消费锚（报
 * `model_call{kind:first_tool_call}`：用户说完 → tool_call 检出，同为前台生成等待，且与随后的 tool_exec 首尾相接不重叠）。
 */
import { OUTPUT_SAMPLE_RATE, type MetricEvent } from '@cpmo/protocol';
import type { AudioFrameIn, AudioOutFrame, OutboundFrame } from '../frames';
import type { RelayCore } from '../relay-core';
import { LinearResampler, pcm16DurationMs } from '../resample';
import type { SpanFrame } from '../frames';
import { SegmentTracker } from '../segments';
import { SPAN_SURFACE, spanFromMetric } from '../span-mapper';
import { UserSpeechVad, type UserSpeechVadOptions } from '../user-vad';
import type { FaceDeps, RelayEvent, RelayFace, WireFrame } from './types';

/** 前台工具在无后台档位被硬拒的指标 kind（并行档位线定义 METRIC_KIND.FOREGROUND_TOOL_REJECTED；这里按字面量比对，保证独立编译）。 */
export const METRIC_KIND_FOREGROUND_TOOL_REJECTED = 'foreground_tool_rejected';

/** 逐回合前台首响 span 的 attrs.kind：用户说完 → 该回合首个 spoken delta（speech.start）。 */
export const SPAN_KIND_FIRST_RESPONSE = 'first_response';
/** 用户说完 → 前台 tool_call 检出（模型以调工具而非开口作为对这句话的首个反应）。 */
export const SPAN_KIND_FIRST_TOOL_CALL = 'first_tool_call';

/** 工具参数：JSON 对象原样上报，解析不了的保留原文串（平台 argsMap 两种形状都收）。 */
export function parseToolArguments(raw: string): unknown {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null ? parsed : raw;
  } catch {
    return raw;
  }
}

function base64Of(pcm16: Uint8Array): string {
  return Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength).toString('base64');
}

export interface BridgeV1FaceOptions {
  /** hello 里声明的模型音频采样率（非 24000 时模型 24k 输出先重采样再上报）。 */
  outRate: number;
  /** 入站用户音频「说完」判定的 VAD 参数（缺省 user-vad.ts 的两个常量）。 */
  userVad?: UserSpeechVadOptions;
}

export class BridgeV1Face implements RelayFace {
  readonly protocol = 'eval_bridge_v1' as const;
  private core: RelayCore | undefined;

  get holding(): boolean {
    return this.core !== undefined && !this.stopped;
  }

  private readonly segments: SegmentTracker;
  private readonly outResampler: LinearResampler;
  /** 入站用户音频的能量 VAD：给逐回合 first_response 提供「用户说完」锚。 */
  private readonly userVad: UserSpeechVad;
  private readonly unknownFrameTypes = new Set<string>();
  private spanCount = 0;
  private firstResponseCount = 0;
  private rejectedCount = 0;
  private stopped = false;
  /**
   * 已向平台发过 tool.call 的 call_id → 是否已闭合（发过 tool.done）。不变量：每个 call_id 恰好一条 tool.call、一条 tool.done——
   * 回路对同一次前台调用会先吐 tool_call（O5 tool_call.done），frontend-only 硬拒时再来一条 foreground_tool_rejected 指标、
   * 最后 tool_call_ms 指标又吐 tool_done{error}；10-13 联调实测平台同一 call_id 记了两对（tool_calls 双计）。
   */
  private readonly toolCalls = new Map<string, boolean>();

  constructor(
    private readonly deps: FaceDeps,
    private readonly options: BridgeV1FaceOptions,
  ) {
    this.outResampler = new LinearResampler(OUTPUT_SAMPLE_RATE, options.outRate);
    this.userVad = new UserSpeechVad(options.userVad);
    this.segments = new SegmentTracker({
      clock: deps.clock,
      send: (frame) => this.send(frame),
      log: (line) => deps.transport.log(line),
      onOpen: (segment, tMs) => this.onTurnOpened(segment, tMs),
    });
  }

  /** ready.context.system_prompt 非空 → 本回路任务提示词；tools 只记数量。 */
  open(context: WireFrame = {}): void {
    const ready = context as { frame_ms?: number; context?: { system_prompt?: string; tools?: unknown[] } };
    const systemPrompt = ready.context?.system_prompt?.trim() ?? '';
    const toolCount = Array.isArray(ready.context?.tools) ? ready.context.tools.length : 0;
    this.deps.transport.log(
      `system_prompt=${systemPrompt === '' ? '无（沿用 interaction.taskPrompt）' : `${systemPrompt.length} 字（作本会话任务提示词）`} ` +
        `平台工具 ${toolCount} 个（tools=self，不注入）`,
    );
    this.core = this.deps.createCore({ ...(systemPrompt !== '' ? { taskPrompt: systemPrompt } : {}) });
    this.core.onEvent((event) => this.onRelayEvent(event));
    this.core.start({ ...(systemPrompt !== '' ? { taskPrompt: systemPrompt } : {}) });
  }

  onInbound(frame: WireFrame): void {
    switch (frame.type) {
      case 'audio.frame': {
        const audio = frame as unknown as AudioFrameIn;
        if (typeof audio.pcm !== 'string') break;
        const seq = typeof audio.seq === 'number' && Number.isInteger(audio.seq) && audio.seq >= 0 ? audio.seq : undefined;
        const pcm16 = new Uint8Array(Buffer.from(audio.pcm, 'base64'));
        // 帧恒速到达（含静音）：到达时刻 ≈ 帧尾，用桥时钟记——与 span 同一时钟
        if (this.core !== undefined) this.userVad.push(pcm16, this.deps.clock.nowMs());
        this.core?.feedPcm16(pcm16, seq);
        break;
      }
      case 'text':
        if (typeof frame.text === 'string') this.core?.feedText(frame.text);
        break;
      case 'tool.result':
        this.deps.transport.log(`收到平台工具回填 call_id=${String(frame.call_id)}（tools=self，忽略）`);
        break;
      case 'control': {
        const action = frame.action;
        if (action === 'close') this.deps.onEnd({ reason: 'platform_close', fatal: false, waitPeerCloseMs: 0 });
        else this.deps.transport.log(`未知控制动作 ${String(action)}，忽略`);
        break;
      }
      default:
        if (!this.unknownFrameTypes.has(String(frame.type))) {
          this.unknownFrameTypes.add(String(frame.type));
          this.deps.transport.log(`未知帧型 ${String(frame.type)}，忽略（同类只记一次）`);
        }
    }
  }

  /** 收尾：未闭合回合补 speech.end，停回路，发 bye{usage}。 */
  stop(_reason: string): void {
    if (this.stopped) return;
    this.stopped = true;
    this.segments.close('session_end');
    this.core?.stop();
    this.send({ type: 'bye', usage: this.usage() });
  }

  usage(): Record<string, unknown> {
    const core = this.core?.usage();
    return {
      input_frames: core?.input_frames ?? 0,
      input_ms: core?.input_ms ?? 0,
      output_ms: core?.output_ms ?? 0,
      turns: this.segments.turns,
      interrupted_turns: this.segments.interruptedTurns,
      tool_calls: core?.tool_calls ?? 0,
      spans: this.spanCount,
      first_responses: this.firstResponseCount,
      user_speech_segments: this.userVad.segments,
      user_texts: core?.user_texts ?? 0,
      ...this.deps.hostUsage(),
    };
  }

  /**
   * frontend-only 档位：前台想委派 / 调后台工具但该回路没有后台（指标 foreground_tool_rejected，payload {name, reason, sessionId}）
   * → 一对 tool.call{mode:self} + tool.done{status:rejected}，平台据此能数「想委派但没后台」的次数。call_id 用指标 refId，没有就合成。
   */
  private onForegroundToolRejected(event: MetricEvent): void {
    const payload = event.payload ?? {};
    const name = typeof payload.name === 'string' && payload.name !== '' ? payload.name : 'delegate_task';
    this.rejectedCount += 1;
    const callId = typeof event.refId === 'string' && event.refId !== '' ? event.refId : `rejected_${this.rejectedCount}`;
    const now = this.deps.clock.nowMs();
    const known = this.toolCalls.get(callId);
    if (known === true) return; // 已闭合（极少：指标晚于 tool_done 到达）
    // 回路已先报过 tool.call（带模型原始参数）→ 只补 tool.done{rejected}；没报过才合成一对
    if (known === undefined) {
      this.onToolCallDetected(callId, name, now);
      this.send({ type: 'tool.call', call_id: callId, name, arguments: { reason: payload.reason ?? 'backend_disabled' }, mode: 'self', t_ms: now });
    }
    this.toolCalls.set(callId, true);
    this.send({ type: 'tool.done', call_id: callId, status: 'rejected', latency_ms: 0, t_ms: now });
  }

  private send(frame: Exclude<OutboundFrame, AudioOutFrame>): void {
    if (this.stopped && frame.type !== 'bye') return;
    this.deps.transport.sendControl(frame as unknown as WireFrame);
  }

  private sendSpan(span: SpanFrame): void {
    this.spanCount += 1;
    this.send(span);
  }

  /**
   * 新回合开口（speech.start 已发）：有已结束、未消费的用户语音段 → 报该回合的前台首响
   * `model_call{surface:frontend, kind:first_response, turn, segment_id}`，区间 = 用户说完 → speech.start；一回合恰好一次
   * （SegmentTracker 每回合只 open 一次）。用户还在说（VAD 开着）或没有用户锚（回填触发 / 主动口播）→ 不报。
   */
  private onTurnOpened(segment: { id: string; turn: number }, tMs: number): void {
    const userEnd = this.userVad.consume(tMs, false);
    if (userEnd === undefined) {
      this.deps.transport.log(`回合 ${segment.id} 开口前没有已结束的用户语音段${this.userVad.isOpen ? '（用户仍在说）' : ''}，不报 first_response`);
      return;
    }
    this.firstResponseCount += 1;
    this.sendSpan({
      type: 'span',
      name: 'model_call',
      start_ms: Math.min(userEnd, tMs),
      end_ms: tMs,
      attrs: { surface: SPAN_SURFACE.frontend, kind: SPAN_KIND_FIRST_RESPONSE, turn: segment.turn, segment_id: segment.id },
    });
  }

  /**
   * 前台 tool_call 检出：模型对这句话的首个反应是调工具而不是开口 → 用户锚在此消费，报
   * `model_call{surface:frontend, kind:first_tool_call, call_id, name}`（用户说完 → 检出）。随后的 tool_exec 从检出起算、回填后的口播
   * 没有用户锚不再报 first_response——三段首尾相接，平台求和扣减不会重叠。用户还在说时不报，但认领这段（见 UserSpeechVad.consume）。
   */
  private onToolCallDetected(callId: string, name: string, now: number): void {
    const userEnd = this.userVad.consume(now, true);
    if (userEnd === undefined) return;
    this.sendSpan({
      type: 'span',
      name: 'model_call',
      start_ms: Math.min(userEnd, now),
      end_ms: now,
      attrs: { surface: SPAN_SURFACE.frontend, kind: SPAN_KIND_FIRST_TOOL_CALL, call_id: callId, name },
    });
  }

  private onRelayEvent(event: RelayEvent): void {
    if (this.stopped) return;
    const now = (): number => this.deps.clock.nowMs();
    switch (event.kind) {
      case 'audio': {
        let pcm16 = event.pcm16;
        if (!this.outResampler.passthrough) pcm16 = this.outResampler.push(pcm16);
        if (pcm16.length === 0) break;
        this.segments.open(event.turn);
        const durationMs = pcm16DurationMs(pcm16.length, this.options.outRate);
        this.deps.transport.sendAudio({ type: 'audio.out', t_ms: now(), pcm: base64Of(pcm16) }, durationMs);
        break;
      }
      case 'assistant_text': {
        this.segments.open(event.turn);
        this.segments.appendText(event.text);
        const segmentId = this.segments.segmentId;
        this.send({ type: 'transcript', role: 'assistant', text: event.text, final: false, ...(segmentId !== undefined ? { segment_id: segmentId } : {}) });
        break;
      }
      case 'user_text':
        this.send({ type: 'transcript', role: 'user', text: event.text, final: true });
        break;
      case 'lane':
        this.segments.noteLane(event.lane);
        break;
      case 'think':
        if (event.phase === 'begin') this.segments.noteThinking(true);
        else if (event.phase === 'end') this.segments.noteThinking(false);
        break;
      case 'interrupted':
        this.segments.close('interrupted');
        break;
      case 'o5':
        if (event.event.type === 'response.spoken.end') {
          if (event.event.reason === 'turn_eos') this.segments.close('turn_eos');
          else if (event.event.reason === 'listen' && this.segments.isOpen) this.segments.close('yield');
        }
        break;
      case 'tool_call': {
        if (this.toolCalls.has(event.callId)) break; // 硬拒路径已合成过这一对
        const at = now();
        this.onToolCallDetected(event.callId, event.name, at);
        this.toolCalls.set(event.callId, false);
        this.send({ type: 'tool.call', call_id: event.callId, name: event.name, arguments: parseToolArguments(event.argsRaw), mode: 'self', t_ms: at });
        break;
      }
      case 'tool_done':
        if (this.toolCalls.get(event.callId) === true) break; // 已以 rejected 闭合：tool_call_ms 带来的 error 终态不再发
        this.toolCalls.set(event.callId, true);
        this.send({ type: 'tool.done', call_id: event.callId, status: event.status, latency_ms: event.latencyMs, t_ms: now() });
        break;
      case 'metric': {
        if (event.event.kind === METRIC_KIND_FOREGROUND_TOOL_REJECTED) {
          this.onForegroundToolRejected(event.event);
          break;
        }
        const span = spanFromMetric(event.event, this.deps.clock);
        if (span !== undefined) this.sendSpan(span);
        break;
      }
      case 'fatal':
        this.deps.transport.log(`会话致命错误 ${event.code}：${event.message}`);
        this.send({ type: 'error', code: event.code, message: event.message });
        this.deps.onEnd({ reason: `fatal:${event.code}`, fatal: true, waitPeerCloseMs: 0 });
        break;
      case 'ready':
        break;
      default:
        break;
    }
  }
}

export function createBridgeV1Face(deps: FaceDeps, options: BridgeV1FaceOptions): RelayFace {
  return new BridgeV1Face(deps, options);
}
