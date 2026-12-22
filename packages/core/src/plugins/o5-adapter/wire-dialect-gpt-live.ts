/**
 * gpt-live 方言：OpenAI GPT-Live（`gpt-live-1`，WebSocket `/v1/live/sessions` + Bearer）。
 * 规格：GPT-Live 规格 §1（2026-10-12 经真实兼容网关付费实连拿到的帧形状，非推测）。
 *
 * 与 O5 的根本差异（codec 负责抹平，bridge 只认内部 semantic 事件）：
 * - 上行音频不走 1 秒 unit：浏览器 16k 块到达即 `session.input_audio.append`（插值成 24k PCM16，encodeAudioChunk）；
 *   input.append 编码为 null（unit 照分帧，只服务 UI 时钟 / 录音 / unit.tick）。
 * - 前台模型没有函数调用（client 委派）：`session.delegation.created` 只带 id → 译成内部
 *   `response.tool_call.done(delegate_task, {message})`，message 从用户字幕拼；回填 → `session.commentary.append`（会被转述念出）。
 * - 下行音频是**连续实时流**（不说话时也发全零静音帧），没有回合结束 / 打断事件：按帧 RMS 判静音开闭口播回合——
 *   非说话期的静音帧丢弃；说话中短停顿（< SILENCE_END_MS）照发保节奏；说完后连续静音 ≥ SILENCE_END_MS 发
 *   spoken.end(turn_eos)；口播期间出现过用户字幕（被插话）则发 spoken.end(listen)（bridge 的让位）。
 * - 会话音频格式 24k PCM16（上下行同格式）：下行转成内部 24k f32le base64（bridge 的 audio.out 路径不变）。
 */
import type { O5ClientEvent, O5ServerEvent } from '@cpmo/protocol';
import { Pcm16Upsampler16kTo24k, pcm16RmsDb, pcm16ToFloat32Base64 } from './pcm';
import { closedFromErrorFrame, type WireCodec, type WireDecodeResult, type WireUsageSnapshot } from './wire-dialect';

/** 方言名（o5-adapter.dialect 取值）。 */
export const GPT_LIVE_DIALECT = 'gpt-live';
export const GPT_LIVE_DEFAULT_MODEL = 'gpt-live-1';
export const GPT_LIVE_DEFAULT_VOICE = 'marin';
/** 会话音频格式采样率：上下行同格式、会话内不可改；下行原生 24k = bridge / 录音 / 浏览器链路的口径。 */
export const GPT_LIVE_SAMPLE_RATE = 24_000;
/** 说完判定：连续静音达到这么久 = 回合结束（短于它的停顿算句内停顿，照发保节奏）。 */
export const GPT_LIVE_SILENCE_END_MS = 700;
/** 静音判定门限（dBFS）：网关空闲帧是全零（-120dB），TTS 句内最轻的音节也远高于它。 */
export const GPT_LIVE_SILENCE_RMS_DB = -60;
/** instructions 正文上限（字符）：前台只要短指示，长提示词会稀释委派口径。 */
export const GPT_LIVE_INSTRUCTIONS_MAX_CHARS = 1_500;
/** 单条 append 的 content 上限（文档：≤ 500 token）——按估算 token 留余量截断。 */
export const GPT_LIVE_APPEND_MAX_TOKENS = 480;
/** 截断时的尾注（结论全文已在屏幕上的任务卡里）。 */
export const GPT_LIVE_TRUNCATED_SUFFIX = '（完整内容已在屏幕上）';
/** 委派 message 兜底：上一次委派以来没有新字幕时，退到最近这么久（会话音频时钟）内的用户字幕。 */
export const GPT_LIVE_RECENT_TRANSCRIPT_MS = 30_000;
/** 连字幕都没有时的委派 message（后台照样拿得到 Fork 里的本地 ASR 上下文）。 */
export const GPT_LIVE_UNTRANSCRIBED_MESSAGE = '（用户语音未转写）';
/**
 * 「什么都不用说」回填（与 brain/reply-routing.ts 的 PIPE_IGNORE_ACK 同字面量；单测核对两者一致）：
 * commentary 会被念出来，这种回填直接不发。
 */
