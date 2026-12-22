/**
 * 桌面动作「交给系统打开」的跨平台实现（/api/v1/app 的 open-external / open-system-settings / reveal / save-download 的 reveal，
 * 以及更新安装 open 模式在非 macOS 上的「在文件管理器中显示安装包」）。
 *
 * 三种动作：
 * - url：用系统默认程序打开网址 / 自定义 scheme（浏览器、邮件、系统设置面板）；
 * - path：打开一个目录（文件管理器）；
 * - reveal：在文件管理器里显示一个文件（能选中就选中）。
 *
 * 各平台用的命令：
 * | 平台     | url                                          | path              | reveal                                   |
 * |----------|----------------------------------------------|-------------------|------------------------------------------|
 * | macOS    | `open <url>`                                 | `open <dir>`      | `open -R <file>`                         |
 * | Linux    | `xdg-open <url>`                             | `xdg-open <dir>`  | `xdg-open <所在目录>`（没有通用的「选中」） |
 * | Windows  | `rundll32.exe url.dll,FileProtocolHandler <url>` | `explorer.exe <dir>` | `explorer.exe /select,"<file>"`       |
 *
 * 等待策略：
 * - macOS 的 open 立即返回、退出码可信：照旧经 CommandRunner 跑完（15 秒超时），退出码非 0 = 失败；
 * - Linux / Windows 用 detached 起、不等它跑完：xdg-open 在没有桌面环境的机器上会前台拉起浏览器并一直等到浏览器关掉，
 *   若照 macOS 那样等退出再超时 SIGKILL，会把用户刚打开的浏览器一起杀掉——这里只等 LAUNCH_GRACE_MS：
 *   期间退出就看退出码（xdg-open 的退出码可信；Windows 的 explorer.exe 成功也常回 1、rundll32 不报错，所以 Windows 不看退出码），
 *   到点还在跑就当已经打开、放手（unref）。命令不存在（ENOENT）= app.opener_unavailable。
 * 失败一律回机器码（@cpmo/protocol AppDesktopErrorCode），排障细节（stderr / 退出码 / errno）放 detail 进日志，不拼给用户的人话。
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import type { AppDesktopErrorCode } from '@cpmo/protocol';
import type { CommandRunner } from './app-install';

export type SystemOpenKind = 'url' | 'path' | 'reveal';

export type SystemOpenResult = { ok: true } | { ok: false; code: AppDesktopErrorCode; detail: string };

export type SystemOpener = (kind: SystemOpenKind, target: string) => Promise<SystemOpenResult>;

/** detached 起一个命令后的结局。 */
export type LaunchOutcome =
  | { kind: 'exited'; code: number | null; signal: NodeJS.Signals | null }
  | { kind: 'running' }
  | { kind: 'spawn-error'; errno: string | undefined; message: string };

export interface LaunchOptions {
  /** Windows：参数原样拼进命令行、不加引号（explorer.exe 的 `/select,"<file>"` 必须这样传）。 */
  verbatim?: boolean;
  /** 等它退出的最长时间（缺省 LAUNCH_GRACE_MS）；到点还在跑就当已经打开、放手。 */
  graceMs?: number;
}

/** detached 起一个命令（测试注入）。 */
export type Launcher = (command: string, args: readonly string[], options?: LaunchOptions) => Promise<LaunchOutcome>;

/** 非 macOS 上等「打开」命令退出的时间（xdg-open / explorer 正常都在 1 秒内退出）。 */
export const LAUNCH_GRACE_MS = 3_000;
/** xdg-open 的退出码 3：A required tool could not be found（xdg-utils 手册）。 */
const XDG_OPEN_TOOL_MISSING = 3;
/** macOS open 的超时（与历来一致）。 */
const OPEN_TIMEOUT_MS = 15_000;

/** 默认启动器：detached + stdio ignore（本进程退出不连带它），等 graceMs 看结局，到点 unref 放手。 */
export const launchDetached: Launcher = (command, args, options = {}) =>
  new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (outcome: LaunchOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(outcome);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, [...args], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        windowsVerbatimArguments: options.verbatim === true,
      });
    } catch (error) {
      // 同步抛（如参数非法）：同样折叠成 spawn-error，不往外抛
      const err = error as NodeJS.ErrnoException;
      settle({ kind: 'spawn-error', errno: err.code, message: err.message });
      return;
    }
    child.once('error', (error: NodeJS.ErrnoException) => settle({ kind: 'spawn-error', errno: error.code, message: error.message }));
    child.once('exit', (code, signal) => settle({ kind: 'exited', code, signal }));
    timer = setTimeout(() => {
      child.unref();
      settle({ kind: 'running' });
    }, options.graceMs ?? LAUNCH_GRACE_MS);
    timer.unref?.();
  });

