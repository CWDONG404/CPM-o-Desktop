/**
 * 应用级接口 /api/v1/app（版本 / 更新 / 桌面动作）——挂在 index.ts，不进 routes.ts。
 *
 * - GET  /app/info                    版本 + 运行环境（数据目录、配置文件、日志、能否自动安装）
 * - GET  /app/update[?force=1]        检查更新（缓存 10 分钟；force 跳过缓存）
 * - POST /app/update/download         后台下载最新版到 ~/Downloads（先 .part，sha256 校验后改名）
 * - GET  /app/update/status           下载/安装进度
 * - POST /app/update/install {mode}   auto=换包并重启（仅 canAutoInstall，即 macOS）| open=打开安装包手动替换
 *                                     （macOS `open <dmg>`；Linux / Windows 没有通用的「打开安装包」，改为在文件管理器里显示安装包，
 *                                       回 action=reveal-installer；显示失败也回 200 + revealed=false + revealError 机器码与文件路径，界面让用户手动去找）
 * - GET  /app/update/cleanup          安装包善后：偏好 mode（ask|delete|keep）+ 刚装成功、等用户决定去留的安装包 pending
 * - POST /app/update/cleanup/mode {mode}             改偏好（delete=以后装成功自动删安装包；keep=保留不问；ask=每次问）
 * - POST /app/update/cleanup/resolve {action,remember?}  对 pending 的决定：delete|keep；remember=true 同时固化成偏好
 * - POST /app/open-external {url}     用系统默认浏览器/邮件打开（http/https/mailto）
 * - POST /app/open-system-settings {pane}  打开系统设置的固定面板（白名单：sound = 声音、camera = 摄像头权限、
 *                                     microphone = 麦克风权限，以及指令操作用的几个隐私面板；不收任意 URL）：macOS 走 x-apple.systempreferences、
 *                                     Windows 走 ms-settings（当前只有 sound / camera / microphone 有对应面板）；Linux 没有统一入口 → 409 app.platform_unsupported
 * - POST /app/reveal {target}         在文件管理器中显示 home|config|logs|data（macOS 访达 / Windows 资源管理器 / Linux xdg-open 打开所在目录）
 * - POST /app/save-download {filename,content,encoding?}  前端生成的文件落到 ~/Downloads（WKWebView 不支持 blob 下载）
 * - POST /app/quit                    优雅退出（exit 0，壳随之退出）
 * 写操作（download/install/cleanup 的两个 POST/open-external/open-system-settings/reveal/save-download/quit）仅桌面模式可用，否则 409。
 * 安装包善后的判定与文件删除在 app-update-cleanup.ts：install 时记下安装包，新版本启动（本路由创建）时 reconcile 一次。
 * 「交给系统打开」的各平台命令见 desktop-open.ts；打开类动作失败回 500 + msg = 机器码（@cpmo/protocol AppDesktopErrorCode），
 * 细节（命令、退出码、stderr）只进 sidecar 日志（stderr → desktop.log）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { Router, type Response } from 'express';
import { API_CODE, fail, ok, type AppDesktopErrorCode, type AppInstallOpenAction } from '@cpmo/protocol';
import {
  buildAppInfo,
  evaluateAutoInstall,
  loadVersionInfo,
  resolveAppEnvironment,
  type AppEnvironment,
  type AppVersionInfo,
  type AutoInstallVerdict,
} from './app-info';
import { InstallStepError, prepareAutoInstall, runCommand, spawnDetachedScript, type CommandRunner } from './app-install';
import {
  InstallerCleanup,
  InstallerCleanupConflictError,
  isInstallerCleanupMode,
  INSTALLER_CLEANUP_MODES,
  UPDATE_STATE_FILE_NAME,
} from './app-update-cleanup';
import { sanitizeFileName, UpdateConflictError, UpdateService } from './app-update';
import { HTTP_BAD_REQUEST, HTTP_CONFLICT } from './constants';
import { createSystemOpener, type Launcher, type SystemOpenResult } from './desktop-open';

export type RevealTarget = 'home' | 'config' | 'logs' | 'data';

export interface AppRoutesOptions {
  environment?: AppEnvironment;
  version?: AppVersionInfo;
  updates?: UpdateService;
  /** 安装包善后（测试注入；缺省落在 <home>/update-state.json）。 */
  cleanup?: InstallerCleanup;
  /** 系统命令执行器（macOS 的 open/hdiutil/codesign…；测试注入）。 */
  run?: CommandRunner;
  /** Linux / Windows 「交给系统打开」的 detached 启动器（xdg-open / explorer.exe / rundll32；测试注入）。 */
  launch?: Launcher;
  /** 平台（缺省 process.platform；测试注入）：决定「交给系统打开」用哪套命令、系统设置面板、能否自动安装。 */
  platform?: string;
  /** 打开类动作失败细节的日志出口（缺省写 stderr，桌面版落 desktop.log）。 */
  logError?: (line: string) => void;
  /** detached 起换包脚本（测试注入）。 */
  spawnDetached?: (script: string) => void;
  /** 退出请求（桌面入口的优雅退出；缺省 process.exit）。 */
  requestQuit?: (code: number) => void;
  /** 自动安装前置判断（测试注入；缺省按 environment 现场判定）。 */
  evaluateInstall?: () => AutoInstallVerdict;
  /** 响应发出后多久执行退出（ms；让响应先落到前端）。 */
  quitDelayMs?: number;
}

