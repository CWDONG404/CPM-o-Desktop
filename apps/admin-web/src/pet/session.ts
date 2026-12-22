/**
 * 桌宠页 ⇄ 交互会话的粘合层（契约 docs/desktop-pet.md §7 / §8）：
 * - 开始：与开始页同一份偏好（store/sessionPrefs，localStorage cpm-admin.session-prefs）拼 connect 选项；桌宠普通双工对话
 *   不开视频（MiniCPM-o 5.5 视频槽 init 定死，connectOptionsFromPrefs 里 video 恒 false；「指令操作」o5 路线由 useCua 显式传
 *   video: true 经 overrides 覆盖，让 MiniCPM-o 5.5 看到屏幕）；记忆空间只在不是共同记忆时带（与开始页同口径）。
 * - 结束：无进行中委派直接 disconnect()；有则由页面弹二选一，再按选择调 endSession——
 *   让后台做完 = disconnect({ keepBackground: true })；停止任务 = 逐个 POST /delegations/:id/stop 后普通 disconnect()
 *   （与 components/chat/EndSessionModal 同一个 endSessionPlan / runningDelegations）。
 * - 气泡取数：transcript 里最后一条 user；助手取最后一条 assistant 所在回合的全部助手条目拼接；partial = 临时字（弱化），
 *   closed=false = 打字光标。
 * - 会话归属（§8）：挂载时 GET /api/v1/interaction/live（失败 / 404 按 inactive），之后管理 WS /ws 的
 *   `interaction.state` 帧推送；同一条 socket 还收 `prompt.event`（授权 / 提问队列）、`delegation.event`（会话结束后
 *   后台任务的终态回写）与 `interaction.frame`（持有连接的下行帧：主面板持有会话时桌宠据此跟随显示气泡，store/liveFollow），
 *   连法照 hooks/useTaskStatusSync（断线 5 秒重连，连上时补拉存量 / 对账）。
 */
import type { DelegationUpdateMessage, InteractionFrameMessage, InteractionLiveState, UserPromptEvent } from '@cpmo/protocol';
import { stopDelegation } from '../api/admin';
import { apiGet } from '../api/http';
import { endSessionPlan, runningDelegations } from '../components/chat/EndSessionModal';
import { useInteractionSessionStore, type ConnectOptions, type TranscriptEntry } from '../store/interactionSession';
import { INACTIVE_LIVE, WS_MSG_INTERACTION_FRAME, parseInteractionFrame, parseLiveState } from '../store/liveFollow';
import { usePrompts } from '../store/prompts';
import { SHARED_MEMORY_NAMESPACE, useSessionPrefs, type SessionPrefValues } from '../store/sessionPrefs';
import { parseDelegationEventFrame } from '../store/taskStop';

// ─── 开始 / 结束 ─────────────────────────────────────────────

type PrefsForConnect = Pick<SessionPrefValues, 'muteOnConnect' | 'fc' | 'memoryNamespace' | 'shareFullTextWithBackground'>;

/** 开始页偏好 → connect 选项（纯函数；桌宠普通双工对话不开视频，cua 的 o5 路线由 startSession 的 overrides 显式覆盖）。 */
export function connectOptionsFromPrefs(prefs: PrefsForConnect): ConnectOptions {
  return {
    muteOnConnect: prefs.muteOnConnect,
    video: false,
    fc: prefs.fc,
    shareFullTextWithBackground: prefs.shareFullTextWithBackground,
    ...(prefs.memoryNamespace !== SHARED_MEMORY_NAMESPACE ? { memoryNamespace: prefs.memoryNamespace } : {}),
  };
}

/**
 * 开始会话（已有会话在连 / 在跑时什么都不做）。overrides 覆盖按偏好拼出的选项（合并顺序：偏好在前、overrides 在后，
 * 同键由 overrides 覆盖——「指令操作」o5 路线带 surface='cua'、muteOnConnect=false、fc=true、video=true；
 * 缺省 = 原有语音对话，video 恒 false 来自 connectOptionsFromPrefs）。
 */
