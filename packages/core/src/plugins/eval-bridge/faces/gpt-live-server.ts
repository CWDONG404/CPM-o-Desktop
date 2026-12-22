/**
 * GPT-Live 服务端 face：harness 当 `/v1/live/sessions` 的服务端、平台当客户端（镜像平台侧 gptlive 适配器的 Go 实现：
 * adapter.go / conn.go / reader.go；帧形状以 GPT-Live 规格 §1 为准）。
 *
 * 握手：session.start{session:{model,instructions,audio:{format:{type,rate}},…}} → instructions 作本回路任务提示词，rate 只收 16000 / 24000；
 *       等内部语音模型就绪（60 s）才回 session.started{session:{id,expires_at,model,instructions,audio,delegation,status,input}}。
 * 上行：input_audio.append{audio:<pcm16 b64 @rate>} → 重采样到 16 k、攒成 100 ms 块喂回路（无回执）；
 *       commentary / thinking.append → 回 *.appended 回执，方言支持文本通道才进模型；instructions.append → 尽力打断 + 记日志；
 *       session.close → session.closed{reason:close_requested,usage:{seconds}}。
 * 下行：**连续实时流**——每 100 ms 墙钟一帧 output_audio.delta（有模型音频按序取 100 ms，没有全零；平台靠 VAD 切边界）；
 *       助手转写 → output_transcript.delta{start_ms,end_ms}（会话音频时钟 = 已发帧数 × 100 + 排队中的音频）；
 *       用户转写 → input_transcript.delta；delegate_task → delegation.created{delegation:{id,type,target:client}}；usage.updated 每 10 s。
 */
import { OUTPUT_SAMPLE_RATE } from '@cpmo/protocol';
import type { RelayCore } from '../relay-core';
import { LinearResampler } from '../resample';
import { FrameTicker, OutputAudioBuffer } from './frame-ticker';
import { FACE_PEER_CLOSE_WAIT_MS, FACE_READY_TIMEOUT_MS, type FaceDeps, type RelayEvent, type RelayFace, type WireFrame } from './types';

export const GPT_LIVE_FRAME_MS = 100;
export const GPT_LIVE_USAGE_INTERVAL_MS = 10_000;
export const GPT_LIVE_ALLOWED_RATES: readonly number[] = [16_000, 24_000];
/** session.started.expires_at：实测约会话开始后 2 h。 */
const EXPIRES_IN_S = 7_200;
const DEFAULT_MODEL = 'gpt-live-1';
const DEFAULT_VOICE = 'marin';
const INPUT_RATE = 16_000;
const INPUT_CHUNK_BYTES = (INPUT_RATE * GPT_LIVE_FRAME_MS * 2) / 1000;
/** 字幕增量的名义时长（实测粒度 200 ms）。 */
const TRANSCRIPT_PIECE_MS = 200;

/** 错误帧（01-spec §1：error{error:{type,code,message}, client_event_id?}）。 */
export function gptLiveErrorFrame(type: string, code: string, message: string, clientEventId?: string): WireFrame {
  return { type: 'error', error: { type, code, message }, ...(clientEventId !== undefined ? { client_event_id: clientEventId } : {}) };
}

type Phase = 'start' | 'starting' | 'active' | 'closed';

export class GptLiveServerFace implements RelayFace {
  readonly protocol = 'gpt_live' as const;
  private phase: Phase = 'start';
  private core: RelayCore | undefined;
  private rate = OUTPUT_SAMPLE_RATE;
  private model = DEFAULT_MODEL;
  private voice = DEFAULT_VOICE;
  private instructions = '';
  private startEventId: string | undefined;
  private sessionId = '';
  private eventSeq = 0;
  private chunkSeq = 0;
  private inputClockMs = 0;
  private inPending: Uint8Array = new Uint8Array(0);
  private inResampler: LinearResampler | undefined;
  private outResampler: LinearResampler | undefined;
  private buffer: OutputAudioBuffer | undefined;
  private ticker: FrameTicker | undefined;
  private usageTimer: NodeJS.Timeout | undefined;
  private readyTimer: NodeJS.Timeout | undefined;
  private startedAt = 0;
  private turnOpen = false;
  private readonly loggedOnce = new Set<string>();

  constructor(private readonly deps: FaceDeps) {}

  get holding(): boolean {
    return this.phase === 'starting' || this.phase === 'active';
  }