/** 可被 open-external 打开的协议（其余一律拒：file:/javascript:/自定义 scheme 都可能被滥用）。 */
const EXTERNAL_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'mailto:']);
const REVEAL_TARGETS: readonly RevealTarget[] = ['home', 'config', 'logs', 'data'];
/**
 * open-system-settings 的面板白名单（固定 URL，前端只传面板名）：自定义 scheme 不进 open-external，
 * 这里只放行写死的几条。x-apple.systempreferences 的扩展名写法 macOS 13 起可用（桌面客户端最低 13.0）。
 */
export const SYSTEM_SETTINGS_PANES: Readonly<Record<string, string>> = {
  sound: 'x-apple.systempreferences:com.apple.Sound-Settings.extension',
  // 摄像头（拍照 / 画面共享）：系统拒过一次后不再弹授权窗，只能来这里打开
  camera: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera',
  // 指令操作所需的隐私权限面板（用户拒绝系统授权弹窗后指路）
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  screen_recording: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  input_monitoring: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent',
  // 麦克风（语音会话 / 录音）：权限被系统拒过一次后不再弹授权窗，只能来这里打开
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  apple_events: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation',
};
/** Windows 的同名面板（ms-settings: URI，Windows 10/11 通用）。Linux 没有跨桌面环境的统一入口，不提供。 */
export const SYSTEM_SETTINGS_PANES_WIN32: Readonly<Record<string, string>> = {
  sound: 'ms-settings:sound',
  camera: 'ms-settings:privacy-webcam',
  microphone: 'ms-settings:privacy-microphone',
};

/** 平台对应的系统设置面板表（没有 = 本平台不支持打开系统设置）。 */
export function systemSettingsPanes(platform: string): Readonly<Record<string, string>> | undefined {
  if (platform === 'darwin') return SYSTEM_SETTINGS_PANES;
  if (platform === 'win32') return SYSTEM_SETTINGS_PANES_WIN32;
  return undefined;
}
const MSG_DESKTOP_ONLY = '仅桌面客户端可用（当前为源码/服务端运行）';
const DEFAULT_QUIT_DELAY_MS = 300;

function conflict(res: Response, message: string): void {
  res.status(HTTP_CONFLICT).json(fail(message, API_CODE.CONFLICT));
}

function badRequest(res: Response, message: string): void {
  res.status(HTTP_BAD_REQUEST).json(fail(message, API_CODE.BAD_REQUEST));
}

function internal(res: Response, error: unknown): void {
  res.status(500).json(fail(error instanceof Error ? error.message : String(error), API_CODE.INTERNAL));
}

/** 打开类动作失败：500 + msg = 机器码（界面按码渲染）。 */
function openFailed(res: Response, code: AppDesktopErrorCode): void {
  res.status(500).json(fail(code, API_CODE.INTERNAL));
}

/** 目标目录下不重名的文件路径（name.ext → name (1).ext …）。 */
export function uniqueFilePath(dir: string, fileName: string): string {
  const ext = path.extname(fileName);
  const stem = fileName.slice(0, fileName.length - ext.length) || 'download';
  let candidate = path.join(dir, fileName);
  for (let index = 1; fs.existsSync(candidate); index++) candidate = path.join(dir, `${stem} (${index})${ext}`);
  return candidate;
}

