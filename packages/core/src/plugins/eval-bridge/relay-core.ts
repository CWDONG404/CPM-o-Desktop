/**
 * 中继核心：一条评测传输 ⇄ 一条 core 交互回路（与浏览器客户端同一条内部路径），协议无关。
 *
 * 上行：feedPcm16 → 与浏览器 audio.chunk 同形喂给 InteractionDuplex（unit-framer 聚合成 1 s unit → O5 适配器；静音照喂，这是时钟）；
 *       feedText → text.input（bridge 回显为用户字幕，方言支持 input.standalone 才进模型）；interrupt → control{interrupt}。
 * 下行：回路帧（audio.out / transcript.delta / unit.tick / transcript.think / session.state）、O5 适配器语义事件、指标事件
 *       归一成 RelayEvent 交给 face（faces/types.ts）。前台工具调用在这里去重：每个 call_id 恰好一条 tool_call、一条 tool_done。
 * 就绪：session.state{backendPhase:ready}（或首个模型下行事件）→ ready 事件一次——服务端 face 据此才发 session.created / started。
 */
import type { Context } from 'cordis';
import {
  INPUT_SAMPLE_RATE,
  OUTPUT_SAMPLE_RATE,
  type InteractionDuplex,
  type InteractionServerMessage,
  type MetricEvent,
  type O5ClientEvent,
  type O5ServerEvent,
} from '@cpmo/protocol';
import type {} from '../interaction-bridge';
import type {} from '../o5-adapter';
import type {} from '../metrics';
import type { RelayEvent } from './faces/types';
import type { ToolDoneStatus } from './frames';
import { LinearResampler, pcm16DurationMs } from './resample';
import { toolDoneFromMetric } from './span-mapper';

/** text.input 的协议上限（interaction.ts textInputMessageSchema）。 */
const TEXT_INPUT_MAX_CHARS = 65_536;

export interface RelayCoreDeps {
  ctx: Context;
  log: (line: string) => void;
  /** 上行音频的输入采样率（与内部 16 k 不同时经重采样）。 */
  inRate: number;
  /** 档位名（缺省 full；未知档位 createDuplex 抛错）。 */
  profile?: string;
  locale?: string;
}

/** start() 入参：face 从对端握手里拿到的会话级选项。 */
export interface RelayCoreStartOptions {
  /** 顶替 interaction.taskPrompt 作本回路任务提示词（空 / 缺省 = 不覆盖）。 */
  taskPrompt?: string;
}

export interface RelayCoreUsage {
  input_frames: number;
  input_ms: number;
  output_ms: number;
  tool_calls: number;
  user_texts: number;
}

interface TrackedToolCall {
  name: string;
  startedMs: number;
  done: boolean;
}

export function base64Of(pcm16: Uint8Array): string {
  return Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength).toString('base64');
}

export class RelayCore {
  private duplex: InteractionDuplex | undefined;
  private coreSessionId: string | undefined;
  private readonly cleanups: Array<() => void> = [];
  private readonly toolCalls = new Map<string, TrackedToolCall>();
  private readonly inResampler: LinearResampler;
  private readonly listeners: Array<(event: RelayEvent) => void> = [];
  private ready = false;
  private stopped = false;
  private startedAt = 0;
  private inputFrames = 0;
  private inputMs = 0;
  private outputMs = 0;
  private toolCallCount = 0;
  private userTexts = 0;

  constructor(private readonly deps: RelayCoreDeps) {
    this.inResampler = new LinearResampler(deps.inRate, INPUT_SAMPLE_RATE);
  }

  get sessionId(): string | undefined {
    return this.coreSessionId;
  }

