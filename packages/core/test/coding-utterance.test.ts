/**
 * 委派原话：O5 转述的 delegate_task message 可能丢了「让 codex」「在 xx 项目里」这类点名——
 * 交互桥把发起这次委派的用户原话（键入 / 语音转写）交给 brain，外部执行器（coding 前台）据此补认 agent / 工作区。
 * - 原话已在：委派时直接带上；只带还没被上一次委派用掉的那几句；
 * - 原话晚到（ASR 异步）：委派后到达的第一句归这次委派，执行器读原话时稍等；
 * - 一句都没有：等到超时放行（不卡委派）；
 * - 只有 coding 前台的会话（session.start.surface='coding'）交给 coding agent；原管理界面的会话照旧走 ReAct；
 * - 点名保留纪律（提示词）默认关：开了才拼进前台 task 段，关着时前台提示词与训练文档逐字节一致（另测）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context } from 'cordis';
import { afterEach, describe, expect, it } from 'vitest';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as metricsPlugin from '../src/plugins/metrics';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import * as codingAgentPlugin from '../src/plugins/coding-agent';
import { ExecutorService } from '../src/services/executor';
import type { LlmClient } from '../src/plugins/brain';

const contexts: Context[] = [];
const tmpRoots: string[] = [];
const FIXTURE = path.resolve(__dirname, 'fixtures/fake-acp-agent.mjs');
const tick = () => new Promise((resolve) => setImmediate(resolve));

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function waitFor<T>(probe: () => T | undefined, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const llm: LlmClient = {
  chat: async () => {
    throw new Error('ReAct must not run: tasks go to the external executor');
  },
};

interface Seen {
  request: string;
  utterance: string | undefined;
  waitedMs: number;
}

/** 起 brain + 交互桥 + 一个记录原话的外部执行器（替身 coding 前台），开一个语音会话。 */
async function setup(executorWaitMs = 2_000): Promise<{ ctx: Context; seen: Seen[]; type: (text: string) => void; delegate: (id: string, message: string) => void }> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
  ctx.plugin(metricsPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm });
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  contexts.push(ctx);
  const seen: Seen[] = [];
  ctx.brain.setTaskExecutor({
    accepts: () => true,
    run: async (task, io) => {
      const started = Date.now();
      const utterance = await io.utterance(executorWaitMs);
      seen.push({ request: task.request, utterance, waitedMs: Date.now() - started });
      return { conclusion: '好了。' };
    },
  });
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, surface: 'coding' } });
  await tick();
  await tick();
  return {
    ctx,
    seen,
    type: (text) => duplex.handleClientMessage({ type: 'text.input', text }),
    delegate: (id, message) =>
      ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: id, name: 'delegate_task', args_raw: JSON.stringify({ message }) }),
  };
}

describe('委派原话交给外部执行器', () => {
  it('转述丢了点名：执行器拿到的原话里还在；下一次委派只带新说的话', async () => {
    const { seen, type, delegate } = await setup();
    type('让 codex 跑一下单元测试');
    await tick();
    delegate('tc_1', '跑一下单元测试');
    const first = await waitFor(() => seen[0]);
    expect(first.request).toBe('跑一下单元测试');
    expect(first.utterance).toBe('让 codex 跑一下单元测试');

    type('顺便在 orca 里看看日志');
    await tick();
    delegate('tc_2', '看看日志');
    const second = await waitFor(() => seen[1]);
    expect(second.utterance).toBe('顺便在 orca 里看看日志');
  });

  it('短等待内键入原话：仍能唤醒等待中的执行器', async () => {
    const { seen, type, delegate } = await setup();
    delegate('tc_1', '跑一下测试');
    setTimeout(() => type('交给 deep seek 跑一下测试'), 200);
    const got = await waitFor(() => seen[0]);
    expect(got.utterance).toBe('交给 deep seek 跑一下测试');
    expect(got.waitedMs).toBeGreaterThanOrEqual(150);
    expect(got.waitedMs).toBeLessThan(2_000);
  });

  it('委派后 ASR 定稿：完整转写交给等待中的执行器', async () => {
    const { ctx, seen, delegate } = await setup();
    delegate('tc_asr', '跑一下测试');
    await waitFor(() => ctx.brain.list().find(task => task.status === 'running'));
    ctx.forkHub.publish({
      track: 'text', payload: { role: 'user', source: 'asr', fullText: '交给 deep seek 跑一下测试' }, ts: Date.now(),
    });
    expect((await waitFor(() => seen[0])).utterance).toBe('交给 deep seek 跑一下测试');
  });

  it('一句原话都没有：等到执行器的超时就放行，委派照常跑完', async () => {
    const { ctx, seen, delegate } = await setup(300);
    delegate('tc_1', '跑一下测试');
    const got = await waitFor(() => seen[0]);
    expect(got.utterance).toBeUndefined();
    expect(got.waitedMs).toBeGreaterThanOrEqual(250);
    const task = ctx.brain.list().find((item) => item.request === '跑一下测试');
    await waitFor(() => (ctx.brain.observe(task!.id)?.status === 'done' ? true : undefined));
  });
});

