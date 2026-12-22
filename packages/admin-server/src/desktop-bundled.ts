/**
 * 桌面包的随包依赖（payload 里的 runtime/ 与 models/）怎么接进 sidecar 的启动序列，
 * 以及启动前先丢掉从另一个 .app 继承来的环境（scrubForeignBundleEnv）。
 * 纯函数 + 几个小副作用函数，由 desktop.ts 调用；不依赖 @cpmo/core（必须在 import core 之前就能跑）。
 *
 * payload 布局（desktop/scripts/build.sh 写入；改这里必须同步那边与 desktop/README.md「包里有什么」）：
 *   macOS / Linux：
 *   <resources>/runtime/python/bin/python3        独立 CPython 3.12（python-build-standalone；stdlib 构建期已预编译，
 *                                                 随包带 python-dateutil，calculate 的 relativedelta 开箱可用）
 *   <resources>/runtime/npm/                      npm（取自与 cpm-node 同一份官方 Node 压缩包）
 *   <resources>/runtime/bin/{node,npm,npx,python3} 兜底命令：node 是指向 cpm-node 的相对软链（macOS 指 Contents/MacOS/cpm-node，
 *                                                 Linux 指安装根的 cpm-node）；npm/npx/python3 是 sh 包装（npx 在用户没配 registry 时
 *                                                 走 npmmirror；python3 只对内置解释器设 PYTHONNOUSERSITE / PYTHONDONTWRITEBYTECODE）
 *   Windows（python-build-standalone 的 Windows 布局没有 bin/；node_modules 是 hoisted 平铺、没有软链）：
 *   <resources>\runtime\python\python.exe         同一个独立 CPython
 *   <resources>\runtime\bin\{node,npm,npx,python3,python}.cmd  兜底命令（cmd 包装）
 *   <resources>/models/{silero_vad.onnx,kws/…}    唤醒词 + VAD 模型（人脸不随包：insightface 权重非商用许可）
 *
 * `<resources>` = 壳传入的 CPM_DESKTOP_RESOURCES：macOS 是 Contents/Resources/app，Linux / Windows 是 <安装根>/resources/app。
 * macOS .app 里的文件带签名，运行期任何东西都不能往里写——模型拷到数据目录再用，Python 不许写 .pyc，npm 全局目录也不能落进 .app；
 * 其它平台同样按只读对待（安装目录可能在 Program Files / /opt 下，普通用户本来就写不了）。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const BUNDLED_RUNTIME_DIR = 'runtime';
export const BUNDLED_MODELS_DIR = 'models';
/** 没装 Xcode 命令行工具时，它是一调用就弹「安装开发者工具」对话框的桩（只有 macOS 有这回事）。 */
export const SYSTEM_PYTHON_STUB = '/usr/bin/python3';
const CLT_PYTHON = '/Library/Developer/CommandLineTools/usr/bin/python3';

export interface BundledRuntimePaths {
  /** runtime/bin：追加进 PATH 的兜底命令目录 */
  binDir: string;
  /** calculate 工具用的解释器：runtime/python/bin/python3（Windows：runtime\python\python.exe，直接指 exe、不经 .cmd 包装） */
  python: string;
  /** models/：随包模型（拷进数据目录的 models/ 后才被感知插件使用） */
  modelsDir: string;
}

/** 界面文件目录 <resources>/apps/admin-web/dist（CPM_WEB_DIST 的缺省值）。 */
export function bundledWebDist(resourcesDir: string): string {
  return path.join(resourcesDir, 'apps', 'admin-web', 'dist');
}

/**
 * 随包运行时的路径（按平台）。Windows 上 calculate 直接用 python.exe：多一层 cmd.exe 包装时超时只杀得到 cmd.exe，
 * 真正的解释器会留成孤儿。用当前平台的 path 实现拼（测试在 macOS 上算 Windows 布局时用 path.win32）。
 */
export function bundledRuntimePaths(resourcesDir: string, platform: string = process.platform): BundledRuntimePaths {
  const p = pathFor(platform);
  const runtime = p.join(resourcesDir, BUNDLED_RUNTIME_DIR);
  return {
    binDir: p.join(runtime, 'bin'),
    python: platform === 'win32' ? p.join(runtime, 'python', 'python.exe') : p.join(runtime, 'python', 'bin', 'python3'),
    modelsDir: p.join(resourcesDir, BUNDLED_MODELS_DIR),
  };
}

