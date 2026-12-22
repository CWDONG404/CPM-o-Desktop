import { execFileSync, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { BrainToolAvailability, ToolDefinition } from '@cpmo/protocol';
import definitionJson from './calculate-contract.json';
import { prepareSpawn, preparedSpawnOptions, resolveExecutable } from '../../services/platform-exec';
import { binaryInPath, type BrainTool } from './tools';

const DEFAULT_TIMEOUT_MS = 1_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
/** 运行环境自检（`worker --probe`）的超时：首次起解释器、读 dateutil 比一次计算慢，给宽一点。 */
const PROBE_TIMEOUT_MS = 5_000;
/** 自检结果的有效期：过期后下一次读可用性时在后台重测（期间先沿用上次结果）。 */
const PROBE_TTL_MS = 5 * 60_000;
/** refreshAvailability 的最短间隔：体检页每 30 秒轮询一次，这么久内测过就直接用结果，不再起进程。 */
const PROBE_REFRESH_MIN_MS = 20_000;
/** 自检 stderr 只留最后一行给可用性说明（不进模型回填）。 */
const PROBE_STDERR_MAX_BYTES = 4 * 1024;
/**
 * macOS 没装 Xcode 命令行工具时，/usr/bin/python3 是一调用就弹「安装开发者工具」对话框的占位程序
 * （与 admin-server desktop-bundled.ts 的 SYSTEM_PYTHON_STUB 同口径；core 不能反向依赖 admin-server，这里各留一份）。
 */
export const MAC_PYTHON_INSTALL_STUB = '/usr/bin/python3';
const MAC_CLT_PYTHON = '/Library/Developer/CommandLineTools/usr/bin/python3';
const DECIMAL_PATTERN = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]*[1-9])?$/;
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const;
const ERROR_CODES = [
  'invalid_request',
  'invalid_expression',
  'forbidden_construct',
  'forbidden_attribute',
  'unknown_name',
  'unsupported_operation',
  'type_error',
  'naive_datetime',
  'division_by_zero',
  'invalid_argument',
  'invalid_datetime',
  'unknown_timezone',
  'ambiguous_local_time',
  'nonexistent_local_time',
  'result_out_of_range',
  'result_type_unsupported',
  'evaluation_timeout',
  'internal_error',
] as const;

const requestSchema = z.object({ expression: z.string().min(1).max(1024) }).strict();
const dateFields = {
  weekday: z.number().int().min(1).max(7),
  weekday_name: z.enum(WEEKDAYS),
  is_weekend: z.boolean(),
  is_leap_year: z.boolean(),
  days_in_month: z.number().int().min(28).max(31),
};
const decimalString = z.string().regex(DECIMAL_PATTERN).refine((value) => value !== '-0');
const resultSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('number'),
      value: decimalString,
      display: decimalString,
      approximate: z.boolean(),
    })
    .strict(),
  z.object({ type: z.literal('boolean'), value: z.boolean() }).strict(),
  z.object({ type: z.literal('date'), iso: z.string(), ...dateFields }).strict(),
  z
    .object({
      type: z.literal('datetime'),
      iso: z.string(),
      timezone: z.string(),
      utc_offset: z.string().regex(/^[+-][0-9]{2}:[0-9]{2}$/),
      date: z.string(),
      time: z.string(),
      ...dateFields,
    })
    .strict(),
  z
    .object({
      type: z.literal('duration'),
      iso: z.string(),
      total_seconds: decimalString,
      days: z.number().int(),
      hours: z.number().int().min(0).max(23),
      minutes: z.number().int().min(0).max(59),
      seconds: z.number().int().min(0).max(59),
      display: z.string(),
      approximate: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal('relative_duration'),
      years: z.number(),
      months: z.number(),
      days: z.number(),
      hours: z.number(),
      minutes: z.number(),
      seconds: z.number(),
      display: z.string(),
      anchored: z.boolean(),
    })
    .strict(),
]);
const responseSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), result: resultSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      error: z
        .object({
          code: z.enum(ERROR_CODES),
          message: z.string(),
          position: z.number().int().nonnegative().optional(),
        })
        .strict(),
    })
    .strict(),
]);

