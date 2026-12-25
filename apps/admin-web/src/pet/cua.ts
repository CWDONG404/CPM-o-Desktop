/**
 * 桌宠「只操作电脑」模式（pet.mode='cua'；协议见 @cpmo/protocol cua.ts）的纯逻辑与 asr 路线音频通道：
 *
 * - 开始前 GET /api/v1/cua/status（cuaStartBlocker）：插件没开 / 指令模式模型没配 / asr 路线本机语音模型没就绪 /
 *   辅助进程起不来 / 没有辅助功能权限 → 不开麦克风，原因直接出气泡；
 * - 两条路线（cua.route）：
 *   - asr：本模块的 CuaAudioLink —— 连 /ws/cua，同时开裸采集麦克风（同 wake.ts 的 openRawMic），每块 16kHz PCM16 原字节
 *     作二进制帧上行；下行 cua.event 文本帧；cua.cancel 取消当前指令；关掉连接即结束（服务端取消在执行的指令）；
 *   - o5（MiniCPM-o 5.5 控制 / Freefall）：普通交互会话（session.start.surface='cua'、不带口播、带视频，让 MiniCPM-o 5.5 实时听 + 看屏幕，
 *     直接调 act / find / check / say / draw 工具由 core 本地执行）；cua.event 随 /ws/interaction 下发
 *     （store/interactionSession 的 subscribeCuaEvents），会话的开 / 关走 pet/session.ts；
 * - 两条路线的 cua.event 过同一个 reduceCuaEvent → CuaView（气泡数据：识别中的临时字、定稿指令、逐步动作、ask / error / done）；
 * - cuaPetStatus：CuaView + 通道阶段 → 角色动画状态与状态条文案（没有 speaking：这个模式不出声）。
 * 通道路径与帧型写死成常量（前端只做类型依赖；test/pet-cua.test.ts 对照 @cpmo/protocol 防漂移）。
 */
import type { CuaActionStatus, CuaEvent, CuaRoute } from '@cpmo/protocol';
import { apiGet, apiPost } from '../api/http';
import { pet as zhPet } from '../i18n/messages/zh-CN/pet';
import { useLocaleStore } from '../i18n/locale';
import type { PetStatus, PetStatusView } from './status';
import { WAKE_MAX_BUFFERED_BYTES, openRawMic, type WakeMic } from './wake';

/** asr 路线的音频端点（= @cpmo/protocol CUA_WS_PATH）。 */
export const CUA_WS_PATH = '/ws/cua';
/** 连 /ws/cua 时带上的界面语言查询参数名（服务端据此选用中文还是英文的指令模型提示词）。 */
export const CUA_LOCALE_QUERY = 'locale';
/** 下行事件帧型（= cuaEventSchema.type）。 */
export const CUA_MSG_EVENT = 'cua.event';
/** 上行：取消当前指令 / 键入一句指令（= cuaClientMessageSchema）。 */
export const CUA_MSG_CANCEL = 'cua.cancel';
export const CUA_MSG_TEXT = 'cua.text';
/** 键入指令最长字数（= cuaClientMessageSchema cua.text max）。 */
export const CUA_TEXT_MAX = 500;
/** 上行积压超过这么多字节就丢块（通道卡住时不在内存里攒声音；与唤醒同口径）。 */
export const CUA_MAX_BUFFERED_BYTES = WAKE_MAX_BUFFERED_BYTES;

// ─── 可用性 ──────────────────────────────────────────────────

/** 指令操作所需的系统权限状态（null = 未知 / 还没探测到）。 */
export interface CuaPermissions {
  accessibility: boolean | null;
  screen_recording: boolean | null;
  post_events: boolean | null;
  input_monitoring: boolean | null;
  microphone?: boolean | null;
}

/** GET /api/v1/cua/status 的 data（= CuaGateway.status()）。 */
export interface CuaStatus {
  enabled: boolean;
  route: CuaRoute;
  helper: boolean;
  accessibility: boolean | null;
  llmConfigured: boolean;
  asrReady: boolean;
  reason?: string;
  permissions?: CuaPermissions;
}

