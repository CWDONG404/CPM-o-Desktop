/**
 * 应用版本与运行环境信息（GET /api/v1/app/info 数据源）。
 *
 * 版本来源：
 * - 桌面包：`$CPM_DESKTOP_RESOURCES/app-version.json`（打包脚本写入：product/version/commit/builtAt/channel/node，
 *   以及产品链接 links，见下方 PRODUCT_LINK_ENV）；
 * - 源码运行：仓库根 package.json 的 version + 可选 git 短 sha（desktop=false）。
 *
 * 自动安装前置判断（canAutoInstall）只看文件系统条件，签名/团队校验在安装时做（失败回落「打开安装包」）。
 *
 * 桌面壳能力（shell）：壳拉起 sidecar 时注入 CPM_DESKTOP_SHELL_FEATURES（逗号分隔，外观契约，见 desktop/README.md）：
 *   appearance-v1（恒有）| material=liquid-glass|vibrancy|mica|acrylic | titlebar=overlay
 *   | native-glass（macOS 26+ 且 WKWebView 有原生玻璃开关：玻璃档页面里的 -apple-visual-effect 由系统画真正的 Liquid Glass）
 * 这是「壳在本机能做什么」，不是此刻的状态——此刻实际生效的材质、原生玻璃开关开没开看页面里的 window.__CPM_SHELL_APPEARANCE__
 * （material / nativeGlass）。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RELEASE_PROFILE, type AutoInstallBlockedCode } from '@cpmo/protocol';
import { readProductEnv } from './env-names';

/**
 * 更新源里的产品段（`<base>/<product>/<渠道>/latest.json`，渠道见 depotChannel）。
 * **不随产品更名**：它已烤进全部已发布的二进制，且 depot 没有 slug 改名端点；
 * 改了老客户端只会 404 并被当成「暂无发布」静默吞掉，表现为永远停在旧版。
 */
export const APP_PRODUCT = 'cpm-harness';
export const APP_VERSION_FILE = 'app-version.json';

/** Node 的 process.arch → Go 风格 GOARCH（depot 渠道名用；不在表里的原样，如 arm64 / arm / riscv64）。 */
const DEPOT_ARCH: Readonly<Record<string, string>> = { x64: 'amd64', ia32: '386' };
/** Node 的 process.platform → Go 风格 GOOS（不在表里的原样，如 darwin / linux / freebsd）。 */
const DEPOT_OS: Readonly<Record<string, string>> = { win32: 'windows' };
/** 合法的渠道名（`<os>-<arch>`，小写字母数字）：app-version.json 里的值不合这个形状就不拿去拼 URL。 */
const DEPOT_CHANNEL_RE = /^[a-z0-9]+-[a-z0-9]+$/;

/**
 * 本机对应的 depot 发布渠道（Go 风格 `GOOS-GOARCH`）：darwin-arm64 / darwin-amd64 / linux-amd64 / linux-arm64 / windows-amd64。
 * 不能直接拼 `${process.platform}-${process.arch}`：Intel Mac 是 darwin-x64、Windows 是 win32-x64，depot 上都不存在
 * （会被当成「暂无发布」静默吞掉，表现为永远停在旧版）。
 */
export function depotChannel(platform: string = process.platform, arch: string = process.arch): string {
  return `${DEPOT_OS[platform] ?? platform}-${DEPOT_ARCH[arch] ?? arch}`;
}

/** 渠道名形状对不对（`<os>-<arch>`，小写字母数字；不保证 depot 上真有这个渠道）。 */
export function isDepotChannel(value: unknown): value is string {
  return typeof value === 'string' && DEPOT_CHANNEL_RE.test(value);
}

/**
 * 把外来的渠道名（app-version.json 的 channel）规范成 depot 渠道名：形状不对 → undefined（调用方回落 depotChannel()）；
 * 误写成 Node 风格的（win32-x64 / darwin-x64）顺手映射成 Go 风格（windows-amd64 / darwin-amd64）。
 */
export function normalizeDepotChannel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!isDepotChannel(trimmed)) return undefined;
  const [os, arch] = trimmed.split('-') as [string, string];
  return depotChannel(os, arch);
}