/** 命令行的 Windows 形态：`/select,"C:\a b\file"`（explorer 自己解析逗号后的引号，Node 的自动加引号会把整段包起来、explorer 认不出）。 */
export function windowsSelectArgument(file: string): string {
  return `/select,"${file}"`;
}

export interface SystemOpenerOptions {
  platform?: string;
  /** macOS 的 open 走它（测试注入假执行器，断言 command/args）。 */
  run: CommandRunner;
  /** Linux / Windows 走它（缺省 launchDetached）。 */
  launch?: Launcher;
}

function launchResult(outcome: LaunchOutcome, honorExitCode: boolean, command: string): SystemOpenResult {
  if (outcome.kind === 'spawn-error') {
    return outcome.errno === 'ENOENT'
      ? { ok: false, code: 'app.opener_unavailable', detail: `${command}：${outcome.message}` }
      : { ok: false, code: 'app.opener_failed', detail: `${command}：${outcome.message}` };
  }
  if (outcome.kind === 'exited' && honorExitCode && outcome.code !== 0) {
    return {
      ok: false,
      code: 'app.opener_failed',
      detail: `${command} 退出码 ${outcome.code ?? '无'}${outcome.signal !== null ? `（信号 ${outcome.signal}）` : ''}`,
    };
  }
  return { ok: true };
}

/** 按平台组一个「交给系统打开」的函数（不抛异常：失败都在返回值里）。 */
export function createSystemOpener(options: SystemOpenerOptions): SystemOpener {
  const platform = options.platform ?? process.platform;
  const launch = options.launch ?? launchDetached;
  const run = options.run;

  if (platform === 'darwin') {
    return async (kind, target) => {
      const args = kind === 'reveal' ? ['-R', target] : [target];
      try {
        const result = await run('open', args, { timeoutMs: OPEN_TIMEOUT_MS });
        if (result.code === 0) return { ok: true };
        const detail = `open ${args.join(' ')}：${result.stderr.trim() || `退出码 ${result.code}`}`;
        // runCommand 把 spawn 失败折叠成 code=-1 + stderr=error.message
        return /ENOENT/.test(result.stderr) && result.code === -1
          ? { ok: false, code: 'app.opener_unavailable', detail }
          : { ok: false, code: 'app.opener_failed', detail };
      } catch (error) {
        return { ok: false, code: 'app.opener_failed', detail: error instanceof Error ? error.message : String(error) };
      }
    };
  }

  if (platform === 'win32') {
    return async (kind, target) => {
      // explorer.exe 成功时也常回 1、rundll32 不回报错：Windows 只认「起没起得来」，不看退出码
      if (kind === 'url') {
        const command = 'rundll32.exe';
        return launchResult(await launch(command, ['url.dll,FileProtocolHandler', target]), false, command);
      }
      const command = 'explorer.exe';
      const outcome =
        kind === 'reveal'
          ? await launch(command, [windowsSelectArgument(path.win32.resolve(target))], { verbatim: true })
          : await launch(command, [path.win32.resolve(target)]);
      return launchResult(outcome, false, command);
    };
  }

  // Linux 及其它类 Unix：xdg-open（没有通用的「在文件管理器里选中某个文件」，reveal 打开所在目录）
  return async (kind, target) => {
    const command = 'xdg-open';
    const arg = kind === 'reveal' ? path.dirname(target) : target;
    const outcome = await launch(command, [arg]);
    // xdg-open 退出码 3 = 「找不到所需工具」（没有桌面环境 / 没装任何浏览器、文件管理器）：与命令本身不存在同一类
    if (outcome.kind === 'exited' && outcome.code === XDG_OPEN_TOOL_MISSING) {
      return { ok: false, code: 'app.opener_unavailable', detail: `${command} 退出码 ${outcome.code}（找不到用来打开的程序）` };
    }
    return launchResult(outcome, true, command);
  };
}