function parsePermission(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** 解析 /cua/status（宽松：缺字段按「不可用」处理，route 认不出按 asr）。 */
export function parseCuaStatus(raw: unknown): CuaStatus {
  const value = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const permsRaw = typeof value.permissions === 'object' && value.permissions !== null ? (value.permissions as Record<string, unknown>) : undefined;
  const accessibility = parsePermission(value.accessibility);
  const permissions: CuaPermissions | undefined =
    permsRaw !== undefined
      ? {
          accessibility: parsePermission(permsRaw.accessibility) ?? accessibility,
          screen_recording: parsePermission(permsRaw.screen_recording),
          post_events: parsePermission(permsRaw.post_events),
          input_monitoring: parsePermission(permsRaw.input_monitoring),
          microphone: parsePermission(permsRaw.microphone),
        }
      : accessibility !== null
        ? { accessibility, screen_recording: null, post_events: null, input_monitoring: null, microphone: null }
        : undefined;
  return {
    enabled: value.enabled === true,
    route: value.route === 'o5' ? 'o5' : 'asr',
    helper: value.helper === true,
    accessibility,
    llmConfigured: value.llmConfigured === true,
    asrReady: value.asrReady === true,
    ...(permissions !== undefined ? { permissions } : {}),
    ...(typeof value.reason === 'string' && value.reason.trim() !== '' ? { reason: value.reason } : {}),
  };
}

export async function fetchCuaStatus(): Promise<CuaStatus> {
  return parseCuaStatus(await apiGet<unknown>('/cua/status'));
}

/** 请求系统权限（弹授权框：辅助功能 / 录屏 / 输入监听 / 事件投递 / 麦克风），返回请求后的状态。 */
export async function requestCuaPermissions(): Promise<CuaPermissions> {
  const raw = await apiPost<unknown>('/cua/permissions/request', {});
  const value = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    accessibility: parsePermission(value.accessibility),
    screen_recording: parsePermission(value.screen_recording),
    post_events: parsePermission(value.post_events),
    input_monitoring: parsePermission(value.input_monitoring),
    microphone: parsePermission(value.microphone),
  };
}

/** 当前缺的关键权限（启动前要补的）：辅助功能 / 屏幕录制。 */
export function cuaMissingPermissions(status: CuaStatus): Array<'accessibility' | 'screen_recording'> {
  const perms = status.permissions;
  const missing: Array<'accessibility' | 'screen_recording'> = [];
  if ((perms?.accessibility ?? status.accessibility) === false) missing.push('accessibility');
  if (perms?.screen_recording === false) missing.push('screen_recording');
  return missing;
}

/**
 * 该路线开不起来的原因（undefined = 可以开始）：插件没开、指令模式模型没配、asr 路线本机语音模型没就绪、
 * 辅助功能权限被拒、辅助进程起不来（helper=false 且服务端给了原因；还没拉起过、也没报错时不拦——服务端开始执行时会拉起）。
 * 文案优先用服务端的 reason 原文。
 */
export function cuaStartBlocker(status: CuaStatus): string | undefined {
  const reason = status.reason;
  const perms = status.permissions;
  if (!status.enabled) return '「指令操作」（cua）没有开启：在设置里打开后再试';
  if (!status.llmConfigured) return reason ?? '指令模式模型未配置 API Key';
  if (status.route === 'asr' && !status.asrReady) return reason ?? '本机语音识别模型没有就绪';
  if ((perms?.accessibility ?? status.accessibility) === false) {
    return '未授予「辅助功能」权限：到 系统设置 › 隐私与安全性 › 辅助功能 打开 CPM-o Desktop，然后重新打开应用';
  }
  if (perms?.screen_recording === false) {
    return '未授予「屏幕录制」权限：到 系统设置 › 隐私与安全性 › 屏幕录制 打开 CPM-o Desktop，然后重新打开应用';
  }
  if (!status.helper && reason !== undefined) return reason;
  return undefined;
}

// ─── 气泡视图 ────────────────────────────────────────────────

