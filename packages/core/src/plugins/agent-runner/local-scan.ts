/**
 * 本机 CLI 子智能体进程扫描（scan_local_agents / agent_status「本机其它进程」/ GET /agent-runner/local-processes 的数据源）。
 *
 * 为什么要有它：agent_status 的「运行中」只数 CPM-o Desktop 经 run_agent 派出的子智能体。用户在 Claude 桌面应用、终端、ChatGPT
 * 应用里自己开的 Claude Code / Codex 会话不经 CPM-o Desktop，也不走 ACP（ACP 是客户端发起的协议，适配器进程只知道自己建的会话，
 * 没有「列会话」），所以只能靠本机进程表 + 各 CLI 自己落盘的会话登记来认：
 * - 进程表：`ps -A -o pid,ppid,pcpu,etime,lstart,command`，按档位的可执行文件名认进程（只看命令行里第一个选项之前的
 *   「可执行文件区」：`disclaimer --pgroup -- …/claude …` 这种包装进程、`grep claude` 都不算）；ACP 适配器按包名认；
 *   父进程链里有 CPM-o Desktop 的 = 自己派出的（只计数，运行列表里已经有它们）；
 * - Claude Code：`~/.claude/sessions/<pid>.json`（2.1.x 起每个会话一份：pid / 标题 / 工作目录 / busy|idle / 更新时刻）→ 忙闲与标题的权威来源；
 * - Codex：`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`（session_meta 带 cwd / originator；event_msg 的 task_started /
 *   task_complete / turn_aborted 能判出有没有未结束的回合）。ChatGPT 应用内置的 `codex app-server` 是一个常驻服务进程，
 *   任务在它内部的线程里跑，进程层面看不到单个任务，只能按会话记录数线程；命令行 codex 进程经 lsof 打开的记录文件对应；
 * - 其它 CLI（grok / opencode / openhands / dsh / 自定义）：只有进程层面的信息（忙闲按 CPU 占用粗判）。
 * 只能看，不能从这里停（不是 CPM-o Desktop 的孩子）。全部依赖（ps / lsof / home / 时钟）可注入，测试不碰真机。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LocalAgentActivity, LocalAgentProcess, LocalAgentProcessKind, LocalAgentProfileScan, LocalAgentScan, LocalAgentScanOptions } from '@cpmo/protocol';
import { PlatformExecError } from '../../services/platform-exec';
import type { AgentDriverId } from './drivers';

export interface LocalScanProfile {
  name: string;
  label: string;
  driver: AgentDriverId;
  binPath: string;
  enabled: boolean;
}

/** 可注入的依赖（测试 / 别的平台替换）。 */
export interface LocalScanDeps {
  /** `ps -A -o pid=,ppid=,pcpu=,etime=,lstart=,command=` 的原始输出；不可用时抛错或回空串。 */
  ps(): Promise<string>;
  /** 这些 pid 打开的文件（含 cwd）：pid → { cwd, files }；不可用时回空表。 */
  lsof(pids: readonly number[]): Promise<Map<number, { cwd?: string; files: string[] }>>;
  home: string;
  selfPid: number;
  now(): number;
}

/** 本机进程表里的一行。 */
export interface ScannedProcess {
  pid: number;
  ppid: number;
  cpuPercent: number;
  elapsedMs: number;
  startedAt?: number;
  command: string;
}

/** 每个档位最多列几个进程。 */
export const LOCAL_SCAN_DEFAULT_LIMIT = 20;
export const LOCAL_SCAN_MAX_LIMIT = 50;
/** 没有会话登记的进程：CPU 占用高于此视为「正在执行」。 */
const BUSY_CPU_PERCENT = 5;
/** Codex 会话记录只看这么久以内有写入的。 */
const CODEX_ROLLOUT_WINDOW_MS = 24 * 60 * 60 * 1000;
const CODEX_ROLLOUT_MAX_FILES = 300;
const CODEX_ROLLOUT_HEAD_BYTES = 8 * 1024;
/** 逐块反向扫时每块的读取量。活跃会话文件可达数十 MB，固定 tail 窗口容易漏掉；
 *  按块往前扫，找到第一个轮次事件立刻停，均摊读取量很小（通常读 1-2 块即命中）。 */