export const GPT_LIVE_IGNORE_MARKER = '【忽略】';

/** 委派口径（附在 instructions 末尾，不参与截断）。 */
export const GPT_LIVE_DELEGATION_INSTRUCTION =
  '【交给后台】需要查资料、查实时信息、计算、执行操作、写入或修改数据、或要多步才能回答时，交给后台处理' +
  '（上文提到的 delegate_task / 工具 / 委派都指交给后台）；交出去后先简短告诉用户在处理，' +
  '后台结果回来后用一两句话转述，不要逐字朗读，不编造后台还没给的结论。';
/** 用户在文本框键入（input.standalone origin=typed）→ instructions.append 的说法。 */
export function typedTextInstruction(text: string): string {
  return `用户在文本框里输入了：「${text}」。请像用户亲口说了这句话一样回应。`;
}
/** 打断 → instructions.append 的说法。 */
export const GPT_LIVE_INTERRUPT_INSTRUCTION = '用户要求你立刻停下：别继续说当前这句话，安静等用户开口。';

/** 回填里的内部标记（commentary 会被念出来）：去掉标签，保留正文。 */
const INTERNAL_MARKERS = /【(?:后台现状|后台进度|回复(?:[:：][^】]*)?)】/gu;

/** 估算 token 数（CJK / 全角按 1，其余按 0.3——宁多估不少估，保证不超单条上限）。 */
export function estimateLiveTokens(text: string): number {
  let tokens = 0;
  for (const char of text) tokens += /[⺀-￯]/u.test(char) ? 1 : 0.3;
  return Math.ceil(tokens);
}

/** append 正文：去内部标记、去首尾空白；超出单条上限按字符截断并加尾注。 */
export function fitLiveAppend(text: string, maxTokens = GPT_LIVE_APPEND_MAX_TOKENS): string {
  const cleaned = text.replace(INTERNAL_MARKERS, '').trim();
  if (estimateLiveTokens(cleaned) <= maxTokens) return cleaned;
  const budget = maxTokens - estimateLiveTokens(GPT_LIVE_TRUNCATED_SUFFIX);
  let used = 0;
  let out = '';
  for (const char of cleaned) {
    const cost = /[⺀-￯]/u.test(char) ? 1 : 0.3;
    if (used + cost > budget) break;
    used += cost;
    out += char;
  }
  return `${out.trimEnd()}${GPT_LIVE_TRUNCATED_SUFFIX}`;
}

/** session.start 的 instructions：system 文本段拼接截短 + 委派口径。 */
export function buildLiveInstructions(texts: string[], maxChars = GPT_LIVE_INSTRUCTIONS_MAX_CHARS): string {
  const body = Array.from(texts.map((text) => text.trim()).filter((text) => text !== '').join('\n'));
  const clipped = body.length <= maxChars ? body.join('') : `${body.slice(0, maxChars).join('').trimEnd()}…`;
  return clipped === '' ? GPT_LIVE_DELEGATION_INSTRUCTION : `${clipped}\n${GPT_LIVE_DELEGATION_INSTRUCTION}`;
}

/** 下行控制帧去媒体（未知帧 / 诊断帧进台账前）：超长字符串一律换成长度占位，杜绝 base64 进库。 */
export function stripLongStrings(value: unknown, maxChars = 512): unknown {
  if (typeof value === 'string') return value.length <= maxChars ? value : `[省略 ${value.length} 字符]`;
  if (Array.isArray(value)) return value.map((item) => stripLongStrings(item, maxChars));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, stripLongStrings(child, maxChars)]));
}

export interface GptLiveCodecOptions {
  /** session.start.session.model（o5-adapter.liveModel）。 */
  model?: string;
  /** 音色（o5-adapter.liveVoice）。 */
  voice?: string;
}