/** 动作 → 桌宠上显示的说法（服务端 label 缺省时的兜底）。 */
const CUA_ACTION_BRIEF: Record<string, string> = {
  // 指令操作（act 行命令 / 工具调用）
  click: '点击',
  double: '双击',
  move: '移动鼠标',
  drag: '拖动',
  scroll: '滚动',
  type: '输入文字',
  press: '按快捷键',
  hold: '按住',
  release: '松开',
  copy: '复制',
  focus: '定位输入框',
  open: '打开',
  wait: '等待',
  say: '提示',
  point: '指向',
  draw: '屏幕标注',
  find: '查找',
  check: '核验',
  inspect: '查看屏幕',
  done: '完成',
  note: '记录',
  'app.open': '打开应用',
  'app.activate': '切换应用',
  'app.hide': '隐藏应用',
  'app.quit': '退出应用',
  'window.focus': '切换窗口',
  'window.close': '关闭窗口',
  'window.minimize': '最小化窗口',
  'window.zoom': '缩放窗口',
  'window.fullscreen': '全屏',
  'window.move': '移动窗口',
  'window.resize': '调整窗口大小',
  'window.tile': '排列窗口',
  'ui.press': '点击',
  'ui.focus': '定位输入框',
  'ui.set_value': '填写内容',
  'ui.scroll_to': '滚动',
  'ui.menu': '打开菜单',
  'mouse.move': '移动鼠标',
  'mouse.click': '点击',
  'mouse.double_click': '双击',
  'mouse.right_click': '右键点击',
  'mouse.drag': '拖动',
  'mouse.scroll': '滚动',
  'key.press': '按快捷键',
  'key.type': '输入文字',
  'edit.copy': '复制',
  'edit.paste': '粘贴',
  'edit.cut': '剪切',
  'edit.undo': '撤销',
  'edit.redo': '重做',
  'edit.select_all': '全选',
  'clipboard.set': '写入剪贴板',
  'url.open': '打开网页',
  'file.open': '打开文件',
  'file.copy': '复制文件',
  'tab.new': '新建标签页',
  'tab.close': '关闭标签页',
  'tab.activate': '切换标签页',
  'volume.set': '调节音量',
  'volume.mute': '静音',
  'media.play_pause': '播放 / 暂停',
  'media.next': '下一首',
  'media.prev': '上一首',
  wait_for: '等待界面',
  observe: '查看屏幕',
};

export function briefCuaAction(action: string | undefined): string | undefined {
  return action !== undefined ? CUA_ACTION_BRIEF[action] : undefined;
}

export interface CuaStepLine {
  step: number;
  /** 可读描述（服务端 label；缺省回落动作名）。 */
  label: string;
  status: CuaActionStatus;
  /** 失败原因。 */
  message?: string;
}

export interface CuaView {
  /** 当前指令 id（同一句话各阶段同一个）。 */
  commandId?: string;
  /** 正在说话（speech_start 到这一句定稿）。 */
  hearing: boolean;
  /** 临时转写（弱化显示；定稿后清掉）。 */
  partial?: string;
  /** 定稿的指令原话。 */
  command?: string;
  /** 指令模式模型规划中（第一个动作到达前）。 */
  planning: boolean;
  steps: CuaStepLine[];
  /** 需要用户补充 / 确认的问题。 */
  ask?: string;
  /** 模型用 say 给用户的一句提示。 */
  say?: string;
  error?: string;
  /** 这条指令收尾。 */
  done?: { ok: boolean; message?: string };
}

export const EMPTY_CUA_VIEW: CuaView = { hearing: false, planning: false, steps: [] };

/** 视图里有没有要显示的内容。 */
export function cuaViewHasContent(view: CuaView): boolean {
  return (
    (view.partial !== undefined && view.partial !== '') ||
    view.command !== undefined ||
    view.planning ||
    view.steps.length > 0 ||
    view.ask !== undefined ||
    view.say !== undefined ||
    view.error !== undefined ||
    view.done !== undefined
  );
}

/** 这条指令告一段落（收尾 / 报错 / 等用户回答，且没有还在跑的步骤）：气泡开始按 bubbleSeconds 计时收起。 */
export function cuaViewSettled(view: CuaView): boolean {
  if (view.hearing || view.planning) return false;
  if (view.steps.some((step) => step.status === 'running')) return false;
  return view.done !== undefined || view.error !== undefined || view.ask !== undefined;
}