export const CALCULATE_TOOL_DEFINITION = definitionJson as ToolDefinition;

export interface CalculateToolOptions {
  python?: string;
  script?: string;
  timeoutMs?: number;
  /** 运行环境自检超时（缺省 5 秒）。 */
  probeTimeoutMs?: number;
  /** 测试注入：平台（缺省 process.platform；只有 darwin 有安装桩问题）。 */
  platform?: NodeJS.Platform;
  /** 测试注入：安装桩路径（缺省 /usr/bin/python3）。 */
  macPythonStub?: string;
  /** 测试注入：是否装了 Xcode / 命令行工具（缺省实时探测并缓存 60 秒）。 */
  developerToolsPresent?: () => boolean;
  /** 测试注入：时钟（自检结果有效期）。 */
  now?: () => number;
}

export function resolveCalculatePython(options: CalculateToolOptions = {}): string {
  return options.python ?? process.env.CPM_CALCULATE_PYTHON ?? 'python3';
}

export function resolveCalculateScript(options: CalculateToolOptions = {}): string {
  return (
    options.script ??
    process.env.CPM_CALCULATE_SCRIPT ??
    path.resolve(__dirname, 'calculate-worker.py')
  );
}

function workerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PYTHONIOENCODING: 'utf-8' };
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'TZ', 'SYSTEMROOT', 'WINDIR']) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** 失败回填（error.message 给模型「如实说明原因」用，保持英文短句，与 worker 的报错同一口吻）。 */
function failure(code: 'evaluation_timeout' | 'internal_error', message?: string): string {
  const text = message ?? (code === 'evaluation_timeout' ? 'Evaluation took too long.' : 'Unexpected error.');
  return JSON.stringify({ ok: false, error: { code, message: text } });
}

/** 解释器起不来（不在 PATH / 无权限）时的回填说明：模型据此如实说「计算器运行环境不可用」，而不是含糊的「出了点问题」。 */
const RUNTIME_UNAVAILABLE_MESSAGE = 'The calculator runtime could not be started (Python is unavailable).';
/** 落到 macOS 安装桩时的回填说明（不执行它，免得在用户屏幕上弹安装框）。 */
const RUNTIME_STUB_MESSAGE =
  'The calculator runtime is unavailable: python3 is the macOS developer-tools installer placeholder.';

/** 按 PATH 找可执行文件（含路径分隔符的直接核对）；找不到 → undefined。与 binaryInPath 同口径，但给出命中的路径。 */
function locateExecutable(bin: string): string | undefined {
  return resolveExecutable(bin);
}

/**
 * 起 worker 解释器（Windows：PATHEXT 定位、.cmd 包装经 cmd.exe、不弹控制台窗口——见 services/platform-exec）。
 * 可能同步抛（spawn 同步失败 / 批处理参数不合法），调用方折叠成「运行环境不可用」。
 */
function spawnWorker(python: string, args: string[], options: { cwd: string; stdio: ['ignore' | 'pipe', 'pipe', 'pipe'] }): ChildProcess {
  const env = workerEnv();
  const launch = prepareSpawn(python, args, env.PATH !== undefined ? { envPath: env.PATH } : {});
  return spawn(launch.command, launch.args, { cwd: options.cwd, env, stdio: options.stdio, ...preparedSpawnOptions(launch) });
}

const DEVELOPER_TOOLS_TTL_MS = 60_000;
let developerToolsCache: { present: boolean; at: number } | undefined;

/**
 * 装了 Xcode 命令行工具 / Xcode 吗（决定 /usr/bin/python3 是真解释器还是安装桩；判法同 admin-server desktop-bundled.ts）。
 * `xcode-select -p` 只打印路径、不弹框；结果缓存 60 秒（用户中途装上后自动恢复）。
 */
