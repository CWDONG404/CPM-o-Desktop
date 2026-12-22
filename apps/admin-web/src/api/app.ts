/**
 * 应用级接口 /api/v1/app（版本 / 更新 / 桌面动作）的类型化客户端。
 * 契约见 packages/admin-server/src/routes-app.ts；类型只在这里定义（不进 types/api.ts）。
 * 安装包善后（/app/update/cleanup 三个接口）的判定与文件删除契约在 packages/admin-server/src/app-update-cleanup.ts 文件头。
 */
import type { AppDesktopErrorCode, AppInstallOpenAction, AutoInstallBlockedCode } from '@cpmo/protocol';
import { apiGet, apiPost } from './http';

/** 桌面壳的外观能力（契约 v1：壳注入 CPM_DESKTOP_SHELL_FEATURES；不是此刻状态——此刻状态看 window.__CPM_SHELL_APPEARANCE__）。 */
export interface AppShellInfo {
  /** 原样能力列表，如 ['appearance-v1', 'material=liquid-glass', 'titlebar=overlay']。 */
  features: string[];
  /** 本机能上的原生材质。 */
  material: 'liquid-glass' | 'vibrancy' | 'mica' | 'acrylic' | 'none';
  titlebarOverlay: boolean;
  /**
   * 壳在本机能否打开 WKWebView 原生玻璃开关（壳能力 native-glass：macOS 26+）；老后端没有这个字段。
   * 这是能力，不是此刻状态——此刻开没开看 useAppearance().nativeGlass（壳注入的 __CPM_SHELL_APPEARANCE__.nativeGlass）。
   */
  nativeGlass?: boolean;
}

/** GET /app/info。 */
export interface AppInfo {
  product: string;
  version: string;
  commit: string;
  builtAt: string;
  /** 发布渠道（桌面包 = depot 渠道名，Go 风格 GOOS-GOARCH：darwin-arm64 / darwin-amd64 / linux-amd64 / windows-amd64；源码运行 = source）。 */
  channel: string;
  /** 是否在桌面客户端里运行。 */
  desktop: boolean;
  platform: string;
  arch: string;
  node: string;
  home: string;
  dataDir: string;
  configFile: string;
  configFileExists: boolean;
  logFile: string | null;
  appPath: string | null;
  /** 桌面壳外观能力（浏览器 / 源码运行 / 旧壳为 null 或缺省）。 */
  shell?: AppShellInfo | null;
  /** 更新源基地址；**空串 = 没有配置更新源**，界面隐藏「检查更新」。 */
  updateBase: string;
  /** 产品首页；**空串 / 缺省 = 没有这个入口**，界面隐藏该链接（不内置兜底地址）。 */
  homepageUrl?: string;
  /** 用户指南；**空串 / 缺省 = 没有这个入口**，界面隐藏该链接（不内置兜底地址）。 */
  userGuideUrl?: string;
  canAutoInstall: boolean;
  /** 不能自动安装的原因（桌面壳原文；老后端只有它）。 */
  autoInstallBlockedReason?: string;
  /** 不能自动安装的机器码（新后端；platform-unsupported = Linux / Windows，界面改给手动安装指引）。 */
  autoInstallBlockedCode?: AutoInstallBlockedCode;
}

/** latest.json 解析后的发布信息（url 已转绝对地址）。 */
export interface AppLatestRelease {
  version: string;
  pubDate: string | null;
  notes: string;
  size: number | null;
  sha256: string;
  url: string;
}

/** GET /app/update。 */
export interface AppUpdateCheck {
  current: string;
  latest: AppLatestRelease | null;
  hasUpdate: boolean;
  checkedAt: string;
  source: string;
  error?: string;
}

export type AppUpdateState = 'idle' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error';

/** GET /app/update/status。 */
export interface AppUpdateStatus {
  state: AppUpdateState;
  version: string | null;
  received: number;
  total: number;
  file: string | null;
  error: string | null;
}

/** POST /app/update/install。 */
export interface AppInstallResult {
  mode: 'auto' | 'open';
  restarting: boolean;
  /** 桌面壳原文提示（macOS 的 auto / open-installer 有；reveal-installer 没有，界面按 action 渲染文案）。 */
  message?: string;
  file?: string;
  /**
   * open 模式实际做了什么（老后端缺省 = open-installer）：open-installer = 用系统打开了安装包（macOS）；
   * reveal-installer = 在文件管理器里显示了安装包（Linux / Windows，由用户手动安装）。
   */
  action?: AppInstallOpenAction;
  /** reveal-installer 时：文件管理器打开成功没有。 */
  revealed?: boolean;
  /** reveal-installer 且没打开时的机器码（按 messages.desktop.errors 渲染）。 */
  revealError?: AppDesktopErrorCode;
  /** 请求 auto 但回落到 open 的原因（桌面壳原文）。 */
  fallbackReason?: string;
  /** 回落原因的机器码（新后端）。 */
  fallbackCode?: AutoInstallBlockedCode;
}

