/**
 * moss-live 方言：MOSS 实时语音 API（model moss-live-1.0，前台 provider 直连 ruiyu
 * 官方接口 `wss://ruiyumaas.com/v1/realtime?model=...`，上游 api.mosi.cn）。
 *
 * 协议形状依据（2026-11-02 接口参考 + 2026-12-17 ruiyu 实测）：
 * - 连接：HTTP GET 升级 WS；`model` 必填、`user` 可选（memory_scope=user 时必填），
 *   鉴权只在握手 Authorization 头（默认回退环境变量 MOSS_API_KEY；由 ws-client 的 headers 统一注入）。
 * - 握手：open → attach_session → session_attached（data.session_id，先存下）→ session.update
 *   （persona.name/prompt + instructions + session.tools）→ session.updated（data.error 为空串
 *   才算成功）→ media.mode(tagged-v1) + media.configure(playback:'server') → media.configured
 *   （data.error 为空串）→ video.state（video 模式）/ mic_state。
 *   生命周期 session.created 等 session.updated 与 media.configured 都成功后才发出
 *   （ws-client 的 created 门控在此之前不放行音频，保证配置失败时绝不向错配置会话推流）。
 * - 工具（前台模型自己调工具）：session.tools 是扁平列表 `{type:"function", name, description, parameters}`，
 *   服务端在 session.updated 的 data.tools 里回收到的工具名。名字规则 /^[A-Za-z_][A-Za-z0-9_]{0,63}$/，
 *   最多 128 个；保留名（web_search）改名下发（search_web），调用回来再换回原名。
 * - 下行调用：response.function_call_arguments.done {call_id, name, arguments}；response.done 会再报一次
 *   （它不是回合结束——结果回填后同一 run 继续说话）。译成内部 response.tool_call.done，按 call_id 去重。
 * - 上行回填：conversation.item.create {item:{type:"function_call_output", call_id, output}}，随后
 *   response.create {response:{call_ids:[call_id]}}。两条都不能带 event_id（服务端回 invalid_public_request），
 *   call_ids 必须嵌在 response 里；紧挨着发即可（2026-12-17 ruiyu 实测通过）。
 * - 上行二进制 tagged-v1：0x00 + PCM S16LE 16kHz mono（20ms=640B，加前缀 641B）；
 *   0x01 + 摄像头 JPEG；0x02 + 屏幕 JPEG（一张图一条消息）。
 *   浏览器 16k PCM16 块经 encodeAudioChunk 直接切成 tagged-v1 音频帧（不等 1 秒 unit）；
 *   input.append 的 JSON 编码为 null、encodeBinary 只为视频帧产出 JPEG 帧，不重复上音频。
 * - 下行 JSON：session_attached / session.updated / media.configured / input.transcript.* /
 *   output.transcript.* / response.interrupted / response.audio.context /
 *   response.audio.done / response.ended / response.audio.stop / response.function_call_arguments.done /
 *   response.done / response.audio.stop / error / session.closing。
 *   response.audio.context 之后、下一个 JSON 帧之前的二进制都是该 chunk 的
 *   48kHz PCM S16LE mono。实测（api.mosi.cn，2026-11-02；ruiyu，2026-12-17）下行整帧就是 PCM，
 *   不带 tagged-v1 的 0x00 前缀；首字节恰是样本低位，剥掉会错位成满幅爆音。
 * - 打断：服务端 VAD 检测用户插话会发 input.speech.started / response.interrupted（口播中止）；
 *   客户端手动打断（input.interrupt）协议没有取消帧，本地丢弃剩余音频/转写直到该回合 ended/interrupted，
 *   届时照常发 spoken.end(listen) 让上层解除残留抑制（与 gemini-live 同口径），不发未知 wire 帧。
 * - 播放回执：chunk 播完发 playback.chunk.completed；整轮播完发 playback.completed；
 *   收到 response.audio.stop 停播并发 playback.stopped（played_audio_ms）。
 *
 * 本方言在 CPM-o Desktop 侧的近似（无真实播放器回调，adapter 内只能按「交给播放器」计时）：
 * - playback.chunk.completed 在音频 chunk 交给上层播放时立即发送（不是真实播完），
 *   见 decodeBinary 注释；服务端据此判断用户已听到，会略微超前。
 * - playback.stopped 的 played_audio_ms 用本回合已下发 chunk 的时长累计（clamp 到
 *   本回合已收到的音频总长）估算，同样不包含真实播放缓冲。
 *
 * transcript 映射：protocol 的 O5ServerEvent 没有用户侧转写事件型（用户文本由
 * interaction-bridge 的 ASR 通道提供），故 input.transcript.updated/done 静默忽略；
 * output.transcript.* 的 data.text 是「当前完整文本」，这里按 run_id 记录已发前缀，
 * 只把新增后缀译成 response.spoken.delta（done 时补发剩余后缀一次）。
 */