const CODEX_ROLLOUT_SCAN_CHUNK = 64 * 1024;
const PS_TIMEOUT_MS = 8_000;
const LSOF_TIMEOUT_MS = 4_000;
const ANCESTOR_DEPTH = 8;

/** 各驱动的进程特征：可执行文件名（看命令行的可执行文件区）、node 入口脚本、ACP 适配器包名（看整条命令行）。 */
const DRIVER_SIGNATURES: Readonly<Record<AgentDriverId, { bins: readonly string[]; scripts: readonly RegExp[]; adapters: readonly RegExp[] }>> = {
  claude: { bins: ['claude'], scripts: [/@anthropic-ai\/claude-code\/cli\.(m?js)/], adapters: [/claude-agent-acp/] },
  codex: { bins: ['codex'], scripts: [/@openai\/codex\/bin\/codex\.(m?js)/], adapters: [/codex-acp/] },
  grok: { bins: ['grok'], scripts: [], adapters: [] },
  opencode: { bins: ['opencode'], scripts: [], adapters: [] },
  openhands: { bins: ['openhands'], scripts: [], adapters: [] },
  dsh: { bins: ['dsh'], scripts: [], adapters: [] },
  generic: { bins: [], scripts: [], adapters: [] },
};

/** 父进程链里认得出的宿主应用（可执行文件名 → 说法）。 */
const HOST_APPS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^Claude$/, 'Claude 桌面应用'],
  [/^ChatGPT$/, 'ChatGPT 应用'],
  [/^grok-app$/, 'Grok 桌面应用'],
  [/^Code( Helper.*)?$/, 'VS Code'],
  [/^Cursor( Helper.*)?$/, 'Cursor'],
  [/^Windsurf/, 'Windsurf'],
  [/^iTerm2$/, '终端（iTerm2）'],
  [/^Terminal$/, '终端'],
  [/^WezTerm|^wezterm/, '终端（WezTerm）'],
  [/^alacritty$/i, '终端（Alacritty）'],
  [/^kitty$/, '终端（kitty）'],
  [/^Warp/, '终端（Warp）'],
  [/^tmux/, '终端（tmux）'],
];
const SHELLS = new Set(['zsh', 'bash', 'sh', 'fish', 'login', 'nu', 'dash', 'screen']);

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** etime（[[dd-]hh:]mm:ss）→ ms。 */
export function parseEtime(text: string): number | undefined {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (match === null) return undefined;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  return (((days * 24 + hours) * 60 + Number(match[3])) * 60 + Number(match[4])) * 1000;
}

/** 解析 `ps -A -o pid=,ppid=,pcpu=,etime=,lstart=,command=`。认不出的行跳过。 */
export function parsePsTable(stdout: string): Map<number, ScannedProcess> {
  const table = new Map<number, ScannedProcess>();
  const pattern = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;
  for (const line of stdout.split('\n')) {
    const match = pattern.exec(line);
    if (match === null) continue;
    const startedAt = new Date(match[5] ?? '').getTime();
    const elapsedMs = parseEtime(match[4] ?? '') ?? 0;
    table.set(Number(match[1]), {
      pid: Number(match[1]),
      ppid: Number(match[2]),
      cpuPercent: Number(match[3]) || 0,
      elapsedMs,
      ...(Number.isFinite(startedAt) ? { startedAt } : {}),
      command: match[6] ?? '',
    });
  }
  return table;
}

/** 命令行的「可执行文件区」：第一个选项（空格 + - 开头）之前的部分；路径里带空格（Application Support）也完整保留。 */
export function executableRegion(command: string): string {
  return command.split(/\s-{1,2}(?=[A-Za-z])/)[0] ?? command;
}

