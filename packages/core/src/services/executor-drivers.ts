/**
 * Executor 驱动（architecture.md §9.5 沙盒分级）：同一 ExecutorDriver 接口多实现，
 * 档位（driver kind）进配置中心，未来方向 A/B 的差异全部收敛在这里。
 *
 * - LocalDriver：真实实现——node:child_process spawn（不经 shell），执行前策略检查
 *   （允许清单前缀 + 阻断模式正则 + 工作区限制，策略取自配置中心 namespace 'executor'）；
 *   Windows 上 .cmd / .bat 必须经 cmd.exe 起（参数已转义，见 services/platform-exec），其余照样不经 shell；
 * - SandboxDriver / E2bDriver：类型完备的预留桩（返回 not-implemented 事件）；
 * - computer-use：未来接同一接口，不动核心。
 */
import path from 'node:path';
import type { ExecRequest, ExecutorDriverKind } from '@cpmo/protocol';
import { ProcessGroup, type TerminateMode } from './process-group';

/** 策略拦截错误（命令未执行；service 层转成失败结果与审计记录）。 */
export class ExecutorPolicyError extends Error {
  override name = 'ExecutorPolicyError';
}

/** local 驱动执行策略（运行时从配置中心 namespace 'executor' 现取，热生效）。 */
export interface ExecPolicy {
  /** 允许清单前缀：非空时命令行必须以其中之一开头；空数组 = 不限制。 */
  allowPrefixes: string[];
  /** 阻断模式：正则源串，匹配整条命令行即拦截（始终生效）。 */
  blockPatterns: string[];
  /** 工作区限制：开启后 cwd 必须落在工作区根目录之内。 */
  confineToWorkspace: boolean;
}

/** driver.start 的上下文（cwd/env 已由 service 层解析完毕）。 */
export interface DriverStartContext {
  runId: string;
  cwd: string;
  /** 本任务的工作区目录（data/workspaces/<task_id>/，已创建）。 */
  workspaceDir: string;
  /** 工作区根目录（confineToWorkspace 的边界）。 */
  workspacesRoot: string;
  /** 白名单制合成后的子进程环境变量。 */
  env: Record<string, string>;
  /** 原始输出回调（service 层负责有界分片与上总线）。 */
  onOutput: (stream: 'stdout' | 'stderr', data: Buffer | string) => void;
  /** stdin 走 pipe（交互式 CLI 驱动经 handle.write 写控制消息）；缺省接 /dev/null。 */
  stdin?: boolean;
  /** 组长正常退出后清剿同组残留进程（CLI agent 拉起的 MCP server / 后台命令）；缺省不清剿。 */
  reapGroupOnExit?: boolean;
  /** 进程组已建（POSIX：pgid = 组长 pid）：executor 记进审计行，宿主崩溃后下次启动据此清残留组。 */
  onGroupSpawned?: (info: { pgid: number }) => void;
  /** 进程组停止登记（已清空 / 已 SIGKILL / 组长退出且不清剿）。 */
  onGroupReleased?: () => void;
}

export interface DriverExit {
  exitCode: number | null;
  signal: string | null;
  /** spawn 失败（如二进制缺失 ENOENT）/ 驱动未实现的说明。 */
  error?: string;
}

export interface DriverHandle {
  /**
   * 终止执行（按进程组）：graceful = SIGINT → SIGTERM → SIGKILL 阶梯（取消/超时）；
   * immediate = SIGTERM → SIGKILL（宿主关停）。幂等。
   */
  kill: (mode?: TerminateMode) => void;
  /** 写 stdin（未开 pipe / 已关闭返回 false）。 */
  write: (data: string) => boolean;
  /** 关闭 stdin（EOF）。 */
  endInput: () => void;
  /** 进程收尾（永不 reject：一切异常折叠进 DriverExit.error）。 */
  done: Promise<DriverExit>;
}

export interface ExecutorDriver {
  readonly kind: ExecutorDriverKind;
  /** 同步策略检查（可抛 ExecutorPolicyError）后启动执行。 */
  start(request: ExecRequest, context: DriverStartContext): DriverHandle;
}

// ─────────────────────────────────────────────────────────────
// LocalDriver：本地直接执行（带策略）
// ─────────────────────────────────────────────────────────────

export class LocalDriver implements ExecutorDriver {
  readonly kind = 'local' as const;

  constructor(private readonly policyProvider: () => ExecPolicy) {}