  open(): void {}

  onInbound(frame: WireFrame): void {
    if (this.phase === 'closed') return;
    switch (frame.type) {
      case 'session.start':
        this.onStart(frame);
        break;
      case 'session.input_audio.append':
        this.onInputAudio(frame);
        break;
      case 'session.commentary.append':
      case 'session.thinking.append':
        this.onAppend(frame, frame.type === 'session.commentary.append' ? 'commentary' : 'thinking');
        break;
      case 'session.instructions.append':
        this.deps.transport.log(`instructions.append（${String(frame.content).slice(0, 60)}）→ 打断当前口播（尽力；指示本身不进模型）`);
        this.core?.interrupt();
        break;
      case 'session.close':
        this.closeSession(typeof frame.event_id === 'string' ? frame.event_id : undefined);
        break;
      default:
        this.logOnce(`unknown:${String(frame.type)}`, `未知帧型 ${String(frame.type)}，忽略（同类只记一次）`);
    }
  }

  stop(reason: string): void {
    if (this.phase === 'closed') return;
    const wasActive = this.phase === 'active';
    this.teardown();
    if (wasActive) this.deps.transport.sendControl({ type: 'session.closed', event_id: this.nextEventId(), reason: 'server_shutdown', usage: { seconds: this.seconds() } });
    this.deps.transport.log(`会话收尾（${reason}）`);
  }

  usage(): Record<string, unknown> {
    return { ...(this.core?.usage() ?? {}), seconds: this.seconds(), session_id: this.sessionId, ...this.deps.hostUsage() };
  }

  /** 会话音频时钟（ms）= 已发下行帧数 × 100。 */
  get clockMs(): number {
    return (this.ticker?.tickCount ?? 0) * GPT_LIVE_FRAME_MS;
  }

  // ── 上行 ──

  private onStart(frame: WireFrame): void {
    const clientEventId = typeof frame.event_id === 'string' ? frame.event_id : undefined;
    if (this.phase !== 'start') {
      this.fail('invalid_request_error', 'session_already_started', 'session.start 只能发一次', clientEventId);
      return;
    }
    const session = (frame.session ?? {}) as Record<string, unknown>;
    const audio = (session.audio ?? {}) as Record<string, unknown>;
    const format = (audio.format ?? {}) as Record<string, unknown>;
    const rate = typeof format.rate === 'number' ? format.rate : OUTPUT_SAMPLE_RATE;
    const formatType = typeof format.type === 'string' ? format.type : 'audio/pcm';
    if (!GPT_LIVE_ALLOWED_RATES.includes(rate) || formatType !== 'audio/pcm') {
      this.fail('invalid_request_error', 'invalid_audio_format', `audio.format 只支持 audio/pcm @ ${GPT_LIVE_ALLOWED_RATES.join(' / ')}（收到 ${formatType} @ ${rate}）`, clientEventId);
      return;
    }
    const output = ((audio.output ?? session.output ?? {}) as Record<string, unknown>) ?? {};
    this.rate = rate;
    this.model = typeof session.model === 'string' && session.model !== '' ? session.model : DEFAULT_MODEL;
    this.voice = typeof output.voice === 'string' && output.voice !== '' ? output.voice : DEFAULT_VOICE;
    this.instructions = typeof session.instructions === 'string' ? session.instructions : '';
    this.startEventId = clientEventId;
    const taskPrompt = this.instructions.trim();
    this.deps.transport.log(`session.start：model=${this.model} rate=${rate} 任务提示词 ${taskPrompt === '' ? '无（沿用 interaction.taskPrompt）' : `${taskPrompt.length} 字`}`);
    this.inResampler = new LinearResampler(rate, INPUT_RATE);
    this.outResampler = new LinearResampler(OUTPUT_SAMPLE_RATE, rate);
    this.buffer = new OutputAudioBuffer(rate);
    this.phase = 'starting';
    try {
      this.core = this.deps.createCore({ ...(taskPrompt !== '' ? { taskPrompt } : {}) });
      this.core.onEvent((event) => this.onRelayEvent(event));
      this.core.start({ ...(taskPrompt !== '' ? { taskPrompt } : {}) });
    } catch (error) {
      this.fail('server_error', 'session_failed', error instanceof Error ? error.message : String(error), clientEventId);
      return;
    }
    this.readyTimer = setTimeout(
      () => this.fail('server_error', 'session_failed', `内部语音模型 ${FACE_READY_TIMEOUT_MS / 1000} s 内未就绪`, clientEventId),
      FACE_READY_TIMEOUT_MS,
    );
    this.readyTimer.unref?.();
  }

