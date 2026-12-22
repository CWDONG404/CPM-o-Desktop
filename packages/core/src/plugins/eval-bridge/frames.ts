/**
 * eval_bridge_v1 帧形状（权威定义在评测平台侧的桥协议规范；平台侧由其 Go 实现的
 * helloFrame / inFrame 解析——本文件是对接它的 TS 侧，字段名逐一对齐）。
 *
 * 方向约定：In* = 平台 → harness；Out* = harness → 平台。一帧一条 JSON 文本消息。
 * 本文件（及 faces/）里的 `harness` 是**线上字段名与协议角色**（hello.harness、harness_t_ms、
 * 平台侧的 harness_overhead_ms），不是产品代称：产品更名为 CPM-o Desktop 后，这些字词一律保持原样。
 * 音频：平台下发 audio.frame.pcm 为 base64 s16le、in_rate（16 kHz）；harness 上报 audio.out.pcm 为 base64 s16le、out_rate（24 kHz）。
 */

export const EVAL_BRIDGE_PROTOCOL = 'eval_bridge_v1';

// ─── 平台 → harness ───────────────────────────────────────────

export interface ReadyFrame {
  type: 'ready';
  session_id?: string;
  /** 平台音频帧长（ms）；缺省按配置 frameMs。 */
  frame_ms?: number;
  tool_gateway?: { url?: string };
  context?: {
    system_prompt?: string;
    tools?: unknown[];
    locale?: string;
  };
}

export interface AudioFrameIn {
  type: 'audio.frame';
  seq?: number;
  t_ms?: number;
  /** base64 s16le，in_rate；恒速（含静音）。 */
  pcm: string;
}

export interface TextIn {
  type: 'text';
  text: string;
}

export interface ToolResultIn {
  type: 'tool.result';
  call_id: string;
  result?: unknown;
}

export interface ControlIn {
  type: 'control';
  action: string;
}

/** 未知帧型照单收下（只记日志）。 */
export interface UnknownIn {
  type: string;
  [key: string]: unknown;
}

export type InboundFrame = ReadyFrame | AudioFrameIn | TextIn | ToolResultIn | ControlIn | UnknownIn;

/** 一条 WS 文本消息 → 帧；不是 JSON 对象 / 没有字符串 type 的返回 undefined。 */
export function parseInboundFrame(raw: unknown): InboundFrame | undefined {
  let text: string;
  if (typeof raw === 'string') text = raw;
  else if (Buffer.isBuffer(raw)) text = raw.toString('utf8');
  else if (Array.isArray(raw)) text = Buffer.concat(raw as Buffer[]).toString('utf8');
  else if (raw instanceof ArrayBuffer) text = Buffer.from(raw).toString('utf8');
  else return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const frame = parsed as Record<string, unknown>;
    return typeof frame.type === 'string' && frame.type !== '' ? (frame as InboundFrame) : undefined;
  } catch {
    return undefined;
  }
}

// ─── harness → 平台 ───────────────────────────────────────────

export type ToolsCapability = 'self' | 'gateway';

export interface HelloFrame {
  type: 'hello';
  /**
   * v1.1 协商：缺省 eval_bridge_v1（向后兼容）；o5_semantic_v3 / gpt_live = 平台回 ready 之后这条 WS 切换为所协商的协议，
   * harness 当服务端、平台当客户端（faces/）。
   */
  protocol?: string;
  /** mode / profile：本次评测的运行档位留痕（faces/types.ts FaceHarnessInfo）。 */
  harness: { name: string; version: string; mode?: string; profile?: string };
  capabilities: {
    tools: ToolsCapability;
    transcript: boolean;
    spans: boolean;
    /** 我们会发 speech.start / speech.end（平台据此不再用 VAD 判回合边界）。 */
    speech_boundary: boolean;
  };
  audio: { in_rate: number; out_rate: number; format: 'pcm_s16le' };
}

export interface AudioOutFrame {
  type: 'audio.out';
  /** harness 认为的播放起点（桥时钟 ms；平台只作对账，按收到时刻重打）。 */
  t_ms?: number;
  /** base64 s16le，out_rate。 */
  pcm: string;
}

export interface SpeechBoundaryFrame {
  type: 'speech.start' | 'speech.end';
  segment_id: string;
  t_ms?: number;
}

export interface TranscriptFrame {
  type: 'transcript';
  role: 'user' | 'assistant';
  text: string;
  final: boolean;
  segment_id?: string;
}

export interface ToolCallFrame {
  type: 'tool.call';
  call_id: string;
  name: string;
  arguments: unknown;
  mode: ToolsCapability;
  t_ms?: number;
}

/** rejected = 前台想委派 / 调用后台工具但该档位没有后台（frontend-only 的 foreground_tool_rejected 指标）。 */
export type ToolDoneStatus = 'ok' | 'error' | 'cancelled' | 'aborted' | 'rejected';

export interface ToolDoneFrame {
  type: 'tool.done';
  call_id: string;
  status: ToolDoneStatus;
  latency_ms: number;
  t_ms?: number;
}

export const SPAN_NAMES = ['model_call', 'tool_exec', 'planning', 'tts'] as const;
export type SpanName = (typeof SPAN_NAMES)[number];

export interface SpanFrame {
  type: 'span';
  name: SpanName;
  start_ms: number;
  end_ms: number;
  attrs?: Record<string, unknown>;
}

export const BRIDGE_STATES = ['listen', 'speak', 'thinking'] as const;
export type BridgeState = (typeof BRIDGE_STATES)[number];

export interface StateFrame {
  type: 'state';
  state: BridgeState;
  t_ms?: number;
}

export interface ErrorFrame {
  type: 'error';
  code: string;
  message: string;
}

export interface ByeFrame {
  type: 'bye';
  usage: Record<string, unknown>;
}

export type OutboundFrame =
  | HelloFrame
  | AudioOutFrame
  | SpeechBoundaryFrame
  | TranscriptFrame
  | ToolCallFrame
  | ToolDoneFrame
  | SpanFrame
  | StateFrame
  | ErrorFrame
  | ByeFrame;

/** 帧 → 一条 WS 文本消息。 */
export function encodeFrame(frame: OutboundFrame): string {
  return JSON.stringify(frame);
}