interface UserTranscript {
  text: string;
  startMs: number;
  endMs: number;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

export class GptLiveCodec implements WireCodec {
  readonly dialect = GPT_LIVE_DIALECT;
  private readonly model: string;
  private readonly voice: string;
  private eventSeq = 0;
  /** 上行 16k → 24k（每连接一实例 = 每条连接一份插值状态）。 */
  private readonly uplink = new Pcm16Upsampler16kTo24k();
  /** 下行格式（session.started 回显为准；网关若按 16k 回，下行也插值到 24k）。 */
  private outputRate = GPT_LIVE_SAMPLE_RATE;
  private downlink: Pcm16Upsampler16kTo24k | undefined;
  /** 本回合已出过有声音频（回合开闭以音频为准）。 */
  private voiced = false;
  /** 已向上层发过 spoken.delta、还没发 spoken.end（含只有字幕的回合）。 */
  private turnOpen = false;
  /** 回合内末尾连续静音时长（ms）。 */
  private silenceMs = 0;
  /** 本回合口播期间出现过用户字幕（被插话 → 收尾发 listen）。 */
  private userSpokeDuringTurn = false;
  /** 上一次委派以来的用户字幕（委派 message 来源）。 */
  private pendingTranscripts: UserTranscript[] = [];
  /** 最近的用户字幕（兜底用，按会话音频时钟只留 GPT_LIVE_RECENT_TRANSCRIPT_MS）。 */
  private recentTranscripts: UserTranscript[] = [];
  /** 大回填的 delta 切片缓冲（tool_call_id → 片段）。 */
  private readonly resultDeltas = new Map<string, string[]>();

  constructor(options: GptLiveCodecOptions = {}) {
    this.model = options.model?.trim() || GPT_LIVE_DEFAULT_MODEL;
    this.voice = options.voice?.trim() || GPT_LIVE_DEFAULT_VOICE;
  }

  private nextEventId(kind: string): string {
    this.eventSeq += 1;
    return `evt_${kind}_${this.eventSeq}`;
  }

  encode(event: O5ClientEvent): unknown | null {
    switch (event.type) {
      case 'session.init': {
        // 只取文本段（壳 / 任务提示词）；工具 / 参考音频 / checkpoint / unit_policy 一律不上 wire（client 委派模式无工具）
        const texts = event.system.segments.flatMap((segment) => (segment.kind === 'text' ? [segment.text] : []));
        return {
          type: 'session.start',
          event_id: this.nextEventId('start'),
          session: {
            model: this.model,
            instructions: buildLiveInstructions(texts),
            audio: { format: { type: 'audio/pcm', rate: GPT_LIVE_SAMPLE_RATE }, output: { voice: this.voice } },
            delegation: { type: 'client' },
          },
        };
      }
      case 'input.append':
        return null; // 音频走 encodeAudioChunk 实时直发，unit 不重复上 wire
      case 'input.tool_result':
        return this.commentary(event.tool_call_id, event.result);
      case 'input.tool_result.delta': {
        const parts = this.resultDeltas.get(event.tool_call_id) ?? [];
        parts.push(event.delta);
        this.resultDeltas.set(event.tool_call_id, parts);
        return null;
      }
      case 'input.tool_result.done': {
        const parts = this.resultDeltas.get(event.tool_call_id) ?? [];
        this.resultDeltas.delete(event.tool_call_id);
        return this.commentary(event.tool_call_id, parts.join(''));
      }
      case 'input.standalone': {
        const origin = event.origin ?? 'typed';
        if (origin === 'typed') return this.append('instructions', null, typedTextInstruction(event.text));
        // 后台提问 / 无管道通知要念给用户 → commentary（一般上下文，会被转述）；进度只进上下文 → thinking
        return this.append(origin === 'prompt' || origin === 'notice' ? 'commentary' : 'thinking', null, event.text);
      }
      case 'input.interrupt':
        return this.append('instructions', null, GPT_LIVE_INTERRUPT_INSTRUCTION);
      default:
        return null; // 工具定义更新等 O5 专属事件：该协议没有对应帧，绝不透传
    }
  }