/** 壳能力环境变量（外观契约）。 */
export const SHELL_FEATURES_ENV = 'CPM_DESKTOP_SHELL_FEATURES';
/** 壳能力里「原生玻璃开关可用」的标记（壳 appearance.rs 的 NATIVE_GLASS_FEATURE）。 */
export const SHELL_NATIVE_GLASS_FEATURE = 'native-glass';
/** 原生窗口材质词表（none = 壳在本机上不了任何材质）。 */
export const SHELL_MATERIALS = ['liquid-glass', 'vibrancy', 'mica', 'acrylic', 'none'] as const;
export type ShellMaterial = (typeof SHELL_MATERIALS)[number];

/** GET /app/info 的 shell 字段：桌面壳的外观能力（非桌面 / 壳没注入 CPM_DESKTOP_SHELL_FEATURES 时为 null）。 */
export interface ShellInfo {
  /** 原样的能力列表（去空白、去重、保序），如 ['appearance-v1', 'material=liquid-glass', 'titlebar=overlay']。 */
  features: string[];
  /** 本机能上的原生材质：macOS 26+ liquid-glass、macOS 13–25 vibrancy、Windows 11 mica、Windows 10 acrylic，否则 none。 */
  material: ShellMaterial;
  /** 能否把标题栏切成 overlay（玻璃生效时内容延伸到标题栏下，页面在顶部让出 titlebarInset 并放拖动条）。 */
  titlebarOverlay: boolean;
  /**
   * 能否打开原生玻璃开关（壳报了 native-glass：macOS 26+ 的 WKWebView）。能时玻璃档页面里写的
   * `-apple-visual-effect: -apple-system-glass-material*` 由系统画真正的 Liquid Glass；标准档壳一律不开。
   */
  nativeGlass: boolean;
}

/** 解析 CPM_DESKTOP_SHELL_FEATURES：非桌面、未设置或全空 → null；未知 material 值按 none。 */
export function parseShellFeatures(raw: string | undefined, desktop = true): ShellInfo | null {
  if (!desktop || raw === undefined) return null;
  const features: string[] = [];
  for (const part of raw.split(',')) {
    const token = part.trim();
    if (token !== '' && !features.includes(token)) features.push(token);
  }
  if (features.length === 0) return null;
  const declared = features.find((token) => token.startsWith('material='))?.slice('material='.length);
  const material = (SHELL_MATERIALS as readonly string[]).includes(declared ?? '') ? (declared as ShellMaterial) : 'none';
  return {
    features,
    material,
    titlebarOverlay: features.includes('titlebar=overlay'),
    nativeGlass: features.includes(SHELL_NATIVE_GLASS_FEATURE),
  };
}

/**
 * 产品链接（更新源 / 产品首页 / 用户指南）——**代码里不内置任何部署方专属地址**，一律由部署方注入。
 * 三档，先到先得：
 *   1. 环境变量 `CPM_UPDATE_BASE` / `CPM_HOMEPAGE_URL` / `CPM_USER_GUIDE_URL`；
 *   2. 桌面包里 app-version.json 的 `links` 块（打包时由 desktop/scripts/build.sh 从同名环境变量写进去，
 *      用户机器上没有这些环境变量，所以包里这一份才是桌面客户端的实际来源）；
 *   3. 产品首页与使用文档：回落公开缺省 `PUBLIC_PRODUCT_LINKS`（开源发行开箱就有「帮助」两条入口）。
 *      **更新源没有缺省**：公开发行没有可用的更新源，空串 = 不检查更新、一个请求都不发。
 *      使用文档的公开缺省指公开仓里那份**开源版**使用手册（`docs/user-guide.zh-CN.md`），与官方发行的
 *      内部手册是两份不同的文档——内部构建靠 release.env 注入内部手册地址，别让它落到公开那份。
 * 注入值永远优先：前两档只要给了非空值就用它，第 3 档只在前两档都是空的时候才生效（回落点在取值链路末端，
 * 不在展示层——界面拿到什么就渲染什么，空串仍然是「没有这个入口」，不渲染死链）。
 */
export const PRODUCT_LINK_ENV = {
  updateBase: 'CPM_UPDATE_BASE',
  homepage: 'CPM_HOMEPAGE_URL',
  userGuide: 'CPM_USER_GUIDE_URL',
} as const;

