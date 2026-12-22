/**
 * 跨平台起子进程的底座（macOS / Linux / Windows 共用；POSIX 上行为与改造前逐字一致）。
 *
 * - 可执行文件定位：POSIX 看执行位（X_OK）+ 普通文件；Windows 没有执行位（accessSync 的 X_OK 等同 F_OK），
 *   按 PATHEXT 补扩展名（`npx` → `npx.cmd`），且**不认无扩展名文件**——npm 在 Windows 上会在 `claude.cmd` 旁边再放一份
 *   给 Git Bash 用的 sh 脚本 `claude`，CreateProcess 起不了它；
 * - .cmd / .bat：Node ≥ 20.12.2（CVE-2024-27980）不带 shell 直接 spawn 批处理会**同步抛 EINVAL**。改经
 *   `cmd.exe /d /s /c ""<批处理>" <参数…>"` 起（windowsVerbatimArguments），参数先按 MSVCRT 规则加引号、再把 cmd 元字符
 *   转义两遍（npm 的 cmd-shim 经 %* 把参数再交给 cmd 解析一遍；思路同 cross-spawn，引号算法按 qntm.org/cmd 重写）。
 *   含换行 / NUL 的参数 cmd 无法原样传递、整行超过 8191 字符会被 cmd 截断——这两种明确拒绝（PlatformExecError），不起进程；
 * - 进程树终止：Windows 没有进程组，`child.kill()` 只结束直接子进程（经 cmd.exe 包一层时真正干活的 node 会成孤儿），
 *   改用 `taskkill /PID <pid> /T /F` 结束整棵树；
 * - 全部函数接受平台注入：测试不依赖真跑在 Windows 上。
 *
 * 面向人的说明集中在 PLATFORM_EXEC_MESSAGES（按错误码），调用点只拿 PlatformExecError（code + detail）。
 */
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

type Platform = NodeJS.Platform;

/** PATHEXT 缺省值（与 Windows 出厂值的可执行部分一致）。 */
export const WINDOWS_DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

/** cmd.exe 单条命令行上限（字符；超出会被截断）。 */
export const WINDOWS_CMD_MAX_CHARS = 8191;

/** taskkill 自身的超时（ms）：它只发结束请求，正常亚秒级。 */
const TASKKILL_TIMEOUT_MS = 10_000;

// ─── 错误码与文案（集中一处） ─────────────────────────────

export type PlatformExecErrorCode =
  /** 该功能依赖的系统工具在本平台没有（如 Windows 上的 ps / lsof）。 */
  | 'platform_unsupported'
  /** 经 cmd.exe 起批处理时参数含换行 / NUL（cmd 无法原样传递）。 */
  | 'batch_argument_unsupported'
  /** 经 cmd.exe 起批处理时整行超过 8191 字符。 */
  | 'command_line_too_long';

export interface PlatformExecErrorDetail {
  platform?: Platform;
  /** 涉及的功能 / 系统工具（如 'ps'）。 */
  feature?: string;
  /** 批处理文件路径。 */
  file?: string;
  /** 出问题的参数下标（从 0 起，不含可执行文件本身）。 */
  argIndex?: number;
  /** 命令行实际长度（字符）。 */
  length?: number;
}

/** 按错误码渲染的说明（中文成品句；与 core 其它执行器报错同一口吻）。 */
export const PLATFORM_EXEC_MESSAGES: Readonly<Record<PlatformExecErrorCode, (detail: PlatformExecErrorDetail) => string>> = {
  platform_unsupported: (d) => `当前系统（${d.platform ?? process.platform}）不支持${d.feature !== undefined ? `「${d.feature}」` : '该功能'}`,
  batch_argument_unsupported: (d) =>
    `第 ${(d.argIndex ?? 0) + 1} 个参数含换行，Windows 批处理（${d.file !== undefined ? path.win32.basename(d.file) : '.cmd/.bat'}）无法原样接收——请改用文件或标准输入传递`,
  command_line_too_long: (d) => `命令行过长（${d.length ?? '?'} 字符，Windows cmd 上限 ${WINDOWS_CMD_MAX_CHARS}）——请改用文件或标准输入传递`,
};

/** 平台相关的启动失败（命令未执行）：code 是机器契约，message 由 PLATFORM_EXEC_MESSAGES 渲染。 */
export class PlatformExecError extends Error {
  override name = 'PlatformExecError';
  constructor(
    readonly code: PlatformExecErrorCode,
    readonly detail: PlatformExecErrorDetail = {},
  ) {
    super(`[${code}] ${PLATFORM_EXEC_MESSAGES[code](detail)}`);
  }
}

// ─── 可执行文件定位 ─────────────────────────────────────