/** 可执行文件区里最后一段路径的文件名（`…/MacOS/claude` → claude；`node …/cli.js` → cli.js）。 */
function regionBasename(region: string): string {
  const lastToken = region.trim().split(/\s+/).pop() ?? '';
  return path.basename(lastToken);
}

/** 这条命令行是不是该驱动的 CLI 进程（可执行文件名 / node 入口脚本在可执行文件区；适配器包名看整条）。 */
export function matchDriver(command: string, driver: AgentDriverId, binPath: string): { matched: boolean; adapter: boolean } {
  const signature = DRIVER_SIGNATURES[driver];
  if (signature.adapters.some((pattern) => pattern.test(command))) return { matched: true, adapter: true };
  const region = executableRegion(command);
  const bins = [...signature.bins, ...(driver === 'generic' ? [path.basename(binPath)] : [])].filter((bin) => bin !== '' && bin !== 'node' && bin !== 'npx');
  // 自定义档位 binPath 指到了别的名字（如 my-agent）也认；内置档位改了 binPath 同样加上它的文件名
  const custom = path.basename(binPath);
  if (driver !== 'generic' && custom !== '' && !bins.includes(custom) && custom !== 'node' && custom !== 'npx') bins.push(custom);
  for (const bin of bins) {
    if (new RegExp(`(^|/)${escapeRegExp(bin)}(?=\\s|$)`).test(region)) return { matched: true, adapter: false };
  }
  if (signature.scripts.some((pattern) => pattern.test(region))) return { matched: true, adapter: false };
  return { matched: false, adapter: false };
}

/** 父进程链（最近的在前，最多 ANCESTOR_DEPTH 层）。 */
function ancestorsOf(pid: number, table: Map<number, ScannedProcess>): ScannedProcess[] {
  const chain: ScannedProcess[] = [];
  let current = table.get(pid)?.ppid;
  const seen = new Set<number>([pid]);
  while (current !== undefined && current > 1 && !seen.has(current) && chain.length < ANCESTOR_DEPTH) {
    const parent = table.get(current);
    if (parent === undefined) break;
    chain.push(parent);
    seen.add(current);
    current = parent.ppid;
  }
  return chain;
}

/** 宿主说法：父进程链里先找认得出的应用，其次 shell 算「终端」，再不然给最近的父进程名。 */
export function hostLabel(ancestors: readonly ScannedProcess[]): string | undefined {
  let shell = false;
  for (const ancestor of ancestors) {
    const name = regionBasename(executableRegion(ancestor.command));
    for (const [pattern, label] of HOST_APPS) if (pattern.test(name)) return label;
    if (SHELLS.has(name)) shell = true;
  }
  if (shell) return '终端';
  const nearest = ancestors[0];
  if (nearest === undefined) return undefined;
  const name = regionBasename(executableRegion(nearest.command));
  return name === '' ? undefined : name;
}

// ─── Claude Code 会话登记（~/.claude/sessions/<pid>.json） ───

export interface ClaudeSessionRecord {
  pid: number;
  sessionId?: string;
  name?: string;
  cwd?: string;
  status?: string;
  kind?: string;
  entrypoint?: string;
  startedAt?: number;
  statusUpdatedAt?: number;
  updatedAt?: number;
}

