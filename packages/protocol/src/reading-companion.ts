/**
 * 浏览器伴读（reading-companion）：core 插件 ↔ 自研 Chrome 扩展的本地 WS 协议，以及管理面的状态 / 导出契约。
 * 设计说明见 docs/reading-companion.md。
 *
 * - 扩展连 `ws://127.0.0.1:<port>/?token=<token>`（只绑本机；令牌常量时间比较；Origin 只认浏览器扩展，无 Origin 的本机客户端凭令牌）；
 * - 元素一律用整数编号（content script 打的 `data-cpmo-block`），不用 CSS 选择器：小模型不用抄选择器，
 *   v4 工具调用的 XML 反序列化也不会被选择器里的 `> " [ =` 打回；
 * - 错误一律是机器码（ReadingCompanionErrorCode），给人看的话在界面 / 工具结果渲染处拼。
 */

/** 默认端口（只绑 127.0.0.1）。 */
export const READING_COMPANION_DEFAULT_PORT = 18931;
/** 配置 namespace。 */
export const READING_COMPANION_NAMESPACE = 'reading-companion';
/** 扩展协议版本（hello.version 带扩展自己的 manifest 版本，这里是帧格式版本）。 */
export const READING_COMPANION_PROTOCOL_VERSION = 1;
/** 导出目录名（写到下载目录下；重新导出写回同一目录，扩展页点「重新加载」即可）。 */
export const READING_COMPANION_EXPORT_DIR = 'cpmo-reading-companion';

/** WS 关闭码。 */
export const READING_COMPANION_CLOSE = {
  /** 令牌不对。 */
  badToken: 4001,
  /** 被新连接顶掉（单连接）。 */
  replaced: 4002,
  /** Origin 不是浏览器扩展（网页脚本连本机端口）。 */
  forbiddenOrigin: 4003,
} as const;

/** core → 扩展的命令。 */
export const READING_COMPANION_ACTIONS = [
  'page_read',
  'section_read',
  'highlight',
  'highlight_clear',
  'tour',
  'tour_control',
  'tour_state',
  'translate_apply',
  'translate_clear',
  'act',
  'tabs_list',
  'tab_activate',
  'goto',
] as const;
export type ReadingCompanionAction = (typeof READING_COMPANION_ACTIONS)[number];

/** 扩展 → core 的事件（只有用户点按钮与页面跳转才发；模型驱动的翻页不回发，防回环）。 */
export const READING_COMPANION_EVENT_NAMES = ['tour_step', 'tour_end', 'highlight_ack', 'page_changed'] as const;
export type ReadingCompanionEventName = (typeof READING_COMPANION_EVENT_NAMES)[number];

/** 扩展执行失败的机器码（扩展回 result.ok=false 时带）。 */
export const READING_COMPANION_EXTENSION_ERROR_CODES = [
  'no_active_tab',
  'restricted_page',
  'block_not_found',
  'no_tour',
  'bad_args',
  'unknown_action',
  'script_error',
] as const;
export type ReadingCompanionExtensionErrorCode = (typeof READING_COMPANION_EXTENSION_ERROR_CODES)[number];

/** core 侧请求失败的机器码（含扩展回的）。 */
export const READING_COMPANION_ERROR_CODES = [
  /** 总开关关着。 */
  'disabled',
  /** 扩展从没连上（或很久没在线）。 */
  'not_connected',
  /** 扩展近期在线、此刻正在重连（MV3 service worker 被回收），宽限期内没回来。 */
  'reconnecting',
  /** 扩展没在时限内回结果（注意：命令可能已经生效）。 */
  'timeout',
  /** 请求途中连接断了。 */
  'disconnected',
  /** 发送失败。 */
  'send_failed',
  ...READING_COMPANION_EXTENSION_ERROR_CODES,
] as const;
export type ReadingCompanionErrorCode = (typeof READING_COMPANION_ERROR_CODES)[number];

// ─────────────────────────────────────────────────────────────
// WS 帧
// ─────────────────────────────────────────────────────────────

export interface ReadingCompanionHelloFrame {
  type: 'hello';
  /** 扩展 manifest 版本。 */
  version?: string;
  /** 帧格式版本（READING_COMPANION_PROTOCOL_VERSION）。 */
  protocol?: number;
  ua?: string;
}

export interface ReadingCompanionPingFrame {
  type: 'ping';
}

export interface ReadingCompanionCommandFrame {
  type: 'cmd';
  id: number;
  action: ReadingCompanionAction;
  args: Record<string, unknown>;
}

export interface ReadingCompanionResultFrame {
  type: 'result';
  id: number;
  ok: boolean;
  data?: unknown;
  error?: { code: string; message?: string };
}