export function createAppRouter(options: AppRoutesOptions = {}): Router {
  const environment = options.environment ?? resolveAppEnvironment();
  const version = options.version ?? loadVersionInfo({ resourcesDir: environment.resourcesDir });
  const updates =
    options.updates ??
    new UpdateService({
      currentVersion: version.version,
      base: environment.updateBase,
      downloadsDir: environment.downloadsDir,
      // 桌面包：构建写进 app-version.json 的渠道；源码运行是 'source'，UpdateService 会回落本机推导（depotChannel）
      channel: version.channel,
    });
  const cleanup =
    options.cleanup ??
    new InstallerCleanup({
      stateFile: path.join(environment.home, UPDATE_STATE_FILE_NAME),
      currentVersion: version.version,
      downloadsDir: environment.downloadsDir,
      logFile: path.join(environment.logsDir, 'update.log'),
    });
  // 新版本首次启动：上一版留下的安装包按偏好处理（只在桌面模式；源码运行没有安装一说）
  if (environment.desktop) cleanup.reconcile();
  const run = options.run ?? runCommand;
  const platform = options.platform ?? process.platform;
  const logError = options.logError ?? ((line: string) => void process.stderr.write(`[app] ${line}\n`));
  const openWithSystem = createSystemOpener({ platform, run, ...(options.launch !== undefined ? { launch: options.launch } : {}) });
  /** 交给系统打开；失败把细节记进日志（动作名 + 机器码 + 命令细节），结果原样回给调用方。 */
  const systemOpen = async (action: string, kind: Parameters<typeof openWithSystem>[0], target: string): Promise<SystemOpenResult> => {
    const result = await openWithSystem(kind, target);
    if (!result.ok) logError(`${action} 失败（${result.code}）：${result.detail}`);
    return result;
  };
  const spawnDetached = options.spawnDetached ?? spawnDetachedScript;
  const requestQuit = options.requestQuit ?? ((code: number) => process.exit(code));
  const quitDelayMs = options.quitDelayMs ?? DEFAULT_QUIT_DELAY_MS;
  const evaluateInstall =
    options.evaluateInstall ??
    (() => evaluateAutoInstall({ desktop: environment.desktop, platform, appPath: environment.appPath }));
  const scheduleQuit = (code: number): void => {
    setTimeout(() => requestQuit(code), quitDelayMs);
  };

  const router = Router();

  router.get('/info', (_req, res) => {
    res.json(ok(buildAppInfo(version, environment, evaluateInstall())));
  });

  router.get('/update', (req, res) => {
    const force = req.query.force === '1' || req.query.force === 'true';
    updates
      .check(force)
      .then((result) => res.json(ok(result)))
      .catch((error: unknown) => internal(res, error));
  });

  router.get('/update/status', (_req, res) => {
    res.json(ok(updates.status()));
  });

  router.post('/update/download', (_req, res) => {
    if (!environment.desktop) {
      conflict(res, MSG_DESKTOP_ONLY);
      return;
    }
    updates
      .startDownload()
      .then((status) => res.json(ok(status)))
      .catch((error: unknown) => {
        if (error instanceof UpdateConflictError) conflict(res, error.message);
        else internal(res, error);
      });
  });

  router.post('/update/install', (req, res) => {
    if (!environment.desktop) {
      conflict(res, MSG_DESKTOP_ONLY);
      return;
    }
    const mode = (req.body as { mode?: unknown } | undefined)?.mode;
    if (mode !== 'auto' && mode !== 'open') {
      badRequest(res, "mode 必须是 'auto' 或 'open'");
      return;
    }
    const ready = updates.readyDownload();
    if (ready === undefined) {
      conflict(res, '安装包尚未下载完成（先「下载更新」）');
      return;
    }
    if (updates.status().state === 'installing') {
      conflict(res, '正在安装，请稍候');
      return;
    }
    void (async () => {
      let fallbackReason: string | undefined;
      let fallbackCode: string | undefined;
      if (mode === 'auto') {
        const verdict = evaluateInstall();
        if (!verdict.canAutoInstall) {
          fallbackReason = verdict.reason ?? '当前环境不支持自动安装';
          fallbackCode = verdict.code;
        } else if (environment.appPath !== null) {
          updates.markInstalling();
          try {
            const { script } = await prepareAutoInstall({
              dmg: ready.file,
              version: ready.version,
              appPath: environment.appPath,
              logsDir: environment.logsDir,
              waitPids: [process.pid, environment.shellPid].filter(
                (pid): pid is number => pid !== null,
              ),
              run,
            });
            spawnDetached(script);
            cleanup.remember({ file: ready.file, version: ready.version, mode: 'auto' });
            res.json(
              ok({
                mode: 'auto' as const,
                restarting: true,
                message: `新版本 ${ready.version} 已就位，CPM-o Desktop 即将退出并自动重新打开`,
              }),
            );
            // 响应先落到前端，再优雅退出（exit 0 → 壳跟着退出 → 换包脚本接手）
            scheduleQuit(0);
            return;
          } catch (error) {
            updates.markReady();
            fallbackReason = error instanceof InstallStepError ? error.message : String(error);
          }
        }
      }
      if (platform !== 'darwin') {
        // Linux / Windows：没有通用的「打开安装包」（Windows 的 .exe / Linux 的压缩包各有各的装法），在文件管理器里显示它，
        // 让用户退出本应用后手动安装。显示不出来也不算失败：回 200 + revealed=false + 机器码 + 文件路径，界面照样给出路径。
        const revealed = await systemOpen('显示安装包', 'reveal', ready.file);
        cleanup.remember({ file: ready.file, version: ready.version, mode: 'open' });
        res.json(
          ok({
            mode: 'open' as const,
            restarting: false,
            action: 'reveal-installer' satisfies AppInstallOpenAction,
            file: ready.file,
            revealed: revealed.ok,
            ...(!revealed.ok ? { revealError: revealed.code } : {}),
            ...(fallbackReason !== undefined ? { fallbackReason } : {}),
            ...(fallbackCode !== undefined ? { fallbackCode } : {}),
          }),
        );
        return;
      }
      const opened = await run('open', [ready.file], { timeoutMs: 15_000 });
      if (opened.code !== 0) {
        internal(res, new Error(`打开安装包失败：${opened.stderr.trim() || `退出码 ${opened.code}`}`));
        return;
      }
      cleanup.remember({ file: ready.file, version: ready.version, mode: 'open' });
      res.json(
        ok({
          mode: 'open' as const,
          restarting: false,
          action: 'open-installer' satisfies AppInstallOpenAction,
          file: ready.file,
          message: '已打开安装包：请先退出 CPM-o Desktop，再把新版本拖进「应用程序」替换旧版',
          ...(fallbackReason !== undefined ? { fallbackReason } : {}),
          ...(fallbackCode !== undefined ? { fallbackCode } : {}),
        }),
      );
    })().catch((error: unknown) => {
      updates.markReady();
      if (!res.headersSent) internal(res, error);
    });
  });

  router.get('/update/cleanup', (_req, res) => {
    res.json(ok(cleanup.status()));
  });

  router.post('/update/cleanup/mode', (req, res) => {
    if (!environment.desktop) {
      conflict(res, MSG_DESKTOP_ONLY);
      return;
    }
    const mode = (req.body as { mode?: unknown } | undefined)?.mode;
    if (!isInstallerCleanupMode(mode)) {
      badRequest(res, `mode 必须是 ${INSTALLER_CLEANUP_MODES.join(' / ')} 之一`);
      return;
    }
    try {
      res.json(ok(cleanup.setMode(mode)));
    } catch (error) {
      internal(res, error);
    }
  });

  router.post('/update/cleanup/resolve', (req, res) => {
    if (!environment.desktop) {
      conflict(res, MSG_DESKTOP_ONLY);
      return;
    }
    const body = (req.body ?? {}) as { action?: unknown; remember?: unknown };
    if (body.action !== 'delete' && body.action !== 'keep') {
      badRequest(res, "action 必须是 'delete' 或 'keep'");
      return;
    }
    if (body.remember !== undefined && typeof body.remember !== 'boolean') {
      badRequest(res, 'remember 必须是布尔值');
      return;
    }
    try {
      const result = cleanup.resolve(body.action, body.remember === true);
      res.json(ok({ ...result, ...cleanup.status() }));
    } catch (error) {
      if (error instanceof InstallerCleanupConflictError) conflict(res, error.message);
      else internal(res, error);
    }
  });

  router.post('/open-external', (req, res) => {
    if (!environment.desktop) {
      conflict(res, MSG_DESKTOP_ONLY);
      return;
    }
    const raw = (req.body as { url?: unknown } | undefined)?.url;
    let url: URL;
    try {
      if (typeof raw !== 'string' || raw.trim() === '') throw new Error('empty');
      url = new URL(raw.trim());
    } catch {
      badRequest(res, 'url 必须是完整地址（http/https/mailto）');
      return;
    }
    if (!EXTERNAL_PROTOCOLS.has(url.protocol)) {
      badRequest(res, `不支持的协议：${url.protocol}（仅 http/https/mailto）`);
      return;
    }
    systemOpen('打开外链', 'url', url.href)
      .then((result) => {
        if (!result.ok) openFailed(res, result.code);
        else res.json(ok({ opened: true, url: url.href }));
      })
      .catch((error: unknown) => internal(res, error));
  });

  router.post('/open-system-settings', (req, res) => {
    if (!environment.desktop) {
      conflict(res, MSG_DESKTOP_ONLY);
      return;
    }
    const pane = (req.body as { pane?: unknown } | undefined)?.pane;
    // 白名单按 macOS 的面板名校验（各平台面板名一致），平台不支持再回 409
    if (typeof pane !== 'string' || !Object.hasOwn(SYSTEM_SETTINGS_PANES, pane)) {
      badRequest(res, `pane 必须是 ${Object.keys(SYSTEM_SETTINGS_PANES).join(' / ')} 之一`);
      return;
    }
    const panes = systemSettingsPanes(platform);
    const url = panes !== undefined && Object.hasOwn(panes, pane) ? panes[pane] : undefined;
    if (url === undefined) {
      res.status(HTTP_CONFLICT).json(fail('app.platform_unsupported' satisfies AppDesktopErrorCode, API_CODE.CONFLICT));
      return;
    }
    systemOpen('打开系统设置', 'url', url)
      .then((result) => {
        if (!result.ok) openFailed(res, result.code);
        else res.json(ok({ opened: true, pane }));
      })
      .catch((error: unknown) => internal(res, error));
  });

  router.post('/reveal', (req, res) => {
    if (!environment.desktop) {
      conflict(res, MSG_DESKTOP_ONLY);
      return;
    }
    const target = (req.body as { target?: unknown } | undefined)?.target;
    if (typeof target !== 'string' || !REVEAL_TARGETS.includes(target as RevealTarget)) {
      badRequest(res, `target 必须是 ${REVEAL_TARGETS.join(' / ')} 之一`);
      return;
    }
    let kind: 'reveal' | 'path';
    let shown: string;
    if (target === 'config' && fs.existsSync(environment.configFile)) {
      kind = 'reveal';
      shown = environment.configFile;
    } else {
      // 配置文件还没建：退而打开它所在目录（open -R 对不存在的文件会失败）
      const dir =
        target === 'config'
          ? path.dirname(environment.configFile)
          : target === 'home'
            ? environment.home
            : target === 'logs'
              ? environment.logsDir
              : environment.dataDir;
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (error) {
        internal(res, error);
        return;
      }
      kind = 'path';
      shown = dir;
    }
    systemOpen('在文件管理器中显示', kind, shown)
      .then((result) => {
        if (!result.ok) openFailed(res, result.code);
        else res.json(ok({ revealed: shown }));
      })
      .catch((error: unknown) => internal(res, error));
  });

  router.post('/save-download', (req, res) => {
    if (!environment.desktop) {
      conflict(res, MSG_DESKTOP_ONLY);
      return;
    }
    const body = (req.body ?? {}) as { filename?: unknown; content?: unknown; encoding?: unknown; reveal?: unknown };
    if (typeof body.filename !== 'string' || typeof body.content !== 'string') {
      badRequest(res, 'filename 与 content 必须是字符串');
      return;
    }
    const encoding = body.encoding === 'base64' ? 'base64' : 'utf8';
    const name = sanitizeFileName(path.basename(body.filename)) || 'download';
    void (async () => {
      await fs.promises.mkdir(environment.downloadsDir, { recursive: true });
      const file = uniqueFilePath(environment.downloadsDir, name);
      await fs.promises.writeFile(file, Buffer.from(body.content as string, encoding), { flag: 'wx' });
      if (body.reveal === true) void systemOpen('显示下载的文件', 'reveal', file).catch(() => undefined);
      res.json(ok({ file }));
    })().catch((error: unknown) => internal(res, error));
  });

  router.post('/quit', (_req, res) => {
    if (!environment.desktop) {
      conflict(res, MSG_DESKTOP_ONLY);
      return;
    }
    res.json(ok({ quitting: true }));
    scheduleQuit(0);
  });

  return router;
}