export function readClaudeSessions(home: string, problems: string[]): Map<number, ClaudeSessionRecord> {
  const dir = path.join(home, '.claude', 'sessions');
  const records = new Map<number, ClaudeSessionRecord>();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') problems.push(`读不了 Claude Code 会话登记目录 ${dir}：${String((error as Error).message)}`);
    return records;
  }
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as Record<string, unknown>;
      const pid = typeof raw.pid === 'number' ? raw.pid : Number(name.slice(0, -5));
      if (!Number.isInteger(pid)) continue;
      const str = (key: string): string | undefined => (typeof raw[key] === 'string' && (raw[key] as string) !== '' ? (raw[key] as string) : undefined);
      const num = (key: string): number | undefined => (typeof raw[key] === 'number' && Number.isFinite(raw[key] as number) ? (raw[key] as number) : undefined);
      records.set(pid, {
        pid,
        ...(str('sessionId') !== undefined ? { sessionId: str('sessionId')! } : {}),
        ...(str('name') !== undefined ? { name: str('name')! } : {}),
        ...(str('cwd') !== undefined ? { cwd: str('cwd')! } : {}),
        ...(str('status') !== undefined ? { status: str('status')! } : {}),
        ...(str('kind') !== undefined ? { kind: str('kind')! } : {}),
        ...(str('entrypoint') !== undefined ? { entrypoint: str('entrypoint')! } : {}),
        ...(num('startedAt') !== undefined ? { startedAt: num('startedAt')! } : {}),
        ...(num('statusUpdatedAt') !== undefined ? { statusUpdatedAt: num('statusUpdatedAt')! } : {}),
        ...(num('updatedAt') !== undefined ? { updatedAt: num('updatedAt')! } : {}),
      });
    } catch {
      // 单个文件坏了（写一半）跳过
    }
  }
  return records;
}

// ─── Codex 会话记录（~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl） ───

export interface CodexRollout {
  file: string;
  sessionId?: string;
  cwd?: string;
  originator?: string;
  /** 文件最后写入时刻。 */
  modifiedAt: number;
  /** 最后一个回合事件：task_started = 有未结束的回合。 */
  lastTurnEvent?: 'task_started' | 'task_complete' | 'turn_aborted';
  running: boolean;
}

function readHead(file: string, bytes: number): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const read = fs.readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function parseJsonLine(line: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 从 rollout 文件末尾逐块往前扫，找到最近一个轮次状态事件即返回。
 * 活跃会话文件可达数十 MB（工具输出每行 ~8KB），固定 tail 窗口会漏掉；
 * 逐块反向扫均摊读取量很小——通常 1-2 块（64-128 KB）即命中最后一条状态行。
 */
function scanCodexTurnEvent(file: string, size: number): 'task_started' | 'task_complete' | 'turn_aborted' | undefined {
  if (size === 0) return undefined;
  const fd = fs.openSync(file, 'r');
  try {
    let carry = '';
    let offset = size;
    while (offset > 0) {
      const chunkSize = Math.min(CODEX_ROLLOUT_SCAN_CHUNK, offset);
      offset -= chunkSize;
      const buffer = Buffer.alloc(chunkSize);
      const read = fs.readSync(fd, buffer, 0, chunkSize, offset);
      const chunk = buffer.subarray(0, read).toString('utf8');
      // 把上一轮的 carry（可能是前面那个 chunk 的行尾部分）接到 chunk 后面一起扫
      const text = chunk + carry;
      const lines = text.split('\n');
      // 第一段（lines[0]）可能是被当前 chunk 切开的半行，留作下一轮的 carry
      carry = lines[0] ?? '';
      // 从最后一行往前扫（跳过 carry）
      for (let i = lines.length - 1; i >= 1; i -= 1) {
        const line = lines[i] ?? '';
        if (!line.includes('"event_msg"')) continue;
        const event = parseJsonLine(line);
        if (event?.type !== 'event_msg' || typeof event.payload !== 'object' || event.payload === null) continue;
        const type = (event.payload as Record<string, unknown>).type;
        if (type === 'task_started' || type === 'task_complete' || type === 'turn_aborted') {
          return type;
        }
      }
    }
    // 处理 carry（文件最开头那行）
    if (carry.includes('"event_msg"')) {
      const event = parseJsonLine(carry);
      if (event?.type === 'event_msg' && typeof event.payload === 'object' && event.payload !== null) {
        const type = (event.payload as Record<string, unknown>).type;
        if (type === 'task_started' || type === 'task_complete' || type === 'turn_aborted') return type;
      }
    }
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

export function parseCodexRollout(file: string, size: number, modifiedAt: number): CodexRollout {
  const rollout: CodexRollout = { file, modifiedAt, running: false };
  const head = readHead(file, CODEX_ROLLOUT_HEAD_BYTES);
  const first = parseJsonLine(head.split('\n')[0] ?? '');
  const payload = first?.type === 'session_meta' && typeof first.payload === 'object' && first.payload !== null ? (first.payload as Record<string, unknown>) : undefined;
  if (payload !== undefined) {
    if (typeof payload.id === 'string') rollout.sessionId = payload.id;
    if (typeof payload.cwd === 'string') rollout.cwd = payload.cwd;
    if (typeof payload.originator === 'string') rollout.originator = payload.originator;
  }
  const type = scanCodexTurnEvent(file, size);
  if (type !== undefined) {
    rollout.lastTurnEvent = type;
    rollout.running = type === 'task_started';
  }
  return rollout;
}

/** 最近 24 小时内有写入的 Codex 会话记录（最多 CODEX_ROLLOUT_MAX_FILES 个，新的在前）。 */
export function readCodexRollouts(home: string, now: number, problems: string[]): CodexRollout[] {
  const root = path.join(home, '.codex', 'sessions');
  const files: Array<{ file: string; size: number; modifiedAt: number }> = [];
  const walk = (dir: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (depth === 0 && (error as NodeJS.ErrnoException).code !== 'ENOENT') problems.push(`读不了 Codex 会话记录目录 ${root}：${String((error as Error).message)}`);
      return;
    }
    // 目录按名字倒序（YYYY/MM/DD）：新的先看，够了就停
    for (const entry of entries.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0))) {
      if (files.length >= CODEX_ROLLOUT_MAX_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 3) walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !/^rollout-.*\.jsonl$/.test(entry.name)) continue;
      try {
        const stat = fs.statSync(full);
        if (now - stat.mtimeMs > CODEX_ROLLOUT_WINDOW_MS) continue;
        files.push({ file: full, size: stat.size, modifiedAt: stat.mtimeMs });
      } catch {
        // 刚被删 / 没权限：跳过
      }
    }
  };
  walk(root, 0);
  const rollouts: CodexRollout[] = [];
  for (const item of files) {
    try {
      rollouts.push(parseCodexRollout(item.file, item.size, item.modifiedAt));
    } catch {
      // 单个文件读不了跳过
    }
  }
  return rollouts.sort((a, b) => b.modifiedAt - a.modifiedAt);
}

