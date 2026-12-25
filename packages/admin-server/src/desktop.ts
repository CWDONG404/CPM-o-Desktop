/**
 * 桌面 sidecar 入口（CPM-o Desktop.app 内由 Tauri 壳拉起）：
 *   <MacOS>/cpm-node <Resources>/app/packages/admin-server/dist/desktop.js --watch-stdin
 *   env：CPM_DESKTOP=1、CPM_DESKTOP_APP=<.app>、CPM_DESKTOP_SHELL_PID=<壳 pid>、CPM_DESKTOP_RESOURCES=<Resources/app>、
 *        CPM_DESKTOP_SHELL_FEATURES=<壳能力，逗号分隔；/app/info 的 shell 字段，见 app-info.ts parseShellFeatures>
 *
 * 与壳的契约 v3（stdout 行首精确前缀，其余行只进日志；改动必须同步 desktop/src-tauri/src/main.rs、desktop/README.md
 * 与 docs/desktop-pet.md）。握手顺序固定：外观行 → pet 行 → ready 行；之后外观 / 桌宠生效值变化时各自补打：
 *   [cpm-harness:appearance] {"theme":"standard"|"glass","appearance":"light"|"dark"}
 *                                                   外观生效值（v2 = v1 + appearance）：ready 行之前打印一次（壳先上/撤原生材质、
 *                                                   定窗口明暗、开关原生玻璃，再导航），之后风格或配色明暗每变化一次再打印一次（与上次相同不打）
 *   [cpm-harness:pet] {"enabled":true|false,"pinMode":"always_on_top"|"desktop"|"hidden","startWithMainHidden":true|false,"allWorkspaces":true|false}
 *                                                   桌宠（v3 = v2 + pet 行，docs/desktop-pet.md §3）：外观行之后、ready 行之前打印一次
 *                                                   （壳据此建 / 关 / 隐藏桌宠窗口、定跟不跟随所有桌面、记 pet-state.json），之后四个值任一变化再打印（同值不打）；
 *                                                   键序固定；core 的 pet 插件缺席 = {"enabled":false,"pinMode":"hidden","startWithMainHidden":false,"allWorkspaces":false}
 *   [cpm-harness:progress] <一行中文进度>           启动阶段进度（可选，随时可来、非握手必需）：壳把它显示在启动页状态行
 *   [cpm-harness:ready] http://127.0.0.1:<port>/   就绪（只打印一次）→ 壳导航窗口
 *   [cpm-harness:fatal] <一行中文原因>              致命错误 → 壳显示错误页（随后 exit 1，堆栈在 stderr）
 * 退出码：0 = 主动退出（/app/quit、自动更新重启、stdin EOF、SIGTERM/SIGINT），壳跟着退出；非 0 = 异常。
 *
 * 进程模型：单进程，壳拉起的就是服务本身（core + admin-server）。退出码如实上报，主动退出必须真的干净——
 * 原生模块退出期若 abort，壳会当成崩溃弹「重启」，要在源头修（KWS worker 在 sherpa-onnx 构造中被终止
 * 曾经 SIGABRT，已由 perception 插件的停止握手根治，见 core 的 kws-protocol.ts）。
 *
 * 启动顺序（有先后依赖，别调换）：
 * 0. 丢掉从另一个 .app 继承来的产品变量与 PATH 条目（scrubForeignBundleEnv，仅 macOS）：自动更新改名换包后，旧 sidecar 的环境
 *    会经换包脚本的 `open` 传进来、全指向已删除的旧包；必须在 ② 的「只补未设置的」与 ③ 读登录 shell PATH 之前；
 * 1. 家目录 CPMO_HOME（兼容旧名 CPM_HARNESS_HOME）|| ~/.cpm-harness，建 data/ logs/ tools/dynamic/；
 * 2. 只补未设置的默认环境变量：CPM_DATA_DIR / CPM_DB_FILE / CPM_DYNAMIC_TOOLS_DIR / CPM_CONFIG_FILE / CPM_WEB_DIST；
 * 3. PATH 增补（Finder 拉起的 GUI 进程 PATH 只有 /usr/bin:/bin:/usr/sbin:/sbin；Linux 从 .desktop 启动时同样可能很短）
 *    + calculate 用的 python3 选择；Windows 不读登录 shell（GUI 进程本来就继承注册表里的完整 PATH），只按 `;` 拼；
 * 4. chdir(home) —— 必须在 import @cpmo/core 之前（core constants 在模块加载期按 cwd/env 求值）；
 * 5. startServer：127.0.0.1:(CPM_DESKTOP_PORT || 46330)，端口被占回退随机端口，Host/Origin 守卫开启；
 *    startServer 的 onStartupProgress 里程碑（加载核心 / 装载插件 / 接网关 / 监听）经本文件的报告器转成 progress 行；
 * 6. 拿到实际端口后依次打外观行、pet 行、ready 行（announceReady），之后外观 / 桌宠生效值变化时补打对应的行。
 * 端口尽量稳定：WebView 的 localStorage 按源（含端口）持久化，界面布局偏好依赖它。
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StartedServer } from './index';
import { applyBundledRuntime, bundledWebDist, scrubForeignBundleEnv, seedBundledModels } from './desktop-bundled';
import { readProductEnv, writeProductEnv } from './env-names';

// 下面四个 `[cpm-harness:*]` 前缀是**壳 ↔ sidecar 的跨进程契约**（Rust 侧 main.rs / appearance.rs
// 各有一份成对副本），用户看不到：不随产品更名，改它只有漏改一边的风险。
export const READY_PREFIX = '[cpm-harness:ready]';
export const FATAL_PREFIX = '[cpm-harness:fatal]';
/** 外观行前缀（契约 v2）：后接一个空格 + 单行 JSON `{"theme":"standard"|"glass","appearance":"light"|"dark"}`。 */
export const APPEARANCE_PREFIX = '[cpm-harness:appearance]';
/** core appearance 插件的配置 namespace（配置变更订阅按它过滤）。 */
export const APPEARANCE_NAMESPACE = 'appearance';
/**
 * 桌宠行前缀（契约 v3，docs/desktop-pet.md §3）：后接一个空格 + 单行 JSON
 * `{"enabled":…,"pinMode":"always_on_top"|"desktop"|"hidden","startWithMainHidden":…,"allWorkspaces":…}`。
 */
