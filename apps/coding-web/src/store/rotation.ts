/**
 * 会话切换与记忆延续（session.rotation 帧）的纯函数层：帧 → 视图状态、回灌重建、提示文案挑选。
 * 无 IO、无 store 依赖；store/interactionSession 负责接帧与落 state，组件只读 RotationView。
 *
 * 语义（协议 @cpmo/protocol rotation.ts）：一代 = 一条语音连接；用户视角始终是同一个会话，generation 从 1 起；
 * phase：idle 计量 → armed（到阈值，记切点）→ compressing（后台整理记忆，对话照常）→ ready（等停顿）→
 * cutting（关旧连接、开新连接）→ switched（代次 +1，回 idle）；failed = 新连接没起来，记忆保留待重连。
 * blocking=true 只在强制切换的压缩等待与 cutting 期间（前端出局部遮罩）；其余阶段轻提示即可。
 */
import type { RotationPhase, RotationStrategy, RotationTrigger, SessionRotationMessage, WireEventRecord } from '@cpmo/protocol';

export interface RotationView {
  phase: RotationPhase;
  generation: number;
  /** 上下文占用率估算 0..1（可能略超 1）。 */
  ratio: number;
  blocking: boolean;
  trigger?: RotationTrigger;
  strategy?: RotationStrategy;
  error?: string;
  memoryChars?: number;
  deltaChars?: number;
  latencyMs?: number;
  /** 本次切换后的媒体模式（中途启用视频 trigger=media 时携带）。 */
  mediaMode?: 'audio' | 'video';
  ts: number;
}

/** 轻提示阶段（会话舱一行次要色文字）。 */
const HINT_PHASES: ReadonlySet<RotationPhase> = new Set<RotationPhase>(['compressing', 'ready']);
/** 「中途启用视频」的切换还在进行中的阶段（按钮置灰、显示「正在切换…」）。 */
const PENDING_PHASES: ReadonlySet<RotationPhase> = new Set<RotationPhase>(['armed', 'compressing', 'ready', 'cutting']);

/** 下行帧 → 视图状态（可选字段只在帧里有时才带上，避免 undefined 键污染快照比较）。 */
export function rotationViewOf(message: SessionRotationMessage): RotationView {
  return {
    phase: message.phase,
    generation: message.generation,
    ratio: message.ratio,
    blocking: message.blocking,
    ts: message.ts,
    ...(message.trigger !== undefined ? { trigger: message.trigger } : {}),
    ...(message.strategy !== undefined ? { strategy: message.strategy } : {}),
    ...(message.error !== undefined ? { error: message.error } : {}),
    ...(message.memoryChars !== undefined ? { memoryChars: message.memoryChars } : {}),
    ...(message.deltaChars !== undefined ? { deltaChars: message.deltaChars } : {}),
    ...(message.latencyMs !== undefined ? { latencyMs: message.latencyMs } : {}),
    ...(message.mediaMode !== undefined ? { mediaMode: message.mediaMode } : {}),
  };
}

/** 会话舱是否该出「正在整理记忆」一类的轻提示。 */
export function rotationShowsHint(view: RotationView | null): boolean {
  return view !== null && HINT_PHASES.has(view.phase);
}

/** 这帧属于用户「中途启用视频」的切换（trigger=media）：文案说「切换到视频会话」而不是「延续记忆」。 */
export function rotationIsMediaSwitch(view: RotationView | null): boolean {
  return view !== null && view.trigger === 'media';
}

/** 「中途启用视频」的切换是否还在进行（整理记忆 / 等停顿 / 正在切）。 */
export function rotationMediaSwitchPending(view: RotationView | null): boolean {
  return view !== null && view.trigger === 'media' && PENDING_PHASES.has(view.phase);
}

/** 这帧要不要弹 toast：switched 成功提示、failed 失败提示；其余阶段不打扰。 */
export function rotationToastKind(view: RotationView): 'switched' | 'failed' | null {
  if (view.phase === 'switched') return 'switched';
  if (view.phase === 'failed') return 'failed';
  return null;
}

/** 占用率 → 整数百分比（显示用；封顶 999 防异常值撑爆布局）。 */
export function rotationPercent(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio < 0) return 0;
  return Math.min(999, Math.round(ratio * 100));
}

/** eventJson 安全解析（脏行返回 undefined）。 */
function parsePayload(record: WireEventRecord): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(record.eventJson) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function isPhase(value: unknown): value is RotationPhase {
  return value === 'idle' || value === 'armed' || value === 'compressing' || value === 'ready' || value === 'cutting' || value === 'switched' || value === 'failed';
}

/**
 * 刷新回灌：台账里最后一条 session.rotation 帧 → 视图状态（会话已结束，不可能还在遮罩：blocking 一律 false）。
 * 没有该帧（旧台账 / 功能未开）→ null。
 */
export function rebuildRotation(events: readonly WireEventRecord[]): RotationView | null {
  let latest: RotationView | null = null;
  for (const record of events) {
    const payload = parsePayload(record);
    if (payload === undefined || payload.type !== 'session.rotation') continue;
    const { phase, generation, ratio, ts } = payload;
    if (!isPhase(phase) || typeof generation !== 'number' || !Number.isFinite(generation)) continue;
    const view: RotationView = {
      phase,
      generation,
      ratio: typeof ratio === 'number' && Number.isFinite(ratio) ? ratio : 0,
      blocking: false,
      ts: typeof ts === 'number' && Number.isFinite(ts) ? ts : record.createdAt,
      ...(typeof payload.strategy === 'string' ? { strategy: payload.strategy as RotationStrategy } : {}),
      ...(typeof payload.trigger === 'string' ? { trigger: payload.trigger as RotationTrigger } : {}),
      ...(typeof payload.error === 'string' ? { error: payload.error } : {}),
      ...(payload.mediaMode === 'audio' || payload.mediaMode === 'video' ? { mediaMode: payload.mediaMode } : {}),
    };
    if (latest === null || view.ts >= latest.ts) latest = view;
  }
  return latest;
}
