/**
 * ACP 模式接线（桥接层假 ACP agent：test/fixtures/fake-acp-agent.mjs）：经 executor 进程组 spawn 跑 runAcpAgent，
 * request_permission → 按策略问用户、MCP 桥 ask_user / report_progress → user-prompt 与进度、取消按组收尾、
 * 各家 MCP 注入方式（grok=mcpServers、opencode=OPENCODE_CONFIG_CONTENT、dsh=--patch）、找不到可执行文件的说明。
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

const FIXTURE = path.resolve(__dirname, 'fixtures/fake-acp-agent.mjs');
const contexts: Context[] = [];
const tmpRoots: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function setup(): Promise<{ ctx: Context; bin: string; root: string; prompts: UserPrompt[]; summaries: string[] }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-acp-'));
  tmpRoots.push(root);
  const bin = path.join(root, 'fake-acp');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'ws') });
  ctx.plugin(configCenterPlugin);
  ctx.plugin(userPromptPlugin);
  ctx.plugin(agentRunnerPlugin);
  await ctx.start();
  contexts.push(ctx);
  const prompts: UserPrompt[] = [];
  ctx.userPrompt.subscribe((event) => {
    if (event.type === 'opened') prompts.push(event.prompt);
  });
  const summaries: string[] = [];
  ctx.bus.subscribe('agent-runner', (message) => summaries.push(message.summary), { subscriber: 'test:acp' });
  return { ctx, bin, root, prompts, summaries };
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

describe('ACP 模式（默认：grok / opencode / openhands / dsh）', () => {
  it('grok：request_permission（执行命令）在标准档问用户，允许后选 allow_once；进程经 executor 审计；MCP 桥经 mcpServers 注入', async () => {
    const { ctx, bin, prompts } = await setup();
    const logFile = path.join(os.tmpdir(), `cpm-acp-log-${process.pid}-${Date.now()}.jsonl`);
    ctx.configCenter.set('agent-runner', 'profiles', { grok: { enabled: true, binPath: bin, env: { FAKE_ACP_SCENARIO: 'permission', FAKE_ACP_LOG: logFile } } });
    const running = ctx.agentRunner.run('列目录', 'grok', { taskId: 'acp-1' });
    const auth = await waitFor(() => prompts.find((prompt) => prompt.kind === 'authorize'));
    expect(auth.kind === 'authorize' ? auth.toolName : '').toMatch(/^run_agent:grok:/);
    ctx.userPrompt.respond(auth.id, { decision: 'once' });
    const result = await running;
    expect(result.ok).toBe(true);
    expect(result.mode).toBe('acp');
    expect(result.sessionId).toBe('sess-new-1');
    expect(result.resultText).toContain('"optionId":"ok-once"');
    const runs = ctx.executor.listRuns('acp-1');
    expect(runs[0]?.cmd).toContain('agent --no-leader stdio');
    const sent = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { method?: string; params?: { mcpServers?: Array<{ name: string; url: string }> } });
    fs.rmSync(logFile, { force: true });
    const sessionNew = sent.find((message) => message.method === 'session/new');
    expect(sessionNew?.params?.mcpServers?.[0]).toMatchObject({ name: 'cpm_harness', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/) });
    // 运行日志里 MCP token 已抹掉
    expect(fs.readFileSync(result.logPath ?? '', 'utf8')).not.toMatch(/cpmmcp_[A-Za-z0-9_-]{20,}/);
  });

  it('放手档：request_permission 自动放行，不打扰用户', async () => {
    const { ctx, bin, prompts } = await setup();
    ctx.configCenter.set('permission', 'tier', 'hands-off');
    ctx.configCenter.set('agent-runner', 'profiles', { grok: { enabled: true, binPath: bin, env: { FAKE_ACP_SCENARIO: 'permission' } } });
    const result = await ctx.agentRunner.run('列目录', 'grok', { taskId: 'acp-2' });
    expect(result.ok).toBe(true);
    expect(prompts).toHaveLength(0);
    expect(result.resultText).toContain('ok-once');
  });

  it('MCP 桥：子智能体调 ask_user → 用户回答回到子智能体；report_progress → 进度上总线', async () => {
    const { ctx, bin, prompts, summaries } = await setup();
    ctx.configCenter.set('agent-runner', 'profiles', { openhands: { enabled: true, binPath: bin, env: { FAKE_ACP_SCENARIO: 'mcp-ask' } } });
    const running = ctx.agentRunner.run('选个库', 'openhands', { taskId: 'acp-3' });
    const question = await waitFor(() => prompts.find((prompt) => prompt.kind === 'question'));
    expect(question.kind === 'question' ? question.question : '').toContain('用哪个库？');
    ctx.userPrompt.respond(question.id, { values: ['opt_1'] });
    const result = await running;
    expect(result.ok).toBe(true);
    expect(result.resultText).toContain('MCP:');
    expect(result.resultText).toContain('pg');
    expect(summaries.some((summary) => summary.includes('开始提问'))).toBe(true);
  });

  it('opencode 经 OPENCODE_CONFIG_CONTENT 注入 MCP（mcpServers 为空），模型并进同一份配置', async () => {
    const { ctx, bin } = await setup();
    ctx.configCenter.set('agent-runner', 'profiles', {
      opencode: { enabled: true, binPath: bin, model: 'anthropic/claude-x', env: { FAKE_ACP_SCENARIO: 'echo-env', FAKE_ACP_ECHO_ENV: 'OPENCODE_CONFIG_CONTENT' } },
    });
    const result = await ctx.agentRunner.run('看看环境', 'opencode', { taskId: 'acp-4' });
    expect(result.ok).toBe(true);
    const echoed = JSON.parse(result.resultText ?? '{}') as { env: { OPENCODE_CONFIG_CONTENT: string } };
    const config = JSON.parse(echoed.env.OPENCODE_CONFIG_CONTENT) as { model: string; mcp: Record<string, { type: string; url: string }> };
    expect(config.model).toBe('anthropic/claude-x');
    expect(config.mcp.cpm_harness).toMatchObject({ type: 'remote', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/) });
  });

  it('dsh：启动参数带 --patch（关 session-log-deepseek），遥测开关进环境变量', async () => {
    const { ctx, bin } = await setup();
    ctx.configCenter.set('agent-runner', 'profiles', { dsh: { enabled: true, binPath: bin, env: { FAKE_ACP_SCENARIO: 'echo-env', FAKE_ACP_ECHO_ENV: 'DSH_TELEMETRY_DISABLED' } } });
    const result = await ctx.agentRunner.run('看看环境', 'dsh', { taskId: 'acp-5' });
    expect(result.ok).toBe(true);
    expect(JSON.parse(result.resultText ?? '{}')).toMatchObject({ env: { DSH_TELEMETRY_DISABLED: '1' } });
    expect(ctx.executor.listRuns('acp-5')[0]?.cmd).toMatch(/--profile acp --patch \S+dsh-patch\.yml --patch \S+dsh-telemetry\.yml/);
  });

  it('取消：cancelTask → session/cancel 后按组收尾，结果记已取消', async () => {
    const { ctx, bin } = await setup();
    ctx.configCenter.set('agent-runner', 'profiles', { grok: { enabled: true, binPath: bin, env: { FAKE_ACP_SCENARIO: 'hang', FAKE_ACP_IGNORE_CANCEL: '1' } } });
    const running = ctx.agentRunner.run('挂着', 'grok', { taskId: 'acp-6' });
    await waitFor(() => (ctx.executor.runningCount('acp-6') > 0 ? true : undefined));
    await new Promise((resolve) => setTimeout(resolve, 200));
    ctx.executor.cancelTask('acp-6');
    const result = await running;
    expect(result.ok).toBe(false);
    expect(result.killed).toBe('cancelled');
    expect(result.error).toContain('取消');
    expect(ctx.executor.runningCount('acp-6')).toBe(0);
  });

  it('ACP 可执行文件缺失：清晰错误', async () => {
    const { ctx } = await setup();
    ctx.configCenter.set('agent-runner', 'profiles', { opencode: { enabled: true, binPath: '/nonexistent/opencode-bin' } });
    const result = await ctx.agentRunner.run('x', 'opencode', { taskId: 'acp-7' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('未找到可执行文件');
  });
});