import {
  FLOAT32_BYTES_PER_SAMPLE,
  OUTPUT_SAMPLE_RATE,
  PCM16_BYTES_PER_SAMPLE,
  type O5ClientEvent,
  type O5ServerEvent,
  type SessionInitEvent,
  type ToolDefinition,
} from '@cpmo/protocol';
import { float32LEToPcm16 } from './pcm';
import type { WireCodec, WireDecodeResult } from './wire-dialect';

/** 方言名（配置中心 o5-adapter.dialect 的取值）。 */
export const MOSS_LIVE_DIALECT = 'moss-live';

/** MOSS 实时模型 ID（URL model 查询参数默认值）。 */
export const MOSS_DEFAULT_MODEL = 'moss-live-1.0';

/** 上行音频采样率（协议固定 16kHz mono S16LE）。 */
export const MOSS_UPSTREAM_SAMPLE_RATE = 16_000;

/** 下行音频采样率（协议固定 48kHz mono S16LE）。 */
export const MOSS_DOWNSTREAM_SAMPLE_RATE = 48_000;

/** tagged-v1 音频帧长（20ms）。 */
export const MOSS_AUDIO_FRAME_MS = 20;

/** 一帧 20ms PCM S16LE 字节数（640；加 tag 前缀共 641）。 */
export const MOSS_AUDIO_FRAME_BYTES =
  (MOSS_UPSTREAM_SAMPLE_RATE * MOSS_AUDIO_FRAME_MS * PCM16_BYTES_PER_SAMPLE) / 1000;

/** tagged-v1 二进制标签。 */
export const MOSS_TAG_AUDIO = 0x00;
export const MOSS_TAG_CAMERA = 0x01;
export const MOSS_TAG_SCREEN = 0x02;

/** session.tools 一次最多下发的工具数（服务端上限）。 */
export const MOSS_MAX_TOOLS = 128;

/** 服务端接受的工具名：首字符字母/下划线，其后字母数字下划线，总长 ≤64（比 OpenAI 更严）。 */
export const MOSS_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** 服务端保留的工具名 → 下发别名（原名会让整条 session.update 被拒，2026-12-17 实测）。 */
export const MOSS_TOOL_RENAMES: Readonly<Record<string, string>> = { web_search: 'search_web' };

