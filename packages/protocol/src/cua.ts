 * 桌宠「指令操作（CUA）」模式的协议：两种控制方式共用一套事件与网关。
 * - 路线 asr（后台指令模型直接控制）：桌宠麦克风 → /ws/cua（二进制 16k PCM16）→ core cua 插件本机 VAD + 流式 ASR
 *   （说话中就提前调指令模型）→ 指令模型用 act / find / check / say / draw 规划 → 本机辅助进程执行；
 * - 路线 o5（MiniCPM-o 5.5 控制 / Freefall 模式）：桌宠开交互会话（session.start.surface='cua'，带视频）→ MiniCPM-o 5.5 实时听 + 看屏幕，
 *   直接调用 act / find / check / say / draw 工具控制电脑（core cua 插件只负责定位与执行，不再转交后台模型）；
 * 指令模式的模型（配置 cua.llmEndpoint / cua.llmModel / cua.llmApiKey）与后台任务模型（brain）分开设置：
 * asr 路线用它规划，o5 路线用它做元素定位 / 核验（grounding / check）。动作由本机原生辅助进程执行（desktop/cua-helper）。
/**
 * 指令操作覆盖层通道：/ws/cua-overlay。
 * 覆盖层是 Tauri 的透明点击穿透窗口（每个显示器一层），页面加载 `/overlay`，连这条 WS 收覆盖层事件
 * （光标飞行、圈选目标、屏幕提示、墨迹绘制…），只渲染不交互（不接鼠标键盘）。
 * 坐标一律是全局桌面**点**（macOS points，主屏左上角为原点）——覆盖层页按自己的显示器原点换算到本地坐标。
 */
export const CUA_OVERLAY_WS_PATH = '/ws/cua-overlay';
export const CUA_OVERLAY_MAX_PAYLOAD_BYTES = 64 * 1024;
export const CUA_MSG_OVERLAY = 'cua.overlay';

/** 覆盖层光标的动画姿态。 */
export const CUA_CURSOR_MODES = ['move', 'click', 'double', 'right', 'drag', 'scroll', 'type', 'wait', 'ok', 'fail'] as const;
export type CuaCursorMode = (typeof CUA_CURSOR_MODES)[number];

/** 覆盖层状态（伴侣光标的呼吸节奏 / 存在感；与桌宠状态同名）。 */
export const CUA_OVERLAY_STATES = ['idle', 'listening', 'thinking', 'working', 'waiting', 'done', 'error'] as const;
export type CuaOverlayState = (typeof CUA_OVERLAY_STATES)[number];

const finite = z.number().finite();
const tsNum = z.number();

/**
 * 覆盖层下行事件（admin-server → /ws/cua-overlay 页面）。`type` 固定 'cua.overlay'。
 * - presence：覆盖层是否显示伴侣光标与状态；state 决定呼吸/思考环/收尾动画；
 * - cursor：光标飞到 (x, y) 并做手势（click 涟漪 / double 双环 / drag 拖线 / scroll 滚动纹 / wait 沙漏点 / ok 绽放 / fail 抖动）；
 * - ring：圈选（目标元素/区域的选框环，带编号与标签），ttlMs 到点自动淡出；
 * - hint：屏幕上的短提示气泡（贴近 (x, y)，带尖角）；
 * - ink：叠加一笔绘制（动词与参数同 draw 语法，坐标已换算成全局点）；erase / clear 清除；
 * - clear：清空全部（墨迹、圈选、提示），presence 由后续事件恢复。
 * 坐标一律是全局桌面点（主屏左上角为原点）。
 */
export const cuaOverlayEventSchema = z.discriminatedUnion('kind', [
  z.object({
    type: z.literal('cua.overlay'),
    kind: z.literal('presence'),
    on: z.boolean(),
    state: z.enum(CUA_OVERLAY_STATES).optional(),
    label: z.string().max(120).optional(),
    ts: tsNum,
  }),
  z.object({
    type: z.literal('cua.overlay'),
    kind: z.literal('cursor'),
    mode: z.enum(CUA_CURSOR_MODES),
    x: finite,
    y: finite,
    x2: finite.optional(),
    y2: finite.optional(),
    dx: finite.optional(),
    dy: finite.optional(),
    label: z.string().max(120).optional(),
    ts: tsNum,
  }),
  z.object({
    type: z.literal('cua.overlay'),
    kind: z.literal('ring'),
    id: z.string().min(1).max(64),
    x: finite,
    y: finite,
    w: finite,
    h: finite,
    label: z.string().max(120).optional(),
    step: z.number().int().min(1).max(99).optional(),
    tone: z.enum(['target', 'point', 'region']).optional(),
    ttlMs: z.number().nonnegative().optional(),
    ts: tsNum,
  }),
  z.object({
    type: z.literal('cua.overlay'),
    kind: z.literal('hint'),
    id: z.string().min(1).max(64),
    x: finite,
    y: finite,
    text: z.string().min(1).max(240),
    tone: z.enum(['info', 'ok', 'warn']).optional(),
    ttlMs: z.number().nonnegative().optional(),
    ts: tsNum,
  }),
  z.object({
    type: z.literal('cua.overlay'),
    kind: z.literal('ink'),
    id: z.string().min(1).max(64).optional(),
    verb: z.string().min(1).max(32),
    args: z.record(z.unknown()),
    raw: z.string().max(2000),
    ts: tsNum,
  }),
  z.object({
    type: z.literal('cua.overlay'),
    kind: z.literal('erase'),
    id: z.string().min(1).max(64).optional(),
    ts: tsNum,
  }),
  z.object({
    type: z.literal('cua.overlay'),
    kind: z.literal('clear'),
    ts: tsNum,
  }),
]);
export type CuaOverlayEvent = z.infer<typeof cuaOverlayEventSchema>;