function isDesktopOriginator(originator: string | undefined): boolean {
  return originator !== undefined && /desktop|app/i.test(originator);
}

// ─── 默认依赖（真机） ───

function runPs(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'ps',
      ['-A', '-o', 'pid=,ppid=,pcpu=,etime=,lstart=,command='],
      { env: { PATH: '/bin:/usr/bin', LC_ALL: 'C', LANG: 'C' }, maxBuffer: 16 * 1024 * 1024, timeout: PS_TIMEOUT_MS },
      (error, stdout) => {
        if (error !== null && String(stdout).trim() === '') reject(error);
        else resolve(String(stdout));
      },
    );
  });
}

/** `lsof -a -p <pids> -F pfn`：按 pid 分组，取 cwd 与打开的普通文件路径。 */
export function parseLsofOutput(stdout: string): Map<number, { cwd?: string; files: string[] }> {
  const result = new Map<number, { cwd?: string; files: string[] }>();
  let pid: number | undefined;
  let fd: string | undefined;
  for (const line of stdout.split('\n')) {
    if (line === '') continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === 'p') {
      pid = Number(value);
      fd = undefined;
      if (Number.isInteger(pid) && !result.has(pid)) result.set(pid, { files: [] });
    } else if (tag === 'f') fd = value;
    else if (tag === 'n' && pid !== undefined) {
      const entry = result.get(pid);
      if (entry === undefined) continue;
      if (fd === 'cwd') entry.cwd = value;
      else if (/^\d+$/.test(fd ?? '')) entry.files.push(value);
    }
  }
  return result;
}