export const PET_PREFIX = '[cpm-harness:pet]';
/** core pet 插件的配置 namespace（配置变更订阅按它过滤）。 */
export const PET_NAMESPACE = 'pet';
/** 启动阶段进度行前缀（契约 v3 可选行）：后接一个空格 + 一行中文，壳把它显示到启动页状态行。 */
export const PROGRESS_PREFIX = '[cpm-harness:progress]';
export const DESKTOP_DEFAULT_PORT = 46330;
export const DESKTOP_HOST = '127.0.0.1';
/** 优雅退出总时限：超时强退（原生模块退出期可能卡住）。 */
export const SHUTDOWN_GRACE_MS = 5_000;
const LOGIN_SHELL_TIMEOUT_MS = 3_000;
const PATH_MARKER = '__CPMO_PATH__';
/**
 * GUI 进程 PATH 兜底补齐的目录（登录 shell 取不到时也能找到 homebrew / 用户级 CLI），按平台：
 * macOS 带 homebrew；Linux 带 snap；Windows 不补（GUI 进程继承注册表里的完整 PATH，没有「PATH 很短」的问题）。
 */
const EXTRA_PATH_DIRS: Readonly<Record<string, readonly string[]>> = {
  darwin: ['~/.local/bin', '~/bin', '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'],
  linux: ['~/.local/bin', '~/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/local/sbin', '/usr/sbin', '/sbin', '/snap/bin'],
  win32: [],
};
/** 登录 shell 兜底（$SHELL 不可用时）：macOS 缺省 zsh；Linux 先 bash 再 sh（不一定装了 zsh）。 */
const FALLBACK_LOGIN_SHELLS: Readonly<Record<string, readonly string[]>> = {
  darwin: ['/bin/zsh'],
  linux: ['/bin/bash', '/bin/sh'],
};
const MIN_PYTHON = [3, 9] as const;
const CLT_PYTHON = '/Library/Developer/CommandLineTools/usr/bin/python3';
/** /usr/bin/python3 是 Xcode 命令行工具的桩：没装 CLT 时一调用就弹「安装开发者工具」对话框。 */
const STUB_PYTHON = '/usr/bin/python3';

function log(message: string): void {
  process.stdout.write(`[desktop] ${message}\n`);
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 400 ? `${line.slice(0, 400)}…` : line;
}

/** `[cpm-harness:progress] <一行中文>\n`（契约 v3 可选行：压成单行，超长截断——壳按整行解析）。 */
export function formatProgressLine(message: string): string {
  return `${PROGRESS_PREFIX} ${oneLine(message)}\n`;
}

export interface StartupProgressReporterOptions {
  /** progress 行写到哪（默认 process.stdout；测试注入）。 */
  write?: (line: string) => void;
  /** 阶段耗时诊断写到哪（默认走 desktop 日志；测试注入）。 */
  note?: (message: string) => void;
  /** 时钟（默认 Date.now；测试注入）。 */
  now?: () => number;
}

export interface StartupProgressReporter {
  /** 新阶段开始：打 progress 行，并把上一阶段的耗时记进日志。 */
  report(message: string): void;
  /** 收尾（ready 行打出前）：最后一个阶段的耗时 + 启动全程记进日志。 */
  finish(): void;
}

/**
 * 启动阶段进度报告器：向壳打 `[cpm-harness:progress]` 行（启动页状态行），并在每个阶段结束时把
 * 耗时写进 desktop.log——Windows 冷启动实测 12–76 秒，打开日志就能看出卡在哪个阶段。
 * 阶段划分见 main / runServer 与 admin-server startServer 的 onStartupProgress 里程碑。
 */
export function createStartupProgressReporter(options: StartupProgressReporterOptions = {}): StartupProgressReporter {
  const write = options.write ?? ((line: string) => process.stdout.write(line));
  const note = options.note ?? log;
  const now = options.now ?? Date.now;
  const startedAt = now();
  let lastAt = startedAt;
  let lastMessage: string | undefined;
  return {
    report(message: string): void {
      const t = now();
      if (lastMessage !== undefined) note(`启动阶段「${lastMessage}」完成，耗时 ${t - lastAt} ms`);
      lastAt = t;
      lastMessage = message;
      write(formatProgressLine(message));
    },
    finish(): void {
      const t = now();
      if (lastMessage !== undefined) {
        note(`启动阶段「${lastMessage}」完成，耗时 ${t - lastAt} ms（启动全程 ${t - startedAt} ms）`);
        lastMessage = undefined;
      }
    },
  };
}