export async function startSession(overrides: Partial<ConnectOptions> = {}): Promise<void> {
  const store = useInteractionSessionStore.getState();
  if (store.status !== 'idle') return;
  // 桌宠是独立窗口、有自己一份 store：开始前从 localStorage 重读偏好（主窗口开始页刚改的语种 / 记忆空间等这里也拿得到；
  // localStorage 同步存储，rehydrate 同步落定）。没有可用存储（单测）时 persist 不在，跳过
  await useSessionPrefs.persist?.rehydrate();
  await store.connect({ ...connectOptionsFromPrefs(useSessionPrefs.getState()), ...overrides });
}

/** 结束时要不要弹二选一：有进行中（queued / running）的后台委派。 */
export function requiresEndChoice(delegations: readonly DelegationUpdateMessage[]): boolean {
  return runningDelegations(delegations).length > 0;
}

export interface EndSessionRequest {
  /** 让后台做完（session.end{keepBackground:true}）。 */
  keepBackground?: boolean;
  /** 先停掉进行中的后台任务再结束。 */
  stopTasks?: boolean;
}

/**
 * 结束本页会话（没有会话时什么都不做）：
 * - 缺省：disconnect()（未完成的后台任务随会话取消——调用方在有进行中委派时应先弹二选一）；
 * - keepBackground：disconnect({ keepBackground: true })（进行中的一个都不停）；
 * - stopTasks：逐个 POST /delegations/:id/stop（回 200 的乐观置「正在停止…」；失败不挡结束），再普通 disconnect()。
 */
export async function endSession(request: EndSessionRequest = {}): Promise<void> {
  const store = useInteractionSessionStore.getState();
  if (store.status === 'idle') return;
  const running = runningDelegations(store.delegations);
  if (request.stopTasks === true) {
    const plan = endSessionPlan('stop', running);
    const results = await Promise.allSettled(plan.stopIds.map((id) => stopDelegation(id)));
    results.forEach((result, index) => {
      const id = plan.stopIds[index];
      if (result.status === 'fulfilled' && id !== undefined) useInteractionSessionStore.getState().markDelegationCancelling(id);
    });
    useInteractionSessionStore.getState().disconnect({ keepBackground: plan.keepBackground });
    return;
  }
  if (request.keepBackground === true) {
    const plan = endSessionPlan('continue', running);
    useInteractionSessionStore.getState().disconnect({ keepBackground: plan.keepBackground });
    return;
  }
  store.disconnect();
}

// ─── 气泡 / 后台任务 ─────────────────────────────────────────

export interface PetBubble {
  /** transcript 条目 id（收起 / 关闭按它记）。 */
  id: number;
  role: 'user' | 'assistant';
  text: string;
  /** 临时字（两遍式第一遍）：弱化显示。 */
  partial: boolean;
  /** 回合还没收口（closed=false）：显示打字光标。 */
  streaming: boolean;
  /** 该回合被打断。 */
  interrupted: boolean;
}

export interface PetBubbles {
  user: PetBubble | null;
  assistant: PetBubble | null;
}

function toBubble(entry: TranscriptEntry | undefined): PetBubble | null {
  if (entry === undefined || entry.text.trim() === '') return null;
  return {
    id: entry.id,
    role: entry.role,
    text: entry.text,
    partial: entry.partial === true,
    streaming: entry.closed !== true,
    interrupted: entry.interrupted === true,
  };
}

/**
 * 气泡取数：用户气泡 = 最后一条 user；助手气泡 = 最后一条 assistant 所在回合（同 turn）的全部助手条目拼接——
 * lane 中途离开 speak 会把一个回合切成几条（说一半去调工具再接着说），只显示最后一条就「缺」了前半句；
 * 旧服务端不带回合号时只取最后一条。各自的最后一条是空文本时不出气泡，不回退到更早的旧话。
 */
