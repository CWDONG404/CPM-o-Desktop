/**
 * 执行器安全 / 红线回归（安全审查 P2-1 / P2-6 / P2-9）：
 * - P2-1 无换行的大输出：按行回调增量扫描、单行截断并标记，单次回调 ≤50ms、成本不随残行增长，真进程下事件循环不被卡住；
 * - P2-6 脱敏：登记的密钥上总线（含跨分片切开的）与落 executor_runs（cmd / output_head）前抹成 ***，进程内回调拿原文；
 * - P2-9 宿主被 SIGKILL 后的残留进程组：运行中审计行带 pgid / 启动时间 / 命令名，下次启动只清身份对得上的组。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { ExecEvent } from '@cpmo/protocol';
import { EXEC_BUS_STREAM_MAX_BYTES, EXEC_LINE_MAX_CHARS, MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService, StreamRedactor, normalizeSecrets, type ExecLineMeta } from '../src/services/executor';
import type { DriverStartContext, ExecutorDriver } from '../src/services/executor-drivers';

const NODE_BIN = process.execPath;
const contexts: Context[] = [];
const tmpRoots: string[] = [];
const victims: number[] = [];

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-exec-sec-'));
  tmpRoots.push(dir);
  return dir;
}

async function createContext(dbPath: string = MEMORY_DB): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: dbPath });
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(tmp(), 'ws') });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const pid of victims.splice(0)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // 已清掉
    }
  }
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 注入一个假 local 驱动：测试直接调 onOutput 喂输出（逐次计时，测的就是执行器自己的单次回调成本）。 */
function fakeDriver(ctx: Context): { feed: () => DriverStartContext; finish: () => void } {
  let context: DriverStartContext | undefined;
  let resolveDone: (() => void) | undefined;
  const driver: ExecutorDriver = {
    kind: 'local',
    start: (_request, startContext) => {
      context = startContext;
      return {
        kill: () => undefined,
        write: () => false,
        endInput: () => undefined,
        done: new Promise((resolve) => {
          resolveDone = () => resolve({ exitCode: 0, signal: null });
        }),
      };
    },
  };
  ctx.executor.registerDriver(driver);
  return { feed: () => context!, finish: () => resolveDone?.() };
}

describe('P2-1 无换行的大输出不卡事件循环', () => {
  it('64MB 无换行（64KB 分片）：单次回调 ≤50ms、后段不比前段慢（不整段重扫）、只交付一行（截断并标记）、总线限额', async () => {
    const ctx = await createContext();
    const busChunks: string[] = [];
    ctx.bus.subscribe('executor', (message) => {
      const event = JSON.parse(message.body_ref ?? '{}') as ExecEvent;
      if (event.type === 'stdout') busChunks.push(event.chunk);
    }, { subscriber: 'test:bus-budget' });
    const fake = fakeDriver(ctx);
    const lines: Array<{ line: string; meta?: ExecLineMeta }> = [];
    const handle = ctx.executor.launch({ taskId: 'flood', cmd: 'flood' }, { onLine: (_stream, line, meta) => lines.push({ line, ...(meta !== undefined ? { meta } : {}) }), onEvent: () => undefined });
    const chunk = Buffer.alloc(65_536, 'x');
    const total = 64 * 1024 * 1024;
    const costs: number[] = [];
    for (let offset = 0; offset < total; offset += chunk.length) {
      const started = performance.now();
      fake.feed().onOutput('stdout', chunk);
      await Promise.resolve(); // 连同同步派发的总线微任务一起计
      costs.push(performance.now() - started);
      if (costs.length % 64 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    fake.finish();
    await handle.done;
    expect(Math.max(...costs)).toBeLessThanOrEqual(50);
    const avg = (values: number[]): number => values.reduce((a, b) => a + b, 0) / values.length;
    // 旧实现每个分片都把残行拼回去整段 split：后段（残行 ~60MB）每片 ~10ms，前段 ~0.1ms
    expect(avg(costs.slice(-64))).toBeLessThanOrEqual(avg(costs.slice(64, 128)) * 4 + 1);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.meta).toEqual({ truncatedChars: total - EXEC_LINE_MAX_CHARS });
    expect(lines[0]?.line.startsWith('x'.repeat(1000))).toBe(true);
    expect(lines[0]?.line).toContain('已截断');
    expect(lines[0]?.line.length).toBeLessThan(EXEC_LINE_MAX_CHARS + 200);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const busBytes = busChunks.reduce((sum, text) => sum + Buffer.byteLength(text, 'utf8'), 0);
    expect(busBytes).toBeLessThan(EXEC_BUS_STREAM_MAX_BYTES + 200);
    expect(busChunks.at(-1)).toContain('后续输出不再上总线');
  });

  it('真进程：64MB 无换行 + 两行正常输出，事件循环最大停顿 ≤50ms；截断行之后的行照常交付', async () => {
    const ctx = await createContext();
    const script = "const b=Buffer.alloc(1<<20,'y');let n=0;const w=()=>{while(n<64){n++;if(!process.stdout.write(b)){process.stdout.once('drain',w);return;}}process.stdout.write('\\nsecond line\\nthird\\n');};w();";
    const lines: Array<{ line: string; meta?: ExecLineMeta }> = [];
    let maxGap = 0;
    let last = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
    }, 2);
    const result = await ctx.executor.run({ taskId: 'flood-real', cmd: NODE_BIN, args: ['-e', script], timeoutMs: 60_000 }, { onLine: (_stream, line, meta) => lines.push({ line, ...(meta !== undefined ? { meta } : {}) }) });
    clearInterval(ticker);
    expect(result.ok).toBe(true);
    expect(lines.map((item) => item.meta?.truncatedChars ?? 0)).toEqual([64 * 1024 * 1024 - EXEC_LINE_MAX_CHARS, 0, 0]);
    expect(lines.slice(1).map((item) => item.line)).toEqual(['second line', 'third']);
    expect(maxGap).toBeLessThanOrEqual(50);
  }, 60_000);
});