let exiting = false;

/** 致命错误：stderr 打堆栈，stdout 打 fatal 行（等写完再退，管道在 macOS 上是异步写），exit(1)。 */
function fatal(reason: string, error?: unknown): void {
  if (exiting) return;
  exiting = true;
  if (error !== undefined) {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  }
  const hard = setTimeout(() => process.exit(1), 1_500);
  process.stdout.write(`${FATAL_PREFIX} ${oneLine(reason)}\n`, () => {
    clearTimeout(hard);
    process.exit(1);
  });
}

function expandHome(dir: string): string {
  return dir === '~' ? os.homedir() : dir.startsWith('~/') ? path.join(os.homedir(), dir.slice(2)) : dir;
}

/** 可执行的常规文件（Windows 没有执行位，X_OK 等同存在：只看是不是文件）。 */
function isExecutableFile(file: string, platform: string = process.platform): boolean {
  try {
    if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function setDefaultEnv(name: string, value: string): void {
  const current = process.env[name];
  if (current === undefined || current.trim() === '') process.env[name] = value;
}

function envValue(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value !== undefined && value !== '' ? value : undefined;
}

/**
 * 登录 shell 的 PATH（$SHELL -ilc；3s 超时；rc 脚本往 stdout 打印杂讯也能靠标记截出来）。
 * detached（setsid）起子进程：交互式 zsh 在有控制终端时会抢前台进程组，脱离会话才不干扰本进程的终端
 * （与 VS Code 解析 shell 环境的做法一致）；GUI 拉起时本来就没有控制终端。
 * Windows 没有登录 shell 这回事（GUI 进程已继承完整 PATH）：直接回 undefined，不起子进程。
 * $SHELL 不可用时按平台兜底（FALLBACK_LOGIN_SHELLS）；都没有就回 undefined。
 */
export function readLoginShellPath(shell = process.env.SHELL, platform: string = process.platform): Promise<string | undefined> {
  if (platform === 'win32') return Promise.resolve(undefined);
  const bin =
    shell !== undefined && path.isAbsolute(shell) && isExecutableFile(shell, platform)
      ? shell
      : (FALLBACK_LOGIN_SHELLS[platform] ?? FALLBACK_LOGIN_SHELLS.linux ?? []).find((candidate) => isExecutableFile(candidate, platform));
  if (bin === undefined || !isExecutableFile(bin, platform)) return Promise.resolve(undefined);
  // fish 的 $PATH 是列表，"$PATH" 会用空格拼：单独处理
  const script =
    path.basename(bin) === 'fish'
      ? `printf '${PATH_MARKER}%s${PATH_MARKER}' (string join : $PATH)`
      : `printf '${PATH_MARKER}%s${PATH_MARKER}' "$PATH"`;
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // rc 脚本末尾报错（非零退出）时 stdout 里往往已有 PATH，照样取
      const match = new RegExp(`${PATH_MARKER}([\\s\\S]*?)${PATH_MARKER}`).exec(output);
      const value = match?.[1]?.trim();
      resolve(value !== undefined && value !== '' ? value : undefined);
    };
    let child: ReturnType<typeof spawn>;
    // 新旧两个名字都设：用户 rc 脚本里按旧名短路的判断不能因为更名而失效
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    writeProductEnv(childEnv, 'CPMO_RESOLVING_ENVIRONMENT', '1');
    try {
      child = spawn(bin, ['-ilc', script], {
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: childEnv,
      });
    } catch {
      resolve(undefined);
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      finish();
    }, LOGIN_SHELL_TIMEOUT_MS);
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.length > 1024 * 1024) output = output.slice(-64 * 1024);
    });
    child.on('error', finish);
    child.on('close', finish);
  });
}

/**
 * PATH = node 所在目录 + 登录 shell PATH + 当前 PATH + 兜底目录（去重保序）。
 * 分隔符与兜底目录按平台（Windows `;`、不补兜底目录、去重不分大小写）。
 */
export function composePath(parts: { execDir: string; loginPath?: string; currentPath?: string; platform?: string }): string {
  const platform = parts.platform ?? process.platform;
  const delimiter = platform === 'win32' ? ';' : ':';
  const seen = new Set<string>();
  const result: string[] = [];
  const push = (dir: string): void => {
    const value = expandHome(dir.trim());
    const key = platform === 'win32' ? value.toLowerCase() : value;
    if (value === '' || seen.has(key)) return;
    seen.add(key);
    result.push(value);
  };
  push(parts.execDir);
  for (const dir of (parts.loginPath ?? '').split(delimiter)) push(dir);
  for (const dir of (parts.currentPath ?? '').split(delimiter)) push(dir);
  for (const dir of EXTRA_PATH_DIRS[platform] ?? EXTRA_PATH_DIRS.linux ?? []) push(dir);
  return result.join(delimiter);
}