function runLsof(pids: readonly number[]): Promise<Map<number, { cwd?: string; files: string[] }>> {
  if (pids.length === 0) return Promise.resolve(new Map());
  return new Promise((resolve) => {
    execFile(
      'lsof',
      ['-a', '-w', '-p', pids.join(','), '-F', 'pfn'],
      { env: { PATH: '/bin:/usr/bin:/usr/sbin:/sbin', LC_ALL: 'C', LANG: 'C' }, maxBuffer: 16 * 1024 * 1024, timeout: LSOF_TIMEOUT_MS },
      (_error, stdout) => resolve(parseLsofOutput(String(stdout ?? ''))),
    );
  });
}

/**
 * 真机依赖（按平台）：macOS / Linux 用 ps + lsof（Linux 没装 lsof 时只缺工作目录与 Codex 记录对应）；
 * Windows 没有 ps / lsof——进程表直接报 platform_unsupported（扫描结果的 problems 里写明），不去起不存在的程序。
 */
export function defaultLocalScanDeps(platform: NodeJS.Platform = process.platform): LocalScanDeps {
  const unsupported = platform === 'win32';
  return {
    ps: unsupported ? () => Promise.reject(new PlatformExecError('platform_unsupported', { platform, feature: 'ps' })) : runPs,
    lsof: unsupported ? () => Promise.resolve(new Map()) : runLsof,
    home: os.homedir(),
    selfPid: process.pid,
    now: () => Date.now(),
  };
}

export const DEFAULT_LOCAL_SCAN_DEPS: LocalScanDeps = defaultLocalScanDeps();

let overrideDeps: LocalScanDeps | undefined;

/** 测试 / 诊断用：替换扫描依赖（传 undefined 恢复真机）。 */
export function configureLocalScanDeps(deps: LocalScanDeps | undefined): void {
  overrideDeps = deps;
}

export function localScanDeps(): LocalScanDeps {
  return overrideDeps ?? DEFAULT_LOCAL_SCAN_DEPS;
}

// ─── 扫描本体 ───

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return LOCAL_SCAN_DEFAULT_LIMIT;
  return Math.max(1, Math.min(LOCAL_SCAN_MAX_LIMIT, Math.floor(limit)));
}

const ACTIVITY_ORDER: Readonly<Record<LocalAgentActivity, number>> = { busy: 0, unknown: 1, idle: 2 };

function cpuActivity(cpuPercent: number): { activity: LocalAgentActivity; basis: string } {
  return cpuPercent >= BUSY_CPU_PERCENT
    ? { activity: 'busy', basis: `按 CPU 占用推断（${cpuPercent.toFixed(1)}%）` }
    : { activity: 'unknown', basis: `没有会话登记，看不出忙闲（CPU ${cpuPercent.toFixed(1)}%）` };
}