export function macDeveloperToolsPresent(now: number = Date.now()): boolean {
  if (developerToolsCache !== undefined && now - developerToolsCache.at < DEVELOPER_TOOLS_TTL_MS) {
    return developerToolsCache.present;
  }
  let present = fs.existsSync(MAC_CLT_PYTHON);
  if (!present) {
    try {
      const dir = execFileSync('/usr/bin/xcode-select', ['-p'], {
        encoding: 'utf8',
        timeout: 3_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      present = dir !== '' && fs.existsSync(dir);
    } catch {
      present = false;
    }
  }
  developerToolsCache = { present, at: now };
  return present;
}

/**
 * 解析出的解释器是不是 macOS 安装桩（darwin、命中路径或其真实路径是 /usr/bin/python3、且没装开发者工具）。
 * 是的话绝不能执行：每次调用都会在用户屏幕上弹系统安装框，计算也必然失败。源码运行 / 服务器方式最容易撞上——
 * 桌面版 sidecar 会先把 CPM_CALCULATE_PYTHON 指到随包 Python。
 */
export function resolvesToMacPythonStub(python: string, options: CalculateToolOptions = {}): boolean {
  if ((options.platform ?? process.platform) !== 'darwin') return false;
  const located = locateExecutable(python);
  if (located === undefined) return false;
  const stub = options.macPythonStub ?? MAC_PYTHON_INSTALL_STUB;
  let real = located;
  try {
    real = fs.realpathSync(located);
  } catch {
    // 断链：按原路径判断
  }
  if (path.resolve(located) !== stub && real !== stub) return false;
  return !(options.developerToolsPresent ?? (() => macDeveloperToolsPresent()))();
}

interface WorkerProbeOutput {
  ok?: unknown;
  python?: unknown;
  relativedelta?: unknown;
  dateutil_version?: unknown;
}

/** `--probe` 的输出 → 可用性（ok 时说明解释器版本与 relativedelta 用的哪套实现）。 */
function describeProbe(python: string, stdout: string): BrainToolAvailability {
  let parsed: WorkerProbeOutput;
  try {
    parsed = JSON.parse(stdout) as WorkerProbeOutput;
  } catch {
    return { status: 'unavailable', detail: `运行环境自检的输出无法解析：${python}` };
  }
  const version = typeof parsed.python === 'string' ? parsed.python : '?';
  if (parsed.ok !== true) {
    return { status: 'unavailable', detail: `运行环境自检没通过：Python ${version}（${python}）的日期自检题结果不对` };
  }
  const relativedelta =
    parsed.relativedelta === 'dateutil'
      ? `python-dateutil ${typeof parsed.dateutil_version === 'string' ? parsed.dateutil_version : ''}`.trim()
      : '内置实现（没装 python-dateutil，结果一致）';
  return { status: 'ok', detail: `Python ${version}（${python}）· relativedelta：${relativedelta} · 每次调用独立进程、用完即销毁` };
}

/** 自检进程异常退出 → 说明（stderr 最后一行；只进管理界面，不进模型回填）。 */
function describeProbeCrash(python: string, stderr: string): string {
  if (/No module named '?zoneinfo'?/.test(stderr)) {
    return `Python 版本过低：${python} 没有 zoneinfo，calculate 需要 Python ≥3.9`;
  }
  const lastLine = stderr.trim().split('\n').pop()?.trim() ?? '';
  return `运行环境自检失败（${python}）：${lastLine !== '' ? lastLine.slice(0, 160) : '进程异常退出'}`;
}

/**
 * 运行环境自检：起一次 `python -I worker --probe`（与真实调用同一份 worker、同样的最小环境）。
 * 解释器起得来、版本够（worker 顶层 import zoneinfo，需 ≥3.9）、自检题（1 月 31 日加一个月）算对 → ok。永不 reject。
 */
export async function probeCalculateRuntime(
  python: string,
  script: string,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<BrainToolAvailability> {
  let cwd: string;
  try {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-calculate-probe-'));
  } catch (error) {
    // 临时目录不可用（磁盘满 / TMPDIR 失效）：如实报，不 reject（availability 里是 fire-and-forget）
    return { status: 'unavailable', detail: `运行环境自检建不了临时目录：${(error as NodeJS.ErrnoException).code ?? String(error)}` };
  }
  return await new Promise((resolve) => {
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let settled = false;
    let timedOut = false;
    let spawnError: NodeJS.ErrnoException | undefined;
    let timer: NodeJS.Timeout | undefined;
    const finish = (availability: BrainToolAvailability): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try {
        fs.rmSync(cwd, { recursive: true, force: true });
      } catch {
        // 清不掉的临时目录不影响结论
      }
      resolve(availability);
    };
    const startFailed = (error: unknown): BrainToolAvailability => ({
      status: 'unavailable',
      detail: `Python 无法启动：${python}（${(error as NodeJS.ErrnoException).code ?? String(error)}）`,
    });
    let child: ReturnType<typeof spawn>;
    try {
      child = spawnWorker(python, ['-I', script, '--probe'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      finish(startFailed(error));
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.byteLength < MAX_OUTPUT_BYTES) stdout = Buffer.concat([stdout, chunk]);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = Buffer.concat([stderr, chunk]).subarray(-PROBE_STDERR_MAX_BYTES);
    });
    child.on('error', (error) => {
      spawnError = error;
      finish(startFailed(error));
    });
    child.on('close', (code) => {
      if (spawnError !== undefined) return finish(startFailed(spawnError));
      if (timedOut) return finish({ status: 'unavailable', detail: `运行环境自检超时（${timeoutMs} ms）：${python}` });
      if (code !== 0) return finish({ status: 'unavailable', detail: describeProbeCrash(python, stderr.toString('utf8')) });
      finish(describeProbe(python, stdout.toString('utf8')));
    });
  });
}

async function runWorker(
  args: Record<string, unknown>,
  options: CalculateToolOptions,
  signal?: AbortSignal,
): Promise<string> {
  const parsedRequest = requestSchema.safeParse(args);
  if (!parsedRequest.success) {
    return JSON.stringify({
      ok: false,
      error: {
        code: 'invalid_request',
        message: "The request must be an object with exactly one string field 'expression'.",
      },
    });
  }
  // 已取消（任务停止 / 前台放弃）：不再拉起子进程
  signal?.throwIfAborted();
  const python = resolveCalculatePython(options);
  const script = resolveCalculateScript(options);
  // macOS 安装桩：执行它只会弹系统安装框、计算必然失败——不起进程，如实回「运行环境不可用」
  if (resolvesToMacPythonStub(python, options)) return failure('internal_error', RUNTIME_STUB_MESSAGE);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-calculate-'));
  return await new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      // stdio 三路全是 pipe：流一定在
      child = spawnWorker(python, ['-I', script], { cwd, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
    } catch {
      // spawn 同步失败（Windows 上批处理参数不合法等）：与起不来同一口径，临时目录照删
      fs.rmSync(cwd, { recursive: true, force: true });
      resolve(failure('internal_error', RUNTIME_UNAVAILABLE_MESSAGE));
      return;
    }
    let stdout = Buffer.alloc(0);
    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let outputExceeded = false;
    // 取消信号：立即杀子进程（结果作废，调用方按状态丢弃）
    const onAbort = (): void => {
      cancelled = true;
      child.kill('SIGKILL');
    };
    const finish = (value: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fs.rmSync(cwd, { recursive: true, force: true });
      resolve(value);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      if (outputExceeded) return;
      stdout = Buffer.concat([stdout, chunk]);
      if (stdout.byteLength > MAX_OUTPUT_BYTES) {
        outputExceeded = true;
        child.kill('SIGKILL');
      }
    });
    // Drain stderr without exposing implementation details or inherited environment data.
    child.stderr.resume();
    child.stdin.on('error', () => {});
    // 解释器起不来（ENOENT / EACCES）：说清是运行环境不可用，模型照实转告，不笼统说「出了点问题」
    child.on('error', () => finish(failure('internal_error', RUNTIME_UNAVAILABLE_MESSAGE)));
    child.on('close', (code) => {
      if (cancelled) return finish(failure('internal_error'));
      if (timedOut) return finish(failure('evaluation_timeout'));
      if (outputExceeded || code !== 0) return finish(failure('internal_error'));
      try {
        const response = JSON.parse(stdout.toString('utf8')) as unknown;
        const parsedResponse = responseSchema.safeParse(response);
        if (!parsedResponse.success) return finish(failure('internal_error'));
        finish(JSON.stringify(parsedResponse.data));
      } catch {
        finish(failure('internal_error'));
      }
    });
    child.stdin.end(JSON.stringify(parsedRequest.data));
  });
}

