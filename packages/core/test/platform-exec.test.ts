/**
 * 跨平台起子进程底座（services/platform-exec）与它的接入点：全部用平台注入（不依赖真跑在 Windows / Linux 上）。
 *
 * - 定位：POSIX 看执行位；Windows 按 PATHEXT 补扩展名、不认无扩展名文件（npm 给 Git Bash 的 sh 脚本）；
 * - .cmd / .bat 经 cmd.exe /d /s /c 包裹（参数 MSVCRT 加引号 + 元字符两遍转义）；含换行 / 超长明确拒绝（机器码）；
 * - Windows 结束进程树：taskkill /T /F（异步 / 同步两种）；ProcessGroup 在 win32 下改走它；
 * - 子进程环境：Windows 追加 SystemRoot / PATHEXT / USERPROFILE… 系统变量；
 * - 平台相关的接入点：npm 缓存目录、CLI 查找目录、版本探测环境、本机进程扫描、shell 工具的语法提示、计算器 / 分词器同步起不来。
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess, execFile, spawn, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXEC_POSIX_ENV_KEYS, EXEC_WINDOWS_ENV_KEYS, execBaseEnvKeys } from '../src/constants';
import {
  PlatformExecError,
  escapeBatchArg,
  executableCandidates,
  killWindowsProcessTree,
  killWindowsProcessTreeSync,
  prepareSpawn,
  quoteWindowsArg,
  resolveExecutable,
  taskkillCommand,
  windowsBatchLaunch,
  windowsExecutableExtensions,
} from '../src/services/platform-exec';
import { ProcessGroup } from '../src/services/process-group';
import { npmCacheDir } from '../src/plugins/agent-runner/adapters';
import { extraBinDirs, versionProbeEnv } from '../src/plugins/agent-runner/binaries';
import { defaultLocalScanDeps, scanLocalAgents } from '../src/plugins/agent-runner/local-scan';
import { shellSyntaxHint } from '../src/plugins/brain/tools';
import { createCalculateTool } from '../src/plugins/brain/calculate-tool';
import { SdkTokenCounter } from '../src/plugins/o5-adapter/token-counter';
import { TreeKillingStdioTransport } from '../src/plugins/mcp';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function tmp(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-platform-exec-'));
  roots.push(root);
  return root;
}

describe('可执行文件定位', () => {
  it('PATHEXT：解析成小写扩展名表；空值 / 非法值回落到缺省', () => {
    expect(windowsExecutableExtensions('.COM;.EXE;.BAT;.CMD;.VBS')).toEqual(['.com', '.exe', '.bat', '.cmd', '.vbs']);
    expect(windowsExecutableExtensions('')).toEqual(['.com', '.exe', '.bat', '.cmd']);
    expect(windowsExecutableExtensions('junk;;')).toEqual(['.com', '.exe', '.bat', '.cmd']);
  });

  it('候选：POSIX 原样；Windows 已带可执行扩展名原样，否则逐个补（不试无扩展名原名）', () => {
    expect(executableCandidates('claude', 'darwin')).toEqual(['claude']);
    expect(executableCandidates('claude', 'linux')).toEqual(['claude']);
    expect(executableCandidates('claude', 'win32', '.EXE;.CMD')).toEqual(['claude.exe', 'claude.cmd']);
    expect(executableCandidates('node.EXE', 'win32', '.EXE;.CMD')).toEqual(['node.EXE']);
    expect(executableCandidates('python3.10', 'win32', '.EXE;.CMD')).toEqual(['python3.10.exe', 'python3.10.cmd']);
  });

  it('Windows：npx → PATH 里的 npx.cmd（.exe 优先于 .cmd、无扩展名的 sh 脚本不认、PATH 段的引号去掉）', () => {
    const files = new Set(['C:\\rt\\bin\\npx', 'C:\\rt\\bin\\npx.cmd', 'C:\\node\\node.exe', 'C:\\node\\node.cmd', 'C:\\Program Files\\Git\\bin\\git.exe']);
    const opts = { platform: 'win32' as const, pathext: '.COM;.EXE;.BAT;.CMD', isExecutable: (file: string) => files.has(file) };
    const envPath = 'C:\\rt\\bin;C:\\node;"C:\\Program Files\\Git\\bin";';
    expect(resolveExecutable('npx', { ...opts, envPath })).toBe('C:\\rt\\bin\\npx.cmd');
    expect(resolveExecutable('node', { ...opts, envPath })).toBe('C:\\node\\node.exe');
    expect(resolveExecutable('git', { ...opts, envPath })).toBe('C:\\Program Files\\Git\\bin\\git.exe');
    expect(resolveExecutable('missing', { ...opts, envPath })).toBeUndefined();
    // 带路径：按路径补扩展名，不扫 PATH
    expect(resolveExecutable('C:\\rt\\bin\\npx', { ...opts, envPath: '' })).toBe('C:\\rt\\bin\\npx.cmd');
    // extraDirs 在 PATH 之后
    expect(resolveExecutable('npx', { ...opts, envPath: 'C:\\empty', extraDirs: ['C:\\rt\\bin'] })).toBe('C:\\rt\\bin\\npx.cmd');
  });

  it('POSIX：只认有执行位的普通文件（与改造前同口径）', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'plain'), 'x', { mode: 0o644 });
    fs.mkdirSync(path.join(dir, 'adir'));
    expect(resolveExecutable('tool', { envPath: dir })).toBe(path.join(dir, 'tool'));
    expect(resolveExecutable('plain', { envPath: dir })).toBeUndefined();
    expect(resolveExecutable('adir', { envPath: dir })).toBeUndefined();
    expect(resolveExecutable(path.join(dir, 'tool'))).toBe(path.join(dir, 'tool'));
    expect(resolveExecutable('')).toBeUndefined();
  });
});

describe('Windows 批处理经 cmd.exe 起', () => {
  it('MSVCRT 加引号：空格 / 引号 / 反斜杠 / 结尾反斜杠 / 空串', () => {
    expect(quoteWindowsArg('abc')).toBe('"abc"');
    expect(quoteWindowsArg('a b')).toBe('"a b"');
    expect(quoteWindowsArg('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteWindowsArg('a\\b')).toBe('"a\\b"');
    expect(quoteWindowsArg('a\\\\"b')).toBe('"a\\\\\\\\\\"b"'); // 两个反斜杠 + 引号 → 五个反斜杠 + 引号
    expect(quoteWindowsArg('C:\\dir\\')).toBe('"C:\\dir\\\\"');
    expect(quoteWindowsArg('')).toBe('""');
  });

  it('元字符转义两遍（外层 cmd 一遍、批处理 %* 再展开一遍）', () => {
    expect(escapeBatchArg('a&b')).toBe('^^^"a^^^&b^^^"');
    expect(escapeBatchArg('100%')).toBe('^^^"100^^^%^^^"');
    expect(escapeBatchArg('-y')).toBe('^^^"-y^^^"');
  });

  it('整行：cmd /d /s /c ""<批处理>" <参数…>"，带 windowsVerbatimArguments', () => {
    const launch = windowsBatchLaunch('C:\\Program Files\\nodejs\\npx.cmd', ['-y', '@scope/pkg@1.0.0'], 'C:\\Windows\\System32\\cmd.exe');
    expect(launch).toEqual({
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', '""C:\\Program Files\\nodejs\\npx.cmd" ^^^"-y^^^" ^^^"@scope/pkg@1.0.0^^^""'],
      windowsVerbatimArguments: true,
      resolved: 'C:\\Program Files\\nodejs\\npx.cmd',
    });
  });

  it('含换行的参数 / 超长命令行：明确拒绝（机器码），不起进程', () => {
    const multiline = (() => {
      try {
        windowsBatchLaunch('C:\\a\\x.cmd', ['ok', 'line1\nline2'], 'cmd.exe');
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(multiline).toBeInstanceOf(PlatformExecError);
    expect(multiline).toMatchObject({ code: 'batch_argument_unsupported', detail: { argIndex: 1, file: 'C:\\a\\x.cmd' } });
    expect(String((multiline as Error).message)).toContain('第 2 个参数含换行');
    expect(() => windowsBatchLaunch('C:\\a\\x.cmd', ['x'.repeat(9_000)], 'cmd.exe')).toThrow(expect.objectContaining({ code: 'command_line_too_long' }));
  });

  it('prepareSpawn：POSIX 原样；Windows 命中 .cmd 包裹、命中 .exe 用绝对路径、找不到原名照传', () => {
    expect(prepareSpawn('npx', ['-y', 'a b'], { platform: 'darwin' })).toEqual({ command: 'npx', args: ['-y', 'a b'], windowsVerbatimArguments: false });
    expect(prepareSpawn('npx', ['a\nb'], { platform: 'linux' })).toEqual({ command: 'npx', args: ['a\nb'], windowsVerbatimArguments: false });
    const files = new Set(['C:\\rt\\bin\\npx.cmd', 'C:\\py\\python.exe']);
    const win = { platform: 'win32' as const, envPath: 'C:\\rt\\bin;C:\\py', pathext: '.EXE;.CMD', comspec: 'cmd.exe', isExecutable: (f: string) => files.has(f) };
    expect(prepareSpawn('npx', ['-y'], win)).toMatchObject({ command: 'cmd.exe', args: ['/d', '/s', '/c', '""C:\\rt\\bin\\npx.cmd" ^^^"-y^^^""'], windowsVerbatimArguments: true });
    expect(prepareSpawn('python', ['-I', 'w.py'], win)).toEqual({ command: 'C:\\py\\python.exe', args: ['-I', 'w.py'], windowsVerbatimArguments: false, resolved: 'C:\\py\\python.exe' });
    expect(prepareSpawn('nope', ['x'], win)).toEqual({ command: 'nope', args: ['x'], windowsVerbatimArguments: false });
  });
});

describe('Windows 结束进程树', () => {
  it('taskkill 走 %SystemRoot% 绝对路径，/T /F', () => {
    expect(taskkillCommand(42, 'D:\\Win')).toEqual({ file: 'D:\\Win\\System32\\taskkill.exe', args: ['/PID', '42', '/T', '/F'] });
  });

  it('异步 / 同步两种；失败与抛错都折叠成 false，永不抛', () => {
    const calls: unknown[][] = [];
    const okExec = ((file: string, args: string[], opts: unknown, cb: (error: Error | null) => void) => {
      calls.push([file, args, opts]);
      cb(null);
    }) as unknown as typeof execFile;
    const results: boolean[] = [];
    killWindowsProcessTree(7, (ok) => results.push(ok), okExec);
    killWindowsProcessTree(8, (ok) => results.push(ok), ((_f: string, _a: string[], _o: unknown, cb: (e: Error | null) => void) => cb(new Error('not found'))) as unknown as typeof execFile);
    killWindowsProcessTree(9, (ok) => results.push(ok), (() => {
      throw new Error('boom');
    }) as unknown as typeof execFile);
    expect(results).toEqual([true, false, false]);
    expect(calls[0]?.[1]).toEqual(['/PID', '7', '/T', '/F']);
    expect(calls[0]?.[2]).toMatchObject({ windowsHide: true });
    expect(killWindowsProcessTreeSync(7, (() => ({ status: 0 })) as unknown as typeof spawnSync)).toBe(true);
    expect(killWindowsProcessTreeSync(7, (() => ({ status: 128 })) as unknown as typeof spawnSync)).toBe(false);
    expect(killWindowsProcessTreeSync(7, (() => {
      throw new Error('boom');
    }) as unknown as typeof spawnSync)).toBe(false);
  });
});

describe('ProcessGroup（win32 注入）', () => {
  /** 假子进程：记录 kill 调用；exit() 模拟组长退出。 */
  function fakeChild(pid: number): ChildProcess & { killed: string[]; exitNow(): void } {
    const child = new EventEmitter() as ChildProcess & { killed: string[]; exitNow(): void };
    Object.assign(child, { pid, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), killed: [] as string[] });
    child.kill = ((sig?: NodeJS.Signals) => {
      child.killed.push(sig ?? 'SIGTERM');
      return true;
    }) as ChildProcess['kill'];
    child.exitNow = () => {
      child.emit('exit', 0, null);
    };
    return child;
  }

  it('.cmd 经 cmd.exe 包裹、不 detached、不弹窗；任何信号都按进程树结束，taskkill 失败退回只杀直接子进程', () => {
    const dir = tmp();
    const shim = path.join(dir, 'claude.cmd');
    fs.writeFileSync(shim, '@echo off\r\n');
    const spawned: Array<{ cmd: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
    const child = fakeChild(4321);
    const spawnImpl = ((cmd: string, args: readonly string[], opts: Record<string, unknown>) => {
      spawned.push({ cmd, args, opts });
      return child;
    }) as unknown as typeof spawn;
    const trees: Array<[number, boolean]> = [];
    let treeOk = true;
    const group = new ProcessGroup(shim, ['-p', 'a&b'], {
      cwd: dir,
      env: { PATH: '' },
      stdin: true,
      platform: 'win32',
      spawnImpl,
      killTree: (pid, sync) => {
        trees.push([pid, sync]);
        return treeOk;
      },
    });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(spawned[0]?.args[3]).toContain('^^^"a^^^&b^^^"');
    expect(spawned[0]?.opts).toMatchObject({ detached: false, windowsHide: true, windowsVerbatimArguments: true });
    expect(group.alive()).toBe(true);
    expect(group.signal('SIGINT')).toBe(true);
    expect(trees).toEqual([[4321, false]]);
    expect(child.killed).toEqual([]);
    treeOk = false;
    group.signal('SIGTERM');
    expect(child.killed).toEqual(['SIGKILL']); // taskkill 没结束掉：退回直接子进程
    group.killNow(true);
    expect(trees.at(-1)).toEqual([4321, true]);
    child.exitNow();
    expect(group.alive()).toBe(false);
    expect(group.signal('SIGTERM')).toBe(false); // 组长已退出：不再发
  });

  it('批处理参数含换行：构造时同步抛 PlatformExecError（执行器折叠成失败结果），不起进程', () => {
    const dir = tmp();
    const shim = path.join(dir, 'agent.bat');
    fs.writeFileSync(shim, '@echo off\r\n');
    const spawnImpl = vi.fn();
    expect(() => new ProcessGroup(shim, ['line1\nline2'], { cwd: dir, env: {}, stdin: false, platform: 'win32', spawnImpl: spawnImpl as unknown as typeof spawn })).toThrow(
      expect.objectContaining({ code: 'batch_argument_unsupported' }),
    );
    expect(spawnImpl).not.toHaveBeenCalled();
  });
});

