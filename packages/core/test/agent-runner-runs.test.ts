/**
 * 子智能体运行的查询与管理（网关 listRuns / getRun / cancelRun）：排队中 / 运行中跨任务可见、排队中单独出队、
 * 运行中（ACP，挂着授权卡）单独停止并当场撤卡、已结束进历史、所属任务的其它运行不受影响、run_agent 结果带 run_id；
 * 运行生命周期事件（subscribeRuns：queued → started → progress → waiting → finished，origin / stats / currentTool，progress ≤1 帧/秒）。
 * CLI 全用测试替身（fake-headless-cli.mjs / fake-acp-agent.mjs），不连真实服务。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { AgentRunEvent, UserPrompt } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import { BrainToolExecutor, createRunAgentTool } from '../src/plugins/brain/tools';
import { progressTextOf, RUN_PROGRESS_TEXT_CHARS } from '../src/plugins/agent-runner/run-views';

const HEADLESS = path.resolve(__dirname, 'fixtures/fake-headless-cli.mjs');
const ACP = path.resolve(__dirname, 'fixtures/fake-acp-agent.mjs');
const contexts: Context[] = [];
const tmpRoots: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function setup(withPrompts = false): Promise<{ ctx: Context; codex: string; acp: string; prompts: UserPrompt[] }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-runs-'));
  tmpRoots.push(root);
  const wrap = (name: string, script: string): string => {
    const bin = path.join(root, name);
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
    return bin;
  };
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'ws') });
  ctx.plugin(configCenterPlugin);
  if (withPrompts) ctx.plugin(userPromptPlugin);
  ctx.plugin(agentRunnerPlugin);
  await ctx.start();
  contexts.push(ctx);
  const prompts: UserPrompt[] = [];
  if (withPrompts) ctx.userPrompt.subscribe((event) => (event.type === 'opened' ? prompts.push(event.prompt) : undefined));
  return { ctx, codex: wrap('fake-codex', HEADLESS), acp: wrap('fake-acp', ACP), prompts };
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

describe('运行列表 / 详情 / 单独取消', () => {
  it('排队中 / 运行中跨任务、跨会话可见；排队中单独出队（同任务的其它运行照跑）；已结束的进历史', async () => {
    const { ctx, codex } = await setup();
    ctx.configCenter.set('agent-runner', 'maxConcurrent', 1);
    ctx.configCenter.set('agent-runner', 'profiles', { codex: { enabled: true, mode: 'headless', binPath: codex, env: { FAKE_SCENARIO: 'slow', FAKE_SLEEP_MS: '600' } } });
    const a = ctx.agentRunner.run('（运行时上下文）\n\n任务甲：整理 docs 目录', 'codex', { taskId: 't-a', sessionId: 's-1', displayTask: '任务甲：整理 docs 目录' });
    const b = ctx.agentRunner.run('任务乙', 'codex', { taskId: 't-b', sessionId: 's-2' });
    const c = ctx.agentRunner.run('任务丙', 'codex', { taskId: 't-a', sessionId: 's-1', workdir: 'c' });
    const list = await waitFor(() => {
      const current = ctx.agentRunner.listRuns();
      return current.active.length === 3 && current.active[0]?.status === 'running' ? current : undefined;
    });
    expect(list.maxConcurrent).toBe(1);
    expect(list.active.map((run) => run.status)).toEqual(['running', 'queued', 'queued']);
    expect(list.active[0]).toMatchObject({ profile: 'codex', label: 'Codex', mode: 'headless', taskId: 't-a', sessionId: 's-1', task: '任务甲：整理 docs 目录' });
    expect(list.active.map((run) => run.queueAhead)).toEqual([undefined, 1, 2]);
    expect(list.active.map((run) => run.taskId)).toEqual(['t-a', 't-b', 't-a']);
    expect(ctx.agentRunner.listRuns({ taskId: 't-b' }).active.map((run) => run.taskId)).toEqual(['t-b']);
    expect(ctx.agentRunner.listRuns({ sessionId: 's-1' }).active).toHaveLength(2);
    const runningId = list.active[0]!.runId;
    const queuedId = list.active[1]!.runId;
    expect(runningId).toMatch(/^ar_[0-9a-f]{8}$/);
    const live = ctx.agentRunner.getRun(runningId);
    expect(live).toMatchObject({ status: 'running', taskText: '任务甲：整理 docs 目录', workdir: '.', policy: 'auto-all' });
    expect(live?.timeline.some((note) => note.text.startsWith('开始：Codex'))).toBe(true);
    expect(live?.logPath).toMatch(/\.cpm-agent\/ar_[0-9a-f]{8}\.jsonl$/);

    const cancelled = ctx.agentRunner.cancelRun(queuedId, { by: '测试', reason: '用户说不用了' });
    expect(cancelled).toMatchObject({ ok: true, state: 'dequeued', run: { runId: queuedId, status: 'queued' } });
    const [ra, rb, rc] = await Promise.all([a, b, c]);
    expect(ra.ok).toBe(true);
    expect(rc.ok).toBe(true); // 同属 t-a 的另一个运行照常跑完（只停那一个）
    expect(rb).toMatchObject({ ok: false, killed: 'cancelled', runId: queuedId });
    expect(rb.error).toContain('被单独停止（发起：测试；原因：用户说不用了）');
    expect(rb.error).toContain('排队中出队');
    expect(rb.error).toContain('所属后台任务没有停');

    const after = ctx.agentRunner.listRuns();
    expect(after.active).toHaveLength(0);
    const statusOf = Object.fromEntries(after.recent.map((run) => [run.runId, run.status]));
    expect(statusOf).toEqual({ [ra.runId!]: 'succeeded', [rb.runId!]: 'cancelled', [rc.runId!]: 'succeeded' });
    expect(after.recent[0]?.runId).toBe(rc.runId); // 新→旧
    const done = ctx.agentRunner.getRun(ra.runId!);
    expect(done).toMatchObject({ status: 'succeeded', resultText: 'slow done: ', agentSessionId: 'th_slow', workdir: '.', taskText: '任务甲：整理 docs 目录', exitCode: 0 });
    expect(done?.resultSummary).toBe('slow done:');
    expect(done?.durationMs).toBeGreaterThanOrEqual(500);
    expect(ctx.agentRunner.getRun(rb.runId!)).toMatchObject({ status: 'cancelled', cancel: { by: '测试', reason: '用户说不用了' } });
    expect(ctx.agentRunner.getRun(rb.runId!)?.startedAt).toBeUndefined();
    expect(ctx.agentRunner.cancelRun(ra.runId!, { by: '测试' })).toMatchObject({ ok: false, reason: 'finished' });
    expect(ctx.agentRunner.cancelRun('ar_00000000', { by: '测试' })).toMatchObject({ ok: false, reason: 'not-found' });
    // 执行器审计：真跑过的进程落在同一行（真实命令行），没起进程的那个不算执行记录
    expect(ctx.executor.listRuns('t-a').map((run) => run.id).sort()).toEqual([ra.runId, rc.runId].sort());
    expect(ctx.executor.listRuns('t-a')[0]?.cmd).toContain('exec --json');
    expect(ctx.executor.listRuns('t-b')).toHaveLength(0);
    // 过滤：档位 / 会话 / 任务
    expect(ctx.agentRunner.listRuns({ profile: 'claude' }).recent).toHaveLength(0);
    expect(ctx.agentRunner.listRuns({ sessionId: 's-2' }).recent.map((run) => run.runId)).toEqual([rb.runId]);
    expect(ctx.agentRunner.listRuns({ limit: 1 }).recent).toHaveLength(1);
    // 按任务聚合计数（任务列表徽标）：t-a 两个都成功、t-b 一个被取消（不算失败）
    expect(ctx.agentRunner.countsByTask().counts).toEqual({ 't-a': { active: 0, total: 2, failed: 0 }, 't-b': { active: 0, total: 1, failed: 0 } });
  });

  it('countsByTask：排队中 / 运行中算 active，超时 / 失败算 failed；库里一条 GROUP BY', async () => {
    const { ctx, codex } = await setup();
    ctx.configCenter.set('agent-runner', 'maxConcurrent', 1);
    ctx.configCenter.set('agent-runner', 'profiles', { codex: { enabled: true, mode: 'headless', binPath: codex, env: { FAKE_SCENARIO: 'slow', FAKE_SLEEP_MS: '800' } } });
    const a = ctx.agentRunner.run('甲', 'codex', { taskId: 'c-1' });
    const b = ctx.agentRunner.run('乙', 'codex', { taskId: 'c-1', workdir: 'b' });
    const c = ctx.agentRunner.run('丙', 'codex', { taskId: 'c-2' });
    await waitFor(() => (ctx.agentRunner.listRuns().active.length === 3 ? true : undefined));
    expect(ctx.agentRunner.countsByTask().counts).toEqual({ 'c-1': { active: 2, total: 2, failed: 0 }, 'c-2': { active: 1, total: 1, failed: 0 } });
    await Promise.all([a, b, c]);
    const after = ctx.agentRunner.countsByTask();
    expect(after.counts).toEqual({ 'c-1': { active: 0, total: 2, failed: 0 }, 'c-2': { active: 0, total: 1, failed: 0 } });
    expect(typeof after.generatedAt).toBe('number');
    // 执行失败的算 failed
    ctx.configCenter.set('agent-runner', 'profiles', { codex: { enabled: true, mode: 'headless', binPath: codex, env: { FAKE_SCENARIO: 'fail' } } });
    const failed = await ctx.agentRunner.run('丁', 'codex', { taskId: 'c-2' });
    expect(failed.ok).toBe(false);
    expect(ctx.agentRunner.countsByTask().counts['c-2']).toEqual({ active: 0, total: 2, failed: 1 });
  });

  it('运行中（ACP，挂着授权卡）单独停止：卡片当场撤回、session/cancel 后按组收尾，run_agent 如实拿到「被单独停止」', async () => {
    const { ctx, acp, prompts } = await setup(true);
    const logFile = path.join(os.tmpdir(), `cpm-runs-acp-${process.pid}-${Date.now()}.jsonl`);
    ctx.configCenter.set('agent-runner', 'profiles', { grok: { enabled: true, binPath: acp, env: { FAKE_ACP_SCENARIO: 'permission-hang', FAKE_ACP_LOG: logFile } } });
    const running = ctx.agentRunner.run('清理构建目录', 'grok', { taskId: 't-acp', sessionId: 's-acp' });
    const auth = await waitFor(() => prompts.find((prompt) => prompt.kind === 'authorize'));
    const listed = await waitFor(() => ctx.agentRunner.listRuns().active.find((run) => run.waiting?.promptId === auth.id));
    expect(listed).toMatchObject({ status: 'running', profile: 'grok', waiting: { kind: 'approval' } });
    expect(listed.waiting?.text).toContain('rm -rf build');
    expect(ctx.agentRunner.getRun(listed.runId)?.waitingAll).toHaveLength(1);

    const result = ctx.agentRunner.cancelRun(listed.runId, { by: '后台任务 t-other（会话 s-other）', reason: '用户改主意了' });
    expect(result).toMatchObject({ ok: true, state: 'stopping' });
    expect(ctx.userPrompt.list()).toHaveLength(0); // 当场撤回，不等进程收尾
    const outcome = await running;
    expect(outcome).toMatchObject({ ok: false, killed: 'cancelled' });
    expect(outcome.error).toContain('被单独停止（发起：后台任务 t-other（会话 s-other）；原因：用户改主意了）');
    expect(ctx.executor.runningCount('t-acp')).toBe(0);
    const sent = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { method?: string });
    fs.rmSync(logFile, { force: true });
    expect(sent.some((message) => message.method === 'session/cancel')).toBe(true);
    const detail = ctx.agentRunner.getRun(listed.runId);
    expect(detail).toMatchObject({ status: 'cancelled', cancel: { by: '后台任务 t-other（会话 s-other）', reason: '用户改主意了' } });
    expect(detail?.timeline.some((note) => note.text.includes('被单独停止'))).toBe(true);
    expect(detail?.waiting).toBeUndefined();
  });

  it('所属任务被停止（cancelTask）：记成「所属后台任务被停止」，错误说明保持原样', async () => {
    const { ctx, codex } = await setup();
    ctx.configCenter.set('agent-runner', 'profiles', { codex: { enabled: true, mode: 'headless', binPath: codex, env: { FAKE_SCENARIO: 'slow', FAKE_SLEEP_MS: '5000' } } });
    const running = ctx.agentRunner.run('慢', 'codex', { taskId: 't-stop' });
    await waitFor(() => (ctx.executor.runningCount('t-stop') > 0 ? true : undefined));
    ctx.executor.cancelTask('t-stop');
    const outcome = await running;
    expect(outcome).toMatchObject({ ok: false, killed: 'cancelled' });
    expect(outcome.error).not.toContain('单独停止');
    expect(ctx.agentRunner.getRun(outcome.runId!)).toMatchObject({ status: 'cancelled', cancel: { by: '所属后台任务被停止' } });
  });

  it('run_agent 结果带 run_id；列表 / 入库的任务正文不含自动补的运行时上下文', async () => {
    const { ctx, codex } = await setup();
    ctx.configCenter.set('agent-runner', 'profiles', { claude: { enabled: false }, codex: { enabled: true, mode: 'headless', binPath: codex } });
    ctx.configCenter.set('agent-runner', 'defaultProfile', 'codex');
    const executor = new BrainToolExecutor();
    executor.register(createRunAgentTool(ctx), 'builtin');
    const runtime = { sessionId: 's-rt', timezone: 'Asia/Shanghai', locale: 'zh-CN', utcOffsetMinutes: 480, sessionStartedAt: new Date().toISOString(), currentTimeIso: new Date().toISOString(), enabledTools: [] };
    const result = await executor.execute('run_agent', JSON.stringify({ task: '数一数文件' }), { taskId: 'tool-run-id', sessionId: 's-rt', surface: 'background', runtime });
    const runId = /run_id：(ar_[0-9a-f]{8})/.exec(result.spoken)?.[1];
    expect(runId).toBeDefined();
    expect(ctx.agentRunner.getRun(runId!)).toMatchObject({ status: 'succeeded', taskText: '数一数文件', sessionId: 's-rt', taskId: 'tool-run-id' });
    expect(createRunAgentTool(ctx).definition.function.description).toContain('agent_status');
  });
});

describe('运行生命周期事件（subscribeRuns → agent_run.event）', () => {
  /** 同一运行的 progress 帧之间至少隔 1s（尾沿合并）；setTimeout 可能早到 1ms 内，留一点余量。 */
  function assertProgressSpacing(events: AgentRunEvent[], runId: string): void {
    const stamps = events.filter((event) => event.type === 'progress' && event.run.runId === runId).map((event) => event.ts);
    for (let index = 1; index < stamps.length; index += 1) expect(stamps[index]! - stamps[index - 1]!).toBeGreaterThanOrEqual(900);
  }

  it('queued → started → progress → finished；origin 进帧与库；stats 数工具调用 / 失败；finished 帧与 getRun 同口径；帧不带时间线', async () => {
    const { ctx, acp } = await setup();
    ctx.configCenter.set('agent-runner', 'profiles', { grok: { enabled: true, binPath: acp, env: { FAKE_ACP_SCENARIO: 'basic' } } });
    const events: AgentRunEvent[] = [];
    const off = ctx.agentRunner.subscribeRuns((event) => events.push(event));
    const result = await ctx.agentRunner.run('读代码改代码', 'grok', { taskId: 't-ev', sessionId: 's-ev', origin: { iteration: 3, toolCallId: 'call_ev' } });
    expect(result.ok).toBe(true);
    const runId = result.runId!;
    const types = events.map((event) => event.type);
    expect(types[0]).toBe('queued');
    expect(types[1]).toBe('started');
    expect(types[types.length - 1]).toBe('finished');
    expect(types.filter((type) => type === 'finished')).toHaveLength(1);
    // basic 场景不到 1s 就跑完：progress 帧被尾沿合并进 finished（有也行，但不能快于 1 帧/秒）
    for (const event of events) {
      expect(event.run.runId).toBe(runId);
      expect(event.run.origin).toEqual({ iteration: 3, toolCallId: 'call_ev' });
      expect(event.run.taskId).toBe('t-ev');
      expect('timeline' in event.run).toBe(false);
      expect(typeof event.ts).toBe('number');
    }
    expect(events[0]!.run).toMatchObject({ status: 'queued', profile: 'grok', label: 'Grok', stats: { toolCalls: 0, toolErrors: 0, notes: 0 } });
    expect(events[1]!.run.status).toBe('running');
    expect(events[1]!.run.startedAt).toBeDefined();
    const finished = events[events.length - 1]!.run;
    // basic 场景：Read a.ts 成功、Run make 失败 → 2 次调用 1 次失败；结束后没有「正在哪个工具」
    expect(finished).toMatchObject({ status: 'succeeded', stats: { toolCalls: 2, toolErrors: 1 }, resultSummary: 'Hello world' });
    expect(finished.stats!.notes).toBeGreaterThan(0);
    expect(finished.currentTool).toBeUndefined();
    expect(finished.endedAt).toBeDefined();
    expect(finished.progressText).toBeDefined();
    // 与 REST 详情同一份数据（storedSummary）
    const detail = ctx.agentRunner.getRun(runId)!;
    expect(finished).toEqual(expect.objectContaining({ status: detail.status, endedAt: detail.endedAt, stats: detail.stats, origin: detail.origin, progressText: detail.progressText }));
    assertProgressSpacing(events, runId);
    off();
    await ctx.agentRunner.run('再跑一次', 'grok', { taskId: 't-ev-2' });
    expect(events.some((event) => event.run.taskId === 't-ev-2')).toBe(false); // 退订后不再收
  });

  it('等待授权：waiting 帧带 kind / promptId 与 currentTool；回答后 waiting 撤销再推一帧；progressText 去掉「调用 」前缀', async () => {
    const { ctx, acp, prompts } = await setup(true);
    ctx.configCenter.set('agent-runner', 'profiles', { grok: { enabled: true, binPath: acp, env: { FAKE_ACP_SCENARIO: 'permission' } } });
    const events: AgentRunEvent[] = [];
    ctx.agentRunner.subscribeRuns((event) => events.push(event));
    const running = ctx.agentRunner.run('列目录', 'grok', { taskId: 't-wait' });
    const auth = await waitFor(() => prompts.find((prompt) => prompt.kind === 'authorize'));
    const waiting = await waitFor(() => events.find((event) => event.type === 'waiting' && event.run.waiting?.promptId === auth.id));
    expect(waiting.run).toMatchObject({ status: 'running', waiting: { kind: 'approval' }, currentTool: 'Run ls', stats: { toolCalls: 1, toolErrors: 0 } });
    expect(waiting.run.waiting?.text).toContain('ls -la');
    // 「等你批准：…」是状态转变、立即进时间线：帧上的 progressText 就是它（没有要去的前缀）
    expect(waiting.run.lastProgress?.text.startsWith('等你批准：')).toBe(true);
    expect(waiting.run.progressText).toBe(waiting.run.lastProgress?.text);
    ctx.userPrompt.respond(auth.id, { decision: 'once' });
    const result = await running;
    expect(result.ok).toBe(true);
    const cleared = events.filter((event) => event.type === 'waiting');
    expect(cleared.length).toBeGreaterThanOrEqual(2);
    expect(cleared[cleared.length - 1]!.run.waiting).toBeUndefined();
    expect(events[events.length - 1]!.type).toBe('finished');
    assertProgressSpacing(events, result.runId!);
  });

  it('progressText：去掉 CPM-o Desktop 加的「说：/调用 /计划：」前缀，压平空白，≤80 字', () => {
    expect(progressTextOf({ at: 1, text: '说：目录里有 14 个文件' })).toBe('目录里有 14 个文件');
    expect(progressTextOf({ at: 1, text: '调用 Edit docs/index.md：{"path":"docs/index.md"}' })).toBe('Edit docs/index.md：{"path":"docs/index.md"}');
    expect(progressTextOf({ at: 1, text: '计划：[x] 读代码 → [~] 改代码' })).toBe('[x] 读代码 → [~] 改代码');
    expect(progressTextOf({ at: 1, text: '开始：Claude Code（acp）' })).toBe('开始：Claude Code（acp）');
    expect(progressTextOf({ at: 1, text: '  多  行\n文本 ' })).toBe('多 行 文本');
    expect(progressTextOf({ at: 1, text: `说：${'字'.repeat(200)}` })).toHaveLength(RUN_PROGRESS_TEXT_CHARS);
    expect(progressTextOf({ at: 1, text: '说：' })).toBeUndefined();
    expect(progressTextOf(undefined)).toBeUndefined();
  });

  it('关停时在跑的运行：落成 cancelled 并推 finished 帧', async () => {
    const { ctx, codex } = await setup();
    ctx.configCenter.set('agent-runner', 'profiles', { codex: { enabled: true, mode: 'headless', binPath: codex, env: { FAKE_SCENARIO: 'slow', FAKE_SLEEP_MS: '5000' } } });
    const events: AgentRunEvent[] = [];
    ctx.agentRunner.subscribeRuns((event) => events.push(event));
    const running = ctx.agentRunner.run('慢', 'codex', { taskId: 't-halt' });
    await waitFor(() => (ctx.executor.runningCount('t-halt') > 0 ? true : undefined));
    await ctx.stop();
    contexts.splice(contexts.indexOf(ctx), 1);
    await running;
    const finished = events.filter((event) => event.type === 'finished');
    expect(finished).toHaveLength(1);
    expect(finished[0]!.run).toMatchObject({ status: 'cancelled', taskId: 't-halt' });
    expect(finished[0]!.run.error).toContain('CPM-o Desktop 关停');
  }, 15_000);
});