/** 自检还没出结果时的说明（静态检查都过了：先按可用报，后台正在起一次 --probe）。 */
const PROBE_PENDING_DETAIL = '独立 Python 进程；每次调用后销毁（运行环境自检中）';

export function createCalculateTool(options: CalculateToolOptions = {}): BrainTool {
  const now = options.now ?? Date.now;
  /** 最近一次运行环境自检（按解释器 + worker 路径记；换了任一个就作废重测）。 */
  let probed: { key: string; at: number; availability: BrainToolAvailability } | undefined;
  let inflight: { key: string; promise: Promise<void> } | undefined;

  /** 不起进程就能判的不可用：解释器找不到 / 是 macOS 安装桩 / worker 文件缺。都没有 → undefined。 */
  const staticBlock = (python: string, script: string): BrainToolAvailability | undefined => {
    if (!binaryInPath(python)) return { status: 'unavailable', detail: `Python 不可执行：${python}` };
    if (resolvesToMacPythonStub(python, options)) {
      return {
        status: 'unavailable',
        detail:
          `${python} 落到 macOS 的 /usr/bin/python3：没装 Xcode 命令行工具时它是安装占位程序，一调用就弹安装框。` +
          '装好命令行工具（xcode-select --install），或把 CPM_CALCULATE_PYTHON 指到 Python ≥3.9 后重启',
      };
    }
    if (!fs.existsSync(script)) return { status: 'unavailable', detail: 'calculate worker 未配置或文件不存在' };
    return undefined;
  };

  /** 起一次自检（同一解释器 + worker 同时只跑一个）；结果记进 probed。 */
  const refresh = (python: string, script: string): Promise<void> => {
    const key = `${python}\0${script}`;
    if (inflight !== undefined && inflight.key === key) return inflight.promise;
    const promise = probeCalculateRuntime(python, script, options.probeTimeoutMs)
      .then((availability) => {
        probed = { key, at: now(), availability };
      })
      .catch((error: unknown) => {
        // probeCalculateRuntime 本不 reject；万一抛了也记成不可用，免得 availability 里的 void refresh 变成未处理的 rejection
        probed = { key, at: now(), availability: { status: 'unavailable', detail: `运行环境自检出错：${String(error).slice(0, 160)}` } };
      })
      .finally(() => {
        if (inflight?.promise === promise) inflight = undefined;
      });
    inflight = { key, promise };
    return promise;
  };

  return {
    definition: CALCULATE_TOOL_DEFINITION,
    /**
     * 同步、廉价：静态检查不过直接 unavailable；否则返回最近一次自检结果（没有或过期 5 分钟 → 后台重测，先沿用旧值，
     * 从没测过时先按可用报「自检中」）。体检 / 工具页先 await refreshAvailability() 再读，拿到的就是实测值。
     */
    availability() {
      const python = resolveCalculatePython(options);
      const script = resolveCalculateScript(options);
      const blocked = staticBlock(python, script);
      if (blocked !== undefined) return blocked;
      const key = `${python}\0${script}`;
      const current = probed?.key === key ? probed : undefined;
      if (current === undefined || now() - current.at > PROBE_TTL_MS) void refresh(python, script);
      return current?.availability ?? { status: 'ok', detail: PROBE_PENDING_DETAIL };
    },
    async refreshAvailability() {
      const python = resolveCalculatePython(options);
      const script = resolveCalculateScript(options);
      if (staticBlock(python, script) !== undefined) return;
      const key = `${python}\0${script}`;
      if (probed?.key === key && now() - probed.at < PROBE_REFRESH_MIN_MS) return;
      await refresh(python, script);
    },
    async execute(args, context) {
      return { spoken: await runWorker(args, options, context.signal) };
    },
  };
}