  /** 回填 → commentary（delegation_id = 委派 id = 内部 tool_call_id）；【忽略】/ 空结果不发。 */
  private commentary(delegationId: string, result: string): Record<string, unknown> | null {
    const trimmed = result.trim();
    if (trimmed === '' || trimmed === GPT_LIVE_IGNORE_MARKER) return null;
    return this.append('commentary', delegationId, trimmed);
  }

  private append(kind: 'thinking' | 'commentary' | 'instructions', delegationId: string | null, content: string): Record<string, unknown> | null {
    const fitted = fitLiveAppend(content);
    if (fitted === '') return null;
    return {
      type: `session.${kind}.append`,
      event_id: this.nextEventId(kind),
      ...(kind === 'instructions' ? {} : { delegation_id: delegationId }),
      content: fitted,
    };
  }

  encodeAudioChunk(pcm16: Uint8Array): unknown | null {
    const upsampled = this.uplink.push(pcm16);
    if (upsampled.length === 0) return null;
    return { type: 'session.input_audio.append', audio: Buffer.from(upsampled).toString('base64') };
  }

  encodeClose(): unknown {
    return { type: 'session.close', event_id: this.nextEventId('close') };
  }

  decode(raw: unknown): WireDecodeResult {
    if (raw === null || typeof raw !== 'object') return { events: [] };
    const frame = raw as Record<string, unknown>;
    switch (frame.type) {
      case 'session.started': {
        const session = (frame.session ?? {}) as Record<string, unknown>;
        const format = ((session.audio as Record<string, unknown> | undefined)?.format ?? {}) as Record<string, unknown>;
        const rate = num(format.rate);
        if (rate !== undefined) this.outputRate = rate;
        this.downlink = this.outputRate === 16_000 ? new Pcm16Upsampler16kTo24k() : undefined;
        return { events: [], lifecycle: { type: 'session.created', sessionId: text(session.id), raw: frame } };
      }
      case 'session.output_audio.delta':
        return { events: this.onOutputAudio(text(frame.delta)) };
      case 'session.output_transcript.delta': {
        const delta = text(frame.delta);
        if (delta === '') return { events: [] };
        // 字幕可能先于 / 晚于音频：照发（bridge 会把回合外的字幕算进新回合）；还没出声的回合从这里起算静音，
        // 音频一直不来也会在 SILENCE_END_MS 后收尾，不留悬空的口播状态
        if (!this.voiced) this.silenceMs = 0;
        this.turnOpen = true;
        return { events: [{ type: 'response.spoken.delta', text: delta }] };
      }
      case 'session.input_transcript.delta': {
        const delta = text(frame.delta);
        if (delta !== '') {
          const entry = { text: delta, startMs: num(frame.start_ms) ?? 0, endMs: num(frame.end_ms) ?? num(frame.start_ms) ?? 0 };
          this.pendingTranscripts.push(entry);
          this.recentTranscripts.push(entry);
          const horizon = entry.endMs - GPT_LIVE_RECENT_TRANSCRIPT_MS;
          this.recentTranscripts = this.recentTranscripts.filter((item) => item.endMs >= horizon);
          // 口播期间用户出声 = 插话：随后转静音时按让位（listen）收尾
          if (this.turnOpen && this.voiced) this.userSpokeDuringTurn = true;
        }
        return { events: [], diagnostics: [frame] };
      }
      case 'session.delegation.created': {
        const delegation = (frame.delegation ?? {}) as Record<string, unknown>;
        const id = text(delegation.id) || text(frame.delegation_id);
        if (id === '') return { events: [], diagnostics: [frame] };
        const message = this.takeDelegationMessage(num(frame.offset_ms));
        return {
          events: [{ type: 'response.tool_call.done', tool_call_id: id, name: 'delegate_task', args_raw: JSON.stringify({ message }) }],
          diagnostics: [frame],
        };
      }
      case 'session.usage.updated':
        return { events: [], diagnostics: [frame], ...this.usageOf(frame, false) };
      case 'session.closed': {
        const reason = text(frame.reason) || 'closed';
        return {
          events: [],
          lifecycle: { type: 'session.closed', reason, raw: stripLongStrings(frame) as Record<string, unknown> },
          ...this.usageOf(frame, true),
        };
      }
      case 'error':
        // 带 client_event_id = 某条命令被拒（会话照常）：只落台账；不带 = 会话级错误，按 closed 上抛（原因原文绝不吞）
        if (text(frame.client_event_id) !== '') return { events: [], diagnostics: [stripLongStrings(frame) as Record<string, unknown>] };
        return { events: [], lifecycle: closedFromErrorFrame(stripLongStrings(frame) as Record<string, unknown>) };
      default:
        // 回执（thinking/commentary.appended）与未知帧：只落台账（去媒体）
        return { events: [], diagnostics: [stripLongStrings(frame) as Record<string, unknown>] };
    }
  }