describe('P2-6 总线与 executor_runs 脱敏', () => {
  it('StreamRedactor：密钥被切在任意位置都换得掉；JSON 转义形式也登记', () => {
    const secret = 'sk-live-0123456789abcdef';
    const secrets = normalizeSecrets([secret, 'short', 'pa"ss\\word-123']);
    expect(secrets).toContain('pa\\"ss\\\\word-123');
    expect(secrets).not.toContain('short');
    const text = `前缀 ${secret} 中间 ${secret}。尾巴`;
    for (let cut = 0; cut <= text.length; cut += 1) {
      const redactor = new StreamRedactor(secrets);
      const out = redactor.push(text.slice(0, cut)) + redactor.push(text.slice(cut)) + redactor.push('', true);
      expect(out, `cut=${cut}`).toBe('前缀 *** 中间 ***。尾巴');
    }
  });

  it('密钥（跨两次写入切开）不上总线、不进 executor_runs 的 cmd / output_head；进程内 onLine 拿原文', async () => {
    const ctx = await createContext();
    const secret = 'sk-ant-api03-SECRETVALUE-0123456789';
    const bus: string[] = [];
    ctx.bus.subscribe('executor', (message) => bus.push(message.body_ref ?? ''), { subscriber: 'test:redact' });
    const script = `const s=process.argv[1];process.stdout.write('key='+s.slice(0,10));setTimeout(()=>{process.stdout.write(s.slice(10)+' done\\n');process.stderr.write('err '+s+'\\n');},30);`;
    const lines: string[] = [];
    const result = await ctx.executor.run({ taskId: 'redact', cmd: NODE_BIN, args: ['-e', script, secret] }, { redact: [secret], onLine: (_stream, line) => lines.push(line) });
    expect(result.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const joined = bus.join('\n');
    expect(joined).not.toContain(secret);
    expect(joined).not.toContain(secret.slice(10));
    expect(joined).toContain('***');
    const row = ctx.sqlite.db.prepare('SELECT cmd, output_head FROM executor_runs WHERE id = ?').get(result.runId) as { cmd: string; output_head: string };
    expect(row.cmd).not.toContain(secret);
    expect(row.output_head).not.toContain(secret);
    expect(row.output_head).toContain('key=***');
    expect(lines).toContain(`key=${secret} done`);
  });
});

describe('P2-9 宿主崩溃后的残留进程组', () => {
  it('运行中审计行带 pgid / 启动时间 / 命令名 / 存活标记，结束后清标记', async () => {
    const ctx = await createContext();
    const handle = ctx.executor.launch({ taskId: 'live', cmd: NODE_BIN, args: ['-e', 'setTimeout(() => {}, 400)'] });
    const row = () =>
      ctx.sqlite.db.prepare('SELECT pgid, pg_started_at, pg_cmd, pg_live, pg_host_pid, exit_code FROM executor_runs WHERE id = ?').get(handle.runId) as
        | { pgid: number; pg_started_at: number; pg_cmd: string; pg_live: number; pg_host_pid: number; exit_code: number | null }
        | undefined;
    expect(await waitFor(() => row() !== undefined)).toBe(true);
    expect(row()).toMatchObject({ pg_cmd: path.basename(NODE_BIN), pg_live: 1, pg_host_pid: process.pid, exit_code: null });
    expect(Math.abs((row()?.pg_started_at ?? 0) - Date.now())).toBeLessThan(5_000);
    expect(alive(row()?.pgid ?? -1)).toBe(true);
    const result = await handle.done;
    expect(result.ok).toBe(true);
    expect(await waitFor(() => row()?.pg_live === 0)).toBe(true);
    expect(row()?.exit_code).toBe(0);
  });

  it('下次启动：清掉组长还在且身份对得上的残留组（连同孙进程）；启动时间 / 命令名对不上、登记宿主还活着的不动', async () => {
    const dir = tmp();
    const dbPath = path.join(dir, 'harness.db');
    // 第一个宿主：建表补列后「被 SIGKILL」（这里直接关库，残留行手工写入）
    const first = await createContext(dbPath);
    await first.stop();
    contexts.splice(contexts.indexOf(first), 1);
    const deadHost = await new Promise<number>((resolve) => {
      const child = spawn(NODE_BIN, ['-e', '0'], { stdio: 'ignore' });
      child.once('exit', () => resolve(child.pid ?? 99_999));
    });
    const startVictim = (pidFile: string): { pid: number; spawnedAt: number } => {
      const spawnedAt = Date.now();
      const child = spawn(
        NODE_BIN,
        ['-e', `const g=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync(${JSON.stringify(pidFile)},String(g.pid));setInterval(()=>{},1000);`],
        { detached: true, stdio: 'ignore' },
      );
      child.unref();
      victims.push(child.pid!);
      return { pid: child.pid!, spawnedAt };
    };
    const orphan = startVictim(path.join(dir, 'orphan.pid'));
    const wrongTime = startVictim(path.join(dir, 'wrong-time.pid'));
    const wrongCmd = startVictim(path.join(dir, 'wrong-cmd.pid'));
    const otherHost = startVictim(path.join(dir, 'other-host.pid'));
    expect(await waitFor(() => fs.existsSync(path.join(dir, 'orphan.pid')))).toBe(true);
    const grandchild = Number(fs.readFileSync(path.join(dir, 'orphan.pid'), 'utf8'));
    const Database = (await import('better-sqlite3')).default;
    const db = new Database(dbPath);
    const insert = db.prepare(
      `INSERT INTO executor_runs (id, task_id, driver, cmd, cwd, exit_code, duration_ms, output_head, created_at, pgid, pg_started_at, pg_cmd, pg_live, pg_host_pid)
       VALUES (?, 't', 'local', 'node', '/', NULL, 0, '', ?, ?, ?, ?, 1, ?)`,
    );
    const node = path.basename(NODE_BIN);
    insert.run('run_orphan', orphan.spawnedAt, orphan.pid, orphan.spawnedAt, node, deadHost);
    insert.run('run_wrong_time', wrongTime.spawnedAt, wrongTime.pid, wrongTime.spawnedAt - 3_600_000, node, deadHost);
    insert.run('run_wrong_cmd', wrongCmd.spawnedAt, wrongCmd.pid, wrongCmd.spawnedAt, 'codex', deadHost);
    insert.run('run_other_host', otherHost.spawnedAt, otherHost.pid, otherHost.spawnedAt, node, process.ppid);
    db.close();
    // 第二个宿主启动：清理一轮
    const second = await createContext(dbPath);
    const report = await second.executor.orphanSweep;
    expect(report.killed.map((item) => item.runId)).toEqual(['run_orphan']);
    expect(Object.fromEntries(report.skipped.map((item) => [item.runId, item.reason]))).toMatchObject({
      run_wrong_time: expect.stringContaining('启动时间'),
      run_wrong_cmd: expect.stringContaining('命令名'),
      run_other_host: expect.stringContaining('宿主'),
    });
    expect(await waitFor(() => !alive(orphan.pid) && !alive(grandchild))).toBe(true);
    for (const kept of [wrongTime, wrongCmd, otherHost]) expect(alive(kept.pid)).toBe(true);
    const live = second.sqlite.db.prepare('SELECT id FROM executor_runs WHERE pg_live = 1 ORDER BY id').all() as Array<{ id: string }>;
    expect(live.map((item) => item.id)).toEqual(['run_other_host']);
  }, 30_000);
});

describe('工作区别名（aliasWorkspace：子任务写进父任务工作区）', () => {
  async function aliasContext(): Promise<{ ctx: Context; root: string }> {
    const root = path.join(tmp(), 'ws');
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(ExecutorService, { workspacesRoot: root });
    await ctx.start();
    contexts.push(ctx);
    return { ctx, root };
  }

  it('设别名后 workspaceDir / 执行 cwd 都走别名目录；重复设置以最后一次为准；撤别名回到原路径', async () => {
    const { ctx, root } = await aliasContext();
    const parent = ctx.executor.workspaceDir('parent');
    const first = path.join(parent, 'subtasks', 'child-a');
    ctx.executor.aliasWorkspace('child', first);
    expect(ctx.executor.workspaceDir('child')).toBe(first);
    expect(fs.statSync(first).isDirectory()).toBe(true);
    const second = path.join(parent, 'subtasks', 'child');
    ctx.executor.aliasWorkspace('child', second);
    expect(ctx.executor.workspaceDir('child')).toBe(second);
    const result = await ctx.executor.run({ taskId: 'child', cmd: NODE_BIN, args: ['-e', 'process.stdout.write(process.cwd())'] });
    expect(fs.realpathSync(result.stdout)).toBe(fs.realpathSync(second));
    ctx.executor.unaliasWorkspace('child');
    expect(ctx.executor.workspaceDir('child')).toBe(path.join(root, 'child'));
    expect(fs.existsSync(second)).toBe(true); // 撤别名不删目录
  });

  it('越界（工作区根外 / 根本身 / .. 穿越）与经过符号链接（指向外面或指向别的任务）一律拒绝', async () => {
    const { ctx, root } = await aliasContext();
    const outside = tmp();
    ctx.executor.workspaceDir('parent');
    ctx.executor.workspaceDir('other');
    fs.symlinkSync(outside, path.join(root, 'parent', 'out-link'));
    fs.symlinkSync(path.join(root, 'other'), path.join(root, 'parent', 'in-link'));
    for (const bad of [outside, root, path.join(root, '..', 'escape'), path.join(root, 'parent', 'out-link', 'x'), path.join(root, 'parent', 'in-link'), path.join(root, 'parent', 'in-link', 'sub')]) {
      expect(() => ctx.executor.aliasWorkspace('child', bad), bad).toThrow();
    }
    expect(fs.existsSync(path.join(outside, 'x'))).toBe(false);
    expect(ctx.executor.workspaceDir('child')).toBe(path.join(root, 'child')); // 失败的设置不生效
    // 设好之后目录被换成链接：取用时核对失败，执行折叠成失败结果（不在链接目标里跑）
    const target = path.join(root, 'parent', 'subtasks', 'child');
    ctx.executor.aliasWorkspace('child', target);
    fs.rmSync(target, { recursive: true });
    fs.symlinkSync(outside, target);
    expect(() => ctx.executor.workspaceDir('child')).toThrow(/符号链接/);
    const result = await ctx.executor.run({ taskId: 'child', cmd: NODE_BIN, args: ['-e', "require('fs').writeFileSync('pwned', '1')"] });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('工作区不可用');
    expect(fs.existsSync(path.join(outside, 'pwned'))).toBe(false);
  });

  it('cleanupWorkspace 遇到别名只撤别名不删目录；cancelTask / runningCount 仍按原 taskId', async () => {
    const { ctx, root } = await aliasContext();
    const target = path.join(ctx.executor.workspaceDir('parent'), 'subtasks', 'child');
    ctx.executor.aliasWorkspace('child', target);
    fs.writeFileSync(path.join(target, 'artifact.txt'), '产物');
    const handle = ctx.executor.launch({ taskId: 'child', cmd: NODE_BIN, args: ['-e', 'setTimeout(() => {}, 10000)'] });
    expect(ctx.executor.runningCount('child')).toBe(1);
    expect(ctx.executor.runningCount('parent')).toBe(0);
    expect(ctx.executor.cancelTask('parent')).toBe(0);
    expect(ctx.executor.cancelTask('child')).toBe(1);
    expect((await handle.done).killed).toBe('cancelled');
    ctx.executor.cleanupWorkspace('child');
    expect(fs.readFileSync(path.join(target, 'artifact.txt'), 'utf8')).toBe('产物');
    expect(ctx.executor.workspaceDir('child')).toBe(path.join(root, 'child'));
    // 没有别名的照常删
    ctx.executor.cleanupWorkspace('child');
    expect(fs.existsSync(path.join(root, 'child'))).toBe(false);
  });
});