function xcodeDeveloperToolsPresent(): boolean {
  if (process.platform !== 'darwin') return false;
  if (fs.existsSync(CLT_PYTHON)) return true;
  try {
    const dir = execFileSync('/usr/bin/xcode-select', ['-p'], {
      encoding: 'utf8',
      timeout: 3_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return dir !== '' && fs.existsSync(dir);
  } catch {
    return false;
  }
}

function pythonVersion(bin: string): [number, number] | undefined {
  try {
    const out = execFileSync(bin, ['-I', '-c', 'import sys;print("%d.%d"%sys.version_info[:2])'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const match = /^(\d+)\.(\d+)$/.exec(out);
    return match !== null ? [Number(match[1]), Number(match[2])] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * calculate 工具的 python3：CPM_CALCULATE_PYTHON 已设则尊重；否则按 PATH 找 ≥3.9 的 python3，
 * /usr/bin/python3 仅在装了命令行工具时才用（只有 macOS 有这个安装桩）；都没有就指向一个不存在的路径——calculate 可用性探测
 * 报「Python 不可执行」、调用返回错误，而不是去碰会弹对话框的桩。返回一行说明进日志。
 * Windows：PATH 按 `;` 拆，找 python.exe / python3.exe（WindowsApps 里的「应用执行别名」桩调用即以非 0 退出，版本探测不过、自然跳过）。
 */
export function configureCalculatePython(home: string, platform: string = process.platform): string {
  const preset = envValue('CPM_CALCULATE_PYTHON');
  if (preset !== undefined) return `calculate 使用 CPM_CALCULATE_PYTHON=${preset}`;
  let developerTools: boolean | undefined;
  const names = platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3'];
  const dirs = (process.env.PATH ?? '').split(platform === 'win32' ? ';' : ':');
  for (const candidate of dirs.flatMap((dir) => (dir === '' ? [] : names.map((name) => path.join(dir, name))))) {
    if (!isExecutableFile(candidate, platform)) continue;
    let real = candidate;
    try {
      real = fs.realpathSync(candidate);
    } catch {
      // 断链：按原路径判断
    }
    if (platform === 'darwin' && (candidate === STUB_PYTHON || real === STUB_PYTHON)) {
      developerTools ??= xcodeDeveloperToolsPresent();
      if (!developerTools) continue;
    }
    const version = pythonVersion(candidate);
    if (version === undefined) continue;
    const [major, minor] = version;
    if (major < MIN_PYTHON[0] || (major === MIN_PYTHON[0] && minor < MIN_PYTHON[1])) continue;
    process.env.CPM_CALCULATE_PYTHON = candidate;
    return `calculate 使用 ${candidate}（Python ${major}.${minor}）`;
  }
  const missing = path.join(home, 'python3-not-found');
  process.env.CPM_CALCULATE_PYTHON = missing;
  const stubNote = developerTools === false ? '；/usr/bin/python3 是未装命令行工具时的安装桩，已跳过' : '';
  return `未找到可用的 python3（需 ≥${MIN_PYTHON.join('.')}${stubNote}），calculate 工具将显示不可用（装好 Python 或设 CPM_CALCULATE_PYTHON 后重启）`;
}

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && value <= 65_535 ? value : undefined;
}

/** 仓库根 / Resources/app：desktop.js 位于 <root>/packages/admin-server/dist/。 */
function resolveResourcesDir(): string {
  const preset = envValue('CPM_DESKTOP_RESOURCES');
  return path.resolve(preset ?? path.join(__dirname, '..', '..', '..'));
}

// ─── 外观（契约 v2：sidecar → 壳）────────────────────────────────────

/** 外观生效值（与 core appearance 插件词表一致）。 */
export type ShellTheme = 'standard' | 'glass';
/** 配色明暗（契约 v2）：壳据此把玻璃档窗口设成 Aqua / DarkAqua；v1 的老 sidecar 不带 = 壳按 light。 */
export type ShellColorScheme = 'light' | 'dark';

/** 一行外观行的内容。 */
export interface ShellAppearanceState {
  theme: ShellTheme;
  appearance: ShellColorScheme;
}

/** 只认 glass；其余（含插件缺席时的 undefined）一律 standard——壳收到 standard 就什么都不加。 */
export function normalizeShellTheme(value: unknown): ShellTheme {
  return value === 'glass' ? 'glass' : 'standard';
}

/** 只认 true（暗色配色）；其余（含插件缺席时的 undefined）一律 light——与 v1「玻璃档固定浅色」一致。 */
export function normalizeShellColorScheme(dark: unknown): ShellColorScheme {
  return dark === true ? 'dark' : 'light';
}

/** `[cpm-harness:appearance] {"theme":"glass","appearance":"dark"}\n`（单行 JSON，键序固定：v1 的 theme 在前）。 */
export function formatAppearanceLine(state: ShellAppearanceState): string {
  return `${APPEARANCE_PREFIX} ${JSON.stringify({ theme: state.theme, appearance: state.appearance })}\n`;
}

/** 外观生效值的来源：读当前值 + 订阅配置变更（namespace 粒度，返回取消函数）。 */
export interface AppearanceSource {
  theme: () => unknown;
  /** 生效配色是否暗色方案（true = 暗色）。 */
  dark: () => unknown;
  subscribe: (listener: (namespace: string) => void) => () => void;
}

interface AppearanceContextLike {
  appearance?: { readonly theme?: unknown; readonly dark?: unknown };
  configCenter?: { subscribe?: (listener: (namespace: string) => void) => () => void };
}

/**
 * 从 core 的 ctx 取外观来源：ctx.appearance.theme（插件已折算 enabled=false → standard）、
 * ctx.appearance.dark（= core 的 isDarkPalette(生效配色)；enabled=false 不影响配色）+ ctx.configCenter.subscribe。
 * 按结构取、不 import @cpmo/core：本文件在 chdir 之前就加载了，core 必须在那之后才载入（见文件头「启动顺序」）。
 * 缺了就当 standard / light、不订阅。
 */
export function appearanceSourceFromContext(ctx: unknown): AppearanceSource {
  const c = (ctx ?? {}) as AppearanceContextLike;
  return {
    theme: () => c.appearance?.theme,
    dark: () => c.appearance?.dark,
    subscribe: (listener) => {
      const center = c.configCenter;
      return typeof center?.subscribe === 'function' ? center.subscribe(listener) : () => undefined;
    },
  };
}

export interface AppearanceAnnouncerOptions {
  /** 写一行到 stdout（含换行）。 */
  write: (line: string) => void;
  /**
   * 配置变更后推迟到下一轮再读值：同一次变更的其他订阅者（appearance 插件自己的缓存失效）先跑完，
   * 同一轮里的多次变更（PUT 一次写 enabled + theme 两个键）也只读一次。缺省 setImmediate。
   */
  defer?: (fn: () => void) => void;
  /** 读值抛错时（风格当 standard、明暗当 light 处理）。 */
  onError?: (error: unknown) => void;
}

/**
 * 外观通知：start() 立即打一次当前生效值（调用方保证在 ready 行之前），之后风格或配色明暗变化才再打（去重：
 * 同值不打；换成同样明暗的另一套配色也不打——壳只关心明暗）。
 */
export class AppearanceAnnouncer {
  private last: string | undefined;
  private unsubscribe: (() => void) | undefined;
  private scheduled = false;

  constructor(
    private readonly source: AppearanceSource,
    private readonly options: AppearanceAnnouncerOptions,
  ) {}

  start(): void {
    this.announce(true);
    this.unsubscribe ??= this.source.subscribe((namespace) => {
      if (namespace !== APPEARANCE_NAMESPACE || this.scheduled) return;
      this.scheduled = true;
      (this.options.defer ?? setImmediate)(() => {
        this.scheduled = false;
        this.announce(false);
      });
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** 读当前生效值；与上次打出去的不同（或 force）才打印。返回这次是否打印了。 */
  announce(force = false): boolean {
    const state = this.read();
    const key = `${state.theme}/${state.appearance}`;
    if (!force && key === this.last) return false;
    this.last = key;
    this.options.write(formatAppearanceLine(state));
    return true;
  }

  /** 风格与明暗分别读：一个抛错不连累另一个。 */
  private read(): ShellAppearanceState {
    let theme: ShellTheme = 'standard';
    let appearance: ShellColorScheme = 'light';
    try {
      theme = normalizeShellTheme(this.source.theme());
    } catch (error) {
      this.options.onError?.(error);
    }
    try {
      appearance = normalizeShellColorScheme(this.source.dark());
    } catch (error) {
      this.options.onError?.(error);
    }
    return { theme, appearance };
  }
}

// ─── 桌宠（契约 v3 = v2 + pet 行：sidecar → 壳）─────────────────────────

/** 桌宠窗口层级（与 core pet 插件的 PET_PIN_MODES 逐项一致；本文件不 import @cpmo/core）。 */
export const SHELL_PET_PIN_MODES = ['always_on_top', 'desktop', 'hidden'] as const;
export type ShellPetPinMode = (typeof SHELL_PET_PIN_MODES)[number];

/** 一行 pet 行的内容（壳只认这四个键）。 */
export interface ShellPetState {
  enabled: boolean;
  pinMode: ShellPetPinMode;
  startWithMainHidden: boolean;
  /** 跟随所有虚拟桌面（macOS Space）与全屏 App 旁边显示（壳按它设桌宠窗口的 collectionBehavior）。 */
  allWorkspaces: boolean;
}

/**
 * core 的 pet 插件缺席（或读值出错）时的 pet 行：不显示桌宠（壳不建 / 关掉桌宠窗口，并保证主窗口可见）；
 * allWorkspaces 也取 false（拿不准就关掉跟随，最保守）。
 */
export const SHELL_PET_ABSENT: Readonly<ShellPetState> = Object.freeze({
  enabled: false,
  pinMode: 'hidden',
  startWithMainHidden: false,
  allWorkspaces: false,
});

function isShellPetPinMode(value: unknown): value is ShellPetPinMode {
  return typeof value === 'string' && (SHELL_PET_PIN_MODES as readonly string[]).includes(value);
}

/**
 * 规范化 ctx.pet.shellState() 的返回值：不是对象（含插件缺席时的 undefined）→ SHELL_PET_ABSENT；
 * 三个开关只认 true；层级不在词表里一律 hidden（拿不准就不显示桌宠——壳在 hidden 时保证主窗口可见）。
 */
export function normalizeShellPetState(value: unknown): ShellPetState {
  if (typeof value !== 'object' || value === null) return { ...SHELL_PET_ABSENT };
  const raw = value as { enabled?: unknown; pinMode?: unknown; startWithMainHidden?: unknown; allWorkspaces?: unknown };
  return {
    enabled: raw.enabled === true,
    pinMode: isShellPetPinMode(raw.pinMode) ? raw.pinMode : 'hidden',
    startWithMainHidden: raw.startWithMainHidden === true,
    allWorkspaces: raw.allWorkspaces === true,
  };
}

/** `[cpm-harness:pet] {"enabled":true,"pinMode":"always_on_top","startWithMainHidden":false,"allWorkspaces":true}\n`（单行 JSON，键序固定）。 */
export function formatPetLine(state: ShellPetState): string {
  const { enabled, pinMode, startWithMainHidden, allWorkspaces } = state;
  return `${PET_PREFIX} ${JSON.stringify({ enabled, pinMode, startWithMainHidden, allWorkspaces })}\n`;
}

/** 桌宠生效值的来源：读当前值 + 订阅配置变更（namespace 粒度，返回取消函数）。 */
export interface PetSource {
  /** 壳要的四个值（= core 的 ctx.pet.shellState()；插件缺席 = undefined）。 */
  state: () => unknown;
  subscribe: (listener: (namespace: string) => void) => () => void;
}

interface PetContextLike {
  pet?: { shellState?: () => unknown };
  configCenter?: { subscribe?: (listener: (namespace: string) => void) => () => void };
}

/**
 * 从 core 的 ctx 取桌宠来源：ctx.pet.shellState() + ctx.configCenter.subscribe。
 * 按结构取、不 import @cpmo/core（同 appearanceSourceFromContext：本文件在 chdir 之前就加载了）。
 * ctx.pet 缺了就当插件缺席（state 回 undefined → pet 行 = SHELL_PET_ABSENT）；ctx.configCenter 缺了就不订阅。
 */
export function petSourceFromContext(ctx: unknown): PetSource {
  const c = (ctx ?? {}) as PetContextLike;
  return {
    state: () => {
      const pet = c.pet;
      return typeof pet?.shellState === 'function' ? pet.shellState() : undefined;
    },
    subscribe: (listener) => {
      const center = c.configCenter;
      return typeof center?.subscribe === 'function' ? center.subscribe(listener) : () => undefined;
    },
  };
}

export interface PetAnnouncerOptions {
  /** 写一行到 stdout（含换行）。 */
  write: (line: string) => void;
  /**
   * 配置变更后推迟到下一轮再读值（同 AppearanceAnnouncerOptions.defer）：pet 插件自己的缓存失效先跑完，
   * 同一轮里的多次变更（PUT 一次写 enabled + pinMode 两个键）也只读一次。缺省 setImmediate。
   */
  defer?: (fn: () => void) => void;
  /** 读值抛错时（按 SHELL_PET_ABSENT 处理：不显示桌宠、主窗口照常可见）。 */
  onError?: (error: unknown) => void;
}

/**
 * 桌宠通知（与 AppearanceAnnouncer 同骨架）：start() 立即打一次当前生效值（调用方保证在外观行之后、ready 行之前），
 * 之后 pet 的配置变更才再读、四个值任一变化才再打（去重：同值不打；只改了角色 / 大小等壳不关心的键也不打）。
 */
export class PetAnnouncer {
  private last: string | undefined;
  private unsubscribe: (() => void) | undefined;
  private scheduled = false;

  constructor(
    private readonly source: PetSource,
    private readonly options: PetAnnouncerOptions,
  ) {}

  start(): void {
    this.announce(true);
    this.unsubscribe ??= this.source.subscribe((namespace) => {
      if (namespace !== PET_NAMESPACE || this.scheduled) return;
      this.scheduled = true;
      (this.options.defer ?? setImmediate)(() => {
        this.scheduled = false;
        this.announce(false);
      });
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** 读当前生效值；与上次打出去的不同（或 force）才打印。返回这次是否打印了。 */
  announce(force = false): boolean {
    const line = formatPetLine(this.read());
    if (!force && line === this.last) return false;
    this.last = line;
    this.options.write(line);
    return true;
  }

  private read(): ShellPetState {
    try {
      return normalizeShellPetState(this.source.state());
    } catch (error) {
      this.options.onError?.(error);
      return { ...SHELL_PET_ABSENT };
    }
  }
}

/** 握手要打的两类状态行（顺序由 announceReady 固定：外观在前、桌宠在后）。 */
export interface ShellAnnouncers {
  appearance: AppearanceAnnouncer;
  pet: PetAnnouncer;
}

/**
 * 握手收尾（契约 v3）：先外观行（壳据此先上 / 撤材质）、再 pet 行（壳决定建不建桌宠窗、主窗口要不要先不显示）、
 * 再 ready 行（壳导航）。之后外观 / 桌宠变化由各自的 announcer 补打。
 */
export function announceReady(url: string, announcers: ShellAnnouncers, write: (line: string) => void): void {
  announcers.appearance.start();
  announcers.pet.start();
  write(`${READY_PREFIX} ${url}\n`);
}

interface PreparedEnvironment {
  home: string;
  webDist: string;
}

/** 启动前准备（⓪~④）：继承环境清理、家目录、默认环境变量、PATH、python3、chdir。界面文件缺失返回 undefined（已打 fatal）。
 * onProgress：启动阶段进度（[cpm-harness:progress] 行 → 启动页状态行），长步骤前后各报一次。 */
async function prepareEnvironment(onProgress?: (message: string) => void): Promise<PreparedEnvironment | undefined> {
  // ⓪ 丢掉从另一个 .app 继承来的环境（改名换包后旧包路径已删；见 scrubForeignBundleEnv）。
  // 必须最先：后面的 setDefaultEnv 只补未设置的，登录 shell 也会继承当前 PATH
  const resources = resolveResourcesDir();
  for (const note of scrubForeignBundleEnv(process.env, resources)) log(note);

  // ① 家目录
  const home = path.resolve(expandHome(readProductEnv(process.env, 'CPMO_HOME') ?? '~/.cpm-harness'));
  for (const dir of ['data', 'logs', 'locales', path.join('tools', 'dynamic')]) fs.mkdirSync(path.join(home, dir), { recursive: true });
  // 回写新旧两个名字：壳与子进程（随包 npm 包装脚本、沙盒启动器）里还有只认旧名的
  writeProductEnv(process.env, 'CPMO_HOME', home);
  process.env.CPM_DESKTOP = envValue('CPM_DESKTOP') ?? '1';

  // ② 默认环境变量（只补未设置的）
  setDefaultEnv('CPM_DATA_DIR', path.join(home, 'data'));
  setDefaultEnv('CPM_DB_FILE', path.join(process.env.CPM_DATA_DIR ?? path.join(home, 'data'), 'harness.db'));
  setDefaultEnv('CPM_DYNAMIC_TOOLS_DIR', path.join(home, 'tools', 'dynamic'));
  setDefaultEnv('CPM_CONFIG_FILE', path.join(home, 'config.json'));
  setDefaultEnv('CPM_WEB_DIST', bundledWebDist(resources));
  const webDist = process.env.CPM_WEB_DIST ?? '';
  if (!fs.existsSync(path.join(webDist, 'index.html'))) {
    fatal(`找不到界面文件：${path.join(webDist, 'index.html')}（安装包不完整，请重新安装 CPM-o Desktop）`);
    return undefined;
  }
  // 随包感知模型（唤醒词 / VAD）：数据目录缺哪个补哪个、不覆盖；必须在 runServer 之前（感知插件启动即检查模型）。
  // 首次启动要整份拷贝（几十 MB 级，Windows 上是慢启动大头之一）：先把进度行打出去，别让用户对着扫动条猜
  onProgress?.('正在检查并补齐感知模型文件…');
  const seeded = seedBundledModels({ resourcesDir: resources, dataDir: process.env.CPM_DATA_DIR ?? path.join(home, 'data') });
  if (seeded.copied.length > 0) log(`从安装包补齐感知模型：${seeded.copied.join('、')}`);
  for (const failed of seeded.failed) log(`感知模型 ${failed.file} 补齐失败：${failed.error}`);

  // ③ PATH 增补 + python3（Windows 不读登录 shell：GUI 进程本来就继承完整 PATH）
  const loginPath = await readLoginShellPath();
  process.env.PATH = composePath({ execDir: path.dirname(process.execPath), loginPath, currentPath: process.env.PATH });
  log(
    process.platform === 'win32'
      ? 'PATH 已增补（Windows：不读登录 shell）'
      : `PATH 已增补（登录 shell ${loginPath !== undefined ? '已读取' : '读取失败，用兜底目录'}）`,
  );
  // 随包 node/npm/npx/python3 追加在 PATH 末尾兜底，并把 calculate 指到内置 Python：
  // 必须在 composePath（整体重写 PATH）之后、configureCalculatePython（见已设就直接返回）之前
  for (const note of applyBundledRuntime({ resourcesDir: resources }).notes) log(note);
  log(configureCalculatePython(home));

  // ④ chdir 必须在 import @cpmo/core 之前
  process.chdir(home);
  return { home, webDist };
}

/**
 * 服务（⑤⑥）：拉起 core + admin-server。
 * 优雅退出的触发：应用内请求退出、SIGTERM/SIGINT/SIGHUP、--watch-stdin 时 stdin EOF（壳没了）。
 * progress：启动阶段进度报告器（每个里程碑打 [cpm-harness:progress] 行 + 阶段耗时进日志）。
 */
async function runServer(prepared: PreparedEnvironment, watchStdin: boolean, progress: StartupProgressReporter): Promise<void> {
  const port = parsePort(process.env.CPM_DESKTOP_PORT) ?? DESKTOP_DEFAULT_PORT;
  let started: StartedServer | undefined;
  let shuttingDown = false;
  let startPromise: Promise<StartedServer> | undefined;
  let appearanceAnnouncer: AppearanceAnnouncer | undefined;
  let petAnnouncer: PetAnnouncer | undefined;

  const shutdown = (code: number, reason: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    appearanceAnnouncer?.stop();
    petAnnouncer?.stop();
    log(`退出（${reason}）`);
    const hard = setTimeout(() => {
      log(`优雅退出超过 ${SHUTDOWN_GRACE_MS / 1000}s，强制退出`);
      process.exit(code);
    }, SHUTDOWN_GRACE_MS);
    void (async () => {
      try {
        const server = started ?? (await startPromise?.catch(() => undefined));
        await server?.close();
      } catch (error) {
        process.stderr.write(`[desktop] 关闭出错：${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      } finally {
        clearTimeout(hard);
        process.exit(code);
      }
    })();
  };

  if (watchStdin) {
    // 壳不往 stdin 写内容；EOF/关闭 = 壳没了 → 跟着退出（防孤儿进程占端口）
    process.stdin.on('data', () => undefined);
    process.stdin.on('end', () => shutdown(0, 'stdin 已关闭（壳退出）'));
    process.stdin.on('close', () => shutdown(0, 'stdin 已关闭（壳退出）'));
    process.stdin.on('error', () => shutdown(0, 'stdin 读取出错（壳退出）'));
    process.stdin.resume();
  }
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(signal, () => shutdown(0, `收到 ${signal}`));
  }

  // 阶段进度：import './index' 连带 express / 路由 / ws 整张模块图（startServer 内部再拉 @cpmo/core），是 ready 前的耗时大头之一
  progress.report('正在加载服务框架…');
  const { startServer } = await import('./index');
  startPromise = startServer({
    port,
    host: DESKTOP_HOST,
    webDist: prepared.webDist,
    guard: true,
    portFallback: true,
    onQuit: (code) => shutdown(code, '应用内请求退出'),
    onStartupProgress: (message) => progress.report(message),
  });
  try {
    started = await startPromise;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason =
      code === 'EADDRINUSE' || code === 'EACCES'
        ? `无法监听 ${DESKTOP_HOST}:${port}（${code}），也拿不到备用端口`
        : `服务启动失败：${error instanceof Error ? error.message : String(error)}`;
    fatal(reason, error);
    return;
  }
  if (shuttingDown) return; // 启动期间壳已经没了：shutdown 会关掉刚起来的服务
  progress.finish(); // 最后一个阶段（监听端口）到此结束，ready 行紧随其后
  if (started.port !== port) log(`端口 ${port} 被占用，改用 ${started.port}（界面偏好按端口存储，本次可能是默认布局）`);
  log(`家目录 ${prepared.home}；数据 ${process.env.CPM_DATA_DIR}；配置 ${process.env.CPM_CONFIG_FILE}；界面 ${prepared.webDist}`);
  const shellFeatures = envValue('CPM_DESKTOP_SHELL_FEATURES');
  if (shellFeatures !== undefined) log(`壳能力 ${shellFeatures}`);
  // ⑥ 外观行 + pet 行 + ready 行：壳先按外观上 / 撤原生材质、按 pet 行定桌宠窗口，再导航窗口
  //（ready 只打印一次；外观 / 桌宠之后变化才补打）
  const write = (line: string): void => {
    process.stdout.write(line);
  };
  appearanceAnnouncer = new AppearanceAnnouncer(appearanceSourceFromContext(started.ctx), {
    write,
    onError: (error) => log(`读取外观设置失败，按标准界面 / 浅色处理：${error instanceof Error ? error.message : String(error)}`),
  });
  petAnnouncer = new PetAnnouncer(petSourceFromContext(started.ctx), {
    write,
    onError: (error) => log(`读取桌宠设置失败，按不显示桌宠处理：${error instanceof Error ? error.message : String(error)}`),
  });
  announceReady(`http://${DESKTOP_HOST}:${started.port}/`, { appearance: appearanceAnnouncer, pet: petAnnouncer }, write);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const watchStdin = args.includes('--watch-stdin');
  // 壳/stdout 管道断了不该把进程打挂（stdin EOF 会走正常退出）
  process.stdout.on('error', () => undefined);
  process.stderr.on('error', () => undefined);

  // macOS 上不改 process.title：libuv 在 Darwin 上实现它要先向 LaunchServices 签到（_LSApplicationCheckIn，拿的是可执行文件
  // 所在 bundle 的 Info.plist）。cpm-node 住在 CPM-o Desktop.app/Contents/MacOS/ 里，签到后就被当成这个 app 的又一个「前台实例」：
  // Dock 多出一个叫「cpm-harness-desktop」的图标，而它永远不会「启动完成」，于是一直跳（2026-10-05 用户真机，lsappinfo 可见
  // type=Foreground、无 CGS 连接）。这个名字只影响 ps / 活动监视器怎么显示，Linux / Windows 照设；
  // 进程名本身不随产品更名（运维脚本可能按它 pkill）。
  if (process.platform !== 'darwin') process.title = 'cpm-harness-desktop';
  const progress = createStartupProgressReporter();
  progress.report('正在准备运行环境…');
  const prepared = await prepareEnvironment((message) => progress.report(message));
  if (prepared === undefined) return;
  await runServer(prepared, watchStdin, progress);
}

if (require.main === module) {
  // 就绪前的未捕获异常 = 致命（给壳一行原因）；就绪后保持 Node 默认行为（打印堆栈、非 0 退出 → 壳显示错误并重启）
  const onFatal = (error: unknown): void => fatal(`启动异常：${error instanceof Error ? error.message : String(error)}`, error);
  process.on('uncaughtException', onFatal);
  process.on('unhandledRejection', onFatal);
  main()
    .then(() => {
      process.off('uncaughtException', onFatal);
      process.off('unhandledRejection', onFatal);
    })
    .catch(onFatal);
}
