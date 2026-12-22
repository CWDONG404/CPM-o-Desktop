/**
 * CLI 可执行文件定位与版本探测（就绪清单 / 运行前解析 binPath）。
 *
 * - 定位：含路径分隔符按路径直查；否则先扫 PATH，再扫常见安装位置（桌面端从 Finder 启动时 PATH 很短，
 *   ~/.grok/bin、~/.local/bin（uv tool）、/opt/homebrew/bin 等常不在里面）；Windows 按 PATHEXT 补扩展名
 *   （`claude` → `claude.cmd`，不认 npm 同目录那份给 Git Bash 用的无扩展名 sh 脚本），并补查 npm 全局目录 %APPDATA%\npm；
 * - 版本：`<bin> --version`（离线、带超时、不走 shell、最小环境不带宿主密钥），结果按 bin 缓存 60s；
 *   Windows 上 .cmd 包装经 cmd.exe 起（见 services/platform-exec）。
 */
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { EXEC_WINDOWS_ENV_KEYS } from '../../constants';
import { hasPathSeparator, prepareSpawn, preparedSpawnOptions, resolveExecutable } from '../../services/platform-exec';

/** PATH 之外额外查找的常见安装目录（按顺序）。 */
export function extraBinDirs(home = os.homedir(), platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  const common = [
    join(home, '.grok', 'bin'),
    join(home, '.local', 'bin'),
    join(home, '.opencode', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.claude', 'local'),
  ];
  if (platform === 'win32') {
    // npm i -g 的 .cmd 包装默认落在 %APPDATA%\npm（Node 安装器会把它加进用户 PATH；这里兜底 PATH 没带上的情况）
    return env.APPDATA !== undefined && env.APPDATA !== '' ? [...common, join(env.APPDATA, 'npm')] : common;
  }
  return [...common, '/opt/homebrew/bin', '/usr/local/bin'];
}

/** 解析可执行文件的绝对路径（找不到返回 undefined）。 */
export function resolveAgentBinary(bin: string, envPath = process.env.PATH ?? '', platform: NodeJS.Platform = process.platform): string | undefined {
  if (bin === '') return undefined;
  const direct = hasPathSeparator(bin, platform);
  const found = resolveExecutable(bin, { platform, envPath, ...(direct ? {} : { extraDirs: extraBinDirs(os.homedir(), platform) }) });
  if (found === undefined) return undefined;
  return direct ? (platform === 'win32' ? path.win32 : path.posix).resolve(found) : found;
}

export interface AgentBinaryProbe {
  /** 是否找到可执行文件。 */
  found: boolean;
  /** 解析出的绝对路径。 */
  path?: string;
  /** --version 输出的首行（截断）。 */
  version?: string;
  /** 找不到 / 版本探测失败的说明。 */
  error?: string;
  checkedAt: number;
}

/**
 * `--version` 探测用的最小环境（P2-7）：只有 PATH（前置 CLI 所在目录）/ HOME / LANG 与两个静音开关，
 * 不带 BRAIN_API_KEY 等宿主密钥——探测对象可以是用户随手填的任意 binPath。
 */
export function versionProbeEnv(resolved: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const probe: Record<string, string> = {
    PATH: [p.dirname(resolved), env.PATH ?? ''].filter(Boolean).join(p.delimiter),
    NO_COLOR: '1',
    OPENHANDS_SUPPRESS_BANNER: '1',
  };
  if (env.HOME !== undefined) probe.HOME = env.HOME;
  if (env.LANG !== undefined) probe.LANG = env.LANG;
  // Windows：系统变量（SystemRoot / PATHEXT / ComSpec / USERPROFILE / APPDATA…）缺了 cmd 包装与 node 都起不来；不含密钥
  if (platform === 'win32') {
    for (const key of EXEC_WINDOWS_ENV_KEYS) {
      const value = env[key];
      if (value !== undefined) probe[key] = value;
    }
  }
  return probe;
}

const VERSION_CACHE_TTL_MS = 60_000;
const VERSION_TIMEOUT_MS = 5_000;
const cache = new Map<string, AgentBinaryProbe>();

/** 探测 bin（含 --version），结果缓存 60s；永不 reject。 */
export function probeAgentBinary(bin: string, versionArgs: readonly string[] = ['--version'], timeoutMs = VERSION_TIMEOUT_MS): Promise<AgentBinaryProbe> {
  const key = `${bin}\u0000${versionArgs.join(' ')}`;
  const cached = cache.get(key);
  if (cached !== undefined && Date.now() - cached.checkedAt < VERSION_CACHE_TTL_MS) return Promise.resolve(cached);
  const resolved = resolveAgentBinary(bin);
  if (resolved === undefined) {
    const probe: AgentBinaryProbe = { found: false, error: `未找到可执行文件：${bin}`, checkedAt: Date.now() };
    cache.set(key, probe);
    return Promise.resolve(probe);
  }
  return new Promise((resolve) => {
    const fail = (error: unknown): void => {
      const probe: AgentBinaryProbe = { found: true, path: resolved, error: `--version 失败：${String(error instanceof Error ? error.message : error).slice(0, 160)}`, checkedAt: Date.now() };
      cache.set(key, probe);
      resolve(probe);
    };
    const env = versionProbeEnv(resolved);
    let launch: ReturnType<typeof prepareSpawn>;
    try {
      // Windows：.cmd 包装经 cmd.exe、不弹控制台窗口；批处理参数不合法 / spawn 同步失败都折叠成探测失败（「永不 reject」）
      launch = prepareSpawn(resolved, [...versionArgs], { envPath: env.PATH });
    } catch (error) {
      fail(error);
      return;
    }
    try {
      execFile(
        launch.command,
        launch.args,
        {
          timeout: timeoutMs,
          maxBuffer: 256 * 1024,
          env,
          ...preparedSpawnOptions(launch),
        },
        (error, stdout, stderr) => {
          // stdout 取最后一条带版本号的行（横幅在前、版本在后）；stdout 没有再看 stderr 的第一条
          const versionLines = (text: string): string[] =>
            text.split('\n').map((line) => line.trim()).filter((line) => line !== '' && /\d+\.\d+/.test(line));
          const fromStdout = versionLines(String(stdout));
          const version = (fromStdout[fromStdout.length - 1] ?? versionLines(String(stderr))[0])?.slice(0, 120);
          const probe: AgentBinaryProbe = {
            found: true,
            path: resolved,
            ...(version !== undefined ? { version } : {}),
            ...(error !== null && version === undefined ? { error: `--version 失败：${String(error.message).slice(0, 160)}` } : {}),
            checkedAt: Date.now(),
          };
          cache.set(key, probe);
          resolve(probe);
        },
      );
    } catch (error) {
      fail(error);
    }
  });
}

/** 只读缓存（不触发探测；未探测过 / 已过期返回 undefined）。 */
export function peekAgentBinary(bin: string, versionArgs: readonly string[] = ['--version']): AgentBinaryProbe | undefined {
  const cached = cache.get(`${bin}\u0000${versionArgs.join(' ')}`);
  return cached !== undefined && Date.now() - cached.checkedAt < VERSION_CACHE_TTL_MS ? cached : undefined;
}

/** 清空版本缓存（测试 / 用户改了 binPath 后立即重测）。 */
export function clearAgentBinaryCache(): void {
  cache.clear();
}