function nonEmpty(text: string | undefined): string | undefined {
  return text !== undefined && text.trim() !== '' ? text.trim() : undefined;
}

/** 换了一条指令（事件带的 commandId 与视图里的不同）：从新视图开始（保留正在说话的临时字）。 */
function forCommand(view: CuaView, commandId: string | undefined): CuaView {
  if (commandId === undefined || view.commandId === undefined || view.commandId === commandId) {
    return commandId !== undefined && view.commandId === undefined ? { ...view, commandId } : view;
  }
  return { ...EMPTY_CUA_VIEW, commandId, hearing: view.hearing, ...(view.partial !== undefined ? { partial: view.partial } : {}) };
}

/** 一帧 cua.event 过视图（纯函数；认不出 / 无变化的帧原引用返回）。 */
export function reduceCuaEvent(view: CuaView, event: CuaEvent): CuaView {
  switch (event.kind) {
    case 'ready':
      return view;
    case 'speech_start':
      // 新一句开口：上一条已收尾的先清掉，免得新旧混在一个气泡里；还在执行的留着（新指令定稿时才换）
      return cuaViewSettled(view) || !cuaViewHasContent(view) ? { ...EMPTY_CUA_VIEW, hearing: true } : { ...view, hearing: true };
    case 'partial': {
      const text = nonEmpty(event.text);
      if (text === undefined || text === view.partial) return view;
      return { ...view, hearing: true, partial: text };
    }
    case 'command': {
      const text = nonEmpty(event.text);
      return { ...EMPTY_CUA_VIEW, ...(event.commandId !== undefined ? { commandId: event.commandId } : {}), ...(text !== undefined ? { command: text } : {}) };
    }
    case 'planning':
      return { ...forCommand(view, event.commandId), planning: true, hearing: false };
    case 'action': {
      const base = forCommand(view, event.commandId);
      const step = event.step ?? base.steps.length + 1;
      // 显示动作类别而不是服务端的完整描述（那里带坐标 / 文字 / 网址）；后续帧不带 action 时沿用已有的
      const existing = base.steps.find((item) => item.step === step);
      const label = briefCuaAction(nonEmpty(event.action)) ?? existing?.label ?? nonEmpty(event.label) ?? nonEmpty(event.action) ?? `第 ${step} 步`;
      const status = event.status ?? 'running';
      const message = status === 'failed' ? nonEmpty(event.message) : undefined;
      const line: CuaStepLine = { step, label, status, ...(message !== undefined ? { message } : {}) };
      const index = base.steps.findIndex((item) => item.step === step);
      const steps = index === -1 ? [...base.steps, line].sort((a, b) => a.step - b.step) : base.steps.map((item, i) => (i === index ? { ...item, ...line } : item));
      return { ...base, planning: false, hearing: false, steps };
    }
    case 'ask': {
      const base = forCommand(view, event.commandId);
      return { ...base, planning: false, hearing: false, ask: nonEmpty(event.message) ?? '需要你补充一下' };
    }
    case 'say': {
      const base = forCommand(view, event.commandId);
      return { ...base, say: nonEmpty(event.text) ?? '提示' };
    }
    case 'error': {
      const base = forCommand(view, event.commandId);
      return { ...base, planning: false, hearing: false, error: nonEmpty(event.message) ?? '出错了' };
    }
    case 'done': {
      const base = forCommand(view, event.commandId);
      // 收尾时还标着 running 的步骤（被取消 / 中途失败）一律记为跳过，不留转圈
      const steps = base.steps.some((item) => item.status === 'running')
        ? base.steps.map((item) => (item.status === 'running' ? { ...item, status: 'skipped' as const } : item))
        : base.steps;
      const message = nonEmpty(event.message);
      return { ...base, planning: false, hearing: false, steps, done: { ok: event.ok !== false, ...(message !== undefined ? { message } : {}) } };
    }
    default:
      return view;
  }
}

