/**
 * 会话切换与记忆压缩（session-rotation）共享类型。
 *
 * 背景：O5 的 KV 上限（线上 32768 token）写满后不报错而是整段清空（含 system 与工具定义）= 静默失忆；
 * 运行时也不回报用量。CPM-o Desktop 侧只能自己估算占用率，在阈值处把「上一代」连接 A 的对话压缩成文本记忆，
 * 在自然停顿处串行切到「下一代」连接 B（关 A → 开 B，B 的 init 任务段带记忆 + 最近原文 + 后台任务）。
 * core 会话 sessionId 全程不变，用户视角始终是同一个会话；一代 = 一条 O5 连接。
 *
 * 本文件是三方（core 的 session-rotation 插件 / interaction-bridge / admin-web + admin-server）的契约：
 * - `session.rotation` 下行帧（独立帧，不塞 session.state——那条帧的 backendPhase / error 语义已被占用）；
 * - 切换记录 / 状态视图 / 手动触发结果（REST 与会话详情用）；
 * - RotationHost：bridge 为每个会话实现、插件编排时调用的最小接口。
 */
import { z } from 'zod';

/** 下行帧类型名。 */
export const SESSION_ROTATION_MESSAGE_TYPE = 'session.rotation' as const;

/**
 * 编排状态机（设计文档在内部研究记录里）：
 * idle 计量 → armed（占用率 ≥ 触发阈值，记切点）→ compressing（后台压缩，A 照常对话）→
 * ready（记忆就绪，等稳定边界）→ cutting（关 A、开 B、补推缓冲）→ switched（代次 +1，回 idle）；
 * failed = B 连不上等失败，如实报错、保留记忆待下次重连使用。
 */
export const ROTATION_PHASES = ['idle', 'armed', 'compressing', 'ready', 'cutting', 'switched', 'failed'] as const;
export type RotationPhase = (typeof ROTATION_PHASES)[number];

/**
 * 触发来源：ratio=到达触发阈值的常规切换；force=到达强制阈值（阻塞式）；manual=诊断页手动触发；
 * media=用户在纯音频会话里中途启用视频（control media.video.on）——换一代 mode=video 的连接，不等后台任务。
 */
export const ROTATION_TRIGGERS = ['ratio', 'force', 'manual', 'media'] as const;
export type RotationTrigger = (typeof ROTATION_TRIGGERS)[number];

/** 记忆方案：text=调后台模型压缩成结构化文本（默认）；recent=不调模型，只带最近原文（兜底 / 强制切换）。 */
export const ROTATION_STRATEGIES = ['text', 'recent'] as const;
export type RotationStrategy = (typeof ROTATION_STRATEGIES)[number];

/**
 * 切换状态下行帧（bridge → 浏览器）。阶段变化必发；idle 期间 ratio 变化 ≥ 0.01 且距上次 ≥ 5s 也发一条（供用量环）。
 * 前端按 phase 出文案（六语 i18n），不要直接显示 message；error 是后端如实透出的失败原因。
 */
export const sessionRotationMessageSchema = z.object({
  type: z.literal(SESSION_ROTATION_MESSAGE_TYPE),
  phase: z.enum(ROTATION_PHASES),
  /** 当前代次（从 1 起；switched 帧里是切换后的新代次）。 */
  generation: z.number().int().positive(),
  /** 占用率估算 = max(token 估算 / 上限, 本代时长 / 看门狗)。 */
  ratio: z.number().min(0),
  /** true = 需要阻塞遮罩（强制切换的压缩等待、cutting 期间）；false = 轻提示即可。 */
  blocking: z.boolean(),
  trigger: z.enum(ROTATION_TRIGGERS).optional(),
  strategy: z.enum(ROTATION_STRATEGIES).optional(),
  /** 失败原因（phase=failed 时携带，原样透出）。 */
  error: z.string().optional(),
  /** 本次带入新一代的记忆块 / 最近原文字数（switched 帧携带）。 */
  memoryChars: z.number().int().nonnegative().optional(),
  deltaChars: z.number().int().nonnegative().optional(),
  /** 切换耗时（关 A 到 B 就绪，ms；switched / failed 帧携带）。 */
  latencyMs: z.number().int().nonnegative().optional(),
  /**
   * 本次切换后新一代连接的媒体模式（trigger=media 的全部帧携带：前端据此说「切换到视频会话」而不是「延续记忆」；
   * 其余触发不带 = 沿用本会话的）。
   */
  mediaMode: z.enum(['audio', 'video']).optional(),
  ts: z.number(),
});
export type SessionRotationMessage = z.infer<typeof sessionRotationMessageSchema>;

/** 一次切换的完整记录（sqlite 表 session_rotations 一行；REST GET /sessions/:id/rotations 与回放页「切换记录」）。 */
export interface SessionRotationRecord {
  id: string;
  sessionId: string;
  fromGeneration: number;
  toGeneration: number;
  trigger: RotationTrigger;
  strategy: RotationStrategy;
  outcome: 'switched' | 'failed';
  /** 触发那一刻的占用率 / token 估算 / 上限。 */
  ratioAtTrigger: number;
  tokensEstAtTrigger: number;
  contextTokens: number;
  /** 切点（压缩输入的截止）：服务端时间戳与全局 unit 号。 */
  cutTs: number;
  cutUnitIndex: number;
  /** 记忆块 / 最近原文 / 后台任务段 / 最终写进 init 的整段文本。 */
  memoryText: string;
  deltaText: string;
  tasksText: string;
  carryoverText: string;
  memoryChars: number;
  deltaChars: number;
  /** 压缩耗时与切换耗时（ms）。 */
  compressMs: number;
  cutoverMs: number;
  /** 压缩用的模型名（recent 方案为空串）。 */
  model: string;
  /** 压缩输入里没有任何用户原话（ASR 未开或未产出）——记忆只靠 AI 口播 / 工具 / 委派文本。 */
  transcriptMissing: boolean;
  error?: string;
  /** 事件选择 trace（JSON 字符串；真机 A/B 复盘用）。 */
  trace?: string;
  createdAt: number;
}

