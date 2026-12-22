/**
 * harness 自述（hello 帧里的 name / version）。`harness` 是 eval_bridge_v1 的线上字段名，`HARNESS_NAME`
 * 的取值 `cpm-harness` 是与评测平台约定的协议值：更名为 CPM-o Desktop 后两者都保持原样。
 *
 * 版本来源依次：环境变量 CPMO_VERSION（旧名 CPM_HARNESS_VERSION 仍识别）→ 制品根的 MANIFEST（显式
 * `version: x.y.z` 行优先；否则取首个语义化版本记号——预发布段只接受点分标识符，
 * `cpm-harness-0.2.21-eval.1-linux-x64.tar.gz` 这类制品文件名只会取出 0.2.21-eval.1，不会把平台/扩展名吞进去）
 * → 向上找到根 package.json（名为 cpmo-desktop，更名前叫 cpm-harness）的 version → '0.0.0'。
 *
 * 2026-10-13 沙盒组件 0.2.21-eval.1 的 hello.version 报成了整个制品文件名（平台据此做会话发现），由此收紧。
 */
import fs from 'node:fs';
import path from 'node:path';
import { PRODUCT_ENV_ALIASES } from '@cpmo/protocol';

/** hello 帧 `harness.name`：与评测平台约定的协议值，更名后保持原值。 */
export const HARNESS_NAME = 'cpm-harness';
export const ENV_HARNESS_VERSION = 'CPMO_VERSION';
/** 更名前的旧名，继续识别（外部仓库与已发布的沙盒组件仍在设它）。 */
export const ENV_HARNESS_VERSION_LEGACY = PRODUCT_ENV_ALIASES[ENV_HARNESS_VERSION];
/** 向上找版本时认的根 package.json 名字（更名前后两种都认，免得改名当天 hello.version 掉回 0.0.0）。 */
const ROOT_PACKAGE_NAMES: ReadonlySet<string> = new Set(['cpmo-desktop', HARNESS_NAME]);
const FALLBACK_VERSION = '0.0.0';
/** 语义化版本记号：主.次.修订[-预发布.标识符…]；预发布标识符不含连字符（制品文件名的 `-linux-x64` 不会被吞进去）。 */
const SEMVER_TOKEN = /(?<![\w.])(\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?)/;
/** MANIFEST 里的显式版本行：`version: x.y.z` / `VERSION=x.y.z` / `cpm-harness x.y.z`。 */
const EXPLICIT_VERSION_LINE = /^\s*(?:version|VERSION|Version|cpm-harness)\s*[:=\s]\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?)\s*$/m;
/** 向上最多找这么多层目录（dist/plugins/eval-bridge → 仓库根要 4 层；制品根再多几层兜底）。 */
const MAX_WALK_UP = 8;

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** 制品文件名里紧跟版本号的平台 / 架构词：出现在预发布段开头时说明那不是预发布，而是 `-linux-x64` 这类后缀。 */
const PLATFORM_WORDS = new Set(['linux', 'darwin', 'macos', 'mac', 'win32', 'win', 'windows', 'x64', 'x86', 'amd64', 'arm64', 'aarch64', 'universal']);

/** 去掉以平台 / 架构词开头的伪预发布段（`0.2.24-darwin` → `0.2.24`；`0.2.21-eval.1` 原样）。 */
function stripPlatformPrerelease(version: string): string {
  const dash = version.indexOf('-');
  if (dash < 0) return version;
  const firstIdentifier = version.slice(dash + 1).split('.')[0]?.toLowerCase() ?? '';
  return PLATFORM_WORDS.has(firstIdentifier) ? version.slice(0, dash) : version;
}

/** 从 MANIFEST 文本里取版本：显式 version 行优先，否则首个语义化版本记号（去伪预发布段）；都没有返回 undefined。 */
export function versionFromManifest(text: string): string | undefined {
  const explicit = EXPLICIT_VERSION_LINE.exec(text);
  if (explicit?.[1] !== undefined) return explicit[1];
  const token = SEMVER_TOKEN.exec(text);
  return token?.[1] !== undefined ? stripPlatformPrerelease(token[1]) : undefined;
}

export function resolveHarnessVersion(startDir: string = __dirname, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = (env[ENV_HARNESS_VERSION] ?? env[ENV_HARNESS_VERSION_LEGACY])?.trim();
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < MAX_WALK_UP; depth += 1) {
    const manifest = readText(path.join(dir, 'MANIFEST'));
    if (manifest !== undefined) {
      const version = versionFromManifest(manifest);
      if (version !== undefined) return version;
    }
    const pkgText = readText(path.join(dir, 'package.json'));
    if (pkgText !== undefined) {
      try {
        const pkg = JSON.parse(pkgText) as { name?: unknown; version?: unknown };
        if (typeof pkg.name === 'string' && ROOT_PACKAGE_NAMES.has(pkg.name) && typeof pkg.version === 'string' && pkg.version !== '') return pkg.version;
      } catch {
        // 坏的 package.json 跳过
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return FALLBACK_VERSION;
}
