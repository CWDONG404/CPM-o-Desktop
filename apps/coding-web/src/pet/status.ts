/**
 * 桌宠状态机（契约 docs/desktop-pet.md §7）：纯函数 derivePetStatus——输入是显式结构体（不依赖 store 类型，单测直接喂数据），
 * 输出驱动角色动画（PetStatus）、状态条文案与点按语义（本页是否持有会话 / 主面板是否持有会话）。
 *
 * 映射（自上而下，先命中先得）：
 * - 本页没有会话（store status=idle）：主面板持有会话（§8 interaction.state.active）→ listening +「会话进行中（主面板）」；
 *   连接层报错还留着（麦克风打不开 / 会话接入连不上，下次连接前一直在）→ error；否则 → idle。
 * - store status=connecting，或 session.backendPhase ∈ {queued, preparing} → connecting（排队 / 模型准备中细分文案；
 *   同时以结构化的 connecting（ConnectingDetail）透出排队位置 / 队列长度 / 预计等待，供 coding 前台状态行按词表渲染）；
 * - session.state.error / store.error → error（文案 = 服务端给的真实原因）；
 * - WS 已开但还没收到 active=true 的 session.state（会话还没建起来）→ connecting（与 store/voiceLink 的判定同口径）；
 * - 播放器正在出声（PcmPlayer.isPlaying → store.speaking）→ speaking；
 * - 有进行中委派（queued / running）或最新 unit lane=tool_call → tool；
 * - 最新 lane=think → thinking；
 * - 其余已连接 → listening（静音时文案「已静音」）。
 */
import type { InteractionLane, SessionBackendPhase, SessionErrorKind } from '@cpmo/protocol';

/** 桌宠动画状态（契约 §7）。 */
export type PetStatus = 'idle' | 'connecting' | 'listening' | 'thinking' | 'tool' | 'speaking' | 'error';

/**
 * 连接中的细分（结构化，供调用方按界面语言渲染）：
 * - queued：网关排队中，带上网关给了的排队进度（位置 / 队列长度 / 预计等待秒数；没给的项不出现，不补 0）；
 * - preparing：已分配 worker、等语音模型建好会话（init 处理中）；
 * - switching：上下文长度已满，正在换一代连接（输入暂停）。
 */
export type ConnectingDetail =
  | { phase: 'queued'; queuePosition?: number; queueLength?: number; queueEstimatedWaitSeconds?: number }
  | { phase: 'preparing' }
  | { phase: 'switching' };

export const PET_STATUS_LABEL: Record<PetStatus, string> = {
  idle: '待机',
  connecting: '连接中',
  listening: '聆听中',
  thinking: '思考中',
  tool: '执行工具',
  speaking: '说话中',
  error: '异常',
};

/** 主面板持有会话时的状态条文案（契约 §1 / §7）。 */
export const HELD_BY_MAIN_LABEL = '会话进行中（主面板）';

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
    /** 排队时网关给的队列总长度（含本会话；没给 = 不显示「共 N 人」）。 */
    queueLength?: number;
    /** 排队时网关估的还要等多久（秒；0 = 网关估不出，不显示预计）。 */
    queueEstimatedWaitSeconds?: number;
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
  /**
   * status=connecting 的细分（排队 / 模型准备中 / 上下文处理中）：结构化透出，不只有一句粗粒度文案——
   * 桌宠状态条用 label 的短词，coding 前台状态行等要完整信息的地方按词表自己渲染（shell.voiceLink）。
   * 缺省 = 连接中但没有更细的子段（等 WS、等第一帧 session.state）。
   */
  connecting?: ConnectingDetail;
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
export function connectingLabel(phase: SessionBackendPhase | undefined, queuePosition?: number): string {
  if (phase === 'queued') return queuePosition !== undefined ? `排队中 · 第 ${queuePosition} 位` : '排队中';
  if (phase === 'preparing') return '模型准备中';
  return PET_STATUS_LABEL.connecting;
}

/** 异常的短文案（状态条放得下；完整原因在 notice）。 */
export function errorLabel(kind: SessionErrorKind | undefined): string {
  switch (kind) {
    case 'unconfigured':
      return '语音模型未配置';
    case 'busy':
      return '通道被占用';
    case 'closed':
      return '连接已断开';
    case 'disabled':
      return '会话接入已停用';
    case 'unavailable':
      return '服务未就绪';
    case 'unreachable':
      return '连接失败';
    default:
      return PET_STATUS_LABEL.error;
  }
}

/** 连接中的细分：backendPhase + 网关给了的排队进度（没给的项不出现，不补 0）；没有子段 → undefined。 */
function connectingDetail(session: PetStatusInput['session']): ConnectingDetail | undefined {
  if (session === null) return undefined;
  if (session.backendPhase === 'queued') {
    return {
      phase: 'queued',
      ...(session.queuePosition !== undefined ? { queuePosition: session.queuePosition } : {}),
      ...(session.queueLength !== undefined ? { queueLength: session.queueLength } : {}),
      ...(session.queueEstimatedWaitSeconds !== undefined ? { queueEstimatedWaitSeconds: session.queueEstimatedWaitSeconds } : {}),
    };
  }
  if (session.backendPhase === 'preparing') return { phase: 'preparing' };
  return undefined;
}

export function derivePetStatus(input: PetStatusInput): PetStatusView {
  const { connection, session } = input;
  if (connection === 'idle') {
    if (input.liveElsewhere) return { status: 'listening', label: HELD_BY_MAIN_LABEL, active: false, heldByMain: true };
    const failure = nonEmpty(input.connectionError);
    if (failure !== undefined) return { status: 'error', label: PET_STATUS_LABEL.error, errorText: failure, active: false, heldByMain: false };
    return { status: 'idle', label: PET_STATUS_LABEL.idle, active: false, heldByMain: false };
  }
  const owned = { active: true, heldByMain: false } as const;
  if (session?.switching && !session.error) {
    return { ...owned, status: 'connecting', label: '上下文长度已满，正在处理…', connecting: { phase: 'switching' } };
  }
  const phase = session?.backendPhase;
  if (connection === 'connecting' || phase === 'queued' || phase === 'preparing') {
    const detail = connectingDetail(session);
    return {
      ...owned,
      status: 'connecting',
      label: connectingLabel(phase, session?.queuePosition),
      ...(detail !== undefined ? { connecting: detail } : {}),
    };
  }
  const failure = nonEmpty(session?.error) ?? nonEmpty(input.connectionError);
  if (failure !== undefined) return { ...owned, status: 'error', label: errorLabel(session?.errorKind), errorText: failure };
  if (session?.active !== true) return { ...owned, status: 'connecting', label: PET_STATUS_LABEL.connecting };
  if (input.playing) return { ...owned, status: 'speaking', label: PET_STATUS_LABEL.speaking };
  if (input.liveDelegations > 0 || input.lane === 'tool_call') return { ...owned, status: 'tool', label: PET_STATUS_LABEL.tool };
  if (input.lane === 'think') return { ...owned, status: 'thinking', label: PET_STATUS_LABEL.thinking };
  return { ...owned, status: 'listening', label: input.muted ? '已静音' : PET_STATUS_LABEL.listening };
}