function ageText(from: number | undefined, now: number): string {
  if (from === undefined) return '';
  const seconds = Math.max(0, Math.round((now - from) / 1000));
  if (seconds < 60) return `${seconds} 秒前更新`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前更新`;
  return `${Math.floor(seconds / 3600)} 小时前更新`;
}

export async function scanLocalAgents(profiles: readonly LocalScanProfile[], options: LocalAgentScanOptions = {}, deps: LocalScanDeps = localScanDeps()): Promise<LocalAgentScan> {
  const now = deps.now();
  const problems: string[] = [];
  const sources = ['本机进程表（ps）'];
  const limit = clampLimit(options.limit);
  const wanted = profiles.filter((profile) => (options.profile === undefined || profile.name === options.profile) && (profile.enabled || options.includeDisabled === true || options.profile === profile.name));
  const wantedNames = new Set(wanted.map((profile) => profile.name));

  let table = new Map<number, ScannedProcess>();
  try {
    table = parsePsTable(await deps.ps());
  } catch (error) {
    problems.push(`进程表不可用（ps）：${String(error instanceof Error ? error.message : error)}`);
  }

  // 认进程：每个进程只归一个档位（先到先得，按档位顺序）；包装进程（父子同档位）只留叶子
  const matched = new Map<number, { profile: LocalScanProfile; adapter: boolean; process: ScannedProcess }>();
  for (const process of table.values()) {
    for (const profile of wanted) {
      const match = matchDriver(process.command, profile.driver, profile.binPath);
      if (!match.matched) continue;
      matched.set(process.pid, { profile, adapter: match.adapter, process });
      break;
    }
  }
  for (const [pid, entry] of [...matched]) {
    const parent = matched.get(entry.process.ppid);
    if (parent !== undefined && parent.profile.name === entry.profile.name && !parent.adapter) matched.delete(parent.process.pid);
    void pid;
  }
  // 自己派出的：父进程链里有 CPM-o Desktop
  let ownProcesses = 0;
  const foreign = new Map<number, { profile: LocalScanProfile; adapter: boolean; process: ScannedProcess; ancestors: ScannedProcess[] }>();
  for (const entry of matched.values()) {
    const ancestors = ancestorsOf(entry.process.pid, table);
    if (entry.process.pid === deps.selfPid || ancestors.some((ancestor) => ancestor.pid === deps.selfPid)) {
      ownProcesses += 1;
      continue;
    }
    foreign.set(entry.process.pid, { ...entry, ancestors });
  }

  // 会话登记 / 记录（只在有对应档位时读）
  const needClaude = wanted.some((profile) => profile.driver === 'claude');
  const needCodex = wanted.some((profile) => profile.driver === 'codex');
  const claudeSessions = needClaude ? readClaudeSessions(deps.home, problems) : new Map<number, ClaudeSessionRecord>();
  if (needClaude) sources.push('Claude Code 会话登记（~/.claude/sessions）');
  const codexRollouts = needCodex ? readCodexRollouts(deps.home, now, problems) : [];
  if (needCodex) sources.push('Codex 会话记录（~/.codex/sessions）');

  // lsof：只对需要工作目录 / 记录文件对应的进程（Claude 有登记的不用）
  const lsofTargets = [...foreign.values()].filter((entry) => !(entry.profile.driver === 'claude' && claudeSessions.has(entry.process.pid))).map((entry) => entry.process.pid);
  let openFiles = new Map<number, { cwd?: string; files: string[] }>();
  if (lsofTargets.length > 0) {
    try {
      openFiles = await deps.lsof(lsofTargets);
    } catch {
      problems.push('lsof 不可用：工作目录与 Codex 记录文件对应缺省');
    }
  }

  const byProfile = new Map<string, LocalAgentProcess[]>();
  const claimedRollouts = new Set<string>();
  for (const entry of foreign.values()) {
    const { profile, process } = entry;
    const open = openFiles.get(process.pid);
    const base: LocalAgentProcess = {
      pid: process.pid,
      kind: entry.adapter ? 'adapter' : 'cli',
      activity: 'unknown',
      activityBasis: '',
      elapsedMs: process.elapsedMs,
      cpuPercent: process.cpuPercent,
      ...(process.startedAt !== undefined ? { startedAt: process.startedAt } : {}),
      ...(open?.cwd !== undefined ? { cwd: open.cwd } : {}),
    };
    const host = hostLabel(entry.ancestors);
    if (host !== undefined) base.host = host;
    let item: LocalAgentProcess = base;
    if (profile.driver === 'claude' && !entry.adapter) {
      const session = claudeSessions.get(process.pid);
      if (session !== undefined) {
        const kind: LocalAgentProcessKind = session.entrypoint?.startsWith('claude-desktop') === true ? 'desktop-session' : 'cli';
        const activity: LocalAgentActivity = session.status === 'busy' ? 'busy' : session.status === 'idle' ? 'idle' : 'unknown';
        const age = ageText(session.statusUpdatedAt ?? session.updatedAt, now);
        item = {
          ...base,
          kind,
          activity,
          activityBasis: `会话登记：${session.status ?? '未知'}${age !== '' ? `，${age}` : ''}`,
          ...(session.name !== undefined ? { title: session.name } : {}),
          ...(session.sessionId !== undefined ? { sessionId: session.sessionId } : {}),
          ...(session.cwd !== undefined ? { cwd: session.cwd } : {}),
          ...(session.startedAt !== undefined ? { startedAt: session.startedAt } : {}),
        };
      } else {
        const cpu = cpuActivity(process.cpuPercent);
        item = { ...base, activity: cpu.activity, activityBasis: cpu.basis };
      }
    } else if (profile.driver === 'codex' && !entry.adapter) {
      if (/\sapp-server(\s|$)/.test(process.command)) {
        const desktop = codexRollouts.filter((rollout) => isDesktopOriginator(rollout.originator));
        for (const rollout of desktop) claimedRollouts.add(rollout.file);
        const running = desktop.filter((rollout) => rollout.running).length;
        item = {
          ...base,
          kind: 'desktop-service',
          activity: running > 0 ? 'busy' : desktop.length > 0 ? 'idle' : cpuActivity(process.cpuPercent).activity,
          activityBasis: `按会话记录推断：${running} 个线程有未结束的回合（最近 24 小时 ${desktop.length} 个会话）`,
          threads: { running, recent: desktop.length },
          note: '桌面应用内置的服务进程，任务在它内部的线程里跑，进程层面看不到单个任务',
        };
      } else {
        const opened = codexRollouts.find((rollout) => (open?.files ?? []).includes(rollout.file));
        if (opened !== undefined) {
          claimedRollouts.add(opened.file);
          item = {
            ...base,
            activity: opened.running ? 'busy' : 'idle',
            activityBasis: `会话记录：${opened.running ? '有未结束的回合' : '上一回合已结束'}，${ageText(opened.modifiedAt, now)}`,
            ...(opened.sessionId !== undefined ? { sessionId: opened.sessionId } : {}),
            ...(opened.cwd !== undefined && base.cwd === undefined ? { cwd: opened.cwd } : {}),
          };
        } else {
          const cpu = cpuActivity(process.cpuPercent);
          item = { ...base, activity: cpu.activity, activityBasis: cpu.basis };
        }
      }
    } else {
      const cpu = cpuActivity(process.cpuPercent);
      item = { ...base, activity: cpu.activity, activityBasis: entry.adapter ? `ACP 适配器进程；${cpu.basis}` : cpu.basis };
    }
    const list = byProfile.get(profile.name) ?? [];
    list.push(item);
    byProfile.set(profile.name, list);
  }

  const result: LocalAgentProfileScan[] = profiles
    .filter((profile) => options.profile === undefined || profile.name === options.profile)
    .map((profile) => {
      const scanned = wantedNames.has(profile.name);
      const all = (byProfile.get(profile.name) ?? []).sort((a, b) => ACTIVITY_ORDER[a.activity] - ACTIVITY_ORDER[b.activity] || b.elapsedMs - a.elapsedMs);
      const notes: string[] = [];
      if (scanned && profile.driver === 'codex') {
        const orphan = codexRollouts.filter((rollout) => rollout.running && !claimedRollouts.has(rollout.file) && !isDesktopOriginator(rollout.originator));
        if (orphan.length > 0) notes.push(`另有 ${orphan.length} 条命令行会话记录显示有未结束的回合，但对不上任何进程（可能已被强杀，记录没来得及收尾）`);
      }
      if (!scanned) notes.push('档位未启用，没有扫（要查就在「能力」页 › 子智能体 开启，或带 include_disabled）');
      return {
        name: profile.name,
        label: profile.label,
        enabled: profile.enabled,
        scanned,
        processes: all.slice(0, limit),
        busy: all.filter((item) => item.activity === 'busy').length,
        idle: all.filter((item) => item.activity === 'idle').length,
        unknown: all.filter((item) => item.activity === 'unknown').length,
        omitted: Math.max(0, all.length - limit),
        notes,
      };
    });
  return { generatedAt: now, profiles: result, ownProcesses, sources, problems };
}