describe('点名保留纪律（前台提示词）', () => {
  it('默认关：不拼；打开后拼在委派组最后（中文 / 英文各用各的文案）', async () => {
    const { ctx } = await setup();
    const runtime = { sessionId: 's', timezone: 'Asia/Shanghai', locale: 'zh-CN', utcOffsetMinutes: 480, sessionStartedAt: '2026-12-02T00:00:00.000Z', currentTimeIso: '2026-12-02T00:00:00.000Z', enabledTools: [] };
    expect(ctx.interactionBridge.composeForegroundPrompt(runtime).finalTaskPrompt).not.toContain('点名纪律');
    ctx.configCenter.set('interaction', 'targetNamingContractEnabled', true);
    const zh = ctx.interactionBridge.composeForegroundPrompt(runtime).finalTaskPrompt;
    expect(zh).toContain('点名纪律：用户点名由哪个 agent 来做');
    expect(zh.trimEnd().endsWith('不要省略或改写。')).toBe(true);
    const en = ctx.interactionBridge.composeForegroundPrompt({ ...runtime, locale: 'en-US' }).finalTaskPrompt;
    expect(en).toContain('Naming rule:');
  });
});

describe('整条链：用户说「让 opencode …」，MiniCPM-o 5.5 委派时丢了 agent 名', () => {
  it('交互桥带上原话 → coding 前台补认出 opencode，在登记的工作区里跑完', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-utter-'));
    tmpRoots.push(root);
    const bin = path.join(root, 'fake-acp');
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
    const repo = path.join(root, 'demo-repo');
    fs.mkdirSync(repo);
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(ContentBlockStore);
    ctx.plugin(AgentBusService);
    ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'data', 'workspaces') });
    ctx.plugin(configCenterPlugin);
    await ctx.start();
    contexts.push(ctx);
    ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
    ctx.configCenter.set('permission', 'tier', 'hands-off');
    ctx.plugin(metricsPlugin);
    ctx.plugin(forkPlugin);
    ctx.plugin(taskSessionPlugin);
    ctx.plugin(o5AdapterPlugin);
    ctx.plugin(userPromptPlugin);
    ctx.plugin(brainPlugin, { llm });
    ctx.plugin(agentRunnerPlugin);
    ctx.plugin(codingAgentPlugin);
    ctx.plugin(bridgePlugin, { connect: async () => {} });
    await tick();
    const profile = { enabled: true, binPath: bin, env: { FAKE_ACP_SCENARIO: 'coding' } };
    ctx.configCenter.set('agent-runner', 'defaultProfile', 'grok');
    ctx.configCenter.set('agent-runner', 'profiles', { claude: { enabled: false }, grok: profile, opencode: profile });
    expect(ctx.codingAgent.createWorkspace({ path: repo }).ok).toBe(true);

    // delegate_task 的 agent 参数（coding-agent.delegateAgentParam 默认开）：只有 coding 前台会话的工具面带它；原管理界面会话不带；关掉也不带
    const runtime = { sessionId: 's', timezone: 'Asia/Shanghai', locale: 'zh-CN', utcOffsetMinutes: 480, sessionStartedAt: '2026-12-02T00:00:00.000Z', currentTimeIso: '2026-12-02T00:00:00.000Z', enabledTools: [] };
    const agentParam = (surface?: 'coding'): { enum?: string[] } | undefined => {
      const tool = ctx.interactionBridge.composeForegroundPrompt({ ...runtime, ...(surface !== undefined ? { surface } : {}) }).toolDefinitions.find((item) => item.function.name === 'delegate_task');
      return (tool?.function.parameters as { properties?: Record<string, { enum?: string[] }> } | undefined)?.properties?.agent;
    };
    expect(agentParam('coding')?.enum).toEqual(expect.arrayContaining(['claude', 'grok', 'opencode']));
    expect(agentParam()).toBeUndefined();
    ctx.configCenter.set('coding-agent', 'delegateAgentParam', false);
    expect(agentParam('coding')).toBeUndefined();
    ctx.configCenter.set('coding-agent', 'delegateAgentParam', true);

    // coding 专用提示词（coding-agent.foregroundPromptEnabled 默认开）：工具面只剩 delegate_task（描述换 coding 口径，agent 参数照加）
    // + take_photo（coding-agent.photoTool 默认开；照片随下一次委派交给 agent，见 coding-photo.test.ts），
    // 提示词整段换成 coding 那段 + [coding 前台现状]（登记的工作区 / 当前工作区 / agent）；原管理界面会话的提示词与工具面不变
    const compose = (surface?: 'coding') => ctx.interactionBridge.composeForegroundPrompt({ ...runtime, ...(surface !== undefined ? { surface } : {}) });
    const codingPrompt = compose('coding');
    expect([...codingPrompt.enabledTools].sort()).toEqual(['delegate_task', 'take_photo']);
    const codingDelegate = codingPrompt.toolDefinitions.find((tool) => tool.function.name === 'delegate_task')!;
    expect(codingDelegate.function.description).toContain('coding agent');
    expect((codingDelegate.function.parameters as { properties: Record<string, unknown> }).properties.agent).toBeDefined();
    expect(codingPrompt.finalTaskPrompt).toContain('你是 CPM-o 的 coding 语音助手');
    expect(codingPrompt.finalTaskPrompt).toContain('[前台协议');
    expect(codingPrompt.finalTaskPrompt).toContain('工作区：demo-repo');
    expect(codingPrompt.finalTaskPrompt).toContain('当前工作区：demo-repo');
    expect(codingPrompt.finalTaskPrompt).not.toContain('web_search');
    expect(codingPrompt.finalTaskPrompt).not.toContain('委派纪律');
    expect(codingPrompt.finalTaskPrompt).not.toContain('[委派协议');
    const adminPrompt = compose();
    expect(adminPrompt.enabledTools).toEqual(expect.arrayContaining(['delegate_task', 'web_search']));
    expect(adminPrompt.finalTaskPrompt).not.toContain('coding 语音助手');
    expect(adminPrompt.toolDefinitions.find((tool) => tool.function.name === 'delegate_task')!.function.description).not.toContain('coding agent');
    // 关掉专用提示词：回到原提示词，但 delegateOnlyTools（默认开）仍只留 delegate_task
    ctx.configCenter.set('coding-agent', 'foregroundPromptEnabled', false);
    expect(compose('coding').enabledTools).toEqual(['delegate_task']);
    expect(compose('coding').finalTaskPrompt).not.toContain('coding 语音助手');
    // 两个都关：原提示词 + 前台工具（卡片类不下发：coding 前台没有卡片界面）
    ctx.configCenter.set('coding-agent', 'delegateOnlyTools', false);
    expect(compose('coding').enabledTools).toEqual(expect.arrayContaining(['delegate_task', 'web_search']));
    expect(compose('coding').enabledTools).not.toContain('show_card');
    // 专用提示词开着、delegateOnlyTools 关：coding 提示词换带工具的「你能做什么」段 + 工具路由；原管理界面不变
    ctx.configCenter.set('coding-agent', 'foregroundPromptEnabled', true);
    const withTools = compose('coding');
    expect(withTools.enabledTools).toEqual(expect.arrayContaining(['delegate_task', 'web_search', 'calculate']));
    expect(withTools.enabledTools).not.toContain('show_card');
    expect(withTools.enabledTools).not.toContain('card_event');
    expect(withTools.finalTaskPrompt).toContain('你是 CPM-o 的 coding 语音助手');
    expect(withTools.finalTaskPrompt).toContain('可以用你自己的工具直接办：');
    expect(withTools.finalTaskPrompt).not.toContain('你只有 delegate_task 一个工具');
    // take_photo 单独一行说明，不算「自己办的小事」，也不出原管理界面那句路由
    expect(withTools.finalTaskPrompt).toContain('- take_photo 用用户开着的摄像头拍一张高清照片');
    expect(withTools.finalTaskPrompt).not.toMatch(/直接办：[^\n]*take_photo/);
    expect(withTools.generatedToolHints).not.toContain('take_photo');
    expect(withTools.generatedToolHints).toContain('web_search');
    expect(withTools.generatedToolHints).not.toContain('需要后台多步处理');
    expect(withTools.finalTaskPrompt).toContain(withTools.generatedToolHints);
    expect(compose().enabledTools).toContain('show_card');
    ctx.configCenter.set('coding-agent', 'delegateOnlyTools', true);
    // 拍照开着（默认）：两件工具；关掉才回到「你只有 delegate_task 一个工具」
    expect(compose('coding').finalTaskPrompt).toContain('你的工具是 delegate_task 和 take_photo。');
    ctx.configCenter.set('coding-agent', 'photoTool', false);
    expect(compose('coding').finalTaskPrompt).toContain('你只有 delegate_task 一个工具');
    ctx.configCenter.set('coding-agent', 'photoTool', true);
    // 配置里填了自己的那段：整段替换（快照照附）
    ctx.configCenter.set('coding-agent', 'foregroundPrompt', '自定义 coding 提示词');
    expect(compose('coding').finalTaskPrompt).toContain('自定义 coding 提示词');
    expect(compose('coding').finalTaskPrompt).not.toContain('coding 语音助手');
    expect(compose('coding').finalTaskPrompt).toContain('当前工作区：demo-repo');
    ctx.configCenter.set('coding-agent', 'foregroundPrompt', '');

    const duplex = ctx.interactionBridge.createDuplex();
    duplex.start();
    duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, surface: 'coding' } });
    await tick();
    await tick();
    duplex.handleClientMessage({ type: 'text.input', text: '让 opencode 给 README 加一节安装说明' });
    await tick();
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_1', name: 'delegate_task', args_raw: JSON.stringify({ message: '给 README 加一节安装说明' }) });

    const session = await waitFor(() => {
      const first = ctx.codingAgent.listSessions()[0];
      return first !== undefined && first.status === 'idle' ? first : undefined;
    }, 15_000);
    expect(session.profile).toBe('opencode');
    expect(session.cwd).toBe(fs.realpathSync(repo));
    expect(session.lastSummary).toBe('README 加好了安装说明，不需要你再做什么。');
  }, 30_000);
});