export function selectBubbles(transcript: readonly TranscriptEntry[]): PetBubbles {
  let user: TranscriptEntry | undefined;
  let assistant: TranscriptEntry | undefined;
  for (let i = transcript.length - 1; i >= 0 && (user === undefined || assistant === undefined); i -= 1) {
    const entry = transcript[i];
    if (entry === undefined) continue;
    if (entry.role === 'user' && user === undefined) user = entry;
    if (entry.role === 'assistant' && assistant === undefined) assistant = entry;
  }
  let assistantBubble = toBubble(assistant);
  if (assistantBubble !== null && assistant?.turn !== undefined) {
    const turn = assistant.turn;
    const parts = transcript.filter((entry) => entry.role === 'assistant' && entry.turn === turn && entry.text.trim() !== '');
    if (parts.length > 1) {
      assistantBubble = { ...assistantBubble, text: parts.map((entry) => entry.text).join('\n'), interrupted: parts.some((entry) => entry.interrupted === true) };
    }
  }
  return { user: toBubble(user), assistant: assistantBubble };
}

/** 圆球只显示本轮助手输出。用户条目仅用于划分回合，不进入字幕、悬停提示或收起计时。 */
export function selectOrbBubbles(transcript: readonly TranscriptEntry[]): PetBubbles {
  const { user, assistant } = selectBubbles(transcript);
  return { user: null, assistant: user && assistant && user.id > assistant.id ? null : assistant };
}

/** 进行中的后台委派（queued / running；「后台任务 N」小标与「执行工具」状态用，与对话页右栏计数同口径）。 */
export function selectLiveDelegations(delegations: readonly DelegationUpdateMessage[]): DelegationUpdateMessage[] {
  return runningDelegations(delegations);
}

// ─── 会话归属（§8）与管理 WS ───────────────────────────────────

/** 当前语音会话归属（admin-server 汇总各交互连接的 session.state.active；类型在 @cpmo/protocol，前端只做类型依赖）。 */
export type { InteractionLiveState };

/** 宽松解析会话归属（实现在 store/liveFollow：带 wireSessionId / seq，跟随用）。 */
export { INACTIVE_LIVE, parseLiveState };

/** 管理 WS 帧型（与 @cpmo/protocol 常量同值；前端只做类型依赖，常量写死，同 store/taskStop 的做法）。 */
export const WS_MSG_INTERACTION_STATE = 'interaction.state';
export const WS_MSG_PROMPT_EVENT = 'prompt.event';

/** GET /api/v1/interaction/live（失败 / 404 / 旧服务端 = inactive）。 */
export async function fetchLiveState(): Promise<InteractionLiveState> {
  try {
    return parseLiveState(await apiGet<unknown>('/interaction/live'));
  } catch {
    return INACTIVE_LIVE;
  }
}

/** 管理 WS 一帧的分派结果（纯函数，便于单测；副作用在 startAdminFeed 里做）。 */
export type AdminFrame =
  | { kind: 'live'; state: InteractionLiveState }
  | { kind: 'frame'; data: InteractionFrameMessage }
  | { kind: 'prompt'; event: UserPromptEvent }
  | { kind: 'delegation'; event: NonNullable<ReturnType<typeof parseDelegationEventFrame>> }
  | { kind: 'other' };

