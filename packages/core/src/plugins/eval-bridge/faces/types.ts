/**
 * 评测面（face）契约：一条「评测传输」上讲哪种协议，由 face 决定——face 是「入站帧 → 中继动作」「中继事件 → 出站帧」的 codec。
 *
 * - bridge-v1（faces/bridge-v1.ts）：eval_bridge_v1 原有行为（hello/ready 之后的 audio.frame / text / control ⇄ audio.out / speech / transcript / tool / span / bye）；
 * - o5-v3-server（faces/o5-v3-server.ts）：harness 当 O5 Semantic Realtime API v3 的**服务端**，平台当客户端（帧形状与真实 O5 网关一样）；
 * - gpt-live-server（faces/gpt-live-server.ts）：harness 当 GPT-Live `/v1/live/sessions` 的**服务端**。
 * 三个 face 共用同一个中继核心（../relay-core.ts：一条 core 交互回路 + 音频进出 + 回合 / 工具 / 指标事件），
 * 传输（反连隧道 BridgeConnection / 本机监听 ws）只负责收发字节，不懂协议语义。
 */
import type { InteractionLane, MetricEvent, O5ServerEvent } from '@cpmo/protocol';
import type { AgentMode } from '../../interaction-bridge/eval-profiles';
import type { BridgeClock } from '../clock';
import type { ToolDoneStatus } from '../frames';
import type { RelayCore, RelayCoreStartOptions } from '../relay-core';

/** 评测传输上可协商的协议（hello.protocol / CLI --protocol / 本机监听路径）。 */
export const EVAL_PROTOCOLS = ['eval_bridge_v1', 'o5_semantic_v3', 'gpt_live'] as const;
export type EvalProtocol = (typeof EVAL_PROTOCOLS)[number];
export const DEFAULT_EVAL_PROTOCOL: EvalProtocol = 'eval_bridge_v1';

export function isEvalProtocol(value: unknown): value is EvalProtocol {
  return typeof value === 'string' && (EVAL_PROTOCOLS as readonly string[]).includes(value);
}

/** 服务端形态的 face（harness 当服务端）：隧道协商到这两种之一时，ready 之后这条 WS 切换为所协商的协议。 */
export const SERVER_FACE_PROTOCOLS: readonly EvalProtocol[] = ['o5_semantic_v3', 'gpt_live'];

/** 等「内部语音模型就绪」（session.created / session.started 之前必须等到）的上限。 */
export const FACE_READY_TIMEOUT_MS = 60_000;
/** 服务端 face 发出 session.closed 之后等对端关 socket 的上限，到点自己关。 */
export const FACE_PEER_CLOSE_WAIT_MS = 2_000;

/** 任意一条出站帧（face 自己保证形状；传输层只 JSON.stringify）。 */
export type WireFrame = Record<string, unknown>;

/**
 * 中继核心 → face 的事件（与浏览器拿到的那些帧同源，没有第二套链路）：
 * - ready：内部语音模型就绪（回路 session.state backendPhase=ready，或首个模型下行事件）；
 * - audio：回路 audio.out（24 k s16le）；assistant_text / user_text：transcript.delta；lane：unit.tick；think：transcript.think；
 * - interrupted：session.state{interrupted}（用户打断 / 模型让位的本地清理点）；
 * - o5：O5 适配器语义事件原样（spoken.end / unit.started / non_spoken.end / think.* …；tool_call.* 已归一到 tool_call / tool_done）；
 * - tool_call：前台工具调用（含 delegate_task，每个 id 一次）；tool_done：其终态（每个 id 恰好一次）；
 * - metric：指标事件（bridge-v1 映射成 span）；fatal：回路致命错误（未配置 / 连不上 / 被关闭 / 通道占用…）。
 */
export type RelayEvent =
  | { kind: 'ready'; sessionId: string | undefined }
  | { kind: 'audio'; pcm16: Uint8Array; turn: number | undefined; durationMs: number }
  | { kind: 'assistant_text'; text: string; turn: number | undefined }
  | { kind: 'user_text'; text: string; source: 'typed' | 'asr' | undefined }
  | { kind: 'lane'; lane: InteractionLane; unitIndex: number }
  | { kind: 'think'; phase: 'begin' | 'delta' | 'end'; text: string }
  | { kind: 'interrupted'; turn: number | undefined }
  | { kind: 'o5'; event: O5ServerEvent }
  | { kind: 'tool_call'; callId: string; name: string; argsRaw: string }
  | { kind: 'tool_done'; callId: string; status: ToolDoneStatus; latencyMs: number }
  | { kind: 'metric'; event: MetricEvent }
  | { kind: 'fatal'; code: string; message: string };

/** face 眼中的传输：发帧（控制帧优先 / 音频有界队列）、关闭、记日志。 */
export interface FaceTransport {
  sendControl(frame: WireFrame): void;
  /** 音频帧经有界队列（积压超限丢最旧）；durationMs 是这一帧的音频时长。 */
  sendAudio(frame: WireFrame, durationMs: number): void;
  /** 关闭传输（隧道：关连接；监听：关 ws）。 */
  close(code: number, reason: string): void;
  log(line: string): void;
}

/** face 宣告会话结束（已发出 bye / session.closed / error）：宿主据此收尾传输。 */
export interface FaceEnd {
  reason: string;
  /** true = 致命错误收尾（隧道退出码 1）。 */
  fatal: boolean;
  /** 等对端先关 socket 的时长（ms）；0 = 立即由我方关闭。 */
  waitPeerCloseMs: number;
}

/** hello / session.created / status 里的 harness 自述。 */
export interface FaceHarnessInfo {
  name: string;
  version: string;
  profile: string;
  mode: AgentMode;
}

export interface FaceDeps {
  transport: FaceTransport;
  clock: BridgeClock;
  harness: FaceHarnessInfo;
  /** 建中继核心（宿主绑定 ctx / 档位 / 采样率；face 决定何时建、任务提示词是什么）。 */
  createCore: (options: RelayCoreStartOptions) => RelayCore;
  /** 内部语音模型方言是否支持文本通道（input.standalone）。 */
  textChannel: boolean;
  /** 宿主侧用量（丢帧 / 重连 / 桥时钟 / 平台会话 id），并进 bye.usage / session.closed.usage。 */
  hostUsage: () => Record<string, unknown>;
  onEnd: (end: FaceEnd) => void;
}

/** 一个 face 实例（一条传输一条）。 */
export interface RelayFace {
  readonly protocol: EvalProtocol;
  /** 已建回路且未收尾（服务端 face：init / session.start 之后）——评测前门据此判「持有」；只握手不开会话的探活连接不占槽位。 */
  readonly holding: boolean;
  /** 传输就绪（隧道：收到 ready；监听：握手完成）。bridge-v1 在这里拿 ready.context。 */
  open(context?: WireFrame): void;
  /** 对端来帧（已解析为带 type 的 JSON 对象）。 */
  onInbound(frame: WireFrame): void;
  /** 宿主要求收尾（平台关闭 / 信号 / 连接断开）：停回路、发告别帧；幂等。 */
  stop(reason: string): void;
  /** 用量（bye.usage / session.closed.usage 的来源）。 */
  usage(): Record<string, unknown>;
}

export type FaceFactory = (deps: FaceDeps) => RelayFace;