function pathFor(platform: Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** 名字里带目录分隔符（按路径直查，不扫 PATH）。 */
export function hasPathSeparator(file: string, platform: Platform = process.platform): boolean {
  return file.includes('/') || (platform === 'win32' && file.includes('\\'));
}

/** PATHEXT → 小写扩展名表（空 / 非法时用缺省值）。 */
export function windowsExecutableExtensions(pathext: string | undefined = process.env.PATHEXT): string[] {
  const parse = (value: string): string[] =>
    value
      .split(';')
      .map((ext) => ext.trim().toLowerCase())
      .filter((ext) => ext.length > 1 && ext.startsWith('.'));
  const list = parse(pathext ?? '');
  return [...new Set(list.length > 0 ? list : parse(WINDOWS_DEFAULT_PATHEXT))];
}

/** .cmd / .bat（Windows 上必须经 cmd.exe 起）。 */
export function isWindowsBatchFile(file: string): boolean {
  return /\.(?:cmd|bat)$/i.test(file);
}

/**
 * 某个名字 / 路径在本平台要试的候选文件：POSIX 原样；Windows 已带 PATHEXT 里的扩展名就原样，否则逐个补扩展名
 * （不试无扩展名的原名——见文件头）。
 */
export function executableCandidates(file: string, platform: Platform = process.platform, pathext?: string): string[] {
  if (platform !== 'win32') return [file];
  const exts = windowsExecutableExtensions(pathext);
  const ext = path.win32.extname(file).toLowerCase();
  if (ext !== '' && exts.includes(ext)) return [file];
  return exts.map((candidateExt) => `${file}${candidateExt}`);
}

/** 候选路径能不能直接执行：POSIX 要 X_OK 且是普通文件；Windows 只看是普通文件（扩展名由候选生成保证）。 */
export function isExecutableFile(candidate: string, platform: Platform = process.platform): boolean {
  try {
    if (platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export interface ExecutableLookupOptions {
  /** 缺省 process.platform。 */
  platform?: Platform;
  /** 要扫的 PATH 串（缺省 process.env.PATH）。 */
  envPath?: string;
  /** 仅 Windows：PATHEXT（缺省 process.env.PATHEXT）。 */
  pathext?: string;
  /** PATH 扫完后再找的目录（按顺序）。 */
  extraDirs?: readonly string[];
  /** 测试注入：候选是否可执行（缺省 isExecutableFile）。 */
  isExecutable?: (candidate: string) => boolean;
}

/**
 * 定位可执行文件：带目录分隔符的按路径直查（原样返回命中的候选，不做 resolve），否则依次扫 PATH 与 extraDirs。
 * 找不到 → undefined。
 */
export function resolveExecutable(bin: string, options: ExecutableLookupOptions = {}): string | undefined {
  if (bin === '') return undefined;
  const platform = options.platform ?? process.platform;
  const check = options.isExecutable ?? ((candidate: string) => isExecutableFile(candidate, platform));
  const candidates = (base: string): string[] => executableCandidates(base, platform, options.pathext ?? process.env.PATHEXT);
  if (hasPathSeparator(bin, platform)) return candidates(bin).find(check);
  const delimiter = platform === 'win32' ? ';' : ':';
  const join = pathFor(platform).join;
  const dirs = [...(options.envPath ?? process.env.PATH ?? '').split(delimiter), ...(options.extraDirs ?? [])];
  for (const raw of dirs) {
    // Windows 的 PATH 段偶尔带引号（"C:\Program Files\x"）
    const dir = platform === 'win32' ? raw.trim().replace(/^"(.*)"$/, '$1') : raw;
    if (dir === '') continue;
    for (const candidate of candidates(join(dir, bin))) if (check(candidate)) return candidate;
  }
  return undefined;
}

/** 环境变量表里的 PATH（Windows 上键名大小写不定：Path / PATH）。 */
export function envPathOf(env: Record<string, string | undefined>): string | undefined {
  if (env.PATH !== undefined) return env.PATH;
  const key = Object.keys(env).find((name) => name.toUpperCase() === 'PATH');
  return key !== undefined ? env[key] : undefined;
}

// ─── 经 cmd.exe 起批处理 ─────────────────────────────────

/** cmd 的元字符（含空格与引号：转义后不再切分参数、不再切换引号状态）。 */
const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;

function escapeCmdMeta(text: string): string {
  return text.replace(CMD_META_CHARS, '^$1');
}

/** MSVCRT / CommandLineToArgvW 规则加引号（qntm.org/cmd）：引号前的反斜杠加倍再转义引号，结尾反斜杠加倍。 */
export function quoteWindowsArg(arg: string): string {
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    out += ch === '"' ? `${'\\'.repeat(backslashes * 2 + 1)}"` : `${'\\'.repeat(backslashes)}${ch}`;
    backslashes = 0;
  }
  return `${out}${'\\'.repeat(backslashes * 2)}"`;
}

/** 批处理的一个参数：MSVCRT 加引号后 cmd 元字符转义两遍（外层 cmd 一遍、批处理里 %* 再展开一遍）。 */
export function escapeBatchArg(arg: string): string {
  return escapeCmdMeta(escapeCmdMeta(quoteWindowsArg(arg)));
}

export interface PreparedSpawn {
  /** 交给 spawn / execFile 的可执行文件。 */
  command: string;
  args: string[];
  /** 经 cmd.exe 包裹：参数已转义，spawn 必须带 windowsVerbatimArguments（只在 Windows 上为 true）。 */
  windowsVerbatimArguments: boolean;
  /** Windows 上实际定位到的文件（找不到 / POSIX 为 undefined：原名交给 spawn，由它报 ENOENT）。 */
  resolved?: string;
}

/** 批处理 → `cmd.exe /d /s /c ""<文件>" <参数…>"`（参数不合法时抛 PlatformExecError，不起进程）。 */
export function windowsBatchLaunch(file: string, args: readonly string[], comspec?: string): PreparedSpawn {
  const bad = args.findIndex((arg) => /[\r\n\0]/.test(arg));
  if (bad >= 0) throw new PlatformExecError('batch_argument_unsupported', { platform: 'win32', file, argIndex: bad });
  // 文件路径整体加引号（路径里不会有引号；Program Files 之类的空格靠引号）；/s 剥掉最外层那对引号后照常解析
  const line = [`"${path.win32.normalize(file)}"`, ...args.map(escapeBatchArg)].join(' ');
  if (line.length + 2 > WINDOWS_CMD_MAX_CHARS) throw new PlatformExecError('command_line_too_long', { platform: 'win32', file, length: line.length + 2 });
  return {
    command: comspec ?? process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
    resolved: file,
  };
}

export interface PrepareSpawnOptions {
  /** 缺省 process.platform。 */
  platform?: Platform;
  /** 子进程的 PATH（Windows 按它找 .cmd；缺省 process.env.PATH）。 */
  envPath?: string;
  /** 仅 Windows：PATHEXT。 */
  pathext?: string;
  /** 仅 Windows：cmd.exe 路径（缺省 %ComSpec%）。 */
  comspec?: string;
  /** 测试注入：候选是否可执行。 */
  isExecutable?: (candidate: string) => boolean;
}

/**
 * 起子进程前按平台改写命令：POSIX 原样返回（不碰 PATH、不改参数）；Windows 先按 PATH + PATHEXT 定位，
 * 命中 .cmd / .bat 改经 cmd.exe（见 windowsBatchLaunch），命中 .exe 用绝对路径，找不到原名照传。
 * 调用方 spawn 时带上 windowsVerbatimArguments（为 true 时）与 windowsHide: true（GUI 宿主下不弹控制台窗口）。
 */
export function prepareSpawn(cmd: string, args: readonly string[], options: PrepareSpawnOptions = {}): PreparedSpawn {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return { command: cmd, args: [...args], windowsVerbatimArguments: false };
  const resolved = resolveExecutable(cmd, {
    platform,
    ...(options.envPath !== undefined ? { envPath: options.envPath } : {}),
    ...(options.pathext !== undefined ? { pathext: options.pathext } : {}),
    ...(options.isExecutable !== undefined ? { isExecutable: options.isExecutable } : {}),
  });
  if (resolved === undefined) return { command: cmd, args: [...args], windowsVerbatimArguments: false };
  if (isWindowsBatchFile(resolved)) return windowsBatchLaunch(resolved, args, options.comspec);
  return { command: resolved, args: [...args], windowsVerbatimArguments: false, resolved };
}

/** spawn / execFile 选项里与 prepareSpawn 配套的那两项。 */
export function preparedSpawnOptions(prepared: PreparedSpawn): { windowsHide: true; windowsVerbatimArguments?: true } {
  return prepared.windowsVerbatimArguments ? { windowsHide: true, windowsVerbatimArguments: true } : { windowsHide: true };
}

// ─── Windows 结束进程树 ─────────────────────────────────

/** taskkill 的绝对路径与参数（走 %SystemRoot%，不经 PATH）。 */
export function taskkillCommand(pid: number, systemRoot: string | undefined = process.env.SystemRoot): { file: string; args: string[] } {
  return { file: path.win32.join(systemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), args: ['/PID', String(pid), '/T', '/F'] };
}

/** 异步结束整棵进程树（taskkill /T /F）；回调告诉是否成功（进程已不在也算失败，调用方按需兜底）。永不抛。 */
export function killWindowsProcessTree(pid: number, onDone?: (ok: boolean) => void, execImpl: typeof execFile = execFile): void {
  const { file, args } = taskkillCommand(pid);
  try {
    execImpl(file, args, { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS }, (error) => onDone?.(error === null));
  } catch {
    onDone?.(false);
  }
}

/** 同步结束整棵进程树（进程退出钩子里用：那里不能等异步回调）。永不抛。 */
export function killWindowsProcessTreeSync(pid: number, spawnSyncImpl: typeof spawnSync = spawnSync): boolean {
  const { file, args } = taskkillCommand(pid);
  try {
    return spawnSyncImpl(file, args, { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS, stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}
