/**
 * gemini-live 方言：Google Gemini Live API（BidiGenerateContent WebSocket，带 function calling）。
 *
 * 连接：`wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`，
 * 鉴权头 `x-goog-api-key: <API Key>`（adapter 按方言注入；不是 Bearer）。模型在 setup 帧里（默认 `models/gemini-4-live`）。
 *
 * 帧形状（服务端下行 JSON 多以 **二进制帧** 送达，decodeBinary 按 UTF-8 JSON 解析后同 decode）：
 * - 上行：`{setup}`（首帧，session.init 编码）→ `{realtimeInput:{audio:{data,mimeType:'audio/pcm;rate=16000'}}}`（浏览器块直发）/
 *   `{realtimeInput:{text}}`（键入 / 通知）/ `{toolResponse:{functionResponses:[{id,name,response}]}}`（回填）；
 * - 下行：`setupComplete`（→ 生命周期 created，created 门控放行音频）/ `serverContent`（modelTurn.parts[].inlineData 24k PCM 音频、
 *   outputTranscription 口播字幕、inputTranscription 用户字幕、interrupted、turnComplete）/ `toolCall.functionCalls[]` /
 *   `toolCallCancellation.ids[]` / `goAway` / `usageMetadata`。
 *
 * 语义映射：
 * - turnComplete → spoken.end(turn_eos)；interrupted（服务端 VAD 判定用户插话）→ spoken.end(listen)；
 * - toolCall.functionCalls[i] → response.tool_call.done（args 对象序列化为 args_raw）；toolCallCancellation → tool_call.aborted(executing)；
 * - 回填 → toolResponse（name 从 toolCall 记下；结果包成 `{result}`）。
 * - 打断（input.interrupt）：Live API 没有客户端取消当前回答的帧（自动 VAD 下由服务端判插话）——本地丢弃剩余音频直到
 *   本回合 turnComplete / interrupted（届时照常发 spoken.end 让上层解除残留抑制），不发任何帧。
 * - 工具调用阻塞语义：默认把工具声明成 `behavior: NON_BLOCKING`（delegate_task 回填可能要几十秒，阻塞式会让模型在等待期间不再接话），
 *   回填带 `scheduling`：普通结论 WHEN_IDLE（等模型空闲再说）、「【忽略】」SILENT（只进上下文不说）。
 *   `o5-adapter.geminiNonBlockingTools=false` 退回阻塞式（不发 behavior / scheduling）。
 * - 会话级错误：Gemini 以 WS close code + reason 报（如 1007 参数不合法 / 1008 鉴权），由 ws-client 的 close 通道上抛；
 *   顶层 `error` 帧（部分代理网关会发）按 closed 上抛。
 */
import type { O5ClientEvent, O5ServerEvent, ToolDefinition } from '@cpmo/protocol';
import { Pcm16Upsampler16kTo24k, pcm16ToFloat32Base64 } from './pcm';
import { closedFromErrorFrame, type WireCodec, type WireDecodeResult } from './wire-dialect';
import { stripLongStrings } from './wire-dialect-gpt-live';
import { REALTIME_IGNORE_MARKER, instructionsFromInit, realtimeNoticeText, realtimeProgressText } from './wire-dialect-qwen-omni-realtime';

export const GEMINI_LIVE_DIALECT = 'gemini-live';
export const GEMINI_LIVE_DEFAULT_MODEL = 'models/gemini-4-live';
export const GEMINI_LIVE_DEFAULT_VOICE = 'Zephyr';
export const GEMINI_LIVE_DEFAULT_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
/** 上行：浏览器 16k PCM16 原样。 */
export const GEMINI_LIVE_INPUT_MIME = 'audio/pcm;rate=16000';
/** 下行缺省 24k（inlineData.mimeType 带 rate 时以它为准）。 */
export const GEMINI_LIVE_OUTPUT_SAMPLE_RATE = 24_000;