/** 解析一帧 /ws/cua 下行（宽松：认不出的返回 undefined；字段按 cuaEventSchema 取值，类型不对的丢掉）。 */
export function parseCuaFrame(raw: unknown): CuaEvent | undefined {
  if (typeof raw !== 'string') return undefined;
  let frame: unknown;
  try {
    frame = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return asCuaEvent(frame);
}

const CUA_KINDS: ReadonlySet<string> = new Set(['ready', 'speech_start', 'partial', 'command', 'planning', 'action', 'done', 'ask', 'say', 'error']);
const CUA_STATUSES: ReadonlySet<string> = new Set(['running', 'done', 'failed', 'skipped']);

/** 对象 → CuaEvent（宽松）。 */
export function asCuaEvent(frame: unknown): CuaEvent | undefined {
  if (typeof frame !== 'object' || frame === null) return undefined;
  const value = frame as Record<string, unknown>;
  if (value.type !== CUA_MSG_EVENT || typeof value.kind !== 'string' || !CUA_KINDS.has(value.kind)) return undefined;
  const str = (key: string): string | undefined => (typeof value[key] === 'string' ? (value[key] as string) : undefined);
  const event: CuaEvent = { type: CUA_MSG_EVENT, kind: value.kind as CuaEvent['kind'], ts: typeof value.ts === 'number' ? value.ts : Date.now() };
  const commandId = str('commandId');
  if (commandId !== undefined) event.commandId = commandId;
  if (value.route === 'asr' || value.route === 'o5') event.route = value.route;
  for (const key of ['text', 'action', 'args', 'label', 'message'] as const) {
    const text = str(key);
    if (text !== undefined) event[key] = text;
  }
  if (typeof value.step === 'number' && Number.isInteger(value.step) && value.step > 0) event.step = value.step;
  if (typeof value.status === 'string' && CUA_STATUSES.has(value.status)) event.status = value.status as CuaActionStatus;
  if (typeof value.ok === 'boolean') event.ok = value.ok;
  if (typeof value.ms === 'number' && value.ms >= 0) event.ms = value.ms;
  return event;
}

// ─── 状态条 ──────────────────────────────────────────────────

/** 通道阶段：off = 没开；checking = 查可用性；connecting = 连通道 / 开麦克风；listening = 通道开着在听。 */
export type CuaPhase = 'off' | 'checking' | 'connecting' | 'listening';

/** cua 模式文案（messages/<locale>/pet.ts 的 cua 子树；纯函数不传 words 时 = zh-CN 基准，行为与中文版一字不差）。 */
export type CuaWords = typeof zhPet.cua;

/** 通道阶段 + 视图 → 角色动画状态与状态条文案（纯函数；会话层的报错由调用方先判）。 */
export function cuaPetStatus(phase: CuaPhase, view: CuaView, words: CuaWords = zhPet.cua): { status: PetStatus; label: string } {
  if (phase === 'off') return { status: 'idle', label: words.idle };
  if (phase === 'checking' || phase === 'connecting') return { status: 'connecting', label: words.connecting };
  if (view.steps.some((step) => step.status === 'running')) return { status: 'tool', label: words.running };
  if (view.planning) return { status: 'thinking', label: words.planning };
  if (view.hearing) return { status: 'listening', label: words.hearing };
  return { status: 'listening', label: words.listening };
}

/**
 * cua 模式下的桌宠状态（纯函数）：主面板持有会话照旧（点按显示主面板）；o5 路线会话层的连接中（排队 / 模型准备）与报错、
 * 连接没建起来的报错（麦克风打不开等）沿用语音对话的状态机；其余按通道阶段 + 指令进度（没有 speaking）。
 */
export function deriveCuaPetStatus(duplex: PetStatusView, phase: CuaPhase, route: CuaRoute | undefined, view: CuaView, words: CuaWords = zhPet.cua): PetStatusView {
  if (duplex.heldByMain) return duplex;
  // 会话 store 的报错只属于 o5 路线（asr 路线不经 store：开着时不让上一次 o5 留下的报错盖住进度）
  if (duplex.status === 'error' && (phase === 'off' || route === 'o5')) return duplex;
  if (route === 'o5' && duplex.active && duplex.status === 'connecting') return duplex;
  const { status, label } = cuaPetStatus(phase, view, words);
  return { status, label, active: phase !== 'off' || duplex.active, heldByMain: false };
}

/**
 * 收尾那一行：成功只说「完成」（服务端的结论里带每一步的具体参数，不显示）；
 * 某一步失败时那一步已经带着原因显示了，这里只说「没能完成」；其他失败（规划失败、超时等）显示原因。
 */
export function cuaDoneText(view: CuaView, words: CuaWords = zhPet.cua): string | undefined {
  const done = view.done;
  if (done === undefined) return undefined;
  if (done.ok) return words.done;
  if (view.steps.some((step) => step.status === 'failed')) return words.failed;
  return done.message ?? words.failed;
}

/** 指令进度的一行摘要（圆球字幕只有一行：错误 > 提问 > 在跑的一步 > 规划中 > 收尾 > 最后一步 > 指令 > 临时字）。 */
export function cuaCaption(view: CuaView, words: CuaWords = zhPet.cua): string {
  if (view.error !== undefined) return view.error;
  if (view.ask !== undefined) return view.ask;
  if (view.say !== undefined) return view.say;
  const running = view.steps.find((step) => step.status === 'running');
  if (running !== undefined) return `${running.label}…`;
  if (view.planning) return `${words.planning}…`;
  if (view.done !== undefined) {
    const failed = view.steps.find((step) => step.status === 'failed');
    if (!view.done.ok && failed !== undefined) return `✗ ${failed.label}${words.stepFailed}${failed.message !== undefined ? `：${failed.message}` : ''}`;
    return `${view.done.ok ? '✓' : '✗'} ${cuaDoneText(view, words) ?? ''}`;
  }
  const last = view.steps.at(-1);
  if (last !== undefined) return `${last.status === 'done' ? '✓' : last.status === 'failed' ? '✗' : '·'} ${last.label}${last.message !== undefined ? `：${last.message}` : ''}`;
  if (view.command !== undefined) return `「${view.command}」`;
  return view.partial !== undefined && view.partial !== '' ? `${view.partial}…` : '';
}

// ─── asr 路线通道 ────────────────────────────────────────────

/** 通道用到的 WebSocket 子集（测试注入假的；与 wake.ts 的 WakeSocket 同形，send 还要能发文本帧）。 */
export interface CuaSocket {
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount: number;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  send(data: ArrayBufferView | string): void;
  close(): void;
}

const SOCKET_OPEN = 1;

export interface CuaAudioLinkOptions {
  onEvent(event: CuaEvent): void;
  /** 通道阶段变化（connecting → listening；结束 = off，带原因则是异常结束）。 */
  onPhase(phase: 'connecting' | 'listening' | 'off', reason?: string): void;
  createSocket?: () => CuaSocket;
  openMic?: (onChunk: (pcm16: Int16Array) => void) => Promise<WakeMic>;
  /** 选中的输入设备（缺省跟随系统默认；openMic 注入时不用）。 */
  deviceId?: () => string | undefined;
}

/**
 * 当前界面语言（给 /ws/cua 的 locale 查询参数用）：优先 i18n store 的生效语言；store 取不到时回退
 * document.documentElement.lang → navigator.language（测试 / 无 DOM 环境均做可选链保护）；都没有返回 undefined。
 */
export function currentCuaLocale(): string | undefined {
  try {
    const locale: string | undefined = useLocaleStore.getState().locale;
    if (typeof locale === 'string' && locale !== '') return locale;
  } catch {
    // i18n store 不可用：走下面的回退
  }
  const docLang = typeof document !== 'undefined' ? document.documentElement?.lang : undefined;
  if (typeof docLang === 'string' && docLang !== '') return docLang;
  const navLang = typeof navigator !== 'undefined' ? navigator.language : undefined;
  return typeof navLang === 'string' && navLang !== '' ? navLang : undefined;
}

/** asr 路线 WS 地址：/ws/cua?locale=<界面语言>（locale 缺省取当前界面语言；拿不到就不带参数）。 */
export function cuaSocketUrl(
  location: { protocol: string; host: string } = window.location,
  locale: string | undefined = currentCuaLocale(),
): string {
  const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
  const query = locale !== undefined && locale !== '' ? `?${CUA_LOCALE_QUERY}=${encodeURIComponent(locale)}` : '';
  return `${protocol}://${location.host}${CUA_WS_PATH}${query}`;
}

function defaultSocket(): CuaSocket {
  return new WebSocket(cuaSocketUrl()) as unknown as CuaSocket;
}

function isPermissionError(error: unknown): boolean {
  const name = typeof error === 'object' && error !== null ? String((error as { name?: unknown }).name ?? '') : '';
  return name === 'NotAllowedError' || name === 'SecurityError';
}

/**
 * asr 路线的一条音频通道（一次「开始听」= 一条连接；stop / 服务端关闭即结束，不自动重连）：
 * 连接与麦克风并行起（省掉一次往返，开口更快）；麦克风开好但连接还没开时的块直接丢；连接关掉同步放掉麦克风。
 */
export class CuaAudioLink {
  private readonly options: CuaAudioLinkOptions;
  private socket: CuaSocket | null = null;
  private mic: WakeMic | null = null;
  private closed = false;

  constructor(options: CuaAudioLinkOptions) {
    this.options = options;
  }

  get open(): boolean {
    return !this.closed && this.socket !== null;
  }

  start(): void {
    if (this.socket !== null || this.closed) return;
    let socket: CuaSocket;
    try {
      socket = (this.options.createSocket ?? defaultSocket)();
    } catch (cause) {
      this.finish(`连不上语音操作通道：${cause instanceof Error ? cause.message : String(cause)}`);
      return;
    }
    socket.binaryType = 'arraybuffer';
    this.socket = socket;
    this.options.onPhase('connecting');
    let opened = false;
    socket.onopen = () => {
      opened = true;
      if (this.mic !== null) this.options.onPhase('listening');
    };
    socket.onmessage = (event: MessageEvent) => {
      if (this.socket !== socket) return;
      const frame = parseCuaFrame(event.data);
      if (frame !== undefined) this.options.onEvent(frame);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.finish(opened ? undefined : '连不上语音操作通道（确认应用已启动后重试）');
    };
    socket.onerror = () => {
      // 随后必有 close：在 close 里统一处理
    };
    void this.openMic(socket, () => opened);
  }

  private async openMic(socket: CuaSocket, isOpen: () => boolean): Promise<void> {
    let mic: WakeMic;
    try {
      const open = this.options.openMic ?? ((onChunk) => openRawMic(onChunk, this.options.deviceId?.()));
      mic = await open((pcm16) => {
        if (this.socket !== socket || socket.readyState !== SOCKET_OPEN) return;
        if (socket.bufferedAmount > CUA_MAX_BUFFERED_BYTES) return;
        socket.send(new Uint8Array(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength));
      });
    } catch (cause) {
      if (this.socket === socket) this.finish(isPermissionError(cause) ? '没有麦克风权限：在系统设置里允许后重试' : `打不开麦克风：${cause instanceof Error ? cause.message : String(cause)}`);
      return;
    }
    // 开麦克风期间已结束：立即放掉，不留一个没人管的麦克风
    if (this.socket !== socket) {
      mic.close();
      return;
    }
    this.mic = mic;
    if (isOpen()) this.options.onPhase('listening');
  }

  /** 取消正在执行的指令（通道保持，继续听）。 */
  cancel(): void {
    this.sendText(JSON.stringify({ type: CUA_MSG_CANCEL }));
  }

  /** 键入一句指令（不经语音）。返回是否发出。 */
  text(text: string): boolean {
    const value = text.trim().slice(0, CUA_TEXT_MAX);
    if (value === '') return false;
    return this.sendText(JSON.stringify({ type: CUA_MSG_TEXT, text: value }));
  }

  private sendText(payload: string): boolean {
    const socket = this.socket;
    if (socket === null || socket.readyState !== SOCKET_OPEN) return false;
    socket.send(payload);
    return true;
  }

  /** 结束（幂等）：同步放掉麦克风与连接（服务端随连接关闭取消在执行的指令）。 */
  stop(): void {
    this.finish(undefined);
  }

  private finish(reason: string | undefined): void {
    if (this.closed) return;
    this.closed = true;
    const { mic, socket } = this;
    this.mic = null;
    this.socket = null;
    mic?.close();
    if (socket !== null) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.close();
    }
    this.options.onPhase('off', reason);
  }
}