/** 安装包善后偏好：ask=装成功后弹一次提示由用户决定；delete=装成功后直接删安装包；keep=保留不问。 */
export type AppInstallerCleanupMode = 'ask' | 'delete' | 'keep';

/** 刚装成功、等用户决定去留的安装包（GET /app/update/cleanup 的 pending；仅偏好=ask、版本对得上、文件还在时非 null）。 */
export interface AppPendingInstaller {
  /** 安装包绝对路径（在「下载」文件夹里）。 */
  file: string;
  /** 这份安装包装的是哪个版本（= 当前运行版本）。 */
  version: string;
  /** 记录时的文件大小（字节；服务端 stat 不到为 null）。 */
  size: number | null;
  /** 当时走的安装方式。 */
  mode: 'auto' | 'open';
  /** 点安装的时刻（ISO）。 */
  at: string;
}

/** GET /app/update/cleanup、POST /app/update/cleanup/mode。 */
export interface AppInstallerCleanup {
  mode: AppInstallerCleanupMode;
  pending: AppPendingInstaller | null;
}

/** POST /app/update/cleanup/resolve：处理结果 + 处理后的状态（pending 已清，mode 可能因 remember 变了）。 */
export interface AppInstallerCleanupResolve extends AppInstallerCleanup {
  action: 'delete' | 'keep';
  /** action=delete 时文件是否真删掉了（不在「下载」目录里 / 删失败为 false，服务端 update.log 有记录）。 */
  deleted: boolean;
  file: string | null;
}

export type AppRevealTarget = 'home' | 'config' | 'logs' | 'data';

export const APP_INFO_QUERY_KEY = ['app', 'info'] as const;
export const APP_UPDATE_STATUS_QUERY_KEY = ['app', 'update', 'status'] as const;
export const APP_UPDATE_CLEANUP_QUERY_KEY = ['app', 'update', 'cleanup'] as const;

export const fetchAppInfo = (): Promise<AppInfo> => apiGet('/app/info');
/** force=true 跳过服务端 10 分钟缓存（「检查更新」按钮用）。 */
export const checkAppUpdate = (force = false): Promise<AppUpdateCheck> => apiGet(`/app/update${force ? '?force=1' : ''}`);
export const startAppUpdateDownload = (): Promise<AppUpdateStatus> => apiPost('/app/update/download');
export const fetchAppUpdateStatus = (): Promise<AppUpdateStatus> => apiGet('/app/update/status');
export const installAppUpdate = (mode: 'auto' | 'open'): Promise<AppInstallResult> => apiPost('/app/update/install', { mode });
export const fetchInstallerCleanup = (): Promise<AppInstallerCleanup> => apiGet('/app/update/cleanup');
export const setInstallerCleanupMode = (mode: AppInstallerCleanupMode): Promise<AppInstallerCleanup> => apiPost('/app/update/cleanup/mode', { mode });
/** 对 pending 安装包的决定；remember=true 同时把 action 固化成偏好（以后不再问）。没有 pending 时服务端回 409。 */
export const resolvePendingInstaller = (action: 'delete' | 'keep', remember: boolean): Promise<AppInstallerCleanupResolve> =>
  apiPost('/app/update/cleanup/resolve', { action, remember });
export const openExternal = (url: string): Promise<{ opened: boolean; url: string }> => apiPost('/app/open-external', { url });
export const revealAppPath = (target: AppRevealTarget): Promise<{ revealed: string }> => apiPost('/app/reveal', { target });
export const quitApp = (): Promise<{ quitting: boolean }> => apiPost('/app/quit');
/** 前端生成的文件交给后端落到「下载」（WKWebView 不支持 blob/a[download] 下载）；reveal=true 落盘后在文件管理器里选中它。 */
export const saveDownload = (
  filename: string,
  content: string,
  encoding: 'utf8' | 'base64' = 'utf8',
  options: { reveal?: boolean } = {},
): Promise<{ file: string }> => apiPost('/app/save-download', { filename, content, encoding, ...(options.reveal === true ? { reveal: true } : {}) });

/** 管理面配置导出（脱敏 JSON 附件；由配置中心路由提供）。 */
export const CONFIG_EXPORT_URL = '/api/v1/config/export';
