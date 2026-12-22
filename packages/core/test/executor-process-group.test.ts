/**
 * 执行器进程层单测：进程组 kill（孙进程一并收掉）、SIGINT → SIGTERM → SIGKILL 阶梯、
 * 组长退出后清剿残留、超时暂停/恢复、stdin pipe + 按行回调（UTF-8 跨分片）、宿主关停、任务级取消订阅。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import { liveProcessGroupCount } from '../src/services/process-group';
import * as configCenterPlugin from '../src/plugins/config-center';

const NODE_BIN = process.execPath;
const contexts: Context[] = [];
const tmpRoots: string[] = [];

async function createTestContext(): Promise<{ ctx: Context; root: string }> {
  const ctx = new Context();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-pgroup-'));
  tmpRoots.push(root);
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: root });
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  contexts.push(ctx);
  return { ctx, root };
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

/** 假 CLI：拉起一个孙进程（同组、继承 stdio），把孙进程 pid 写到 pidFile，然后自己挂着。 */
function spawnerScript(pidFile: string, leaderExitsAfterMs?: number): string {
  return [
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
    "console.log('ready');",
    leaderExitsAfterMs !== undefined ? `setTimeout(() => process.exit(0), ${leaderExitsAfterMs});` : 'setInterval(() => {}, 1000);',
  ].join('\n');
}

describe('进程组终止', () => {
  it('取消：组长与它拉起的孙进程一并被杀', async () => {
    const { ctx, root } = await createTestContext();
    const pidFile = path.join(root, 'grandchild.pid');
    const handle = ctx.executor.launch({ taskId: 'pg-cancel', cmd: NODE_BIN, args: ['-e', spawnerScript(pidFile)] }, {
      onLine: (stream, line) => {
        if (stream === 'stdout' && line === 'ready') handle.cancel();
      },
    });
    const result = await handle.done;
    expect(result.killed).toBe('cancelled');
    const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(await waitFor(() => !alive(grandchild))).toBe(true);
    expect(await waitFor(() => liveProcessGroupCount() === 0)).toBe(true);
  });

  it('阶梯：忽略 SIGINT/SIGTERM 的进程最终被 SIGKILL', async () => {
    const { ctx } = await createTestContext();
    const script =
      "process.on('SIGINT', () => console.log('got SIGINT')); process.on('SIGTERM', () => console.log('got SIGTERM'));" +
      "console.log('ready'); setInterval(() => {}, 1000);";
    const lines: string[] = [];
    const handle = ctx.executor.launch({ taskId: 'pg-ladder', cmd: NODE_BIN, args: ['-e', script] }, {
      onLine: (_stream, line) => {
        lines.push(line);
        if (line === 'ready') handle.cancel();
      },
    });
    const startedAt = Date.now();
    const result = await handle.done;
    expect(result.killed).toBe('cancelled');
    expect(result.exitCode).toBeNull(); // 被 SIGKILL
    expect(lines).toContain('got SIGINT');
    expect(lines).toContain('got SIGTERM');
    expect(Date.now() - startedAt).toBeLessThan(8_000);
  });

  it('reapGroupOnExit：组长正常退出后，残留的同组孙进程被清剿', async () => {
    const { ctx, root } = await createTestContext();
    const pidFile = path.join(root, 'orphan.pid');
    const result = await ctx.executor.run(
      { taskId: 'pg-reap', cmd: NODE_BIN, args: ['-e', spawnerScript(pidFile, 100)], timeoutMs: 20_000 },
      { reapGroupOnExit: true },
    );
    expect(result.ok).toBe(true);
    const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(await waitFor(() => !alive(grandchild))).toBe(true);
  });

  it('宿主关停（ctx.stop）：进行中的进程组被立即终止', async () => {
    const { ctx, root } = await createTestContext();
    const pidFile = path.join(root, 'stop.pid');
    let leaderPid: number | undefined;
    const handle = ctx.executor.launch({ taskId: 'pg-stop', cmd: NODE_BIN, args: ['-e', spawnerScript(pidFile)], timeoutMs: 60_000 }, {
      onLine: (_stream, line) => {
        if (line === 'ready') leaderPid = Number(fs.readFileSync(pidFile, 'utf8'));
      },
    });
    expect(await waitFor(() => leaderPid !== undefined)).toBe(true);
    await ctx.stop();
    contexts.splice(contexts.indexOf(ctx), 1);
    const result = await handle.done;
    expect(result.killed).toBe('cancelled');
    expect(await waitFor(() => !alive(leaderPid!))).toBe(true);
  });
});

describe('超时暂停 / 恢复', () => {
  it('暂停期间不计时：等待超过原超时也不被杀', async () => {
    const { ctx } = await createTestContext();
    const handle = ctx.executor.launch({
      taskId: 'pg-pause',
      cmd: NODE_BIN,
      args: ['-e', 'setTimeout(() => process.exit(0), 900)'],
      timeoutMs: 500,
    });
    const resume = handle.pauseTimeout();
    await new Promise((resolve) => setTimeout(resolve, 700));
    resume();
    resume(); // 幂等
    const result = await handle.done;
    expect(result.ok).toBe(true);
    expect(result.killed).toBeUndefined();
  });

  it('恢复后按剩余时长继续计时，最终照样超时', async () => {
    const { ctx } = await createTestContext();
    const handle = ctx.executor.launch({
      taskId: 'pg-resume',
      cmd: NODE_BIN,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      timeoutMs: 300,
    });
    const resume = handle.pauseTimeout();
    const startedAt = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 400));
    resume();
    const result = await handle.done;
    expect(result.killed).toBe('timeout');
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(600);
  });
});

describe('stdin pipe 与按行回调', () => {
  it('写 stdin → 子进程逐行回显；多字节字符跨分片不乱码；残行收尾冲刷', async () => {
    const { ctx } = await createTestContext();
    const script = [
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      "rl.on('line', (line) => {",
      "  const buf = Buffer.from(JSON.stringify({ echo: line }) + '\\n');",
      '  process.stdout.write(buf.subarray(0, 5)); setTimeout(() => process.stdout.write(buf.subarray(5)), 20);',
      '});',
      "rl.on('close', () => setTimeout(() => process.stdout.write('tail-without-newline'), 60));",
    ].join('\n');
    const lines: string[] = [];
    const handle = ctx.executor.launch({ taskId: 'pg-stdin', cmd: NODE_BIN, args: ['-e', script] }, {
      stdin: true,
      onLine: (stream, line) => {
        if (stream === 'stdout') lines.push(line);
      },
    });
    expect(handle.write('你好，世界\n')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 100));
    handle.write('第二行\n');
    handle.endInput();
    const result = await handle.done;
    expect(result.ok).toBe(true);
    expect(lines).toEqual([JSON.stringify({ echo: '你好，世界' }), JSON.stringify({ echo: '第二行' }), 'tail-without-newline']);
    expect(handle.write('late\n')).toBe(false);
  });
});

describe('任务级取消订阅', () => {
  it('cancelTask 通知 onTaskCancel 订阅者（排队中的子智能体据此撤单）', async () => {
    const { ctx } = await createTestContext();
    const seen: string[] = [];
    const off = ctx.executor.onTaskCancel((taskId) => seen.push(taskId));
    expect(ctx.executor.cancelTask('task-x')).toBe(0);
    off();
    ctx.executor.cancelTask('task-y');
    expect(seen).toEqual(['task-x']);
  });
});