/** 产品链接三元组；每一项都可能是空串（= 没有这个入口）。 */
export interface ProductLinks {
  /** 更新源基地址（`<base>/<product>/<渠道>/latest.json`）。 */
  updateBase: string;
  /** 产品首页。 */
  homepage: string;
  /** 用户指南。 */
  userGuide: string;
}

const EMPTY_PRODUCT_LINKS: ProductLinks = { updateBase: '', homepage: '', userGuide: '' };

/**
 * 开源发行的缺省产品链接——**全树唯一一处**：换地址（官网域名定下来、或者改公开仓名）只改这里。
 *
 * 它不是「内置部署方地址」那一类东西：产品首页是公开仓自己的入口，开源用户开箱就该能点开；
 * 部署方要换成自己的，走 `PRODUCT_LINK_ENV` 的 `CPM_HOMEPAGE_URL` 或桌面包里的 `links`（注入值优先，见上面的三档）。
 * **不含 updateBase**：更新源缺省必须是空串，否则公开发行会多出一颗必坏的「检查更新」。
 */
export const PUBLIC_PRODUCT_LINKS: Readonly<Pick<ProductLinks, 'homepage' | 'userGuide'>> = {
  homepage: 'https://github.com/OpenBMB/CPM-o-Desktop/releases',
  userGuide: 'https://github.com/OpenBMB/CPM-o-Desktop/blob/main/docs/user-guide.zh-CN.md',
};

/** 桌面包 app-version.json 里的 `links` 块（非桌面 / 没这块 / 字段不是字符串 → 相应项缺省为空）。 */
export function readPackagedLinks(resourcesDir: string | null | undefined): Partial<ProductLinks> {
  if (resourcesDir === null || resourcesDir === undefined || resourcesDir === '') return {};
  const raw = readJson(path.join(resourcesDir, APP_VERSION_FILE));
  const links = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>).links : undefined;
  if (typeof links !== 'object' || links === null) return {};
  const record = links as Record<string, unknown>;
  return { updateBase: str(record.updateBase), homepage: str(record.homepage), userGuide: str(record.userGuide) };
}

/**
 * 环境变量 > 桌面包 app-version.json 的 links > 公开缺省（homepage 与 userGuide 都有缺省；updateBase 没有）。
 * 回落只在这一处发生——**注入了非空值就一定用注入值**，不会被缺省盖掉。
 */
export function resolveProductLinks(
  env: NodeJS.ProcessEnv = process.env,
  resourcesDir: string | null = null,
): ProductLinks {
  const packaged = readPackagedLinks(resourcesDir);
  const pick = (key: keyof ProductLinks): string => envValue(env, PRODUCT_LINK_ENV[key]) ?? packaged[key] ?? '';
  return {
    ...EMPTY_PRODUCT_LINKS,
    // 尾斜杠在这里就去掉：下游是 `${base}/...` 拼接
    updateBase: pick('updateBase').replace(/\/+$/, ''),
    // 两处都没注入（空串）才回落公开缺省（首页 → 公开仓 Releases；使用文档 → 公开仓里那份开源版手册）
    homepage: pick('homepage') || PUBLIC_PRODUCT_LINKS.homepage,
    userGuide: pick('userGuide') || PUBLIC_PRODUCT_LINKS.userGuide,
  };
}

export interface AppVersionInfo {
  product: string;
  version: string;
  commit: string;
  builtAt: string;
  channel: string;
  /** 打包时钉的 Node 版本（源码运行=当前进程版本）。 */
  node: string;
  /** 是否来自桌面包的 app-version.json。 */
  fromPackage: boolean;
}