  /** 一帧下行音频：判静音、开闭回合，有效帧转成内部 24k f32le base64。 */
  private onOutputAudio(encoded: string): O5ServerEvent[] {
    if (encoded === '') return [];
    let pcm16 = new Uint8Array(Buffer.from(encoded, 'base64'));
    if (pcm16.length % 2 !== 0) pcm16 = pcm16.subarray(0, pcm16.length - 1);
    if (pcm16.length === 0) return [];
    const frameMs = (pcm16.length / 2 / this.outputRate) * 1000;
    const silent = pcm16RmsDb(pcm16) <= GPT_LIVE_SILENCE_RMS_DB;
    const audio = (): string => pcm16ToFloat32Base64(this.downlink !== undefined ? this.downlink.push(pcm16) : pcm16);
    if (!silent) {
      this.voiced = true;
      this.turnOpen = true;
      this.silenceMs = 0;
      return [{ type: 'response.spoken.delta', text: '', audio: audio() }];
    }
    if (this.downlink !== undefined && !this.turnOpen) this.downlink.push(pcm16); // 插值状态跟着流走
    if (!this.turnOpen) return []; // 不在说：网关的空闲静音帧丢弃
    this.silenceMs += frameMs;
    if (this.silenceMs < GPT_LIVE_SILENCE_END_MS) {
      // 句内短停顿：有声回合里照发（节奏不碎）；只有字幕、还没出声的回合不发静音
      return this.voiced ? [{ type: 'response.spoken.delta', text: '', audio: audio() }] : [];
    }
    const reason = this.userSpokeDuringTurn ? 'listen' : 'turn_eos';
    this.voiced = false;
    this.turnOpen = false;
    this.silenceMs = 0;
    this.userSpokeDuringTurn = false;
    return [{ type: 'response.spoken.end', reason }];
  }

  /**
   * 委派 message：上一次委派（或会话开始）以来的用户字幕拼接；为空退到最近 30 秒（会话音频时钟）的字幕；
   * 再空用占位句（后台还有 Fork 里的本地 ASR 上下文）。
   */
  private takeDelegationMessage(offsetMs: number | undefined): string {
    const joined = this.pendingTranscripts.map((item) => item.text).join('').trim();
    this.pendingTranscripts = [];
    if (joined !== '') return joined;
    const anchor = offsetMs ?? this.recentTranscripts.at(-1)?.endMs ?? 0;
    const recent = this.recentTranscripts
      .filter((item) => item.endMs >= anchor - GPT_LIVE_RECENT_TRANSCRIPT_MS)
      .map((item) => item.text)
      .join('')
      .trim();
    return recent !== '' ? recent : GPT_LIVE_UNTRANSCRIBED_MESSAGE;
  }

  private usageOf(frame: Record<string, unknown>, final: boolean): { usage?: WireUsageSnapshot } {
    const usage = (frame.usage ?? {}) as Record<string, unknown>;
    const seconds = num(usage.seconds);
    if (seconds === undefined) return {};
    const ratio = num(((frame.context_window ?? {}) as Record<string, unknown>).usage_ratio);
    return { usage: { seconds, ...(ratio !== undefined ? { contextUsageRatio: ratio } : {}), ...(final ? { final: true } : {}) } };
  }
}
