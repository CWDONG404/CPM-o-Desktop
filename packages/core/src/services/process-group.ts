/**
 * 进程组监督（executor local 驱动用）。
 *
 * - detached 启动：子进程自成进程组组长（POSIX），取消/超时按组发信号——CLI agent 拉起的孙进程
 *   （bash、MCP server、后台命令）一并收掉，不留孤儿占并发位；
 * - 终止阶梯：graceful = SIGINT →(EXEC_INTERRUPT_GRACE_MS) SIGTERM →(EXEC_KILL_GRACE_MS) SIGKILL；
 *   immediate（宿主关停）= SIGTERM →(EXEC_KILL_GRACE_MS) SIGKILL；终止途中组长一退出就清剿同组残留。
 *   阶梯定时器**不 unref**：宿主别的事都做完了也要保证 SIGKILL 发得出去；组清空即清除定时器；
 * - 宿主被 SIGKILL / OOM 时这些钩子都来不及跑：executor 把每个组的 pgid / 启动时间 / 命令名记进 executor_runs，
 *   下次启动核对身份后清掉残留组（见 ExecutorService.reapOrphanGroups）；
 * - 进程级兜底：存活进程组登记在模块级注册表——process 'exit' 时同步 SIGKILL 全部组；运行期间若宿主
 *   没有自己的 SIGINT/SIGTERM/SIGHUP 处理器，收到信号先同步清剿再按默认行为退出（detached 子进程
 *   不在终端前台进程组里，Ctrl-C 不会直达它们）。宿主有处理器时交给它的优雅关停（dispose → terminate）。
 * - Windows（没有进程组 / POSIX 信号）：命令经 platform-exec 定位（PATHEXT；.cmd/.bat 经 cmd.exe 包裹），不弹控制台窗口；
 *   任何终止信号都改为 `taskkill /T /F` 结束整棵进程树（没有 SIGINT 式的优雅阶段——优雅收尾靠执行器的 stdin 软停止钩子）；
 *   局限：组长先自行退出后，它留下的孙进程无从追溯（不清剿）；宿主被强杀时也来不及清理（启动时的残留组清扫同样只在 POSIX 上做）。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { EXEC_INTERRUPT_GRACE_MS, EXEC_KILL_GRACE_MS, EXEC_REAP_GRACE_MS } from '../constants';
import { envPathOf, killWindowsProcessTree, killWindowsProcessTreeSync, prepareSpawn, preparedSpawnOptions } from './platform-exec';

export type TerminateMode = 'graceful' | 'immediate';

export interface GroupSpawnOptions {
  cwd: string;
  env: Record<string, string>;
  /** stdin 走 pipe（交互式驱动写控制消息）；否则接 /dev/null。 */
  stdin: boolean;
  /** 停止登记时回调一次（组已清空 / 已 SIGKILL / 组长正常退出且不清剿）：executor 据此把审计行的「存活组」标记清掉。 */
  onRelease?: () => void;
  /** 测试注入：平台（缺省 process.platform）。 */
  platform?: NodeJS.Platform;
  /** 测试注入：spawn 实现。 */
  spawnImpl?: typeof spawn;
  /**
   * 测试注入：Windows 结束进程树（缺省 taskkill /T /F；sync=true 时在进程退出钩子里同步执行）。
   * 返回 false = 没结束掉，退回 child.kill()。
   */
  killTree?: (pid: number, sync: boolean) => boolean;
}

/** 宿主本身是不是 POSIX（模块级钩子：进程退出 / 终止信号守卫只看宿主平台）。 */
const POSIX = process.platform !== 'win32';
const GUARDED_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

// ─── 模块级注册表：进程退出 / 无人接管的终止信号时同步清剿 ─────────────

const liveGroups = new Set<ProcessGroup>();
let exitHookInstalled = false;
let signalGuardInstalled = false;

function killAllNow(): void {
  for (const group of [...liveGroups]) group.killNow(true);
}

function onProcessExit(): void {
  killAllNow();
}

function onGuardedSignal(signal: NodeJS.Signals): void {
  // 宿主自己处理该信号（如桌面端优雅关停）：交给它，dispose 时会逐组终止；exit 钩子兜底
  if (process.listenerCount(signal) > 1) return;
  killAllNow();
  uninstallSignalGuard();
  process.kill(process.pid, signal); // 还原默认行为（按信号退出）
}

function installHooks(): void {
  if (!exitHookInstalled) {
    process.on('exit', onProcessExit);
    exitHookInstalled = true;
  }
  if (POSIX && !signalGuardInstalled) {
    for (const signal of GUARDED_SIGNALS) process.on(signal, onGuardedSignal);
    signalGuardInstalled = true;
  }
}

function uninstallSignalGuard(): void {
  if (!signalGuardInstalled) return;
  for (const signal of GUARDED_SIGNALS) process.off(signal, onGuardedSignal);
  signalGuardInstalled = false;
}

function track(group: ProcessGroup): void {
  liveGroups.add(group);
  installHooks();
}

function untrack(group: ProcessGroup): void {
  liveGroups.delete(group);
  if (liveGroups.size === 0) uninstallSignalGuard(); // exit 钩子常驻（幂等、零成本）
}

/** 当前登记在册的存活进程组数（测试 / 诊断用）。 */
export function liveProcessGroupCount(): number {
  return liveGroups.size;
}

// ─── 单个进程组 ─────────────────────────────────────────────