export function classifyAdminFrame(raw: unknown): AdminFrame {
  let frame: unknown = raw;
  if (typeof raw === 'string') {
    try {
      frame = JSON.parse(raw);
    } catch {
      return { kind: 'other' };
    }
  }
  if (typeof frame !== 'object' || frame === null) return { kind: 'other' };
  const { type, data } = frame as { type?: unknown; data?: unknown };
  if (type === WS_MSG_INTERACTION_STATE) return { kind: 'live', state: parseLiveState(data) };
  if (type === WS_MSG_INTERACTION_FRAME) {
    const parsed = parseInteractionFrame(data);
    return parsed !== undefined ? { kind: 'frame', data: parsed } : { kind: 'other' };
  }
  if (type === WS_MSG_PROMPT_EVENT && typeof data === 'object' && data !== null) {
    const event = data as Partial<UserPromptEvent>;
    if ((event.type === 'opened' || event.type === 'closed') && typeof event.prompt === 'object' && event.prompt !== null) {
      return { kind: 'prompt', event: event as UserPromptEvent };
    }
    return { kind: 'other' };
  }
  const delegation = parseDelegationEventFrame(frame);
  if (delegation !== undefined) return { kind: 'delegation', event: delegation };
  return { kind: 'other' };
}

const ADMIN_RECONNECT_MS = 5_000;

export interface AdminFeedOptions {
  onLive(state: InteractionLiveState): void;
  /**
   * 主面板持有会话时跟随它（store.syncLive / applyObservedFrame）：桌宠气泡显示主面板里的对话；
   * 会话结束只清跟随态（onEnd='keep'，气泡按原节奏收起，不回灌历史）。
   */
  follow?: boolean;
  /** 测试注入（缺省按当前页面地址建 WebSocket）。 */
  createSocket?: () => WebSocket;
  reconnectMs?: number;
}

/**
 * 管理 WS 订阅（桌宠页挂一次）：interaction.state → onLive（follow 时再 syncLive 跟随）；interaction.frame → 跟随帧；
 * prompt.event → 授权 / 提问队列；delegation.event → 委派项状态回写（会话结束后的后台任务）。挂载与每次（重）连上时补拉：
 * GET /interaction/live、GET /prompts、GET /tasks 对账。返回停止函数。
 */
export function startAdminFeed(options: AdminFeedOptions): () => void {
  let socket: WebSocket | null = null;
  let timer: number | undefined;
  let stopped = false;
  // 推送与拉取的先后：拉取发出后又收到推送，拉取结果作废（推送更新）
  let liveVersion = 0;
  const applyLive = (state: InteractionLiveState): void => {
    liveVersion += 1;
    options.onLive(state);
    if (options.follow === true) void useInteractionSessionStore.getState().syncLive(state, { onEnd: 'keep' });
  };
  const pullLive = (): void => {
    const version = liveVersion;
    void fetchLiveState().then((state) => {
      if (!stopped && version === liveVersion) applyLive(state);
    });
  };
  const create =
    options.createSocket ??
    ((): WebSocket => {
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      return new WebSocket(`${protocol}://${window.location.host}/ws`);
    });

  const connect = (): void => {
    if (stopped) return;
    let current: WebSocket;
    try {
      current = create();
    } catch {
      timer = window.setTimeout(connect, options.reconnectMs ?? ADMIN_RECONNECT_MS);
      return;
    }
    socket = current;
    current.onopen = () => {
      pullLive();
      void usePrompts.getState().refresh();
      void useInteractionSessionStore.getState().reconcileDelegationStatus();
    };
    current.onmessage = (message: MessageEvent) => {
      const frame = classifyAdminFrame(message.data);
      if (frame.kind === 'live') applyLive(frame.state);
      else if (frame.kind === 'frame') {
        if (options.follow === true) useInteractionSessionStore.getState().applyObservedFrame(frame.data);
      } else if (frame.kind === 'prompt') usePrompts.getState().apply(frame.event);
      else if (frame.kind === 'delegation') useInteractionSessionStore.getState().applyTaskStatus(frame.event);
    };
    current.onclose = () => {
      if (socket === current) socket = null;
      if (!stopped) timer = window.setTimeout(connect, options.reconnectMs ?? ADMIN_RECONNECT_MS);
    };
  };

  pullLive();
  void usePrompts.getState().refresh();
  connect();
  return () => {
    stopped = true;
    if (timer !== undefined) window.clearTimeout(timer);
    socket?.close();
    socket = null;
  };
}