/** GET /app/info 响应体。 */
export interface AppInfo {
  product: string;
  version: string;
  commit: string;
  builtAt: string;
  channel: string;
  /**
   * 这个成品是哪一套发行口径（`RELEASE_PROFILE.id`，如 internal / oss / cn）——**只读诊断字段**，
   * 没有任何代码按它分叉（分叉一律落在发行口径那份数据上，见 decoupling-conventions §3）。
   * 用处是拿到一个包能当场核出它是哪一版：`curl .../app/info | jq .releaseProfile`。
   */
  releaseProfile: string;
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
  /** 桌面壳的外观能力（非桌面 / 壳未注入 CPM_DESKTOP_SHELL_FEATURES 时 null）。 */
  shell: ShellInfo | null;
  /** 更新源基地址；**空串 = 没有配置更新源**，前端据此隐藏「检查更新」。 */
  updateBase: string;
  /** 产品首页（没注入时已回落 `PUBLIC_PRODUCT_LINKS`）；**空串 = 没有这个入口**，前端据此隐藏链接。 */
  homepageUrl: string;
  /** 用户指南（没注入时已回落 `PUBLIC_PRODUCT_LINKS` 的公开手册）；**空串 = 没有这个入口**，前端据此隐藏链接。 */
  userGuideUrl: string;
  canAutoInstall: boolean;
  autoInstallBlockedReason?: string;
  /** 不能自动安装的机器码（与 autoInstallBlockedReason 成对；前端按它渲染文案，老后端没有时回落原文）。 */
  autoInstallBlockedCode?: AutoInstallBlockedCode;
}

export interface AppEnvironment {
  desktop: boolean;
  home: string;
  dataDir: string;
  configFile: string;
  logsDir: string;
  logFile: string | null;
  appPath: string | null;
  resourcesDir: string | null;
  /** 壳进程 pid（CPM_DESKTOP_SHELL_PID）。 */
  shellPid: number | null;
  /** 壳能力（CPM_DESKTOP_SHELL_FEATURES）；缺省视为 null。 */
  shell?: ShellInfo | null;
  /** 更新源基地址（空串 = 没有配置更新源）。 */
  updateBase: string;
  /** 产品首页（空串 = 没有这个入口）。 */
  homepageUrl: string;
  /** 用户指南（空串 = 没有这个入口）。 */
  userGuideUrl: string;
  downloadsDir: string;
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback;
}

/** 向上找含 pnpm-workspace.yaml 的仓库根（找不到回 undefined）。 */
export function findRepoRoot(start: string): string | undefined {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function gitShortSha(repoRoot: string): string {
  // 没有 .git 就不调 git：未装开发者工具的机器上 /usr/bin/git 是会弹安装对话框的桩
  if (!fs.existsSync(path.join(repoRoot, '.git'))) return '';
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

/**
 * 读版本信息：优先 resourcesDir/app-version.json；否则仓库根 package.json（+git 短 sha）。
 * repoStart 缺省为本文件所在目录（dist/ 或 src/ 向上找仓库根）。
 */
export function loadVersionInfo(options: { resourcesDir?: string | null; repoStart?: string } = {}): AppVersionInfo {
  if (options.resourcesDir) {
    const raw = readJson(path.join(options.resourcesDir, APP_VERSION_FILE));
    if (typeof raw === 'object' && raw !== null) {
      const record = raw as Record<string, unknown>;
      const version = str(record.version);
      if (version !== '') {
        return {
          product: str(record.product, APP_PRODUCT),
          version,
          commit: str(record.commit),
          builtAt: str(record.builtAt),
          // 构建脚本写入的渠道优先（它知道自己打的是哪个渠道的包）；缺省 / 形状不对才按本机推导
          channel: normalizeDepotChannel(record.channel) ?? depotChannel(),
          node: str(record.node, process.version),
          fromPackage: true,
        };
      }
    }
  }
  const repoRoot = findRepoRoot(options.repoStart ?? __dirname);
  const pkg = repoRoot !== undefined ? readJson(path.join(repoRoot, 'package.json')) : undefined;
  const version = typeof pkg === 'object' && pkg !== null ? str((pkg as Record<string, unknown>).version, '0.0.0') : '0.0.0';
  return {
    product: APP_PRODUCT,
    version,
    commit: repoRoot !== undefined ? gitShortSha(repoRoot) : '',
    builtAt: '',
    channel: 'source',
    node: process.version,
    fromPackage: false,
  };
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value !== undefined && value !== '' ? value : undefined;
}

/** 当前进程是否桌面模式（壳启动时注入 CPM_DESKTOP=1）。 */
export function isDesktopEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = envValue(env, 'CPM_DESKTOP');
  return value !== undefined && value !== '0' && value.toLowerCase() !== 'false';
}

/**
 * 桌面家目录（CPMO_HOME > 旧名 CPM_HARNESS_HOME > ~/.cpm-harness；库/日志/配置的共同父目录）。
 * 默认路径按已拍板的「用户数据零迁移」保持 `~/.cpm-harness` 不变，只有变量名随产品更名。
 */
export function resolveProductHome(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(readProductEnv(env, 'CPMO_HOME') ?? path.join(os.homedir(), '.cpm-harness'));
}

/** 根配置文件路径（与 core services/config.ts 同口径：CPM_CONFIG_FILE > ~/.cpm-harness/config.json）。 */
export function resolveConfigFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(envValue(env, 'CPM_CONFIG_FILE') ?? path.join(os.homedir(), '.cpm-harness', 'config.json'));
}