export interface GeminiLiveCodecOptions {
  /** setup.model（'' / 缺省 = models/gemini-4-live；不带 models/ 前缀会自动补）。 */
  model?: string;
  /** prebuiltVoiceConfig.voiceName（'' / 缺省 = Zephyr）。 */
  voice?: string;
  /** setup.inputAudioTranscription（用户字幕只落台账）。 */
  inputTranscription?: boolean;
  /** automaticActivityDetection.silenceDurationMs（0 / 缺省 = 服务端默认）。 */
  vadSilenceMs?: number;
  /** 工具声明成 NON_BLOCKING（缺省 true）。 */
  nonBlockingTools?: boolean;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** 'gemini-4-live' → 'models/gemini-4-live'（已带前缀 / tunedModels 原样）。 */
export function normalizeGeminiModel(model: string | undefined): string {
  const trimmed = model?.trim() ?? '';
  if (trimmed === '') return GEMINI_LIVE_DEFAULT_MODEL;
  return trimmed.includes('/') ? trimmed : `models/${trimmed}`;
}

/** 内部工具定义 → Gemini FunctionDeclaration（parameters 走 parametersJsonSchema，接受完整 JSON Schema）。 */
export function toGeminiFunctionDeclaration(tool: ToolDefinition, nonBlocking: boolean): Record<string, unknown> {
  return {
    name: tool.function.name,
    ...(tool.function.description !== undefined ? { description: tool.function.description } : {}),
    parametersJsonSchema: tool.function.parameters ?? { type: 'object', properties: {} },
    ...(nonBlocking ? { behavior: 'NON_BLOCKING' } : {}),
  };
}

/** inlineData.mimeType 里的 rate（'audio/pcm;rate=24000'）。 */
function rateOf(mime: string): number | undefined {
  const match = /rate=(\d+)/.exec(mime);
  return match?.[1] !== undefined ? Number(match[1]) : undefined;
}

export class GeminiLiveCodec implements WireCodec {
  readonly dialect = GEMINI_LIVE_DIALECT;
  private readonly model: string;
  private readonly voice: string;
  private readonly inputTranscription: boolean;
  private readonly vadSilenceMs: number;
  private readonly nonBlocking: boolean;
  private configured = false;
  /** 已向上层发过 spoken.delta、还没发 spoken.end。 */
  private turnOpen = false;
  /** 本地打断后丢弃剩余音频，直到本回合结束（turnComplete / interrupted）。 */
  private suppressing = false;
  /** 下行 16k 时插值到 24k（每连接一份状态）。 */
  private downlink: Pcm16Upsampler16kTo24k | undefined;
  /** call id → 函数名（toolResponse 要带 name）。 */
  private readonly callNames = new Map<string, string>();
  private readonly resultDeltas = new Map<string, string[]>();

  constructor(options: GeminiLiveCodecOptions = {}) {
    this.model = normalizeGeminiModel(options.model);
    this.voice = options.voice?.trim() || GEMINI_LIVE_DEFAULT_VOICE;
    this.inputTranscription = options.inputTranscription === true;
    this.vadSilenceMs = options.vadSilenceMs !== undefined && options.vadSilenceMs > 0 ? Math.round(options.vadSilenceMs) : 0;
    this.nonBlocking = options.nonBlockingTools !== false;
  }

  // ── 上行 ──

  encode(event: O5ClientEvent): unknown | null {
    switch (event.type) {
      case 'session.init':
        return this.setup(instructionsFromInit(event), event.system.tools);
      case 'input.append':
        return null; // 音频走 encodeAudioChunk 实时直发
      case 'input.tool_result':
        return this.toolResponse(event.tool_call_id, event.result);
      case 'input.tool_result.delta': {
        const parts = this.resultDeltas.get(event.tool_call_id) ?? [];
        parts.push(event.delta);
        this.resultDeltas.set(event.tool_call_id, parts);
        return null;
      }
      case 'input.tool_result.done': {
        const parts = this.resultDeltas.get(event.tool_call_id) ?? [];
        this.resultDeltas.delete(event.tool_call_id);
        return this.toolResponse(event.tool_call_id, parts.join(''));
      }
      case 'input.standalone': {
        const origin = event.origin ?? 'typed';
        if (origin === 'progress') {
          // 只进上下文、不要求回应
          return { clientContent: { turns: [{ role: 'user', parts: [{ text: realtimeProgressText(event.text) }] }], turnComplete: false } };
        }
        return { realtimeInput: { text: origin === 'typed' ? event.text : realtimeNoticeText(event.text) } };
      }
      case 'input.interrupt':
        // Live API 没有客户端取消帧：本地丢弃剩余音频直到本回合结束
        // 保留 turnOpen：服务端随后发 interrupted / turnComplete 时要照发 spoken.end，上层才能解除残留抑制
        if (this.turnOpen) this.suppressing = true;
        return null;
      default:
        return null; // input.tool_definition：Live API 会话内不能改工具声明
    }
  }