export interface ReadingCompanionEventFrame {
  type: 'event';
  name: ReadingCompanionEventName;
  data?: Record<string, unknown>;
}

export type ReadingCompanionExtensionFrame =
  | ReadingCompanionHelloFrame
  | ReadingCompanionPingFrame
  | ReadingCompanionResultFrame
  | ReadingCompanionEventFrame;

// ─────────────────────────────────────────────────────────────
// 命令结果（扩展回的 data 形状；core 侧做防御性归一化）
// ─────────────────────────────────────────────────────────────

/** 页面模块（内容区块）：编号 + 标题 + 正文开头。 */
export interface ReadingCompanionBlock {
  block: number;
  heading: string;
  text: string;
}

/** 可操作元素（page_read{interactive:true} 才带）。 */
export interface ReadingCompanionControl {
  block: number;
  tag: string;
  type: string;
  text: string;
}

export interface ReadingCompanionPageRead {
  title: string;
  url: string;
  /** 内容模块（≤20）。 */
  blocks: ReadingCompanionBlock[];
  /** 正文主区里的段落级元素个数（长文伴读用 section_read 逐段取）。 */
  paragraphs: number;
  /** 页面语言（<html lang>）。 */
  lang?: string;
  interactive?: ReadingCompanionControl[];
}

export interface ReadingCompanionSectionItem {
  block: number;
  /** p / li / blockquote / pre / figcaption / h1-h4。 */
  tag: string;
  text: string;
}

export interface ReadingCompanionSectionRead {
  /** 容器编号（缺省 = 正文主区）。 */
  root?: number;
  /** 本次返回的起点（offset）。 */
  offset: number;
  /** 容器里段落总数。 */
  total: number;
  items: ReadingCompanionSectionItem[];
  /** 机器码提示：short_page = 整页正文段落很少（页面可能只有开头部分）。 */
  note?: 'short_page';
}

export interface ReadingCompanionTourStep {
  block?: number;
  text?: string;
  note?: string;
}

/** tour / tour_control / tour_state 的结果。 */
export interface ReadingCompanionTourState {
  active: boolean;
  index?: number;
  total?: number;
  block?: number;
  note?: string;
  /** tour_control end 之后。 */
  ended?: boolean;
}

export interface ReadingCompanionTab {
  id: number;
  title: string;
  url: string;
  active: boolean;
}

/** 扩展事件（插件分发给 interaction-bridge 等订阅方）。 */
export type ReadingCompanionEvent =
  | { name: 'tour_step'; index: number; total: number; block?: number; note: string }
  | { name: 'tour_end' }
  | { name: 'highlight_ack' }
  | { name: 'page_changed'; url: string }
  /** 插件自己发的：扩展（重）连上。 */
  | { name: 'connected'; browser: string };

// ─────────────────────────────────────────────────────────────
// 管理面（admin-server ↔ 界面）
// ─────────────────────────────────────────────────────────────

/** 监听失败的机器码。 */
export type ReadingCompanionListenError = 'port_in_use' | 'listen_failed';

/** GET /reading-companion/status。 */
export interface ReadingCompanionStatus {
  /** 总开关（reading-companion.enabled）。 */
  enabled: boolean;
  /** WS 服务是否在监听。 */
  listening: boolean;
  port: number;
  /** 扩展此刻在线。 */
  connected: boolean;
  /** 扩展最近 10 分钟内在线过（断线重连窗口里仍算「装着」）。 */
  recentlyAlive: boolean;
  /** 扩展 hello 带的浏览器 UA 摘要。 */
  browser?: string;
  /** 扩展 manifest 版本。 */
  extensionVersion?: string;
  /** 监听失败原因（端口被占会每 30 s 自动重试）。 */
  listenError?: ReadingCompanionListenError;
  /** 令牌已生成（首次启用时自动生成）。 */
  tokenConfigured: boolean;
  /** 最近一次收到扩展消息的时刻（epoch ms）。 */
  lastSeenAt?: number;
}

/** POST /reading-companion/extension/export 的结果。 */
export interface ReadingCompanionExportResult {
  /** 写出的扩展目录（绝对路径）。 */
  path: string;
  port: number;
}

/** 导出失败的机器码（admin-server 回 fail(msg=code)）。 */
export type ReadingCompanionExportErrorCode = 'reading_companion.disabled' | 'reading_companion.export_failed' | 'reading_companion.not_wired';

/** core → admin-server 的网关（createReadingCompanionGateway）。 */
export interface ReadingCompanionGateway {
  status(): ReadingCompanionStatus;
  /** 写出扩展（端口 / 令牌写进 config.js）；总开关关着抛 ReadingCompanionDisabledError 语义的错误（code=disabled）。 */
  exportExtension(destDir: string): ReadingCompanionExportResult;
}