/** 运行环境快照（env 在桌面入口里已补好默认值，这里只读）。 */
export function resolveAppEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  overrides: { dataDir?: string } = {},
): AppEnvironment {
  const desktop = isDesktopEnv(env);
  const home = resolveProductHome(env);
  const logsDir = path.join(home, 'logs');
  const pidOf = (name: string): number | null => {
    const value = Number(envValue(env, name));
    return Number.isInteger(value) && value > 0 ? value : null;
  };
  const resourcesDir = envValue(env, 'CPM_DESKTOP_RESOURCES') ?? null;
  const links = resolveProductLinks(env, resourcesDir);
  return {
    desktop,
    home,
    // 数据根以 core constants.DEFAULT_DATA_DIR 为准（startServer 传入）；这里的推导只是兜底
    dataDir: path.resolve(overrides.dataDir ?? envValue(env, 'CPM_DATA_DIR') ?? path.join(home, 'data')),
    configFile: resolveConfigFilePath(env),
    logsDir,
    logFile: desktop ? path.join(logsDir, 'desktop.log') : null,
    appPath: envValue(env, 'CPM_DESKTOP_APP') ?? null,
    resourcesDir,
    shellPid: pidOf('CPM_DESKTOP_SHELL_PID'),
    shell: parseShellFeatures(envValue(env, SHELL_FEATURES_ENV), desktop),
    updateBase: links.updateBase,
    homepageUrl: links.homepage,
    userGuideUrl: links.userGuide,
    downloadsDir: path.resolve(envValue(env, 'CPM_DOWNLOADS_DIR') ?? defaultDownloadsDir(env)),
  };
}

/**
 * 「下载」文件夹：macOS / Windows 是 ~/Downloads（Windows 即 %USERPROFILE%\Downloads）；
 * Linux 按 XDG：环境变量 XDG_DOWNLOAD_DIR → ~/.config/user-dirs.dirs 里的 XDG_DOWNLOAD_DIR（中文桌面常是 ~/下载）→ ~/Downloads。
 */
export function defaultDownloadsDir(
  env: NodeJS.ProcessEnv = process.env,
  options: { platform?: string; homedir?: string; readFile?: (file: string) => string | undefined } = {},
): string {
  const home = options.homedir ?? os.homedir();
  const fallback = path.join(home, 'Downloads');
  if ((options.platform ?? process.platform) !== 'linux') return fallback;
  const fromEnv = envValue(env, 'XDG_DOWNLOAD_DIR');
  if (fromEnv !== undefined && path.isAbsolute(fromEnv)) return fromEnv;
  const readFile =
    options.readFile ??
    ((file: string): string | undefined => {
      try {
        return fs.readFileSync(file, 'utf8');
      } catch {
        return undefined;
      }
    });
  const configHome = envValue(env, 'XDG_CONFIG_HOME') ?? path.join(home, '.config');
  const text = readFile(path.join(configHome, 'user-dirs.dirs'));
  // 行格式（xdg-user-dirs-update 写入）：XDG_DOWNLOAD_DIR="$HOME/下载"；只认 $HOME/ 开头或绝对路径
  const raw = text !== undefined ? /^\s*XDG_DOWNLOAD_DIR\s*=\s*"([^"]*)"\s*$/m.exec(text)?.[1] : undefined;
  if (raw === undefined || raw === '' || raw === '$HOME' || raw === '$HOME/') return fallback;
  if (raw.startsWith('$HOME/')) return path.join(home, raw.slice('$HOME/'.length));
  return path.isAbsolute(raw) ? raw : fallback;
}

