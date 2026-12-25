/**
 * 桌宠状态机（契约 docs/desktop-pet.md §7）：纯函数 derivePetStatus——输入是显式结构体（不依赖 store 类型，单测直接喂数据），
 * 输出驱动角色动画（PetStatus）、状态条文案与点按语义（本页是否持有会话 / 主面板是否持有会话）。
 *
 * 映射（自上而下，先命中先得）：
 * - 本页没有会话（store status=idle）：主面板持有会话（§8 interaction.state.active）→ listening +「会话进行中（主面板）」；
 *   连接层报错还留着（麦克风打不开 / 会话接入连不上，下次连接前一直在）→ error；否则 → idle。
 * - store status=connecting，或 session.backendPhase ∈ {queued, preparing} → connecting（排队 / 模型准备中细分文案）；
 * - session.state.error / store.error → error（文案 = 服务端给的真实原因）；
 * - WS 已开但还没收到 active=true 的 session.state（会话还没建起来）→ connecting（与 store/voiceLink 的判定同口径）；
 * - 播放器正在出声（PcmPlayer.isPlaying → store.speaking）→ speaking；
 * - 有进行中委派（queued / running）或最新 unit lane=tool_call → tool；
 * - 最新 lane=think → thinking；
 * - 其余已连接 → listening（静音时文案「已静音」）。
 */
import type { InteractionLane, SessionBackendPhase, SessionErrorKind } from '@cpmo/protocol';
import { pet as zhPet } from '../i18n/messages/zh-CN/pet';

/** 桌宠动画状态（契约 §7）。 */
export type PetStatus = 'idle' | 'connecting' | 'listening' | 'thinking' | 'tool' | 'speaking' | 'error';

/** 状态条文案（messages/<locale>/pet.ts 的 status 子树；纯函数不传 words 时 = zh-CN 基准，行为与中文版一字不差）。 */
export type PetStatusWords = typeof zhPet.status;

/** 桌宠状态名 → 状态条文案（中文基准表；界面语言由调用方传对应语言的 words）。 */
export const PET_STATUS_LABEL: Record<PetStatus, string> = {
  idle: zhPet.status.idle,
  connecting: zhPet.status.connecting,
  listening: zhPet.status.listening,
  thinking: zhPet.status.thinking,
  tool: zhPet.status.tool,
  speaking: zhPet.status.speaking,
  error: zhPet.status.error,
};

/** 主面板持有会话时的状态条文案（契约 §1 / §7；中文基准）。 */
export const HELD_BY_MAIN_LABEL = zhPet.status.heldByMain;

export interface PetStatusInput {
  /** 本页交互会话 store 的连接状态。 */
  connection: 'idle' | 'connecting' | 'connected';
  /** store.error：连接失败 / 麦克风打不开等（会话没建起来时也留着，直到下次连接；用户关掉提示后传 null）。 */
  connectionError: string | null;
  /** 最近一帧 session.state 的子集（还没收到 = null）。 */
  session: {
    active: boolean;
    error?: string;
    errorKind?: SessionErrorKind;
    backendPhase?: SessionBackendPhase;
    switching?: boolean;
    queuePosition?: number;
  } | null;
  /** 播放器正在出声（store.speaking ← PcmPlayer.isPlaying）。 */
  playing: boolean;
  /** 进行中的后台委派数（queued / running，与对话页右栏计数同口径）。 */
  liveDelegations: number;
  /** 最新 unit 的 lane（还没有 unit = undefined）。 */
  lane?: InteractionLane | undefined;
  /** 麦克风静音中。 */
  muted: boolean;
  /** 会话归属（§8）：别处（主面板）持有进行中的语音会话。 */
  liveElsewhere: boolean;
}

export interface PetStatusView {
  status: PetStatus;
  /** 状态条文案。 */
  label: string;
  /** status=error 时的原因原文（notice 显示）。 */
  errorText?: string;
  /** 本页持有会话（connecting / connected）：点按 / 菜单按「会话中」处理。 */
  active: boolean;
  /** 主面板持有会话（本页 idle 且 live.active）：点按 = 显示主面板，不抢着开第二个会话。 */
  heldByMain: boolean;
}

function nonEmpty(text: string | null | undefined): string | undefined {
  return text !== undefined && text !== null && text.trim() !== '' ? text : undefined;
}

/** 连接中的细分文案（网关排队 / 模型准备中）。 */
export function connectingLabel(phase: SessionBackendPhase | undefined, queuePosition?: number, words: PetStatusWords = zhPet.status): string {
  if (phase === 'queued') return queuePosition !== undefined ? words.queuedAt(queuePosition) : words.queued;
  if (phase === 'preparing') return words.preparing;
  return words.connecting;
}

/** 异常的短文案（状态条放得下；完整原因在 notice）。 */
export function errorLabel(kind: SessionErrorKind | undefined, words: PetStatusWords = zhPet.status): string {
  switch (kind) {
    case 'unconfigured':
      return words.errorUnconfigured;
    case 'busy':
      return words.errorBusy;
    case 'closed':
      return words.errorClosed;
    case 'disabled':
      return words.errorDisabled;
    case 'unavailable':
      return words.errorUnavailable;
    case 'unreachable':
      return words.errorUnreachable;
    default:
      return words.error;
  }
}

export function derivePetStatus(input: PetStatusInput, words: PetStatusWords = zhPet.status): PetStatusView {
  const { connection, session } = input;
  if (connection === 'idle') {
    if (input.liveElsewhere) return { status: 'listening', label: words.heldByMain, active: false, heldByMain: true };
    const failure = nonEmpty(input.connectionError);
    if (failure !== undefined) return { status: 'error', label: words.error, errorText: failure, active: false, heldByMain: false };
    return { status: 'idle', label: words.idle, active: false, heldByMain: false };
  }
  const owned = { active: true, heldByMain: false } as const;
  if (session?.switching && !session.error) return { ...owned, status: 'connecting', label: words.switching };
  const phase = session?.backendPhase;
  if (connection === 'connecting' || phase === 'queued' || phase === 'preparing') {
    return { ...owned, status: 'connecting', label: connectingLabel(phase, session?.queuePosition, words) };
  }
  const failure = nonEmpty(session?.error) ?? nonEmpty(input.connectionError);
  if (failure !== undefined) return { ...owned, status: 'error', label: errorLabel(session?.errorKind, words), errorText: failure };
  if (session?.active !== true) return { ...owned, status: 'connecting', label: words.connecting };
  if (input.playing) return { ...owned, status: 'speaking', label: words.speaking };
  if (input.liveDelegations > 0 || input.lane === 'tool_call') return { ...owned, status: 'tool', label: words.tool };
  if (input.lane === 'think') return { ...owned, status: 'thinking', label: words.thinking };
  return { ...owned, status: 'listening', label: input.muted ? words.muted : words.listening };
}