/** 当前会话的切换状态快照（诊断页 / GET /sessions/:id/rotation）。 */
export interface RotationStatusView {
  enabled: boolean;
  sessionId?: string;
  generation: number;
  phase: RotationPhase;
  ratio: number;
  tokensEst: number;
  contextTokens: number;
  /** 本代已持续秒数。 */
  elapsedSec: number;
  strategy: RotationStrategy;
  lastSwitchAt?: number;
  usageSource?: 'server' | 'local-estimate' | 'legacy-estimate';
  reportedTokens?: number;
  adaptive?: {
    triggerTokens: number;
    forceTokens: number;
    reservedTokens: number;
    tokensPerSecond: number;
    compressionLeadSec: number;
    forceWaitSec: number;
  };
}

/** 手动触发结果。 */
export interface RotationTriggerResult {
  accepted: boolean;
  phase: RotationPhase;
  /** 未接受的原因（插件停用 / 无活跃会话 / 已在切换中 …）。 */
  reason?: string;
}

/**
 * admin-server 的只读 + 触发网关（由 @cpmo/core 的 session-rotation 插件实现并注入，与其它 XxxGateway 同模式）。
 * sessionId 缺省 = 当前活跃会话。
 */
export interface SessionRotationGateway {
  status(sessionId?: string): Promise<RotationStatusView | undefined>;
  list(sessionId: string): Promise<SessionRotationRecord[]>;
  trigger(sessionId?: string): Promise<RotationTriggerResult>;
}

// ─────────────────────────────────────────────────────────────
// RotationHost：bridge 为每个会话实现、session-rotation 插件编排时调用
// ─────────────────────────────────────────────────────────────

/** 稳定边界判定所需的瞬时状态（插件每次轮询 / 每 unit 读取）。 */
export interface RotationBoundarySnapshot {
  /** 助手正在口播。 */
  aiSpeaking: boolean;
  /** 有 tool_call 已检出但尚未闭合（含等待回填的委派管道）。 */
  pendingToolCall: boolean;
  openToolCalls: number;
  /**
   * 有不属于后台任务的前台调用在途（tool_call 正在检出 / 搜索・计算等直调工具还没回填）。
   * 与 pendingToolCall 的差别：不含等待回填的委派管道——不等后台任务时（waitDelegations=false、等待超时放宽、
   * 用户中途启用视频）稳定边界只看它；委派调用在切换时进 keptToolCalls，任务照跑。
   */
  pendingForegroundToolCall: boolean;
  /** 本会话仍在运行的后台任务（切换时写进新一代 init 的「后台任务」段）。 */
  runningDelegations: Array<{ taskId: string; toolCallId: string; summary: string; startedAt: number }>;
  /** 最近一次检测到用户说话（VAD 有声 / ASR 临时字）的时刻；null = 本代尚无。 */
  lastUserSpeechAt: number | null;
  /** 最近一次用户文字输入或 ASR 定稿的时刻。 */
  lastUserInputAt: number | null;
  /** 语音模型侧已就绪，且 FC 输入队列没有未提交的拍。 */
  backendReady: boolean;
  /** 最近一拍的全局 unit 号。 */
  lastUnitIndex: number;
}

export interface CutoverResult {
  /** 切换后的代次。 */
  generation: number;
  /** 新一代 init 任务段字数（计量用）。 */
  initChars: number;
  latencyMs: number;
  /** 服务端返回的 O5 会话号（排障用）。 */
  serverSessionId?: string;
}

export interface RotationHost {
  readonly sessionId: string;
  /** 当前这代连接的媒体模式（中途启用视频后随切换变为 video；计量的视频系数 / 看门狗跟着换）。 */
  readonly mediaMode: 'audio' | 'video';
  /** core 会话开始时刻（跨代不变）。 */
  readonly startedAt: number;
  generation(): number;
  snapshot(): RotationBoundarySnapshot;
  /**
   * 串行硬切：带 rotating 标记关 A（不取消后台任务、不报错、不发 active:false）→ 组 B 的 init
   * （任务段附 carryover，单列子预算）→ 连 B → 收到就绪后补推缓冲的麦克风帧。失败抛错（调用方如实上报）。
   * options.mediaMode：新一代连接的媒体模式（缺省沿用本会话当前的）。audio → video 时新连接 URL 带 ?mode=video、
   * 每 unit 附最近一帧（首帧未到用黑帧占位），完成后的 session.state.mediaMode 变为新值。
   */
  cutover(carryover: string, options: { trigger: RotationTrigger; signal?: AbortSignal; mediaMode?: 'audio' | 'video' }): Promise<CutoverResult>;
  /** 向浏览器发 session.rotation 帧（走 bridge 的 emit，admin-server 原样转发）。 */
  emit(frame: SessionRotationMessage): void;
}

export type RotationHostEvent = { type: 'attach'; host: RotationHost } | { type: 'detach'; sessionId: string };
export type RotationHostListener = (event: RotationHostEvent) => void;