export interface AutoInstallInput {
  desktop: boolean;
  platform: string;
  appPath: string | null;
  /** 可写探测（测试注入）。 */
  writable?: (target: string) => boolean;
  /** 目录存在探测（测试注入）。 */
  isDirectory?: (target: string) => boolean;
}

export interface AutoInstallVerdict {
  canAutoInstall: boolean;
  reason?: string;
  /** 不能自动安装的机器码（canAutoInstall=false 时必有）。 */
  code?: AutoInstallBlockedCode;
}

const defaultWritable = (target: string): boolean => {
  try {
    fs.accessSync(target, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

const defaultIsDirectory = (target: string): boolean => {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
};

function blocked(code: AutoInstallBlockedCode, reason: string): AutoInstallVerdict {
  return { canAutoInstall: false, reason, code };
}

/**
 * 「安装并重启」前置条件：桌面模式 + macOS + CPM_DESKTOP_APP 是 .app、不在安装盘（/Volumes/）上、
 * 不处于 App Translocation（隔离运行）、父目录与 bundle 都可写。任一不满足给出原因（code = 机器码，前端按它渲染；
 * reason = 原有的中文原文，给老前端与日志）。Linux / Windows 一律 platform-unsupported：下载完成后在文件管理器里
 * 显示安装包、由用户手动安装（换包靠 hdiutil / ditto / codesign，只有 macOS 有）。
 */
export function evaluateAutoInstall(input: AutoInstallInput): AutoInstallVerdict {
  const writable = input.writable ?? defaultWritable;
  const isDirectory = input.isDirectory ?? defaultIsDirectory;
  if (!input.desktop) return blocked('source-run', '源码运行：git pull 后重新构建即可更新');
  if (input.platform !== 'darwin') return blocked('platform-unsupported', '自动安装仅支持 macOS');
  const appPath = input.appPath;
  if (appPath === null || appPath === '') return blocked('app-path-missing', '壳没有告知应用位置（CPM_DESKTOP_APP 未设置）');
  const normalized = path.resolve(appPath);
  if (!normalized.endsWith('.app')) return blocked('not-app-bundle', `应用位置不是 .app 包：${normalized}`);
  if (normalized.startsWith('/Volumes/')) {
    return blocked('on-install-volume', '应用正从安装盘运行，请先把 CPM-o Desktop 拖进「应用程序」再打开');
  }
  if (normalized.includes('/AppTranslocation/')) {
    return blocked('translocated', 'macOS 正以隔离方式运行本应用（App Translocation），请把它移到「应用程序」文件夹后重新打开');
  }
  if (!isDirectory(normalized)) return blocked('bundle-missing', `找不到应用包：${normalized}`);
  const parent = path.dirname(normalized);
  if (!writable(parent)) return blocked('not-writable', `没有写权限：${parent}（请用「打开安装包」手动替换）`);
  if (!writable(normalized)) return blocked('not-writable', `没有写权限：${normalized}（请用「打开安装包」手动替换）`);
  return { canAutoInstall: true };
}

export function buildAppInfo(version: AppVersionInfo, environment: AppEnvironment, verdict: AutoInstallVerdict): AppInfo {
  return {
    product: version.product,
    version: version.version,
    commit: version.commit,
    builtAt: version.builtAt,
    channel: version.channel,
    releaseProfile: RELEASE_PROFILE.id,
    desktop: environment.desktop,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    home: environment.home,
    dataDir: environment.dataDir,
    configFile: environment.configFile,
    configFileExists: fs.existsSync(environment.configFile),
    logFile: environment.logFile,
    appPath: environment.appPath,
    shell: environment.shell ?? null,
    updateBase: environment.updateBase,
    homepageUrl: environment.homepageUrl,
    userGuideUrl: environment.userGuideUrl,
    canAutoInstall: verdict.canAutoInstall,
    ...(verdict.reason !== undefined ? { autoInstallBlockedReason: verdict.reason } : {}),
    ...(verdict.code !== undefined ? { autoInstallBlockedCode: verdict.code } : {}),
  };
}
