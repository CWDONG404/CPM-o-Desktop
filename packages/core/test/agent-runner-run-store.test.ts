/**
 * 子智能体运行记录的持久化：老库（v4 形状的 executor_runs，没有 agent_* / pg_* 列）补列、旧行按命令行推断档位并按任务反查会话；
 * 重启后历史照常可查，上次 CPM-o Desktop 意外退出时没结束的运行如实标成「意外中断」，另一个还活着的实例在跑的只读显示、停不了。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import { AGENT_RUN_COLUMNS, AgentRunStore, inferLegacyProfile } from '../src/plugins/agent-runner/run-store';

const HEADLESS = path.resolve(__dirname, 'fixtures/fake-headless-cli.mjs');
const tmpRoots: string[] = [];
const contexts: Context[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-run-store-'));
  tmpRoots.push(root);
  return root;
}

/** v4 迁移建出来的 executor_runs（升级前的老库形状）。 */
function legacyDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE executor_runs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, driver TEXT NOT NULL, cmd TEXT NOT NULL, cwd TEXT NOT NULL,
    exit_code INTEGER, duration_ms INTEGER NOT NULL DEFAULT 0, output_head TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`);
  db.exec('CREATE TABLE brain_tasks (id TEXT PRIMARY KEY, session_id TEXT)');
  const insert = db.prepare("INSERT INTO executor_runs (id, task_id, driver, cmd, cwd, exit_code, duration_ms, created_at) VALUES (?, ?, 'local', ?, '/w', ?, ?, ?)");
  insert.run('run_aaaa1111', 'old-1', '/usr/local/bin/claude -p --output-format stream-json --verbose --setting-sources user', 0, 46_000, 1_000);
  insert.run('run_bbbb2222', 'old-2', '/opt/node/bin/node /Users/x/.npm/_npx/747dc0f1f9d88cdb/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js', null, 1_200, 200_000);
  insert.run('run_cccc3333', 'old-3', 'ls -la', 0, 5, 300_000);
  insert.run('run_dddd4444', 'old-3', 'claude --version', 0, 300, 310_000);
  insert.run('run_eeee5555', 'old-4', '/opt/homebrew/bin/codex exec --json --skip-git-repo-check -C /w --sandbox read-only', 1, 9_000, 400_000);
  db.prepare('INSERT INTO brain_tasks (id, session_id) VALUES (?, ?)').run('old-1', 'sess-old');
  return db;
}

describe('老库补列与旧行', () => {
  it('v4 形状的老库：按列存在性补齐 agent_* 列（幂等）；旧行按命令行推断档位、按任务反查会话，shell 跑的 claude --version 不算', () => {
    const db = legacyDb();
    const store = new AgentRunStore(() => db);
    expect(store.ensureSchema()).toBe(true);
    expect(new AgentRunStore(() => db).ensureSchema()).toBe(true);
    const columns = (db.prepare('PRAGMA table_info(executor_runs)').all() as Array<{ name: string }>).map((column) => column.name);
    for (const [name] of AGENT_RUN_COLUMNS) expect(columns).toContain(name);
    expect(db.prepare('SELECT COUNT(*) AS n FROM executor_runs').get()).toEqual({ n: 5 });
    const recent = store.listRecent({ limit: 10 });
    expect(recent.map((run) => [run.runId, run.profile, run.status, run.legacy])).toEqual([
      ['run_eeee5555', 'codex', 'failed', true],
      ['run_bbbb2222', 'claude', 'failed', true],
      ['run_aaaa1111', 'claude', 'succeeded', true],
    ]);
    expect(recent.find((run) => run.runId === 'run_aaaa1111')).toMatchObject({ sessionId: 'sess-old', startedAt: 1_000, endedAt: 47_000 });
    expect(recent.find((run) => run.runId === 'run_bbbb2222')?.error).toContain('没有正常退出');
    expect(recent.find((run) => run.runId === 'run_eeee5555')?.error).toBe('退出码 1');
    expect(store.listRecent({ limit: 10, profile: 'codex' }).map((run) => run.runId)).toEqual(['run_eeee5555']);
    expect(store.listRecent({ limit: 10, sessionId: 'sess-old' }).map((run) => run.runId)).toEqual(['run_aaaa1111']);
    expect(store.get('run_cccc3333')).toBeUndefined();
    expect(store.get('run_dddd4444')).toBeUndefined();
    expect(store.get('run_aaaa1111')).toMatchObject({ legacy: true, sessionId: 'sess-old', cmd: expect.stringContaining('claude -p') });
  });

  it('命令行特征：各驱动生成的启动形状认得出，随手跑的命令不算', () => {
    expect(inferLegacyProfile('grok --permission-mode default agent --no-leader stdio')).toBe('grok');
    expect(inferLegacyProfile('/x/opencode acp')).toBe('opencode');
    expect(inferLegacyProfile('opencode run --format json --dir /w')).toBe('opencode');
    expect(inferLegacyProfile('openhands --headless --json --file=/t')).toBe('openhands');
    expect(inferLegacyProfile('dsh --profile acp --patch /p.yml')).toBe('dsh');
    expect(inferLegacyProfile('npx -y @agentclientprotocol/codex-acp@2.1.1')).toBe('codex');
    expect(inferLegacyProfile('codex --help')).toBeUndefined();
    expect(inferLegacyProfile('grep -r claude .')).toBeUndefined();
  });

  it('库不可用 / 没有 executor_runs 表：读写都是空操作，不抛错', () => {
    const empty = new AgentRunStore(() => undefined);
    expect(empty.ensureSchema()).toBe(false);
    expect(empty.listRecent({ limit: 5 })).toEqual([]);
    const db = new Database(':memory:');
    const store = new AgentRunStore(() => db);
    expect(store.ensureSchema()).toBe(false);
    expect(() => store.markRunning('ar_x', 1)).not.toThrow();
  });
});

describe('重启后如实显示', () => {
  it('上次意外退出没结束的标「意外中断」（排队中 / 运行中分别说明，结束时刻取运行日志的最后写入）；另一实例在跑的只读、停不了；历史照常', async () => {
    const root = tmpRoot();
    const dbFile = path.join(root, 'harness.db');
    const fakeCodex = path.join(root, 'fake-codex');
    fs.writeFileSync(fakeCodex, `#!/bin/sh\nexec "${process.execPath}" "${HEADLESS}" "$@"\n`, { mode: 0o755 });
    const start = async (): Promise<Context> => {
      const ctx = new Context();
      ctx.plugin(SqliteService, { path: dbFile });
      ctx.plugin(AgentBusService);
      ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'ws') });
      ctx.plugin(configCenterPlugin);
      ctx.plugin(agentRunnerPlugin);
      await ctx.start();
      contexts.push(ctx);
      return ctx;
    };
    // 第一次运行：跑完一个，留在历史里
    const first = await start();
    first.configCenter.set('agent-runner', 'profiles', { codex: { enabled: true, mode: 'headless', binPath: fakeCodex, env: { FAKE_READ_STDIN: '1' } } });
    const done = await first.agentRunner.run('列一下文件', 'codex', { taskId: 'r-ok', sessionId: 's-r' });
    expect(done.ok).toBe(true);
    await first.stop();
    contexts.splice(contexts.indexOf(first), 1);

    // 模拟上次宿主被强杀留下的行：死掉的宿主、同 pid 的上一个化身、还活着的另一个实例
    const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    const deadPid = Number(dead.stdout);
    const other = spawn('sleep', ['30'], { stdio: 'ignore' });
    children.push(other);
    const db = new Database(dbFile);
    const store = new AgentRunStore(() => db);
    const accept = (runId: string, taskId: string): void =>
      store.insertAccepted({ runId, taskId, profile: 'claude', task: `任务 ${runId}`, workdir: '.', workdirAbs: root, createdAt: 10_000, placeholderCmd: 'run_agent claude', meta: { label: 'Claude Code', logPath: path.join(root, `${runId}.jsonl`) } });
    accept('ar_dead0001', 'r-crash');
    store.markRunning('ar_dead0001', 11_000);
    store.noteProgress('ar_dead0001', '调用 Bash：npm test', 12_000);
    fs.writeFileSync(path.join(root, 'ar_dead0001.jsonl'), '{}\n');
    const logMtime = Math.floor(fs.statSync(path.join(root, 'ar_dead0001.jsonl')).mtimeMs);
    accept('ar_queu0002', 'r-crash');
    accept('ar_live0003', 'r-other');
    store.markRunning('ar_live0003', 13_000);
    db.prepare('UPDATE executor_runs SET agent_host_pid = ? WHERE id = ?').run(deadPid, 'ar_dead0001');
    db.prepare('UPDATE executor_runs SET agent_host_pid = ? WHERE id = ?').run(process.pid, 'ar_queu0002'); // 同 pid = 上一个化身
    db.prepare('UPDATE executor_runs SET agent_host_pid = ? WHERE id = ?').run(other.pid, 'ar_live0003');
    db.close();

    const second = await start();
    const list = second.agentRunner.listRuns();
    expect(list.active.map((run) => [run.runId, run.status, run.otherInstance])).toEqual([['ar_live0003', 'running', true]]);
    const byId = Object.fromEntries(list.recent.map((run) => [run.runId, run]));
    expect(byId[done.runId!]).toMatchObject({ status: 'succeeded', taskId: 'r-ok', sessionId: 's-r', resultSummary: '收到任务：列一下文件' });
    expect(byId.ar_dead0001).toMatchObject({ status: 'interrupted', endedAt: logMtime, lastProgress: { text: '调用 Bash：npm test' } });
    expect(byId.ar_dead0001?.error).toContain('还在运行');
    expect(byId.ar_queu0002).toMatchObject({ status: 'interrupted' });
    expect(byId.ar_queu0002?.error).toContain('还在排队');
    expect(second.agentRunner.getRun('ar_dead0001')?.timeline).toEqual([{ at: 12_000, text: '调用 Bash：npm test' }]);
    expect(second.agentRunner.cancelRun('ar_live0003', { by: '测试' })).toMatchObject({ ok: false, reason: 'other-instance' });
    expect(second.agentRunner.cancelRun('ar_dead0001', { by: '测试' })).toMatchObject({ ok: false, reason: 'finished' });
    // 另一实例退出后：下一次查询顺手标成意外中断
    other.kill('SIGKILL');
    await new Promise((resolve) => other.once('exit', resolve));
    expect(second.agentRunner.listRuns().active).toHaveLength(0);
    expect(second.agentRunner.getRun('ar_live0003')?.status).toBe('interrupted');
  });

  it('正常关停：在跑的运行先落成「已取消（随 CPM-o Desktop 关停）」再收进程，下次启动不会误标意外中断', async () => {
    const root = tmpRoot();
    const dbFile = path.join(root, 'harness.db');
    const fakeCodex = path.join(root, 'fake-codex');
    fs.writeFileSync(fakeCodex, `#!/bin/sh\nexec "${process.execPath}" "${HEADLESS}" "$@"\n`, { mode: 0o755 });
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: dbFile });
    ctx.plugin(AgentBusService);
    ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'ws') });
    ctx.plugin(configCenterPlugin);
    ctx.plugin(agentRunnerPlugin);
    await ctx.start();
    ctx.configCenter.set('agent-runner', 'profiles', { codex: { enabled: true, mode: 'headless', binPath: fakeCodex, env: { FAKE_SCENARIO: 'slow', FAKE_SLEEP_MS: '10000' } } });
    const running = ctx.agentRunner.run('慢任务', 'codex', { taskId: 'r-stop' });
    for (let i = 0; i < 200 && ctx.executor.runningCount('r-stop') === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    const runId = ctx.agentRunner.listRuns().active[0]?.runId;
    expect(runId).toBeDefined();
    await ctx.stop();
    const outcome = await running;
    expect(outcome.ok).toBe(false);
    const db = new Database(dbFile, { readonly: true });
    const row = db.prepare('SELECT agent_status, agent_error, agent_meta FROM executor_runs WHERE id = ?').get(runId) as { agent_status: string; agent_error: string; agent_meta: string };
    db.close();
    expect(row.agent_status).toBe('cancelled');
    expect(row.agent_error).toContain('随 CPM-o Desktop 关停');
    expect(JSON.parse(row.agent_meta).cancel).toMatchObject({ by: 'CPM-o Desktop 关停' });
  });
});