/** session.update.session.tools 的元素：扁平 schema（不是 OpenAI 的 {type, function:{…}} 嵌套）。 */
export interface MossWireTool {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface MossToolPlan {
  /** 实际下发的工具（已过滤不合规名字 / 别名撞名 / 超出上限的部分）。 */
  tools: MossWireTool[];
  /** 下发名 → 原名，调用回来时换回（MOSS_TOOL_RENAMES 生效时才有条目）。 */
  aliases: Map<string, string>;
}

/**
 * 内部工具定义 → session.update 的扁平工具列表（与平台 MOSS 连接器同口径）：
 * 不合规名字跳过、保留名改别名（别名与场上真实工具撞名则跳过被改名的那个）、最多 128 个。
 * 一项都没有时上层不发 tools 键（不发空列表）。
 */
export function mossToolPlan(definitions: readonly ToolDefinition[]): MossToolPlan {
  const names = new Set(definitions.map((definition) => definition.function.name));
  const tools: MossWireTool[] = [];
  const aliases = new Map<string, string>();
  for (const definition of definitions) {
    if (tools.length >= MOSS_MAX_TOOLS) break;
    const name = definition.function.name;
    const wire = Object.hasOwn(MOSS_TOOL_RENAMES, name) ? MOSS_TOOL_RENAMES[name]! : name;
    if (wire !== name && names.has(wire)) continue;
    if (!MOSS_TOOL_NAME.test(wire)) continue;
    tools.push({
      type: 'function',
      name: wire,
      // 服务端要求 description 非空
      description: definition.function.description?.trim() || name,
      parameters: definition.function.parameters ?? { type: 'object', properties: {} },
    });
    if (wire !== name) aliases.set(wire, name);
  }
  return { tools, aliases };
}

function isJsonText(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** 已收尾 run 集合上限（防止异常长会话无限增长）。 */
const MAX_TRACKED_RUNS = 64;

export interface MossLiveCodecOptions {
  /** persona.name（可选；不传则只发 persona.prompt）。 */
  personaName?: string;
  /** session.instructions（业务规则；不改变人设）。 */
  instructions?: string;
  /** attach_session.memory_scope（默认 session；user 需 URL 带稳定 user）。 */
  memoryScope?: 'session' | 'user';
  /** 视频来源（决定 video.state.source 与上行 JPEG 前缀），默认 camera。 */
  videoSource?: 'camera' | 'screen';
  /** 会话媒体模式：video 时握手后发 video.state（source, enabled:true）。 */
  mediaMode?: 'audio' | 'video';
}

/** 当前回合（run）状态：文本全量追踪 + 音频回执记账。 */
interface MossTurnState {
  runId: string;
  turnId: string;
  /** 已作为 spoken.delta 发出的完整文本前缀。 */
  emittedText: string;
  /** 已下发的音频 chunk 数（含空音频 chunk）。 */
  audioChunks: number;
  /** 收到 response.audio.done。 */
  audioDone: boolean;
  /** 本回合已下发 chunk 的累计时长（ms，播放回执估算）。 */
  playedMs: number;
  /** 本回合已收到音频的总时长（ms，clamp 上界）。 */
  totalMs: number;
  /** 已发过 spoken.end（防止 interrupted/ended 双收尾）。 */
  ended: boolean;
  /** 被用户打断/通话停止（closeTurn reason=listen）；之后即使收到 ended(completed) 也不确认播放完成。 */
  interrupted: boolean;
  /** 本地手动打断：剩余音频/转写丢弃，回合保留到服务端 ended/interrupted 时再发 spoken.end。 */
  suppressed: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** base64（wire 帧）→ 字节视图；非法 base64 由 Buffer 宽松解码，不抛错。 */
function base64Bytes(encoded: string): Uint8Array {
  const buffer = Buffer.from(encoded, 'base64');
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

/**
 * CPM-o Desktop 上行音频（base64 float32 LE 16kHz mono，1 秒 unit）→ tagged-v1 音频帧。
 *
 * 每帧 0x00 + 640B PCM S16LE（20ms，641B）；unit 恰好 1 秒 = 50 帧，顺序保持。
 * 尾部不足 20ms 的残段用静音补齐（UnitFramer 产出的 unit 恒为整秒，正常不会触发）。
 */
export function mossAudioFrames(encodedFloat32: string): Uint8Array[] {
  let pcm16: Uint8Array;
  try {
    pcm16 = float32LEToPcm16(base64Bytes(encodedFloat32));
  } catch {
    // 形状异常的上行（非 4 字节对齐的 f32）丢弃，绝不把坏帧发上 wire
    return [];
  }
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < pcm16.length; offset += MOSS_AUDIO_FRAME_BYTES) {
    const length = Math.min(MOSS_AUDIO_FRAME_BYTES, pcm16.length - offset);
    const frame = new Uint8Array(1 + MOSS_AUDIO_FRAME_BYTES);
    frame[0] = MOSS_TAG_AUDIO;
    frame.set(pcm16.subarray(offset, offset + length), 1);
    frames.push(frame);
  }
  return frames;
}

/** 单张 JPEG（base64）→ tagged-v1 二进制帧（0x01 摄像头 / 0x02 屏幕）。 */
export function mossJpegFrame(
  encodedJpeg: string,
  source: 'camera' | 'screen',
): Uint8Array | null {
  const jpeg = base64Bytes(encodedJpeg);
  if (jpeg.length === 0) return null;
  const frame = new Uint8Array(1 + jpeg.length);
  frame[0] = source === 'screen' ? MOSS_TAG_SCREEN : MOSS_TAG_CAMERA;
  frame.set(jpeg, 1);
  return frame;
}

/**
 * 下行 48kHz PCM S16LE mono → CPM-o Desktop 播放表示（base64 float32 LE，OUTPUT_SAMPLE_RATE=24kHz）。
 *
 * interaction-bridge 把 response.spoken.delta.audio 按 OUTPUT_SAMPLE_RATE 下发浏览器
 * （float32Base64ToPcm16 只转格式、不改采样率），因此这里必须把协议 48kHz 降到 24kHz，
 * 否则播放会慢一倍。48k/24k 为整数 2 倍，按相邻 2 个样本平均降采样。
 */
export function mossAudioToHarnessBase64(pcm16: Uint8Array): string {
  const byteLength = pcm16.byteLength - (pcm16.byteLength % PCM16_BYTES_PER_SAMPLE);
  if (byteLength <= 0) return '';
  const factor = MOSS_DOWNSTREAM_SAMPLE_RATE / OUTPUT_SAMPLE_RATE;
  const sourceSamples = byteLength / PCM16_BYTES_PER_SAMPLE;
  const outputSamples = Math.floor(sourceSamples / factor);
  if (outputSamples <= 0) return '';
  const input = new DataView(pcm16.buffer, pcm16.byteOffset, byteLength);
  const output = Buffer.alloc(outputSamples * FLOAT32_BYTES_PER_SAMPLE);
  for (let index = 0; index < outputSamples; index += 1) {
    let sum = 0;
    for (let sub = 0; sub < factor; sub += 1) {
      sum += input.getInt16((index * factor + sub) * PCM16_BYTES_PER_SAMPLE, true);
    }
    output.writeFloatLE(sum / factor / 32_768, index * FLOAT32_BYTES_PER_SAMPLE);
  }
  return output.toString('base64');
}

export class MossLiveCodec implements WireCodec {
  readonly dialect = MOSS_LIVE_DIALECT;

  private readonly options: MossLiveCodecOptions;
  /** 握手/回执帧队列（decode/encode 的状态机副产物，ws-client 每次处理后 drain 发送）。 */
  private readonly replies: unknown[] = [];
  private attached = false;
  /** session_attached.data.session_id（session.updated 成功时才随 session.created 上抛）。 */
  private attachedSessionId = '';
  /** session.updated(error='') 已确认（session.update 生效后）才允许 created 放行音频。 */
  private sessionReady = false;
  /** session.init（CPM-o Desktop 的 system segments）在 attach 前先缓存，attach 后再发 session.update。 */
  private pendingInit: SessionInitEvent | null = null;
  private sessionUpdateSent = false;
  /** session.updated(error='') 后媒体/麦克风只启用一次。 */
  private mediaEnabled = false;
  /** 握手已被服务端拒绝：不再补发 session.update / 媒体帧。 */
  private handshakeFailed = false;
  /** response.audio.context 与紧随其后的二进制音频配对。 */
  private pendingAudio: { chunkId: string; runId: string; turnId: string } | null = null;
  private turn: MossTurnState | null = null;
  /** 已收尾的 run（迟到帧不再开新回合）。 */
  private readonly endedRuns = new Set<string>();
  /** 工具下发名 → 原名（web_search 改名）；调用回来时换回原名。 */
  private toolAliases: ReadonlyMap<string, string> = new Map();
  /** 已译出的调用：response.done 会再报一次 function_call_arguments.done 报过的同一调用，按 call_id 去重。 */
  private readonly completedCalls = new Set<string>();
  /** input.tool_result.delta 的切片（tool_call_id → 片段）；done 时拼成整段回传。 */
  private readonly resultDeltas = new Map<string, string[]>();
  /** encodeAudioChunk 的跨块残余（不足 20ms 的 PCM 留到下一块补齐，绝不发半帧）。 */
  private pendingPcm16: Uint8Array = new Uint8Array(0);
  /** 媒体配置已请求 / 服务端 media.configured 已确认。 */
  private mediaConfigured = false;

  constructor(options: MossLiveCodecOptions = {}) {
    this.options = options;
  }

  // ── 握手 ─────────────────────────────────────────────────────

  /** WS open 首帧：attach_session（新会话不带 session_id；memory_scope 仅 user 时显式给）。 */
  onOpen(): unknown[] {
    const frame: Record<string, unknown> = { action: 'attach_session' };
    if (this.options.memoryScope === 'user') frame.memory_scope = 'user';
    return [frame];
  }

  /** 供 ws-client/单测取走状态机产出的回帧（session.update / media.mode / 播放回执）。 */
  drainFrames(): unknown[] {
    return this.replies.splice(0);
  }

  encode(event: O5ClientEvent): unknown | null {
    switch (event.type) {
      case 'session.init':
        // 内部 init 不上 wire：等 session_attached 后改发 session.update（persona/instructions）
        this.pendingInit = event;
        this.ensureSessionUpdate();
        return null;
      case 'input.append':
        // 音频走 encodeAudioChunk（实时直发），JPEG 走 encodeBinary；没有 JSON 帧
        return null;
      case 'input.tool_result':
        return this.toolResultFrame(event.tool_call_id, event.result);
      case 'input.tool_result.delta': {
        const parts = this.resultDeltas.get(event.tool_call_id) ?? [];
        parts.push(event.delta);
        this.resultDeltas.set(event.tool_call_id, parts);
        return null;
      }
      case 'input.tool_result.done': {
        const parts = this.resultDeltas.get(event.tool_call_id) ?? [];
        this.resultDeltas.delete(event.tool_call_id);
        return this.toolResultFrame(event.tool_call_id, parts.join(''));
      }
      case 'input.interrupt': {
        // 协议没有客户端取消帧（服务端由 VAD 自行打断）：本地丢弃剩余口播，保留回合等 ended/interrupted 发 spoken.end
        const turn = this.turn;
        if (turn !== null && !turn.ended) turn.suppressed = true;
        this.pendingAudio = null;
        return null;
      }
      // 会话内动态工具更新不下发（MOSS 只有 session.update 一条配置通道，会话中途重发未实测）
      case 'input.tool_definition':
      // 该协议没有独立文本通道（无 input.standalone 帧型）
      case 'input.standalone':
        return null;
      default:
        return null;
    }
  }

  /**
   * 浏览器 16k PCM16 块 → tagged-v1 音频帧（0x00 + 640B 一段，20ms/帧）。
   * 跨块残余留在 pendingPcm16 等下一块补齐；不足 20ms 不发半帧。返回 null 表示本次还凑不出整帧。
   */
  encodeAudioChunk(pcm16: Uint8Array): Uint8Array[] | null {
    if (pcm16.length === 0) return null;
    const merged = new Uint8Array(this.pendingPcm16.length + pcm16.length);
    merged.set(this.pendingPcm16, 0);
    merged.set(pcm16, this.pendingPcm16.length);
    const frames: Uint8Array[] = [];
    let offset = 0;
    while (offset + MOSS_AUDIO_FRAME_BYTES <= merged.length) {
      const frame = new Uint8Array(1 + MOSS_AUDIO_FRAME_BYTES);
      frame[0] = MOSS_TAG_AUDIO;
      frame.set(merged.subarray(offset, offset + MOSS_AUDIO_FRAME_BYTES), 1);
      frames.push(frame);
      offset += MOSS_AUDIO_FRAME_BYTES;
    }
    this.pendingPcm16 = merged.slice(offset);
    return frames.length > 0 ? frames : null;
  }

  /**
   * 上行二进制（tagged-v1）：视频帧 0x01（camera）/0x02（screen）+ JPEG。
   * 音频已由 encodeAudioChunk 实时直发，这里不再抓事件里的 f32 音频，避免重复上 wire。
   */
  encodeBinary(event: O5ClientEvent): Uint8Array[] | null {
    if (event.type !== 'input.append') return null;
    const frames: Uint8Array[] = [];
    const source = this.options.videoSource === 'screen' ? 'screen' : 'camera';
    for (const jpeg of event.input.video_frames ?? []) {
      const frame = mossJpegFrame(jpeg, source);
      if (frame !== null) frames.push(frame);
    }
    return frames.length > 0 ? frames : null;
  }

  // ── 下行 JSON ────────────────────────────────────────────────

  decode(raw: unknown): WireDecodeResult {
    const frame = raw as { action?: unknown; data?: unknown; [key: string]: unknown };
    if (frame === null || typeof frame !== 'object') return { events: [] };
    const action = asString(frame.action);
    const data = asRecord(frame.data);
    switch (action) {
      case 'session_attached': {
        if (this.attached) return { events: [] };
        this.attached = true;
        this.attachedSessionId = asString(data.session_id);
        // 先记录 session_id 并发 session.update；created 要等 session.updated 成功
        this.ensureSessionUpdate();
        return { events: [] };
      }
      case 'session.updated': {
        if (this.handshakeFailed) return { events: [] };
        const error = asString(data.error);
        if (error !== '') {
          this.handshakeFailed = true;
          return {
            events: [],
            lifecycle: {
              type: 'session.closed',
              reason: 'session_update_failed',
              message: error,
              raw: frame as Record<string, unknown>,
            },
          };
        }
        // 官方顺序是 session_attached 之后才发 session.update。api.mosi.cn 实测会跳过
        // session_attached，直接回 session.updated(error='')。这时补发配置；配置已发出则视为确认。
        if (!this.sessionUpdateSent) {
          this.attached = true;
          this.ensureSessionUpdate();
          return { events: [] };
        }
        this.enableMedia();
        return { events: [] };
      }
      case 'media.configured': {
        if (this.handshakeFailed || this.sessionReady || !this.mediaEnabled) return { events: [] };
        const error = asString(data.error);
        if (error !== '') {
          this.handshakeFailed = true;
          return {
            events: [],
            lifecycle: {
              type: 'session.closed',
              reason: 'media_configure_failed',
              message: error,
              raw: frame as Record<string, unknown>,
            },
          };
        }
        // media.configured 成功 = 媒体链路就绪：此时才开视频/麦克风并发 session.created（created 门控放行音频）
        this.finishMedia();
        this.sessionReady = true;
        return {
          events: [],
          lifecycle: {
            type: 'session.created',
            sessionId: this.attachedSessionId,
            raw: frame as Record<string, unknown>,
          },
        };
      }
      case 'input.transcript.updated':
      case 'input.transcript.done':
        // 内部事件模型没有用户侧转写事件（用户文本由 interaction-bridge 的 ASR 通道提供）
        return { events: [] };
      case 'output.transcript.updated':
      case 'output.transcript.done': {
        const text = asString(data.text);
        return { events: this.transcriptEvents(text, asString(data.run_id), asString(data.turn_id)) };
      }
      case 'response.audio.context': {
        const runId = asString(data.run_id);
        const turnId = asString(data.turn_id);
        const chunkId = asString(data.chunk_id);
        if (this.isEndedRun(runId) || chunkId === '') {
          return { events: [] };
        }
        const { turn, events } = this.takeTurn(runId, turnId);
        // 手动打断后的残留音频不配对（decodeBinary 收不到归属，直接丢弃）
        if (turn.suppressed) {
          this.pendingAudio = null;
          return { events };
        }
        this.pendingAudio = { chunkId, runId, turnId };
        return { events };
      }
      case 'response.function_call_arguments.done': {
        const event = this.toolCallEvent(frame, data);
        return event === null ? { events: [] } : { events: [event] };
      }
      case 'response.done': {
        // 不是回合结束：响应里带着函数调用，结果回传后同一 run 继续说话（与 function_call_arguments.done 去重）。
        const response = asRecord(data.response ?? frame.response);
        const output = Array.isArray(response.output) ? response.output : [];
        const events: O5ServerEvent[] = [];
        for (const item of output) {
          const record = asRecord(item);
          const event = this.toolCallEvent(record, record);
          if (event !== null) events.push(event);
        }
        return { events };
      }
      case 'response.audio.done': {
        const turn = this.matchTurn(asString(data.run_id));
        if (turn !== null) turn.audioDone = true;
        this.pendingAudio = null;
        return { events: [] };
      }
      case 'response.interrupted': {
        const turn = this.matchTurn(asString(data.run_id));
        this.pendingAudio = null;
        if (turn === null) return { events: [] };
        return { events: this.closeTurn(turn, 'listen') };
      }
      case 'response.audio.stop': {
        const runId = asString(data.run_id);
        const turnId = asString(data.turn_id);
        const turn = this.matchTurn(runId);
        let playedAudioMs = 0;
        const events: O5ServerEvent[] = [];
        if (turn !== null) {
          // 已下发 chunk 的累计时长，clamp 到本回合已收到的音频总长；上报后清零（再次 stop 只报新量）
          playedAudioMs = Math.round(Math.min(turn.playedMs, turn.totalMs));
          turn.playedMs = 0;
          events.push(...this.closeTurn(turn, 'listen'));
        }
        this.pendingAudio = null;
        // 协议要求收到 response.audio.stop 后必须回 playback.stopped（即使无本地回合也回 0）
        this.queueReply({
          action: 'playback.stopped',
          run_id: turn?.runId !== undefined && turn.runId !== '' ? turn.runId : runId,
          turn_id: turn?.turnId !== undefined && turn.turnId !== '' ? turn.turnId : turnId,
          played_audio_ms: playedAudioMs,
        });
        return { events };
      }
      case 'response.ended': {
        const status = asString(data.status);
        const turn = this.matchTurn(asString(data.run_id));
        if (turn === null) return { events: [] };
        const wasEnded = turn.ended;
        const completed = status === 'completed' && !turn.suppressed;
        const events = this.closeTurn(turn, completed ? 'turn_eos' : 'listen');
        // 只有「本次 ended 真正收口」且 completed、未被本地打断才代表本轮说完并播完；
        // aborted/failed/打断/重复 ended 都不确认播放完成。
        if (!wasEnded && completed && !turn.interrupted && (turn.audioDone || turn.audioChunks > 0)) {
          this.queueReply({
            action: 'playback.completed',
            run_id: turn.runId !== '' ? turn.runId : asString(data.run_id),
            turn_id: turn.turnId !== '' ? turn.turnId : asString(data.turn_id),
          });
        }
        return { events };
      }
      case 'session.closing': {
        const reason = asString(data.reason) || asString(frame.reason) || 'session_closing';
        const message = asString(data.message) || asString(frame.message);
        return {
          events: [],
          lifecycle: {
            type: 'session.closed',
            reason,
            ...(message !== '' ? { message } : {}),
            raw: frame as Record<string, unknown>,
          },
        };
      }
      case 'error': {
        this.handshakeFailed = true;
        const rawError = data.error !== undefined ? data.error : frame.error;
        const error = asRecord(rawError);
        const code = asString(error.code);
        const message = asString(error.message);
        const detail =
          typeof rawError === 'string'
            ? rawError
            : code !== '' && message !== ''
              ? `${code}: ${message}`
              : message !== ''
                ? message
                : code;
        return {
          events: [],
          lifecycle: {
            type: 'session.closed',
            reason: 'backend_error',
            message: detail !== '' ? detail : JSON.stringify(frame),
            raw: frame as Record<string, unknown>,
          },
        };
      }
      default:
        // 未知帧不进内部语义事件（与 realtime-plain 同纪律：不污染上层）
        return { events: [] };
    }
  }

  // ── 下行二进制（audio.context 配对的 48kHz PCM） ──────────────

  decodeBinary(data: Uint8Array): WireDecodeResult {
    if (data.byteLength === 0) return { events: [] };
    const context = this.pendingAudio;
    if (context === null) {
      // 无 context 无法判断归属：丢弃（绝不臆测 run_id）
      return { events: [] };
    }
    // 同一 context 后可以连续多帧；下一个 JSON（新 context / done / stop）再清。
    if (this.isEndedRun(context.runId)) return { events: [] };
    const pcm16 = data;
    const taken = this.takeTurn(context.runId, context.turnId);
    const turn = taken.turn;
    // 本地手动打断后的残留音频：只计数丢弃，不交上层、不回 chunk 回执
    if (turn.suppressed) return { events: taken.events };
    const durationMs = (pcm16.byteLength / PCM16_BYTES_PER_SAMPLE / MOSS_DOWNSTREAM_SAMPLE_RATE) * 1000;
    turn.audioChunks += 1;
    turn.totalMs += durationMs;
    turn.playedMs += durationMs;
    // 近似：chunk 交给上层播放器即回执（adapter 内没有真实播放完成回调；见文件头注释）
    this.queueReply({
      action: 'playback.chunk.completed',
      chunk_id: context.chunkId,
      run_id: context.runId,
      turn_id: context.turnId,
    });
    const audio = mossAudioToHarnessBase64(pcm16);
    const events = taken.events;
    if (audio !== '') events.push({ type: 'response.spoken.delta', text: '', audio });
    return { events };
  }

  // ── 内部状态机 ───────────────────────────────────────────────

  /** attach 后把缓存的 session.init 译成 session.update（只发一次）。 */
  private ensureSessionUpdate(): void {
    if (!this.attached || this.sessionUpdateSent || this.handshakeFailed || this.pendingInit === null) return;
    this.sessionUpdateSent = true;
    this.queueReply(this.buildSessionUpdate(this.pendingInit));
  }

  /** 内部 init → MOSS session.update：persona.prompt 取文本段拼接，name/instructions 取配置。 */
  private buildSessionUpdate(init: SessionInitEvent): Record<string, unknown> {
    const prompt = init.system.segments
      .filter((segment): segment is Extract<typeof segment, { kind: 'text' }> => segment.kind === 'text')
      .map((segment) => segment.text)
      .join('')
      .trim();
    const persona: Record<string, unknown> = {};
    const name = this.options.personaName?.trim() ?? '';
    if (name !== '') persona.name = name;
    if (prompt !== '') persona.prompt = prompt;
    const session: Record<string, unknown> = {};
    if (Object.keys(persona).length > 0) session.persona = persona;
    const instructions = this.options.instructions?.trim() ?? '';
    if (instructions !== '') session.instructions = instructions;
    const plan = mossToolPlan(init.system.tools);
    this.toolAliases = plan.aliases;
    // 没有工具时不发空列表（服务端对空 tools 的处理没实测过，缺键与「没有工具」同义）
    if (plan.tools.length > 0) session.tools = plan.tools;
    return { action: 'session.update', session };
  }

  /**
   * 结果回填的第一帧：conversation.item.create（function_call_output）。第二帧 response.create 进回帧队列，
   * 由 ws-client 在同一拍紧跟发出（两条都不能带 event_id，call_ids 必须在 response 里）。
   */
  private toolResultFrame(callId: string, output: string): unknown | null {
    if (callId === '') return null;
    this.queueReply({ action: 'response.create', response: { call_ids: [callId] } });
    return {
      action: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: callId, output },
    };
  }

  /**
   * 下行一次函数调用 → 内部 response.tool_call.done（call_id / 参数串原样保留，参数不是合法 JSON 时
   * 带 metrics.parse_error 标记，工具层照旧按原文处理）。同一个 call_id 只译一次——response.done 会重报。
   */
  private toolCallEvent(top: Record<string, unknown>, nested: Record<string, unknown>): O5ServerEvent | null {
    const callId = asString(top.call_id) || asString(nested.call_id);
    if (callId === '' || this.completedCalls.has(callId)) return null;
    this.completedCalls.add(callId);
    const wireName = asString(top.name) || asString(nested.name);
    const args = top.arguments !== undefined ? top.arguments : nested.arguments;
    const argsRaw = typeof args === 'string' ? args : JSON.stringify(args ?? {});
    const parseError = argsRaw.trim() !== '' && !isJsonText(argsRaw);
    return {
      type: 'response.tool_call.done',
      tool_call_id: callId,
      name: this.toolAliases.get(wireName) ?? wireName,
      args_raw: argsRaw,
      ...(parseError ? { metrics: { parse_error: true } } : {}),
    };
  }

  /** session.updated(error='') → 启用 tagged-v1 并配置媒体（playback:'server'）；等 media.configured 再开麦。 */
  private enableMedia(): void {
    if (this.mediaEnabled || this.handshakeFailed) return;
    this.mediaEnabled = true;
    this.queueReply({ action: 'media.mode', binary_protocol: 'tagged-v1' });
    this.queueReply({ action: 'media.configure', playback: 'server' });
  }

  /** media.configured(error='') → 视频（video 模式）与麦克风启用一次。 */
  private finishMedia(): void {
    if (this.mediaConfigured || this.handshakeFailed) return;
    this.mediaConfigured = true;
    if (this.options.mediaMode === 'video') {
      this.queueReply({
        action: 'video.state',
        source: this.options.videoSource === 'screen' ? 'screen' : 'camera',
        enabled: true,
      });
    }
    this.queueReply({ action: 'mic_state', enabled: true });
  }

  /** 全文 → 新增后缀；逐 run 追踪已发前缀（done 与 updated 走同一逻辑，保证只补发一次）。 */
  private transcriptEvents(full: string, runId: string, turnId: string): O5ServerEvent[] {
    if (full === '' || this.isEndedRun(runId)) return [];
    const { turn, events } = this.takeTurn(runId, turnId);
    if (turn.suppressed) {
      // 本地打断后不再向浏览器追加字幕；更新基线，回合收尾时会照常发 spoken.end
      turn.emittedText = full;
      return events;
    }
    if (full.startsWith(turn.emittedText)) {
      const delta = full.slice(turn.emittedText.length);
      turn.emittedText = full;
      if (delta !== '') events.push({ type: 'response.spoken.delta', text: delta });
      return events;
    }
    // 服务端改写/回退全文（非前缀）：不重复展示已发文本，只把基线更新为最新全文
    turn.emittedText = full;
    return events;
  }

  /** 取当前回合；run 不相同且旧回合未收尾时先收口（避免上层 speaking 状态卡死）。 */
  private takeTurn(runId: string, turnId: string): { turn: MossTurnState; events: O5ServerEvent[] } {
    const events: O5ServerEvent[] = [];
    const current = this.turn;
    const sameRun =
      current !== null && (current.runId === runId || runId === '' || current.runId === '');
    if (current !== null && !current.ended && !sameRun) {
      events.push(...this.closeTurn(current, current.suppressed ? 'listen' : 'turn_eos'));
    }
    if (current !== null && !current.ended && sameRun) {
      if (current.runId === '' && runId !== '') current.runId = runId;
      if (current.turnId === '' && turnId !== '') current.turnId = turnId;
      return { turn: current, events };
    }
    const turn: MossTurnState = {
      runId,
      turnId,
      emittedText: '',
      audioChunks: 0,
      audioDone: false,
      playedMs: 0,
      totalMs: 0,
      ended: false,
      interrupted: false,
      suppressed: false,
    };
    this.turn = turn;
    return { turn, events };
  }

  /** 按 run_id 匹配当前回合（run_id 缺失/为空时认当前回合）。 */
  private matchTurn(runId: string): MossTurnState | null {
    const turn = this.turn;
    if (turn === null) return null;
    if (runId === '' || turn.runId === runId) return turn;
    return null;
  }

  /** 收口回合：发一条 spoken.end（reason=turn_eos 结束回合 / listen 让位打断），幂等。 */
  private closeTurn(turn: MossTurnState, reason: 'turn_eos' | 'listen'): O5ServerEvent[] {
    if (turn.ended) return [];
    turn.ended = true;
    if (reason === 'listen') turn.interrupted = true;
    this.noteEndedRun(turn.runId);
    if (turn.emittedText === '' && turn.audioChunks === 0 && !turn.suppressed) return [];
    return [{ type: 'response.spoken.end', reason }];
  }

  private isEndedRun(runId: string): boolean {
    return runId !== '' && this.endedRuns.has(runId);
  }

  private noteEndedRun(runId: string): void {
    if (runId === '') return;
    this.endedRuns.add(runId);
    while (this.endedRuns.size > MAX_TRACKED_RUNS) {
      const oldest = this.endedRuns.values().next().value as string;
      this.endedRuns.delete(oldest);
    }
  }

  private queueReply(frame: unknown): void {
    this.replies.push(frame);
  }
}