export class ProcessGroup {
  readonly child: ChildProcess;
  private readonly timers = new Set<NodeJS.Timeout>();
  private leaderExited = false;
  private terminating = false;
  private released = false;
  private readonly onRelease: (() => void) | undefined;
  /** 本组按 POSIX 进程组管理（Windows = false：按进程树 taskkill）。 */
  private readonly posix: boolean;
  private readonly killTree: ((pid: number, sync: boolean) => boolean) | undefined;

  /** 同步抛出：Windows 上批处理参数不合法（PlatformExecError）或 spawn 本身同步失败——调用方折叠成失败结果。 */
  constructor(cmd: string, args: readonly string[], options: GroupSpawnOptions) {
    this.onRelease = options.onRelease;
    const platform = options.platform ?? process.platform;
    this.posix = platform !== 'win32';
    this.killTree = options.killTree;
    const envPath = envPathOf(options.env);
    const launch = prepareSpawn(cmd, args, { platform, ...(envPath !== undefined ? { envPath } : {}) });
    this.child = (options.spawnImpl ?? spawn)(launch.command, launch.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      detached: this.posix,
      ...preparedSpawnOptions(launch),
    });
    // 子进程先退出时写 stdin 会 EPIPE：吞掉，别让它变成未捕获异常
    this.child.stdin?.on('error', () => undefined);
    this.child.once('exit', () => {
      this.leaderExited = true;
      if (this.terminating) this.reap();
    });
    if (this.child.pid !== undefined) track(this);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** 组内是否还有存活进程（signal 0 探测；非 POSIX 退化为组长是否存活）。 */
  alive(): boolean {
    const pid = this.child.pid;
    if (pid === undefined) return false;
    if (!this.posix) return !this.leaderExited;
    try {
      process.kill(-pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 向整组发信号（组已空时退回单进程）。返回是否有进程收到。
   * Windows：任何信号都按进程树强制结束（sync 只影响 taskkill 是否同步执行；返回值 = 是否发出了结束请求）。
   */
  signal(sig: NodeJS.Signals, sync = false): boolean {
    const pid = this.child.pid;
    if (pid === undefined) return false;
    if (!this.posix) return this.killTreeWindows(pid, sync);
    try {
      process.kill(-pid, sig);
      return true;
    } catch {
      /* ESRCH：组已空，退回单进程 */
    }
    try {
      return this.child.kill(sig);
    } catch {
      return false;
    }
  }

  /** 终止阶梯（幂等；immediate 可在 graceful 途中升级）。 */
  terminate(mode: TerminateMode): void {
    if (this.released && !this.alive()) return;
    const first = !this.terminating;
    this.terminating = true;
    if (this.leaderExited) {
      this.reap();
      return;
    }
    if (mode === 'immediate') {
      this.clearTimers();
      this.signal('SIGTERM');
      this.after(EXEC_KILL_GRACE_MS, () => this.killNow());
      return;
    }
    if (!first) return; // graceful 已在进行
    this.signal('SIGINT');
    this.after(EXEC_INTERRUPT_GRACE_MS, () => {
      this.signal('SIGTERM');
      this.after(EXEC_KILL_GRACE_MS, () => this.killNow());
    });
  }

  /** 组长已退出：清剿同组残留（SIGTERM → 短宽限 → SIGKILL）。 */
  reap(): void {
    this.clearTimers();
    if (!this.alive()) {
      this.release();
      return;
    }
    this.signal('SIGTERM');
    this.after(EXEC_REAP_GRACE_MS, () => this.killNow());
  }

  /** SIGKILL 整组（阶梯末级）；sync=true 用于进程退出钩子（Windows 上 taskkill 同步执行）。 */
  killNow(sync = false): void {
    this.clearTimers();
    this.signal('SIGKILL', sync);
    this.release();
  }

  write(data: string): boolean {
    const stdin = this.child.stdin;
    if (stdin === null || stdin.destroyed || stdin.writableEnded) return false;
    try {
      return stdin.write(data);
    } catch {
      return false;
    }
  }

  endInput(): void {
    const stdin = this.child.stdin;
    if (stdin === null || stdin.destroyed || stdin.writableEnded) return;
    try {
      stdin.end();
    } catch {
      /* 已关闭 */
    }
  }

  /** 收尾：停止登记（组长已退出且不再清剿时调用）。 */
  release(): void {
    if (this.released) return;
    this.released = true;
    untrack(this);
    try {
      this.onRelease?.();
    } catch {
      // 登记回调失败（如宿主退出时库已关闭）不影响收尾
    }
  }

  /** Windows：taskkill /T /F 结束整棵树；没结束掉（taskkill 失败 / 不可用）退回只杀直接子进程。 */
  private killTreeWindows(pid: number, sync: boolean): boolean {
    if (this.leaderExited) return false;
    const fallback = (): void => {
      if (this.leaderExited) return;
      try {
        this.child.kill('SIGKILL');
      } catch {
        // 已退出
      }
    };
    if (this.killTree !== undefined) {
      if (!this.killTree(pid, sync)) fallback();
      return true;
    }
    if (sync) {
      if (!killWindowsProcessTreeSync(pid)) fallback();
      return true;
    }
    killWindowsProcessTree(pid, (ok) => {
      if (!ok) fallback();
    });
    return true;
  }

  private after(ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    this.timers.add(timer);
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }
}