describe('整条链：原管理界面的会话（session.start 不带 surface）', () => {
  it('委派不归 coding agent：走任务模型 ReAct，不建 agent 会话', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-utter-classic-'));
    tmpRoots.push(root);
    const bin = path.join(root, 'fake-acp');
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
    const repo = path.join(root, 'demo-repo');
    fs.mkdirSync(repo);
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(ContentBlockStore);
    ctx.plugin(AgentBusService);
    ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'data', 'workspaces') });
    ctx.plugin(configCenterPlugin);
    await ctx.start();
    contexts.push(ctx);
    ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
    ctx.configCenter.set('permission', 'tier', 'hands-off');
    ctx.plugin(metricsPlugin);
    ctx.plugin(forkPlugin);
    ctx.plugin(taskSessionPlugin);
    ctx.plugin(o5AdapterPlugin);
    ctx.plugin(userPromptPlugin);
    ctx.plugin(brainPlugin, { llm });
    ctx.plugin(agentRunnerPlugin);
    ctx.plugin(codingAgentPlugin);
    ctx.plugin(bridgePlugin, { connect: async () => {} });
    await tick();
    const profile = { enabled: true, binPath: bin, env: { FAKE_ACP_SCENARIO: 'coding' } };
    ctx.configCenter.set('agent-runner', 'defaultProfile', 'grok');
    ctx.configCenter.set('agent-runner', 'profiles', { claude: { enabled: false }, grok: profile, opencode: profile });
    expect(ctx.codingAgent.createWorkspace({ path: repo }).ok).toBe(true);

    const duplex = ctx.interactionBridge.createDuplex();
    duplex.start();
    duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
    await tick();
    await tick();
    duplex.handleClientMessage({ type: 'text.input', text: '让 opencode 给 README 加一节安装说明' });
    await tick();
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc_1', name: 'delegate_task', args_raw: JSON.stringify({ message: '给 README 加一节安装说明' }) });

    const task = await waitFor(() => ctx.brain.list().find((item) => item.request.includes('README')));
    await waitFor(() => (['failed', 'done'].includes(ctx.brain.observe(task.id)?.status ?? '') ? true : undefined), 15_000);
    expect(ctx.brain.observe(task.id)?.error ?? '').toContain('ReAct must not run');
    expect(ctx.codingAgent.listSessions()).toEqual([]);
  }, 30_000);
});