  get isReady(): boolean {
    return this.ready;
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  onEvent(listener: (event: RelayEvent) => void): void {
    this.listeners.push(listener);
  }

  /** 建回路并发 session.start（与浏览器开始页同一组选项）。未知档位在 createDuplex 处抛错。 */
  start(options: RelayCoreStartOptions = {}): void {
    if (this.duplex !== undefined || this.stopped) return;
    const { ctx } = this.deps;
    const taskPrompt = options.taskPrompt?.trim();
    const duplex = ctx.interactionBridge.createDuplex({
      ...(taskPrompt !== undefined && taskPrompt !== '' ? { taskPrompt } : {}),
      ...(this.deps.profile !== undefined ? { profile: this.deps.profile } : {}),
    });
    this.duplex = duplex;
    this.startedAt = performance.now();
    duplex.onMessage((message) => this.onServerMessage(message));
    duplex.start();
    this.cleanups.push(ctx.o5.onServerEvent((event) => this.onO5Event(event)));
    if (ctx.metrics !== undefined) {
      this.cleanups.push(ctx.metrics.subscribe((event) => this.onMetric(event)));
    } else {
      // 没有指标插件：tool_done 退化为「回填即完成」（状态一律 ok），span 不可用
      this.cleanups.push(ctx.o5.onOutbound((event) => this.onOutbound(event)));
    }
    const locale = this.deps.locale?.trim();
    duplex.handleClientMessage({
      type: 'session.start',
      options: {
        muteOnConnect: false,
        fc: true,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        utcOffsetMinutes: -new Date().getTimezoneOffset(),
        shareFullTextWithBackground: true,
        ...(locale !== undefined && locale !== '' ? { locale } : {}),
      },
    });
  }

  /** 对端用户音频（s16le @inRate）→ 麦克风帧（静音也喂）。 */
  feedPcm16(pcm16: Uint8Array, seq?: number): void {
    if (this.stopped || this.duplex === undefined) return;
    let chunk = pcm16;
    if (!this.inResampler.passthrough) chunk = this.inResampler.push(chunk);
    if (chunk.length === 0) return;
    this.inputFrames += 1;
    this.inputMs += pcm16DurationMs(chunk.length, INPUT_SAMPLE_RATE);
    const frameSeq = seq !== undefined && Number.isInteger(seq) && seq >= 0 ? seq : this.inputFrames;
    this.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: base64Of(chunk), seq: frameSeq });
  }

  /** 对端文本 → text.input（bridge 回显为用户字幕；方言支持 standalone 才进模型）。 */
  feedText(text: string): void {
    if (this.stopped || this.duplex === undefined) return;
    const trimmed = text.slice(0, TEXT_INPUT_MAX_CHARS);
    if (trimmed === '') return;
    this.duplex.handleClientMessage({ type: 'text.input', text: trimmed });
  }

  /** 打断当前口播（与浏览器「打断」按钮同一条路径）。 */
  interrupt(): void {
    if (this.stopped || this.duplex === undefined) return;
    this.duplex.handleClientMessage({ type: 'control', action: 'interrupt' });
  }

  /** 收尾：退订、停回路（未完成的委派随会话取消）。幂等。 */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const cleanup of this.cleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        // 退订失败不影响其余清理
      }
    }
    this.duplex?.stop();
    this.duplex = undefined;
  }

  /** 回路建立到现在的毫秒数（服务端 face 的 usage.seconds 用）。 */
  elapsedMs(): number {
    return this.startedAt === 0 ? 0 : Math.max(0, Math.round(performance.now() - this.startedAt));
  }

  usage(): RelayCoreUsage {
    return {
      input_frames: this.inputFrames,
      input_ms: Math.round(this.inputMs),
      output_ms: Math.round(this.outputMs),
      tool_calls: this.toolCallCount,
      user_texts: this.userTexts,
    };
  }

  private emit(event: RelayEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private markReady(): void {
    if (this.ready) return;
    this.ready = true;
    this.emit({ kind: 'ready', sessionId: this.coreSessionId });
  }

  // ── 回路下行帧 ──

  private onServerMessage(message: InteractionServerMessage): void {
    if (this.stopped) return;
    switch (message.type) {
      case 'audio.out': {
        const pcm16 = new Uint8Array(Buffer.from(message.pcm, 'base64'));
        if (pcm16.length === 0) break;
        this.markReady();
        const durationMs = pcm16DurationMs(pcm16.length, message.sampleRate ?? OUTPUT_SAMPLE_RATE);
        this.outputMs += durationMs;
        this.emit({ kind: 'audio', pcm16, turn: message.turn, durationMs });
        break;
      }
      case 'transcript.delta':
        if (message.role === 'assistant') {
          this.markReady();
          this.emit({ kind: 'assistant_text', text: message.text, turn: message.turn });
        } else {
          this.userTexts += 1;
          this.emit({ kind: 'user_text', text: message.text, source: message.source });
        }
        break;
      case 'unit.tick':
        this.emit({ kind: 'lane', lane: message.lane, unitIndex: message.unitIndex });
        break;
      case 'transcript.think':
        this.emit({ kind: 'think', phase: message.phase, text: message.text });
        break;
      case 'session.state':
        if (message.sessionId !== undefined) this.coreSessionId = message.sessionId;
        if (message.errorKind !== undefined) {
          this.emit({ kind: 'fatal', code: message.errorKind, message: message.error ?? '语音会话失败' });
          break;
        }
        if (message.active && message.backendPhase === 'ready') this.markReady();
        if (message.interrupted === true) this.emit({ kind: 'interrupted', turn: message.interruptedTurn });
        break;
      default:
        break;
    }
  }

  // ── O5 适配器语义事件 ──

  private onO5Event(event: O5ServerEvent): void {
    if (this.stopped) return;
    this.markReady();
    switch (event.type) {
      case 'response.tool_call.done': {
        const callId = event.tool_call_id;
        if (this.toolCalls.has(callId)) break; // 重复下发的 done 只报一次
        this.toolCalls.set(callId, { name: event.name, startedMs: performance.now(), done: false });
        this.toolCallCount += 1;
        this.emit({ kind: 'tool_call', callId, name: event.name, argsRaw: event.args_raw });
        break;
      }
      case 'response.tool_call.aborted':
        this.markToolDone(event.tool_call_id, 'aborted');
        break;
      case 'response.tool_call.begin':
      case 'response.tool_call.delta':
        break; // 参数流不外报（done 才有完整调用）
      default:
        this.emit({ kind: 'o5', event });
    }
  }

  /** 无指标插件时的兜底：回填即完成。 */
  private onOutbound(event: O5ClientEvent): void {
    if (event.type === 'input.tool_result' || event.type === 'input.tool_result.done') this.markToolDone(event.tool_call_id, 'ok');
  }

  private onMetric(event: MetricEvent): void {
    if (this.stopped) return;
    if (event.sessionId !== undefined && this.coreSessionId !== undefined && event.sessionId !== this.coreSessionId) return;
    this.emit({ kind: 'metric', event });
    const done = toolDoneFromMetric(event);
    if (done !== undefined) this.markToolDone(done.callId, done.status, done.latencyMs);
  }

  private markToolDone(callId: string, status: ToolDoneStatus, latencyMs?: number): void {
    const tracked = this.toolCalls.get(callId);
    if (tracked === undefined || tracked.done) return;
    tracked.done = true;
    const latency = Math.max(0, Math.round(latencyMs ?? performance.now() - tracked.startedMs));
    this.emit({ kind: 'tool_done', callId, status, latencyMs: latency });
  }
}