/** 覆盖层页面上行（只用来打招呼/心跳，不携带指令）。 */
export const cuaOverlayClientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('cua.overlay.ready'), ts: tsNum.optional() }),
]);
export type CuaOverlayClientMessage = z.infer<typeof cuaOverlayClientMessageSchema>;

/** 系统权限名（cua-helper `permissions` 返回 + 请求）。 */
export const CUA_PERMISSIONS = ['accessibility', 'screen_recording', 'post_events', 'input_monitoring', 'microphone'] as const;
export type CuaPermission = (typeof CUA_PERMISSIONS)[number];

export interface CuaPermissionStatus {
  accessibility: boolean;
  screen_recording: boolean;
  post_events: boolean;
  input_monitoring: boolean;
  microphone?: boolean;
}

/** 打开系统设置对应隐私面板的 pane 标识（admin-server `open-system-settings` 白名单 + 覆盖层/桌宠用）。 */
export const CUA_SETTINGS_PANES: Record<CuaPermission, string> = {
  accessibility: 'Privacy_Accessibility',
  screen_recording: 'Privacy_ScreenCapture',
  post_events: 'Privacy_Accessibility',
  input_monitoring: 'Privacy_ListenEvent',
  microphone: 'Privacy_Microphone',
};


  /** 模型用 say 工具给用户的一句短提示（屏幕 / 桌宠气泡上显示）。 */
  'say',
  /** 指令 id（同一句话的各阶段同一个 id；ready / speech_start 可缺；o5 freefall 路线一条会话共用一个 commandId）。 */
/** 指令模式的一条音频会话（admin-server /ws/cua 每个连接一个）。 */
/** 开 asr 音频会话的选项：locale 决定用中文还是英文的指令模型提示词（按界面语言来）。 */
export interface CuaAudioSessionOptions {
  locale?: string;
}

/**
 * `GET /api/v1/cua/status` 的 data（也由 CuaGateway.status() 返回）。
 * `permissions` 为各系统权限的当前状态（null = 未知/未探测）；顶层 `accessibility` 保留兼容（= permissions.accessibility）。
 */
export interface CuaStatusView {
  enabled: boolean;
  route: CuaRoute;
  helper: boolean;
  accessibility: boolean | null;
  llmConfigured: boolean;
  asrReady: boolean;
  screenStream?: boolean;
  reason?: string;
  permissions?: {
    accessibility: boolean | null;
    screen_recording: boolean | null;
    post_events: boolean | null;
    input_monitoring: boolean | null;
    microphone?: boolean | null;
  };
  /** 后台模型坐标系（pixels / norm1000），桌宠/覆盖层无需关心；调试面板显示用。 */
  planner?: { endpoint: string; model: string };
}

  openAudioSession(onEvent: (event: CuaEvent) => void, options?: CuaAudioSessionOptions): CuaAudioSession;
  /** 当前配置的路线与可用性（桌宠据此决定开哪条路）。实现可以异步刷新权限状态后再返回。 */
  status(): CuaStatusView | Promise<CuaStatusView>;
  /** 订阅覆盖层事件（/ws/cua-overlay 转发给各覆盖层窗口）；返回取消订阅函数。 */
  subscribeOverlay?(onEvent: (event: CuaOverlayEvent) => void): () => void;
  /** 请求系统权限（辅助功能 / 录屏 / 输入监听 / 自动化…）：弹系统授权框并返回请求后的状态。 */
  requestPermissions?(which?: CuaPermission[]): Promise<CuaPermissionStatus>;
  /** 主动打开系统设置对应隐私面板（`x-apple.systempreferences:` URL 由实现调用系统命令）。 */
  openPermissionPane?(pane: CuaPermission): Promise<boolean>;