  private onInputAudio(frame: WireFrame): void {
    if (this.phase !== 'active' || this.inResampler === undefined || typeof frame.audio !== 'string') return;
    let pcm16 = new Uint8Array(Buffer.from(frame.audio, 'base64'));
    if (pcm16.length % 2 !== 0) pcm16 = pcm16.subarray(0, pcm16.length - 1);
    if (pcm16.length === 0) return;
    this.inputClockMs += (pcm16.length / 2 / this.rate) * 1000;
    const resampled = this.inResampler.passthrough ? pcm16 : this.inResampler.push(pcm16);
    const merged = new Uint8Array(this.inPending.length + resampled.length);
    merged.set(this.inPending);
    merged.set(resampled, this.inPending.length);
    let offset = 0;
    while (merged.length - offset >= INPUT_CHUNK_BYTES) {
      this.core?.feedPcm16(merged.subarray(offset, offset + INPUT_CHUNK_BYTES), this.chunkSeq);
      this.chunkSeq += 1;
      offset += INPUT_CHUNK_BYTES;
    }
    this.inPending = merged.slice(offset);
  }

  private onAppend(frame: WireFrame, kind: 'commentary' | 'thinking'): void {
    const clientEventId = typeof frame.event_id === 'string' ? frame.event_id : undefined;
    const content = typeof frame.content === 'string' ? frame.content.trim() : '';
    const at = this.clockMs;
    this.deps.transport.sendControl({ type: `session.${kind}.appended`, event_id: this.nextEventId(), ...(clientEventId !== undefined ? { client_event_id: clientEventId } : {}), start_ms: at, end_ms: at });
    if (content === '') return;
    if (this.deps.textChannel) this.core?.feedText(content);
    else this.logOnce(`append:${kind}`, `${kind}.append 收到 ${content.length} 字：内部语音模型方言不支持文本通道，只记录不进模型（同类只记一次）`);
  }

  // ── 下行 ──

  private onRelayEvent(event: RelayEvent): void {
    if (this.phase === 'closed') return;
    switch (event.kind) {
      case 'ready':
        this.onReady(event.sessionId);
        break;
      case 'audio': {
        if (this.buffer === undefined || this.outResampler === undefined) break;
        this.turnOpen = true;
        this.buffer.push(this.outResampler.passthrough ? event.pcm16 : this.outResampler.push(event.pcm16));
        break;
      }
      case 'assistant_text': {
        this.turnOpen = true;
        const start = Math.round(this.clockMs + (this.buffer?.bufferedMs ?? 0));
        this.deps.transport.sendControl({ type: 'session.output_transcript.delta', event_id: this.nextEventId(), start_ms: start, end_ms: start + TRANSCRIPT_PIECE_MS, delta: event.text });
        break;
      }
      case 'user_text': {
        const end = Math.round(this.inputClockMs);
        this.deps.transport.sendControl({ type: 'session.input_transcript.delta', event_id: this.nextEventId(), start_ms: Math.max(0, end - TRANSCRIPT_PIECE_MS), end_ms: end, delta: event.text });
        break;
      }
      case 'tool_call':
        if (event.name !== 'delegate_task') {
          this.deps.transport.log(`前台工具 ${event.name}（${event.callId}）由 harness 自行执行，GPT-Live 协议无对应帧`);
          break;
        }
        this.deps.transport.sendControl({ type: 'session.delegation.created', event_id: this.nextEventId(), offset_ms: this.clockMs, delegation: { id: event.callId, type: 'delegation', target: 'client' } });
        break;
      case 'interrupted':
        this.dropBuffered('interrupted');
        break;
      case 'o5':
        if (event.event.type === 'response.spoken.end') {
          if (event.event.reason === 'turn_eos') this.turnOpen = false;
          else if (event.event.reason === 'listen' && this.turnOpen) this.dropBuffered('yield');
        }
        break;
      case 'fatal':
        this.fail('server_error', 'session_failed', `${event.code}: ${event.message}`);
        break;
      default:
        break;
    }
  }