describe('子进程环境与平台相关的查找目录', () => {
  it('执行器基础变量：POSIX 四项不变；Windows 追加系统变量', () => {
    expect(execBaseEnvKeys('darwin')).toEqual(['PATH', 'HOME', 'LANG', 'TMPDIR']);
    expect(execBaseEnvKeys('linux')).toBe(EXEC_POSIX_ENV_KEYS);
    const win = execBaseEnvKeys('win32');
    expect(win.slice(0, 4)).toEqual(['PATH', 'HOME', 'LANG', 'TMPDIR']);
    for (const key of ['SystemRoot', 'PATHEXT', 'ComSpec', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) expect(win).toContain(key);
    expect(win).toEqual([...EXEC_POSIX_ENV_KEYS, ...EXEC_WINDOWS_ENV_KEYS]);
  });

  it('npm 缓存目录的平台缺省：POSIX ~/.npm；Windows %LOCALAPPDATA%\\npm-cache（没有时 ~\\npm-cache）', () => {
    const home = tmp();
    expect(npmCacheDir({ HOME: home }, home, 'darwin')).toBe(path.join(home, '.npm'));
    expect(npmCacheDir({ LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, home, 'win32')).toBe('C:\\Users\\u\\AppData\\Local\\npm-cache');
    expect(npmCacheDir({}, 'C:\\Users\\u', 'win32')).toBe('C:\\Users\\u\\npm-cache');
    // 显式配置仍优先
    expect(npmCacheDir({ npm_config_cache: '/x/cache' }, home, 'win32')).toBe('/x/cache');
  });

  it('CLI 额外查找目录：Windows 补 %APPDATA%\\npm、不带 Homebrew 目录', () => {
    expect(extraBinDirs('/Users/u', 'darwin')).toEqual(expect.arrayContaining(['/Users/u/.local/bin', '/opt/homebrew/bin', '/usr/local/bin']));
    const win = extraBinDirs('C:\\Users\\u', 'win32', { APPDATA: 'C:\\Users\\u\\AppData\\Roaming' });
    expect(win).toContain('C:\\Users\\u\\.local\\bin');
    expect(win).toContain('C:\\Users\\u\\AppData\\Roaming\\npm');
    expect(win).not.toContain('/opt/homebrew/bin');
  });

  it('版本探测环境：Windows 带上系统变量、PATH 用 ; 拼', () => {
    const env = { PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows', PATHEXT: '.EXE;.CMD', USERPROFILE: 'C:\\Users\\u', ANTHROPIC_API_KEY: 'sk-secret' };
    const probe = versionProbeEnv('C:\\Users\\u\\AppData\\Roaming\\npm\\claude.cmd', env, 'win32');
    expect(probe.PATH).toBe('C:\\Users\\u\\AppData\\Roaming\\npm;C:\\Windows\\System32');
    expect(probe).toMatchObject({ SystemRoot: 'C:\\Windows', PATHEXT: '.EXE;.CMD', USERPROFILE: 'C:\\Users\\u' });
    expect(probe.ANTHROPIC_API_KEY).toBeUndefined();
    expect(versionProbeEnv('/usr/local/bin/claude', { PATH: '/usr/bin', SystemRoot: 'x' }, 'darwin')).toEqual({ PATH: '/usr/local/bin:/usr/bin', NO_COLOR: '1', OPENHANDS_SUPPRESS_BANNER: '1' });
  });
});

describe('平台相关的功能降级', () => {
  it('本机进程扫描：Windows 没有 ps / lsof——不起进程，problems 里写明不支持', async () => {
    const deps = defaultLocalScanDeps('win32');
    await expect(deps.ps()).rejects.toMatchObject({ code: 'platform_unsupported', detail: { platform: 'win32', feature: 'ps' } });
    expect(await deps.lsof([1, 2])).toEqual(new Map());
    const scan = await scanLocalAgents([{ name: 'claude', label: 'Claude', driver: 'claude', binPath: 'claude', enabled: true }], {}, { ...deps, home: tmp() });
    expect(scan.problems.join('\n')).toContain('当前系统（win32）不支持「ps」');
  });

  it('shell 工具：Windows 提示用 PowerShell，POSIX 仍是 bash -c', () => {
    expect(shellSyntaxHint('win32')).toContain('cmd="powershell"');
    expect(shellSyntaxHint('darwin')).toBe('cmd="bash"、args=["-c","<整条命令行>"]');
  });

  it('计算器：解释器同步起不来（spawn 当场抛）也回「运行环境不可用」，不抛异常', async () => {
    const tool = createCalculateTool({ python: '' });
    const response = JSON.parse((await tool.execute({ expression: '1 + 1' }, { taskId: 'platform-exec' })).spoken);
    expect(response).toEqual({ ok: false, error: { code: 'internal_error', message: 'The calculator runtime could not be started (Python is unavailable).' } });
  });

  it('分词器：解释器同步起不来时降级为字节估算，不抛', async () => {
    const warn = vi.fn();
    const counter = new SdkTokenCounter('', warn);
    await expect(counter.count({ texts: ['héllo'] })).resolves.toEqual({ tokens: 6, method: 'utf8-bytes' });
    await expect(counter.count({ texts: ['ab'] })).resolves.toEqual({ tokens: 2, method: 'utf8-bytes' });
    expect(warn).toHaveBeenCalledTimes(1);
    counter.stop();
  });
});

describe('stdio 型 MCP 断开（Windows 进程树收尾）', () => {
  /** 读到 stdin 结束就退出的假 server（SDK 收尾先关 stdin，测试不用等 2 秒宽限）。 */
  const params = { command: process.execPath, args: ['-e', "process.stdin.on('end', () => process.exit(0)); process.stdin.resume();"] };

  it('win32：先按 pid 结束进程树，再走 SDK 收尾；其它平台不动', async () => {
    const killed: number[] = [];
    const win = new TreeKillingStdioTransport(params, 'win32', (pid) => killed.push(pid));
    await win.start();
    const pid = win.pid;
    expect(typeof pid).toBe('number');
    await win.close();
    expect(killed).toEqual([pid]);

    const posix = new TreeKillingStdioTransport(params, 'darwin', (pid) => killed.push(pid));
    await posix.start();
    await posix.close();
    expect(killed).toHaveLength(1);
    // 还没起进程就关：没有 pid，不结束任何东西
    await new TreeKillingStdioTransport(params, 'win32', (pid) => killed.push(pid)).close();
    expect(killed).toHaveLength(1);
  });
});