/** 平台对应的 path 实现（真跑时就是 node:path；单测在别的平台上算 Windows / POSIX 布局时用得上）。 */
function pathFor(platform: string): typeof path.posix {
  if (platform === process.platform) return path;
  return platform === 'win32' ? path.win32 : path.posix;
}

/** PATH 分隔符（Windows `;`，其余 `:`）。 */
export function pathDelimiter(platform: string = process.platform): string {
  return platform === 'win32' ? ';' : ':';
}

/**
 * 是不是可执行的常规文件。Windows 没有执行位（X_OK 等同 F_OK），只要是文件就算——这里只用来探测随包的 python.exe /
 * runtime\bin 下的 .cmd，名字是确定的，不需要按 PATHEXT 猜。
 */
function isExecutableFile(file: string, platform: string = process.platform): boolean {
  try {
    if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value !== undefined && value !== '' ? value : undefined;
}

/** 装了 Xcode 命令行工具吗（决定 /usr/bin/python3 是真解释器还是安装桩）。与 desktop.ts 的判定一致。非 macOS 恒 false（不起子进程）。 */
export function developerToolsPresent(platform: string = process.platform): boolean {
  if (platform !== 'darwin') return false;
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

/**
 * 把 binDir 并进 PATH（纯函数，先去掉已有的同名项）：
 * - 默认追加到末尾——用户自己装了 node / npx / python3 时仍然优先用用户的；
 * - beforeDir（通常是 /usr/bin，且只在它里面的 python3 是安装桩时才传）：插到它第一次出现的位置前面，
 *   否则 `python3` 会先命中桩、弹「安装开发者工具」对话框，兜底就白做了。runtime/bin 里没有与 /usr/bin 同名的
 *   其它命令（node/npm/npx 系统不自带），插在前面不会顶掉任何系统命令。
 */
export function withBundledBin(
  pathValue: string | undefined,
  binDir: string,
  beforeDir?: string,
  platform: string = process.platform,
): string {
  const delimiter = pathDelimiter(platform);
  // Windows 路径不分大小写：去重时按小写比
  const same = platform === 'win32' ? (a: string, b: string) => a.toLowerCase() === b.toLowerCase() : (a: string, b: string) => a === b;
  const parts = (pathValue ?? '').split(delimiter).filter((dir) => dir !== '' && !same(dir, binDir));
  const at = beforeDir !== undefined ? parts.findIndex((dir) => same(dir, beforeDir)) : -1;
  if (at >= 0) parts.splice(at, 0, binDir);
  else parts.push(binDir);
  return parts.join(delimiter);
}

// ─── 继承自另一个安装包的环境 ─────────────────────────────────────────

/**
 * 本产品用过的 .app 名（新旧都算）。PATH 里落在这些包里的目录，不是当前包就一律去掉——哪怕那个包还在磁盘上，
 * 混进来的也只会是另一个版本的 node / python3。改产品名时在这里追加，旧名不要删。
 */
export const PRODUCT_BUNDLE_NAMES: readonly string[] = ['CPM Harness.app', 'CPM-o Desktop.app'];
/** 产品自有环境变量的前缀（CPM_HARNESS_ 已被 CPM_ 覆盖，列出来只为说明旧名也算）。 */
const PRODUCT_ENV_PREFIXES = ['CPM_', 'CPMO_', 'CPM_HARNESS_'] as const;
/**
 * 壳每次拉起 sidecar 都显式设置的变量（desktop/src-tauri/src/main.rs 的 `.env(...)`）：值本来就是当前包的，不动。
 * 改壳那边的清单时同步这里。
 */
export const SHELL_OWNED_ENV: ReadonlySet<string> = new Set([
  'CPM_DESKTOP',
  'CPM_DESKTOP_APP',
  'CPM_DESKTOP_RESOURCES',
  'CPM_DESKTOP_SHELL_PID',
  'CPM_DESKTOP_SHELL_FEATURES',
]);

/** dir 自身或向上第一个以 .app 结尾的目录（当前包根）；不在 .app 里返回 undefined。 */
export function enclosingAppBundle(dir: string): string | undefined {
  let current = path.resolve(dir);
  for (;;) {
    if (path.basename(current).endsWith('.app')) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function isWithin(file: string, root: string): boolean {
  const rel = path.relative(root, file);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * 绝对路径 file 落在哪个「别的」.app 里：在当前包根之内返回 undefined；否则返回从根往下第一个以 .app 结尾的目录
 * （最外层的包：`X.app/Contents/Frameworks/Y.app/…` 算 X.app）；不在任何 .app 里、或不是绝对路径也返回 undefined。
 * 只看路径字面，不要求那个包还存在（改名换包后旧包已经删了）。
 */
function foreignAppBundle(file: string, currentBundle: string): string | undefined {
  if (!path.isAbsolute(file)) return undefined;
  const resolved = path.resolve(file);
  if (isWithin(resolved, currentBundle)) return undefined;
  const { root } = path.parse(resolved);
  let current = root;
  for (const segment of resolved.slice(root.length).split(path.sep)) {
    if (segment === '') continue;
    current = path.join(current, segment);
    if (segment.endsWith('.app')) return current;
  }
  return undefined;
}

function isProductEnvName(name: string): boolean {
  return PRODUCT_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export interface ScrubForeignBundleEnvOptions {
  /** 测试注入：路径是否存在（默认 fs.existsSync）。 */
  exists?: (file: string) => boolean;
  /** 测试注入：平台（默认 process.platform；只有 macOS 有 .app 包与改名换包，其它平台什么都不做）。 */
  platform?: string;
}

/**
 * 丢掉从「另一个 .app」继承来的环境（必须在 prepareEnvironment 的最前面、任何 setDefaultEnv / 读登录 shell PATH 之前调用）。
 *
 * 来由（0.2.52 → 0.2.53，用户真机 2026-12-01）：自动更新的换包脚本由旧 sidecar 拉起、继承了旧 sidecar 的整套环境
 * （CPM_WEB_DIST / CPM_CALCULATE_PYTHON 指向旧包，PATH 里有旧包的 runtime/bin、Contents/MacOS），`open` 又把这份环境
 * 交给了新应用。以前原地换包、路径不变所以无害；文件名归一（CPM Harness.app → CPM-o Desktop.app）后旧包已删，
 * 「只补未设置的」默认值逻辑照单全收旧值，sidecar 一启动就报「找不到界面文件」。换包脚本已改成干净环境重开
 * （app-install.ts 的 relaunch），但从老版本直接升上来时跑的是老版本的脚本，只能靠这里兜住。
 *
 * 只在 macOS 上做（Linux / Windows 没有 .app 包、也没有自动换包：安装目录是 <安装根>/resources/app，直接返回空数组）。
 * 规则（当前包根 = resourcesDir 向上第一个 .app；不在 .app 里——源码运行 / 开发——什么都不做）：
 * 1. 产品变量（CPM_ / CPMO_ / CPM_HARNESS_ 前缀，壳显式设的 SHELL_OWNED_ENV 除外）：值是绝对路径且落在另一个 .app 里 → 删掉，
 *    让后面的默认值按当前包重算。用户别的变量（DEVELOPER_DIR 之类）一概不碰；
 * 2. PATH：去掉落在另一个 .app 里、且（那个包已不存在 或 包名是本产品新旧名）的条目——Xcode.app 之类仍在的别家包不动；
 * 3. 兜底：CPM_WEB_DIST 仍指向没有 index.html 的目录、而当前包的界面目录有 index.html → 改用当前包的（不直接 fatal）。
 * 直接改 env，返回给启动日志的说明行（什么都没动时为空数组）。不抛异常。
 */
export function scrubForeignBundleEnv(
  env: NodeJS.ProcessEnv,
  resourcesDir: string,
  options: ScrubForeignBundleEnvOptions = {},
): string[] {
  if ((options.platform ?? process.platform) !== 'darwin') return [];
  const bundle = enclosingAppBundle(resourcesDir);
  if (bundle === undefined) return [];
  const exists = options.exists ?? fs.existsSync;
  const notes: string[] = [];

  for (const name of Object.keys(env).sort()) {
    if (!isProductEnvName(name) || SHELL_OWNED_ENV.has(name)) continue;
    const value = envValue(env, name);
    if (value === undefined) continue;
    const foreign = foreignAppBundle(value, bundle);
    if (foreign === undefined) continue;
    delete env[name];
    notes.push(`丢弃继承自另一个安装包（${foreign}）的 ${name}=${value}，按当前安装包（${bundle}）重新取值`);
  }

  if (env.PATH !== undefined) {
    const dropped: string[] = [];
    const kept = env.PATH.split(':').filter((dir) => {
      const foreign = foreignAppBundle(dir, bundle);
      if (foreign === undefined) return true;
      if (!PRODUCT_BUNDLE_NAMES.includes(path.basename(foreign)) && exists(foreign)) return true;
      dropped.push(dir);
      return false;
    });
    if (dropped.length > 0) {
      env.PATH = kept.join(':');
      notes.push(`PATH 去掉 ${dropped.length} 条指向另一个安装包的目录：${dropped.join('、')}`);
    }
  }

  const webDist = envValue(env, 'CPM_WEB_DIST');
  const fallback = bundledWebDist(resourcesDir);
  if (
    webDist !== undefined &&
    path.resolve(webDist) !== path.resolve(fallback) &&
    !exists(path.join(webDist, 'index.html')) &&
    exists(path.join(fallback, 'index.html'))
  ) {
    env.CPM_WEB_DIST = fallback;
    notes.push(`CPM_WEB_DIST=${webDist} 下没有 index.html，改用当前安装包的界面：${fallback}`);
  }
  return notes;
}

export interface ApplyBundledRuntimeOptions {
  /** Resources/app（CPM_DESKTOP_RESOURCES）。 */
  resourcesDir: string;
  /** 要改的环境，默认 process.env。 */
  env?: NodeJS.ProcessEnv;
  /** 测试注入：是否装了命令行工具（默认实时探测，只在确实需要判断时才调用）。 */
  developerToolsPresent?: () => boolean;
  /** 测试注入：系统 python3 桩的路径（默认 /usr/bin/python3；只在 macOS 上看）。 */
  systemPythonStub?: string;
  /** 测试注入：平台（默认 process.platform）：决定随包布局（Windows 是 python.exe + .cmd 包装）、PATH 分隔符、要不要管 macOS 安装桩。 */
  platform?: string;
}

export interface BundledRuntime {
  /** 已并进 env.PATH 的 runtime/bin（payload 里没有时 undefined）。 */
  binDir?: string;
  /** 内置 python3（payload 里有且可执行时）。 */
  python?: string;
  /** 给启动日志的说明行。 */
  notes: string[];
}

/**
 * 接上随包运行时（必须在 composePath 之后、configureCalculatePython 之前调用）：
 * 1. CPM_CALCULATE_PYTHON 未设 → 指向内置 python3：calculate 用固定版本、自带 dateutil 的解释器，不看用户机器上有没有 Python；
 * 2. PYTHONDONTWRITEBYTECODE=1（未设时）：.app 里有 .py（内置 npm 的 node-gyp、内置 stdlib），任何 Python——包括用户自己的——
 *    import 它们时都不许往带签名的包里写 .pyc。只影响字节码缓存，不改变行为。
 *    注意 calculate 以 `python -I` 运行、会忽略所有 PYTHON* 变量，它靠的是构建期 unchecked-hash 预编译，不靠这个变量；
 * 3. runtime/bin 并进 PATH：默认末尾兜底；macOS 上系统 python3 是安装桩时插到 /usr/bin 前面（见 withBundledBin）。
 *    Linux / Windows 没有这种桩，一律末尾兜底（Windows 的 WindowsApps 里的 python.exe「应用执行别名」调用即退出、不弹框、不挂起，
 *    不做特殊处理：用户在 Shell 工具里敲 python 命中它时会看到系统提示去应用商店装）。PATH 分隔符按平台（Windows `;`）。
 *
 * 故意不在这里全局设 PYTHONNOUSERSITE：它会让用户自己的 python3（比如命令行工具的 3.9 + pip install --user 装的包）
 * 在 Shell 工具 / MCP 里找不到用户级包。内置解释器的 PYTHONNOUSERSITE 由 runtime/bin/python3 包装脚本只对它自己设。
 * 不抛异常：payload 里没有 runtime/ 时（旧包、源码运行）什么都不改。
 */
export function applyBundledRuntime(options: ApplyBundledRuntimeOptions): BundledRuntime {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const paths = bundledRuntimePaths(options.resourcesDir, platform);
  const result: BundledRuntime = { notes: [] };

  if (isExecutableFile(paths.python, platform)) {
    result.python = paths.python;
    const preset = envValue(env, 'CPM_CALCULATE_PYTHON');
    if (preset === undefined) {
      env.CPM_CALCULATE_PYTHON = paths.python;
      result.notes.push(`calculate 使用内置 Python：${paths.python}`);
    } else {
      result.notes.push(`calculate 保留已设置的 CPM_CALCULATE_PYTHON=${preset}（内置 Python 未启用）`);
    }
  }

  if (!isDirectory(paths.binDir)) {
    if (result.python === undefined) result.notes.push('安装包里没有随包运行时（runtime/），跳过');
    return result;
  }
  result.binDir = paths.binDir;
  if (envValue(env, 'PYTHONDONTWRITEBYTECODE') === undefined) env.PYTHONDONTWRITEBYTECODE = '1';

  const stub = options.systemPythonStub ?? SYSTEM_PYTHON_STUB;
  const stubDir = path.dirname(stub);
  const pathParts = (env.PATH ?? '').split(pathDelimiter(platform));
  // 只有 macOS 有安装桩；只有真的会撞上桩时才去探测命令行工具（xcode-select 要起子进程）
  const beforeStub =
    platform === 'darwin' &&
    isExecutableFile(path.join(paths.binDir, 'python3'), platform) &&
    pathParts.includes(stubDir) &&
    fs.existsSync(stub) &&
    !(options.developerToolsPresent ?? developerToolsPresent)();
  env.PATH = withBundledBin(env.PATH, paths.binDir, beforeStub ? stubDir : undefined, platform);
  result.notes.push(
    beforeStub
      ? `随包命令（node/npm/npx/python3）已插到 PATH 的 ${stubDir} 之前：${stub} 是未装命令行工具时的安装桩`
      : `随包命令（node/npm/npx/python3）已追加到 PATH 末尾兜底：${paths.binDir}`,
  );
  return result;
}

export interface SeedBundledModelsOptions {
  /** Resources/app（CPM_DESKTOP_RESOURCES）。 */
  resourcesDir: string;
  /** 数据目录（CPM_DATA_DIR）；感知插件读的是 <dataDir>/models。 */
  dataDir: string;
}

export interface SeedBundledModelsResult {
  /** 目标目录 <dataDir>/models。 */
  modelsDir: string;
  /** 本次从安装包拷过去的文件（相对 models/ 的路径，/ 分隔）。 */
  copied: string[];
  /** 已存在、没动的文件。 */
  skipped: string[];
  /** 拷贝失败的文件（不抛异常：模型缺失只会让对应感知能力降级）。 */
  failed: Array<{ file: string; error: string }>;
}

/** models/ 下的全部常规文件（相对路径，跳过软链与点文件）。 */
function listModelFiles(root: string, rel = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const child = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listModelFiles(root, child));
    else if (entry.isFile()) out.push(child);
  }
  return out.sort();
}

function lexists(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * 把安装包里的模型补进数据目录：<dataDir>/models 下缺哪个文件就从 <resourcesDir>/models 拷哪个，
 * 已有的一律不覆盖（用户可能自己换过）。先拷成 .cpm-seed.part、核对大小再改名，半截文件不会被当成「已有」。
 * 同卷时走 APFS 克隆（COPYFILE_FICLONE），不额外占空间。必须在 startServer 之前调用（感知插件启动即检查模型）。
 */
export function seedBundledModels(options: SeedBundledModelsOptions): SeedBundledModelsResult {
  const source = path.join(options.resourcesDir, BUNDLED_MODELS_DIR);
  const modelsDir = path.join(options.dataDir, BUNDLED_MODELS_DIR);
  const result: SeedBundledModelsResult = { modelsDir, copied: [], skipped: [], failed: [] };
  let files: string[];
  try {
    files = isDirectory(source) ? listModelFiles(source) : [];
  } catch (error) {
    result.failed.push({ file: '.', error: error instanceof Error ? error.message : String(error) });
    return result;
  }
  for (const rel of files) {
    const from = path.join(source, rel);
    const to = path.join(modelsDir, rel);
    if (lexists(to)) {
      result.skipped.push(rel);
      continue;
    }
    const part = `${to}.cpm-seed.part`;
    try {
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, part, fs.constants.COPYFILE_FICLONE);
      const expected = fs.statSync(from).size;
      const got = fs.statSync(part).size;
      if (got !== expected) throw new Error(`大小不符：应为 ${expected} 字节，实得 ${got}`);
      fs.renameSync(part, to);
      result.copied.push(rel);
    } catch (error) {
      try {
        fs.rmSync(part, { force: true });
      } catch {
        // 目标目录本身就不可用（比如被同名文件挡住）：没有临时文件可清
      }
      result.failed.push({ file: rel, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