  private onReady(coreSessionId: string | undefined): void {
    if (this.phase !== 'starting') return;
    if (this.readyTimer !== undefined) clearTimeout(this.readyTimer);
    this.readyTimer = undefined;
    this.phase = 'active';
    this.startedAt = Date.now(); // 与节拍器同一时间源（usage.seconds 的墙钟）
    this.sessionId = `live_${coreSessionId ?? Math.random().toString(36).slice(2, 12)}`;
    this.deps.transport.sendControl({
      type: 'session.started',
      event_id: this.nextEventId(),
      ...(this.startEventId !== undefined ? { client_event_id: this.startEventId } : {}),
      session: {
        id: this.sessionId,
        expires_at: Math.floor(Date.now() / 1000) + EXPIRES_IN_S,
        model: this.model,
        instructions: this.instructions,
        audio: { output: { voice: this.voice }, format: { type: 'audio/pcm', rate: this.rate } },
        delegation: { type: 'client' },
        status: 'active',
        input: [],
        harness: { ...this.deps.harness },
      },
    });
    const frameBytes = (this.rate * GPT_LIVE_FRAME_MS * 2) / 1000;
    this.ticker = new FrameTicker({ intervalMs: GPT_LIVE_FRAME_MS, onTick: () => this.emitAudioFrame(frameBytes) });
    this.ticker.start();
    this.usageTimer = setInterval(() => this.emitUsage(), GPT_LIVE_USAGE_INTERVAL_MS);
    this.usageTimer.unref?.();
  }

  private emitAudioFrame(frameBytes: number): void {
    if (this.phase !== 'active' || this.buffer === undefined) return;
    const { frame } = this.buffer.pull(frameBytes);
    this.deps.transport.sendAudio({ type: 'session.output_audio.delta', delta: Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength).toString('base64') }, GPT_LIVE_FRAME_MS);
  }

  private emitUsage(): void {
    if (this.phase !== 'active') return;
    this.deps.transport.sendControl({ type: 'session.usage.updated', event_id: this.nextEventId(), usage: { seconds: this.seconds() }, context_window: { usage_ratio: 0 } });
  }

  private dropBuffered(why: string): void {
    this.turnOpen = false;
    const dropped = this.buffer?.clear() ?? 0;
    if (dropped > 0) this.deps.transport.log(`${why}：丢弃排队中的 ${Math.round((dropped / 2 / this.rate) * 1000)} ms 模型音频（用户已听不到）`);
  }

  private seconds(): number {
    return this.startedAt === 0 ? 0 : Math.floor((Date.now() - this.startedAt) / 1000);
  }

  private nextEventId(): string {
    this.eventSeq += 1;
    return `event_${this.eventSeq}`;
  }

  private closeSession(clientEventId: string | undefined): void {
    if (this.phase === 'closed') return;
    const seconds = this.seconds();
    this.teardown();
    this.deps.transport.sendControl({ type: 'session.closed', event_id: this.nextEventId(), ...(clientEventId !== undefined ? { client_event_id: clientEventId } : {}), reason: 'close_requested', usage: { seconds } });
    this.deps.onEnd({ reason: 'platform_close', fatal: false, waitPeerCloseMs: FACE_PEER_CLOSE_WAIT_MS });
  }

  private fail(type: string, code: string, message: string, clientEventId?: string): void {
    if (this.phase === 'closed') return;
    this.deps.transport.log(`会话失败 ${code}：${message}`);
    this.teardown();
    this.deps.transport.sendControl(gptLiveErrorFrame(type, code, message, clientEventId));
    this.deps.onEnd({ reason: `fatal:${code}`, fatal: true, waitPeerCloseMs: 0 });
  }

  private teardown(): void {
    this.phase = 'closed';
    this.ticker?.stop();
    if (this.usageTimer !== undefined) clearInterval(this.usageTimer);
    if (this.readyTimer !== undefined) clearTimeout(this.readyTimer);
    this.usageTimer = undefined;
    this.readyTimer = undefined;
    this.core?.stop();
  }

  private logOnce(key: string, line: string): void {
    if (this.loggedOnce.has(key)) return;
    this.loggedOnce.add(key);
    this.deps.transport.log(line);
  }
}

export function createGptLiveServerFace(deps: FaceDeps): RelayFace {
  return new GptLiveServerFace(deps);
}