  private setup(instructions: string, tools: ToolDefinition[]): Record<string, unknown> {
    return {
      setup: {
        model: this.model,
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } } },
        },
        ...(instructions !== '' ? { systemInstruction: { parts: [{ text: instructions }] } } : {}),
        ...(tools.length > 0
          ? { tools: [{ functionDeclarations: tools.map((tool) => toGeminiFunctionDeclaration(tool, this.nonBlocking)) }] }
          : {}),
        outputAudioTranscription: {},
        ...(this.inputTranscription ? { inputAudioTranscription: {} } : {}),
        ...(this.vadSilenceMs > 0
          ? { realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: this.vadSilenceMs } } }
          : {}),
      },
    };
  }

  private toolResponse(callId: string, result: string): Record<string, unknown> {
    const ignore = result.trim() === REALTIME_IGNORE_MARKER;
    return {
      toolResponse: {
        functionResponses: [
          {
            id: callId,
            name: this.callNames.get(callId) ?? 'delegate_task',
            response: { result },
            ...(this.nonBlocking ? { scheduling: ignore ? 'SILENT' : 'WHEN_IDLE' } : {}),
          },
        ],
      },
    };
  }

  encodeAudioChunk(pcm16: Uint8Array): unknown | null {
    if (pcm16.length === 0) return null;
    return { realtimeInput: { audio: { data: Buffer.from(pcm16).toString('base64'), mimeType: GEMINI_LIVE_INPUT_MIME } } };
  }

  // ── 下行 ──

  decodeBinary(data: Uint8Array): WireDecodeResult {
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(data).toString('utf8'));
    } catch {
      return { events: [] };
    }
    return this.decode(parsed);
  }

  decode(raw: unknown): WireDecodeResult {
    if (raw === null || typeof raw !== 'object') return { events: [] };
    const frame = raw as Record<string, unknown>;
    if ('setupComplete' in frame) {
      if (this.configured) return { events: [] };
      this.configured = true;
      const sessionId = text(record(frame.setupComplete).sessionId);
      return { events: [], lifecycle: { type: 'session.created', sessionId, raw: frame } };
    }
    if ('error' in frame) {
      return { events: [], lifecycle: closedFromErrorFrame(stripLongStrings(frame) as Record<string, unknown>) };
    }
    const events: O5ServerEvent[] = [];
    const diagnostics: Array<Record<string, unknown>> = [];
    if (frame.toolCall !== undefined) {
      for (const call of Array.isArray(record(frame.toolCall).functionCalls) ? (record(frame.toolCall).functionCalls as unknown[]) : []) {
        const fn = record(call);
        const id = text(fn.id);
        const name = text(fn.name);
        if (id === '' || name === '') continue;
        this.callNames.set(id, name);
        events.push({ type: 'response.tool_call.done', tool_call_id: id, name, args_raw: JSON.stringify(fn.args ?? {}) });
      }
      diagnostics.push(stripLongStrings(frame) as Record<string, unknown>);
    }
    if (frame.toolCallCancellation !== undefined) {
      const ids = record(frame.toolCallCancellation).ids;
      for (const id of Array.isArray(ids) ? ids : []) {
        if (typeof id !== 'string' || id === '') continue;
        const name = this.callNames.get(id);
        events.push({
          type: 'response.tool_call.aborted',
          tool_call_id: id,
          stage: 'executing',
          reason: 'cancelled',
          source: 'abort',
          ...(name !== undefined ? { name } : {}),
        });
      }
      diagnostics.push(frame);
    }
    if (frame.serverContent !== undefined) events.push(...this.onServerContent(record(frame.serverContent), diagnostics));
    if (frame.goAway !== undefined || frame.usageMetadata !== undefined || frame.sessionResumptionUpdate !== undefined) {
      if (frame.serverContent === undefined && frame.toolCall === undefined) diagnostics.push(stripLongStrings(frame) as Record<string, unknown>);
    }
    if (events.length === 0 && diagnostics.length === 0 && frame.serverContent === undefined) {
      diagnostics.push(stripLongStrings(frame) as Record<string, unknown>);
    }
    return { events, ...(diagnostics.length > 0 ? { diagnostics } : {}) };
  }

  private onServerContent(content: Record<string, unknown>, diagnostics: Array<Record<string, unknown>>): O5ServerEvent[] {
    const events: O5ServerEvent[] = [];
    if (content.interrupted === true) {
      // 服务端 VAD 判定用户插话：本回合让位收尾
      if (this.turnOpen) events.push({ type: 'response.spoken.end', reason: 'listen' });
      this.turnOpen = false;
      this.suppressing = false;
      diagnostics.push({ serverContent: { interrupted: true } });
      return events;
    }
    const input = text(record(content.inputTranscription).text);
    if (input !== '') diagnostics.push({ serverContent: { inputTranscription: { text: input } } });
    if (!this.suppressing) {
      const parts = record(content.modelTurn).parts;
      for (const part of Array.isArray(parts) ? parts : []) {
        const inline = record(record(part).inlineData);
        const data = text(inline.data);
        if (data === '') continue;
        const audio = this.audioOf(data, text(inline.mimeType));
        if (audio === undefined) continue;
        this.turnOpen = true;
        events.push({ type: 'response.spoken.delta', text: '', audio });
      }
      const spoken = text(record(content.outputTranscription).text);
      if (spoken !== '') {
        this.turnOpen = true;
        events.push({ type: 'response.spoken.delta', text: spoken });
      }
    }
    if (content.turnComplete === true) {
      if (this.turnOpen) events.push({ type: 'response.spoken.end', reason: 'turn_eos' });
      this.turnOpen = false;
      this.suppressing = false;
      diagnostics.push({ serverContent: { turnComplete: true } });
    }
    return events;
  }

  private audioOf(encoded: string, mime: string): string | undefined {
    let pcm16 = new Uint8Array(Buffer.from(encoded, 'base64'));
    if (pcm16.length % 2 !== 0) pcm16 = pcm16.subarray(0, pcm16.length - 1);
    if (pcm16.length === 0) return undefined;
    const rate = rateOf(mime) ?? GEMINI_LIVE_OUTPUT_SAMPLE_RATE;
    if (rate === 16_000) {
      this.downlink ??= new Pcm16Upsampler16kTo24k();
      return pcm16ToFloat32Base64(this.downlink.push(pcm16));
    }
    return pcm16ToFloat32Base64(pcm16);
  }
}