  start(request: ExecRequest, context: DriverStartContext): DriverHandle {
    if (request.cmd === undefined) {
      throw new ExecutorPolicyError('local 驱动只接受 cmd/args；agentTask 请经 agent-runner 展开');
    }
    this.checkPolicy(request.cmd, request.args, request.payloadArgs, context);

    // detached 进程组：kill 时连同它派生的孙进程一并收掉（见 process-group.ts）
    const group = new ProcessGroup(request.cmd, request.args, {
      cwd: context.cwd,
      env: context.env,
      stdin: context.stdin === true,
      ...(context.onGroupReleased !== undefined ? { onRelease: context.onGroupReleased } : {}),
    });
    const child = group.child;
    if (group.pid !== undefined && process.platform !== 'win32') {
      try {
        context.onGroupSpawned?.({ pgid: group.pid });
      } catch {
        // 登记失败不影响执行
      }
    }
    child.stdout?.on('data', (data: Buffer) => context.onOutput('stdout', data));
    child.stderr?.on('data', (data: Buffer) => context.onOutput('stderr', data));
    let killRequested = false;
    if (context.reapGroupOnExit === true) child.once('exit', () => group.reap());

    let settled = false;
    const done = new Promise<DriverExit>((resolve) => {
      const settle = (exit: DriverExit): void => {
        if (settled) return;
        settled = true;
        // 不清剿也没在终止的运行：组长收尾即停止登记（后台进程按原语义保留）
        if (context.reapGroupOnExit !== true && !killRequested) group.release();
        resolve(exit);
      };
      // spawn 失败（如二进制缺失 ENOENT）：不 throw，折叠为失败结果（调用方要清晰错误而非异常）
      child.on('error', (error) => settle({ exitCode: null, signal: null, error: String(error) }));
      child.on('close', (code, signal) => settle({ exitCode: code, signal: signal ?? null }));
    });

    return {
      kill: (mode: TerminateMode = 'graceful') => {
        killRequested = true;
        group.terminate(mode);
      },
      write: (data) => group.write(data),
      endInput: () => group.endInput(),
      done,
    };
  }

  /**
   * 执行前策略检查：允许清单前缀 → 阻断模式 → 工作区限制。
   * 只匹配可执行文件与非载荷参数：载荷（任务正文等，作为单个 argv 元素原样传入、不经 shell）
   * 不会被当成命令执行，任务里出现 sudo / shutdown 之类字样不应误拦。
   */
  private checkPolicy(cmd: string, args: string[], payloadArgs: readonly number[], context: DriverStartContext): void {
    const policy = this.policyProvider();
    const commandLine = policyCommandLine(cmd, args, payloadArgs);
    if (policy.allowPrefixes.length > 0) {
      const allowed = policy.allowPrefixes.some((prefix) => commandLine.startsWith(prefix));
      if (!allowed) {
        throw new ExecutorPolicyError(`命令不在允许清单内：${cmd}`);
      }
    }
    for (const pattern of policy.blockPatterns) {
      let regex: RegExp;
      try {
        regex = new RegExp(pattern);
      } catch {
        continue; // 配置中心里的坏正则不应让执行器整体失效
      }
      if (regex.test(commandLine)) {
        throw new ExecutorPolicyError(`命令命中阻断模式：${pattern}`);
      }
    }
    if (policy.confineToWorkspace) {
      const resolved = path.resolve(context.cwd);
      const root = path.resolve(context.workspacesRoot);
      if (resolved !== root && !resolved.startsWith(root + path.sep)) {
        throw new ExecutorPolicyError(`工作目录超出工作区限制：${resolved}`);
      }
    }
  }
}

/** 策略匹配用的命令行：载荷参数以占位符代替（不参与允许清单 / 阻断模式匹配）。 */
export function policyCommandLine(cmd: string, args: readonly string[], payloadArgs: readonly number[]): string {
  const payload = new Set(payloadArgs);
  return [cmd, ...args.map((arg, index) => (payload.has(index) ? '<payload>' : arg))].join(' ');
}

// ─────────────────────────────────────────────────────────────
// 预留桩：sandbox / e2b（类型完备，运行即返回 not-implemented）
// ─────────────────────────────────────────────────────────────

abstract class NotImplementedDriver implements ExecutorDriver {
  protected constructor(readonly kind: ExecutorDriverKind, private readonly label: string) {}

  start(_request: ExecRequest, context: DriverStartContext): DriverHandle {
    const message = `${this.label}驱动（${this.kind}）尚未实现，预留接口`;
    context.onOutput('stderr', message);
    return {
      kill: () => {},
      write: () => false,
      endInput: () => {},
      done: Promise.resolve({ exitCode: null, signal: null, error: `${this.kind} driver not implemented: ${message}` }),
    };
  }
}

/** 本机隔离（macOS sandbox-exec / 容器），预留。 */
export class SandboxDriver extends NotImplementedDriver {
  constructor() {
    super('sandbox', '本机隔离沙盒');
  }
}

/** 远程沙盒（对接 E2B 一类的远程沙盒服务），预留——对应"服务器部署+按登录人启动远程沙盒"方向。 */
export class E2bDriver extends NotImplementedDriver {
  constructor() {
    super('e2b', '远程沙盒');
  }
}
