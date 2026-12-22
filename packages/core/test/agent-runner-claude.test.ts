/**
 * Claude 交互驱动往返（假 CLI 模拟 stream-json 双向控制协议）：initialize 握手 + user 消息、
 * can_use_tool 审批（按策略自动放行 / 问用户 allow / deny）、AskUserQuestion 答案写回 updatedInput.answers、
 * 放手档提问仍到用户、等待用户期间超时暂停、取消时先发 interrupt 再按组 kill（孙进程一并收掉）、
 * CLI 撤回请求（control_cancel_request）后不再作答、完整日志落盘。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { UserPrompt } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';

const FIXTURE = path.resolve(__dirname, 'fixtures/fake-claude.mjs');
const contexts: Context[] = [];
const tmpRoots: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface Harness {
  ctx: Context;
  root: string;
  logFile: string;
  prompts: UserPrompt[];
}

async function setup(tier: 'cautious' | 'standard' | 'hands-off', env: Record<string, string>, extra: Record<string, unknown> = {}): Promise<Harness> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-claude-'));
  tmpRoots.push(root);
  const bin = path.join(root, 'fake-claude');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
  const logFile = path.join(root, 'claude-log.jsonl');
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'ws') });
  ctx.plugin(configCenterPlugin);
  ctx.plugin(userPromptPlugin);
  ctx.plugin(agentRunnerPlugin);
  await ctx.start();
  contexts.push(ctx);
  ctx.configCenter.set('permission', 'tier', tier);
  ctx.configCenter.set('agent-runner', 'profiles', {
    // 原生适配（备选）：默认已改 acp，这里显式测 interactive 控制协议
    claude: { binPath: bin, mode: 'interactive', timeoutMs: 20_000, env: { FAKE_CLAUDE_LOG: logFile, ...env }, ...extra },
  });
  const prompts: UserPrompt[] = [];
  ctx.userPrompt.subscribe((event) => {
    if (event.type === 'opened') prompts.push(event.prompt);
  });
  return { ctx, root, logFile, prompts };
}

function readLog(file: string): Array<Record<string, unknown>> {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('claude interactive 控制协议往返', () => {
  it('标准档：Bash 问用户（允许）、工作区内 Edit 自动放行、AskUserQuestion 答案写回 answers；握手与消息形状照 SDK', async () => {
    const { ctx, logFile, prompts } = await setup('standard', { FAKE_CLAUDE_SCENARIO: 'tools' });
    const running = ctx.agentRunner.run('修好测试', 'claude', { taskId: 'task-claude-1', sessionId: 'sess-ui' });
    const auth = await waitFor(() => prompts.find((prompt) => prompt.kind === 'authorize'));
    expect(auth).toMatchObject({ kind: 'authorize', taskId: 'task-claude-1', sessionId: 'sess-ui', toolName: 'run_agent:claude:Bash' });
    expect(auth.kind === 'authorize' ? auth.action : '').toContain('npm test');
    ctx.userPrompt.respond(auth.id, { decision: 'once' });
    const question = await waitFor(() => prompts.find((prompt) => prompt.kind === 'question'));
    expect(question.kind === 'question' ? question.question : '').toBe('【子 Agent claude】【数据库】用哪个数据库？');
    expect(question.kind === 'question' ? question.options.map((option) => option.label) : []).toEqual(['PostgreSQL', 'SQLite']);
    // AskUserQuestion 的选项说明（description）带到卡片上（label（hint））
    expect(question.kind === 'question' ? question.options.map((option) => option.hint) : []).toEqual(['稳', '轻']);
    ctx.userPrompt.respond(question.id, { values: ['opt_2'], freeText: '本地开发用' });
    const result = await running;
    expect(result.ok).toBe(true);
    expect(result.mode).toBe('interactive');
    expect(result.policy).toBe('workspace-auto');
    expect(result.sessionId).toBe('sess-fake-1');
    expect(prompts.filter((prompt) => prompt.kind === 'authorize')).toHaveLength(1); // Edit 没打扰用户
    const summary = JSON.parse(result.resultText ?? '{}') as Record<string, unknown>;
    expect(summary).toMatchObject({
      bash: 'allow',
      bashToolUseID: expect.stringMatching(/^tu_req_/),
      edit: 'allow',
      ask: 'allow',
      answers: { '用哪个数据库？': 'SQLite' },
      annotations: { '用哪个数据库？': { notes: '本地开发用' } },
    });
    const messages = readLog(logFile);
    expect(messages[0]?.argv).toEqual(expect.arrayContaining(['-p', '--input-format', 'stream-json', '--permission-prompt-tool', 'stdio']));
    expect(messages[1]).toMatchObject({ type: 'control_request', request: { subtype: 'initialize' } });
    expect(messages[2]).toEqual({ type: 'user', session_id: '', message: { role: 'user', content: [{ type: 'text', text: '修好测试' }] }, parent_tool_use_id: null });
    // 完整日志落 workdir/.cpm-agent/<runId>.jsonl；运行私有配置目录已清理
    expect(result.logPath).toBe(path.join(result.workdirAbs ?? '', '.cpm-agent', `${result.runId}.jsonl`));
    const runLog = fs.readFileSync(result.logPath ?? '', 'utf8');
    expect(runLog).toContain('"_cpm":"meta"');
    expect(runLog).toContain('"type":"result"');
    expect(fs.existsSync(path.join(result.workdirAbs ?? '', '.cpm-agent', result.runId ?? ''))).toBe(false);
  });

  it('谨慎档：工作区内 Edit 也要问；拒绝 → deny + 指引消息', async () => {
    const { ctx, prompts } = await setup('cautious', { FAKE_CLAUDE_SCENARIO: 'tools' });
    const running = ctx.agentRunner.run('修好测试', 'claude', { taskId: 'task-claude-2' });
    const bash = await waitFor(() => prompts.find((prompt) => prompt.kind === 'authorize' && prompt.toolName.endsWith(':Bash')));
    ctx.userPrompt.respond(bash.id, { decision: 'deny' });
    const edit = await waitFor(() => prompts.find((prompt) => prompt.kind === 'authorize' && prompt.toolName.endsWith(':Edit')));
    ctx.userPrompt.respond(edit.id, { decision: 'once' });
    const question = await waitFor(() => prompts.find((prompt) => prompt.kind === 'question'));
    ctx.userPrompt.respond(question.id, { defer: true });
    const result = await running;
    expect(result.policy).toBe('ask-all');
    const summary = JSON.parse(result.resultText ?? '{}') as Record<string, unknown>;
    expect(summary.bash).toBe('deny');
    expect(String(summary.bashMessage)).toContain('用户拒绝');
    expect(summary.edit).toBe('allow');
    expect(summary.ask).toBe('deny'); // 用户没回答 → 让它自己定
    expect(String(summary.askMessage)).toContain('没有回答');
  });

  it('放手档：审批全部自动放行，但 AskUserQuestion 仍到用户', async () => {
    const { ctx, prompts } = await setup('hands-off', { FAKE_CLAUDE_SCENARIO: 'tools' });
    const running = ctx.agentRunner.run('修好测试', 'claude', { taskId: 'task-claude-3' });
    const question = await waitFor(() => prompts.find((prompt) => prompt.kind === 'question'));
    ctx.userPrompt.respond(question.id, { values: ['opt_1'] });
    const result = await running;
    expect(prompts.filter((prompt) => prompt.kind === 'authorize')).toHaveLength(0);
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({ bash: 'allow', edit: 'allow', answers: { '用哪个数据库？': 'PostgreSQL' } });
  });

  it('等用户回答期间超时暂停：等待超过档位 timeoutMs 也不被杀', async () => {
    const { ctx, prompts } = await setup('hands-off', { FAKE_CLAUDE_SCENARIO: 'tools' }, { timeoutMs: 1_200 });
    const running = ctx.agentRunner.run('修好测试', 'claude', { taskId: 'task-claude-4' });
    const question = await waitFor(() => prompts.find((prompt) => prompt.kind === 'question'));
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    ctx.userPrompt.respond(question.id, { values: ['opt_1'] });
    const result = await running;
    expect(result.killed).toBeUndefined();
    expect(result.ok).toBe(true);
  });

  it('取消：先经 stdin 发 interrupt 控制请求，再按组 kill（孙进程一并收掉）；挂起的提问卡被撤回', async () => {
    const pidFile = path.join(os.tmpdir(), `cpm-claude-gc-${process.pid}-${Date.now()}.pid`);
    const { ctx, logFile } = await setup('standard', { FAKE_CLAUDE_SCENARIO: 'hang', FAKE_CLAUDE_PIDFILE: pidFile });
    const running = ctx.agentRunner.run('长任务', 'claude', { taskId: 'task-claude-5' });
    const grandchild = await waitFor(() => (fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : undefined));
    ctx.executor.cancelTask('task-claude-5');
    const result = await running;
    fs.rmSync(pidFile, { force: true });
    expect(result.ok).toBe(false);
    expect(result.killed).toBe('cancelled');
    expect(result.error).toContain('取消');
    expect(readLog(logFile).some((msg) => (msg.request as { subtype?: string } | undefined)?.subtype === 'interrupt')).toBe(true);
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await waitFor(() => (alive(grandchild) ? undefined : true));
  });

  it('审批回调（ACP / MCP 共用）：标准档下越出工作区的「写」要问你，工作区内的直接放行', async () => {
    const { ctx, prompts } = await setup('standard', { FAKE_CLAUDE_SCENARIO: 'hang' });
    const running = ctx.agentRunner.run('长任务', 'claude', { taskId: 'task-claude-7' });
    const active = await waitFor(() => ctx.agentRunner.activeRuns().find((run) => run.taskId === 'task-claude-7'));
    const inside = await ctx.agentRunner.handlers.authorize(active, { tool: 'edit', input: JSON.stringify({ path: path.join(active.cwd, 'a.ts') }), risk: 'write' });
    expect(inside).toBe('allow');
    expect(prompts).toHaveLength(0);
    const outside = ctx.agentRunner.handlers.authorize(active, { tool: 'edit', input: JSON.stringify({ path: '/etc/hosts' }), risk: 'write' });
    const card = await waitFor(() => prompts.find((prompt) => prompt.kind === 'authorize'));
    expect(card.kind === 'authorize' ? card.toolName : '').toBe('run_agent:claude:edit');
    ctx.userPrompt.respond(card.id, { decision: 'deny' });
    expect(await outside).toBe('deny');
    ctx.executor.cancelTask('task-claude-7');
    expect((await running).killed).toBe('cancelled');
  });

  it('CLI 撤回审批请求（control_cancel_request）：卡片关闭、不再作答', async () => {
    const { ctx, prompts } = await setup('standard', { FAKE_CLAUDE_SCENARIO: 'cancel-request' });
    const closed: string[] = [];
    ctx.userPrompt.subscribe((event) => {
      if (event.type === 'closed') closed.push(`${event.prompt.id}:${event.reason ?? ''}`);
    });
    const result = await ctx.agentRunner.run('清理构建', 'claude', { taskId: 'task-claude-6' });
    const auth = prompts.find((prompt) => prompt.kind === 'authorize');
    expect(auth).toBeDefined();
    expect(closed).toContain(`${auth?.id}:cancelled`);
    expect(JSON.parse(result.resultText ?? '{}')).toEqual({ answeredAfterCancel: false });
  });
});
