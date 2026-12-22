/**
 * Executor 执行器单测（§9.5）：local 驱动策略（放行/拦截）、超时 kill、
 * 工作区创建与清理、审计落 executor_runs、cancel、预留驱动桩、总线事件流。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { ExecEvent } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';

const NODE_BIN = process.execPath;

const contexts: Context[] = [];
const tmpRoots: string[] = [];

async function createTestContext(): Promise<{ ctx: Context; workspacesRoot: string }> {
  const ctx = new Context();
  const workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-exec-'));
  tmpRoots.push(workspacesRoot);
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot });
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  contexts.push(ctx);
  return { ctx, workspacesRoot };
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('LocalDriver 策略', () => {
  it('允许清单放行 + 清单外命令拦截', async () => {
    const { ctx } = await createTestContext();
    ctx.configCenter.set('executor', 'allowPrefixes', [NODE_BIN]);

    const allowed = await ctx.executor.run({
      taskId: 'task-policy',
      cmd: NODE_BIN,
      args: ['-e', "process.stdout.write('hello-policy')"],
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.exitCode).toBe(0);
    expect(allowed.stdout).toContain('hello-policy');

    const blocked = await ctx.executor.run({ taskId: 'task-policy', cmd: 'ls', args: [] });
    expect(blocked.ok).toBe(false);
    expect(blocked.exitCode).toBeNull();
    expect(blocked.error).toMatch(/允许清单/);
  });

  it('阻断模式命中即拦截（不执行）', async () => {
    const { ctx } = await createTestContext();
    ctx.configCenter.set('executor', 'blockPatterns', ['\\bdanger-token\\b']);

    const blocked = await ctx.executor.run({
      taskId: 'task-block',
      cmd: NODE_BIN,
      args: ['-e', 'danger-token'],
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toMatch(/阻断模式/);
    // 审计也要留痕（策略拦截同样入 executor_runs）
    const runs = ctx.executor.listRuns('task-block');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.exitCode).toBeNull();
  });

  it('载荷参数（payloadArgs）不参与阻断模式匹配；审计命令行只留摘要', async () => {
    const { ctx } = await createTestContext();
    ctx.configCenter.set('executor', 'blockPatterns', ['\\bsudo\\b']);
    const payload = `请检查 sudo 配置${'。'.repeat(400)}`;
    const allowed = await ctx.executor.run({
      taskId: 'task-payload',
      cmd: NODE_BIN,
      args: ['-e', 'process.stdout.write(process.argv[1].slice(0, 11))', payload],
      payloadArgs: [2],
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.stdout).toBe('请检查 sudo 配置');
    const row = ctx.executor.listRuns('task-payload')[0];
    expect(row?.cmd).toContain('…(共 ');
    expect((row?.cmd.length ?? 0)).toBeLessThan(payload.length);
    // 同一字样出现在非载荷参数里照拦
    const blocked = await ctx.executor.run({ taskId: 'task-payload', cmd: NODE_BIN, args: ['-e', '0', 'sudo'], payloadArgs: [0] });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toMatch(/阻断模式/);
  });

  it('工作区限制：cwd 超出 workspaces 根目录即拦截', async () => {
    const { ctx } = await createTestContext();
    ctx.configCenter.set('executor', 'confineToWorkspace', true);
    const blocked = await ctx.executor.run({
      taskId: 'task-confine',
      cmd: NODE_BIN,
      args: ['-e', '0'],
      cwd: os.tmpdir(),
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toMatch(/工作区限制/);
  });
});

describe('超时与取消', () => {
  it('超时 kill：killed=timeout 且不等满原始时长', async () => {
    const { ctx } = await createTestContext();
    const startedAt = Date.now();
    const result = await ctx.executor.run({
      taskId: 'task-timeout',
      cmd: NODE_BIN,
      args: ['-e', 'setTimeout(() => {}, 60000)'],
      timeoutMs: 300,
    });
    expect(result.ok).toBe(false);
    expect(result.killed).toBe('timeout');
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  });

  it('cancel(runId) 主动取消：killed=cancelled', async () => {
    const { ctx } = await createTestContext();
    let runId: string | undefined;
    const promise = ctx.executor.run(
      {
        taskId: 'task-cancel',
        cmd: NODE_BIN,
        args: ['-e', 'setTimeout(() => {}, 60000)'],
      },
      {
        onEvent: (event: ExecEvent) => {
          if (event.type === 'started') {
            runId = event.runId;
            queueMicrotask(() => ctx.executor.cancel(event.runId));
          }
        },
      },
    );
    const result = await promise;
    expect(runId).toBeDefined();
    expect(result.killed).toBe('cancelled');
    expect(result.ok).toBe(false);
  });
});

describe('工作区与审计', () => {
  it('执行时创建 data/workspaces/<task_id>/，清理即删除', async () => {
    const { ctx, workspacesRoot } = await createTestContext();
    await ctx.executor.run({ taskId: 'task-ws', cmd: NODE_BIN, args: ['-e', '0'] });
    const dir = path.join(workspacesRoot, 'task-ws');
    expect(fs.existsSync(dir)).toBe(true);
    ctx.executor.cleanupWorkspace('task-ws');
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('审计行写入 executor_runs（cmd/driver/exit_code/output_head）', async () => {
    const { ctx } = await createTestContext();
    const result = await ctx.executor.run({
      taskId: 'task-audit',
      cmd: NODE_BIN,
      args: ['-e', "process.stdout.write('audit-output')"],
    });
    const row = ctx.sqlite.db
      .prepare('SELECT * FROM executor_runs WHERE id = ?')
      .get(result.runId) as {
      task_id: string;
      driver: string;
      cmd: string;
      exit_code: number | null;
      duration_ms: number;
      output_head: string;
    };
    expect(row.task_id).toBe('task-audit');
    expect(row.driver).toBe('local');
    expect(row.cmd).toContain(NODE_BIN);
    expect(row.exit_code).toBe(0);
    expect(row.duration_ms).toBeGreaterThanOrEqual(0);
    expect(row.output_head).toContain('audit-output');
    // service 层查询接口同样可见
    expect(ctx.executor.getRun(result.runId)?.outputHead).toContain('audit-output');
  });

  it('执行事件流上 AgentBus topic executor（started→stdout→exit）', async () => {
    const { ctx } = await createTestContext();
    const events: ExecEvent[] = [];
    ctx.bus.subscribe('executor', (message) => {
      events.push(JSON.parse(message.body_ref ?? '{}') as ExecEvent);
    }, { subscriber: 'test:executor' });
    await ctx.executor.run({
      taskId: 'task-bus',
      cmd: NODE_BIN,
      args: ['-e', "process.stdout.write('bus-chunk')"],
    });
    // 总线投递是异步微任务，等一拍
    await new Promise((resolve) => setTimeout(resolve, 50));
    const types = events.map((event) => event.type);
    expect(types[0]).toBe('started');
    expect(types).toContain('stdout');
    expect(types[types.length - 1]).toBe('exit');
    const stdoutEvent = events.find((event) => event.type === 'stdout');
    expect(stdoutEvent && 'chunk' in stdoutEvent ? stdoutEvent.chunk : '').toContain('bus-chunk');
  });
});

describe('预留驱动桩', () => {
  it('sandbox / e2b 返回 not-implemented 结果', async () => {
    const { ctx } = await createTestContext();
    for (const driver of ['sandbox', 'e2b'] as const) {
      const result = await ctx.executor.run({ taskId: 'task-stub', driver, cmd: 'anything' });
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/not implemented/);
      expect(result.stderr).toContain('尚未实现');
    }
  });
});

describe('配置面延迟注册（回归：ctx.inject 等待 config-center 后装）', () => {
  function expectExecutorConfigWired(ctx: Context): void {
    // namespace 进 registry（管理界面可枚举/编辑）
    expect(ctx.configRegistry.get('executor')).toBeDefined();
    expect(ctx.configRegistry.describeAll(ctx.configCenter).map((item) => item.namespace)).toContain('executor');
    // seedDefaults 落库：版本 >= 1、键值可读、configs 表有行（绕过缓存直查）
    expect(ctx.configCenter.namespaceVersion('executor')).toBeGreaterThanOrEqual(1);
    expect(ctx.configCenter.get('executor', 'defaultTimeoutMs', 0)).toBeGreaterThan(0);
    const rows = ctx.sqlite.db
      .prepare('SELECT key FROM configs WHERE namespace = ?')
      .all('executor') as Array<{ key: string }>;
    const keys = rows.map((row) => row.key).sort();
    expect(keys).toEqual(['allowPrefixes', 'blockPatterns', 'confineToWorkspace', 'defaultTimeoutMs']);
  }

  it('生产顺序（executor 先于 config-center）：namespace 注册且默认值落库', async () => {
    const { ctx } = await createTestContext();
    expectExecutorConfigWired(ctx);
  });

  it('反向顺序（config-center 先于 executor）同样成立', async () => {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    const workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-exec-'));
    tmpRoots.push(workspacesRoot);
    ctx.plugin(ExecutorService, { workspacesRoot });
    await ctx.start();
    contexts.push(ctx);
    expectExecutorConfigWired(ctx);
  });
});
