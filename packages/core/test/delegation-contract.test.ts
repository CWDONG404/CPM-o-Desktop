/**
 * 单工具委派契约（delegate_task 一个函数承载 发起 / 追加 / 换题 / 取消 / 查进度）：
 * 去重、多管道恰好闭合一次、遗留开关无效、固定协议保底。
 * 参数化跑两遍：委派路由器关闭（旧行为）与开启但没有判定模型（规则回落）——两者对这些用例必须完全一致；
 * 路由器开启且有判定模型时的五种判定见 delegation-router.test.ts。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import {
  advance,
  cleanupHarnesses,
  createHarness as createBaseHarness,
  final,
  tick,
  toolRound,
  type HarnessOptions,
} from './delegation-harness';

afterEach(cleanupHarnesses);

/** 当前参数化分组的路由器模式（各 describe.each 分组的 beforeEach 设定）。 */
let routerMode: 'off' | 'fallback' = 'off';
const createHarness = (options: HarnessOptions = {}) => createBaseHarness({ router: routerMode, ...options });

const ROUTER_MODES = [
  ['路由器关闭（旧行为）', 'off'],
  ['路由器开启·无判定模型（规则回落）', 'fallback'],
] as const;

describe.each(ROUTER_MODES)('single delegation contract · %s', (_label, mode) => {
  beforeEach(() => {
    routerMode = mode;
  });

  it.each([undefined, 'db', 'file'] as const)('ignores legacy flags from %s and appends to the current task', async (legacy) => {
    const h = await createHarness({ legacy });
    const names = h.init.system.tools.map((tool) => tool.function.name);
    expect(names).toContain('delegate_task');
    expect(names).not.toContain('delegation_control');
    const showCard = h.init.system.tools.find((tool) => tool.function.name === 'show_card');
    expect(showCard?.function.strict).toBe(true);
    // card 六型对象分支一字不动；展示入口并入后 anyOf 多一枝 {type:'null'}（card 可填 null）
    const cardAnyOf =
      (showCard?.function.parameters as { properties?: { card?: { anyOf?: Array<{ type?: unknown }> } } }).properties
        ?.card?.anyOf ?? [];
    expect(cardAnyOf.filter((branch) => branch.type === 'object')).toHaveLength(6);
    expect(h.ctx.configRegistry.get('brain')!.schema.shape).not.toHaveProperty('pipeMode');
    expect(h.ctx.configRegistry.get('o5-adapter')!.schema.shape).not.toHaveProperty('delegationControlEnabled');
    h.delegate('first', { request: 'Check Beijing weather' });
    h.delegate('followup', { message: 'Change to Shanghai' });
    expect(h.ctx.brain.list()).toHaveLength(1);
    expect(h.ctx.brain.snapshot(h.ctx.brain.list()[0]!.id)?.pendingSends).toBe(1);
    if (legacy === 'db') {
      expect(h.ctx.configCenter.get('brain', 'pipeMode', true)).toBe(false);
      expect(h.ctx.configCenter.get('o5-adapter', 'delegationControlEnabled', false)).toBe(true);
    }
    if (legacy === 'file') {
      expect(h.ctx.configCenter.droppedFileKeys.map((entry) => entry.key)).toEqual(expect.arrayContaining(['pipeMode', 'delegationControlEnabled']));
    }
  });

  it.each([
    [{ message: ' New message ', request: 'Old request', mode: ' legacy ' }, 'New message'],
    [{ message: ' ', request: ' Legacy request ' }, 'Legacy request'],
    [{ request: 'Legacy only' }, 'Legacy only'],
    [' Plain text ', 'Plain text'],
  ] as const)('normalizes message and accepts existing input %j', async (args, expected) => {
    const h = await createHarness();
    h.delegate('first', args);
    // mode 参数已收敛（delegate 恒 default）：老 mode 字段被忽略，不再出现在请求里
    expect(h.ctx.brain.list()[0]).toMatchObject({ request: expected, mode: 'default' });
    // 任务正文 = 请求本身 + 尾注（运行时上下文只进 uncached tail，§14.12）
    const body = h.llm.requests[0]!.find((message) => message.role === 'user')?.content ?? '';
    expect(body.split('\n\n[会话运行时上下文]')[0]).toBe(expected);
  });

  it.each(['', ' ', '{}', '{"message":false}', '{"message":" "}'])('no message at all (%s) is a progress query: answers without creating a task, no parameter error', async (args) => {
    const h = await createHarness();
    h.delegate('query', args);
    expect(h.ctx.brain.list()).toHaveLength(0);
    expect(h.llm.requests).toHaveLength(0);
    expect(h.results()).toHaveLength(1);
    expect(h.results()[0]!.result).not.toContain('参数错误');
    expect(h.results()[0]!.result).toContain('现在没有在办的后台任务');
  });

  it.each(['null', '[]', '123', '"text"'])('rejects non-object input %s without creating a task', async (args) => {
    const h = await createHarness();
    h.delegate('invalid', args);
    expect(h.ctx.brain.list()).toHaveLength(0);
    expect(h.llm.requests).toHaveLength(0);
    expect(h.results()).toHaveLength(1);
    expect(h.results()[0]!.result).toContain('参数错误');
  });

  it('routes modifications, topic changes and natural cancellation through the mailbox', async () => {
    const h = await createHarness();
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    for (const [id, message] of [['modify', 'Change to Shanghai'], ['topic', 'Check exchange rates instead'], ['cancel', 'Never mind, cancel this']]) {
      h.delegate(id!, { message });
    }
    expect(h.ctx.brain.list()).toHaveLength(1);
    expect(task.status).toBe('running'); // A natural-language request is not a hard cancellation.
    expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(3);
    await advance(h, final('Stale Beijing answer'));
    expect(h.results()).toHaveLength(0);
    const nextInput = h.llm.requests[1]!.map((message) => message.content).join('\n');
    for (const text of ['Change to Shanghai', 'Check exchange rates instead', 'Never mind, cancel this']) expect(nextInput).toContain(text);
    h.llm.release(final('Cancelled as requested'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(4));
    expect(h.results().filter((result) => result.result === brainPlugin.PIPE_IGNORE_ACK)).toHaveLength(3);
    expect(h.results().find((result) => result.tool_call_id === 'cancel')!.result).toContain('Cancelled as requested');
  });

  it.each(['status', 'messages', 'send', 'cancel'])('rejects retired control action %s without side effects', async (action) => {
    const h = await createHarness();
    h.delegate('first', { message: 'Keep running' });
    const task = h.ctx.brain.list()[0]!;
    h.call('delegation_control', 'control', { action, message: 'Must not be delivered' });
    expect(JSON.parse(h.results()[0]!.result)).toEqual({ ok: false, error: '工具已停用，请使用 delegate_task（查进度只带 task_id）' });
    expect(task.status).toBe('running');
    expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(0);
  });

  it('delegate_task 查询形态：只带 task_id 回一句可口播的进度话且不建任务；两样都不带（{}）也按查进度回答，不报参数错', async () => {
    const h = await createHarness({ progress: true });
    h.delegate('first', { message: 'Keep running' });
    const task = h.ctx.brain.list()[0]!;
    // 只带 task_id（无 message）→ 只读查询：回一句进度话（≤60 字、不是 JSON），任务数不变
    h.call('delegate_task', 'probe', { task_id: task.id });
    const probe = h.resultOf('probe')!;
    expect(probe.trim().startsWith('{')).toBe(false);
    expect(probe).toContain('还在办：刚开始处理，已用');
    expect(h.ctx.brain.list()).toHaveLength(1);
    expect(h.ctx.brain.observe(task.id)?.status).toBe('running');
    // 编一个 task_id（前台拿不到真实任务号时常见）：不报「找不到」，改说本会话在办的任务
    // （同一任务刚问过、进度没变：只回中性的「和刚才说的一样」）
    h.call('delegate_task', 'probe_made_up', { task_id: 'task_made_up' });
    expect(h.resultOf('probe_made_up')).toContain('进度和刚才说的一样');
    // 两样都不带（{}）→ 也按查进度回答本会话在办的任务（不报参数错误、不当成委派）
    h.call('delegate_task', 'empty', {});
    expect(h.results().find((result) => result.tool_call_id === 'empty')!.result).not.toContain('参数错误');
    expect(h.results().find((result) => result.tool_call_id === 'empty')!.result).toContain('进度和刚才说的一样');
    expect(h.ctx.brain.list()).toHaveLength(1);
  });

  it('preserves structured progress while follow-ups share one task and settle once', async () => {
    const h = await createHarness({ legacy: 'db', progress: true });
    const names = h.init.system.tools.map((tool) => tool.function.name);
    // 进度查询已并入 delegate_task：工具面不再有独立函数，老控制工具同样不暴露
    expect(names).toContain('delegate_task');
    expect(names).not.toContain('query_task_progress');
    expect(names).not.toContain('delegation_control');
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    await advance(h, toolRound('Checking weather'));
    h.delegate('next', { message: 'Change to Shanghai' });
    // 查询形态：delegate_task 只带 task_id（不带 message）→ 一句进度话（在做什么/拿到了什么/已用多久）
    h.call('delegate_task', 'query', { task_id: task.id });
    expect(h.ctx.brain.list()).toHaveLength(1);
    expect(h.results()).toHaveLength(1);
    // 进度话不念轮次与英文工具名（2026-10-15：「第六轮」被照念、用户听不出在做什么）
    expect(h.resultOf('query')).toMatch(/还在办：.+已用\d+秒。/);
    expect(h.resultOf('query')).not.toMatch(/第\d+轮|no_such_tool/);
    // 结构化进度仍由后端只读接口提供（任务页 / 对外 API 用）
    expect(h.ctx.brain.queryProgress({ task_id: task.id })).toMatchObject({
      ok: true,
      action: 'status',
      task: {
        id: task.id,
        pendingSends: 1,
        progress: { round: 1, phase: 'tool', tool: 'no_such_tool', note: 'Checking weather' },
      },
    });
    expect(h.events).toContainEqual(expect.objectContaining({
      type: 'delegation.message',
      delegationId: task.id,
      kind: 'progress',
      progress: expect.objectContaining({ phase: 'tool', tool: 'no_such_tool' }),
    }));

    await advance(h, final('Stale Beijing answer'));
    expect(h.llm.requests[2]!.some((message) => message.content.includes('Change to Shanghai'))).toBe(true);
    expect(h.results()).toHaveLength(1);
    expect(h.events).toContainEqual(expect.objectContaining({
      type: 'delegation.message',
      delegationId: task.id,
      kind: 'progress',
      progress: expect.objectContaining({ phase: 'thinking', note: '收到新的追加要求，结论重算中' }),
    }));
    h.llm.release(final('Shanghai answer'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(3));
    expect(h.results().find((result) => result.tool_call_id === 'first')?.result).toBe(brainPlugin.PIPE_IGNORE_ACK);
    expect(h.results().find((result) => result.tool_call_id === 'next')?.result).toContain('Shanghai answer');
    h.call('delegate_task', 'query_done', { task_id: task.id });
    expect(h.resultOf('query_done')).toContain('已经办完了：Shanghai answer');
    expect(h.ctx.brain.queryProgress({ task_id: task.id })).toMatchObject({
      ok: true,
      task: { id: task.id, status: 'done', progress: { round: 3, phase: 'done' } },
    });
    h.delegate('first', { message: 'Replay' });
    h.delegate('next', { message: 'Replay' });
    expect(h.ctx.brain.list()).toHaveLength(1);
    expect(h.results()).toHaveLength(4);
  });

  it('deduplicates first and appended calls, including replay after completion and during another task', async () => {
    const h = await createHarness();
    for (const id of ['first', 'first', 'next', 'next']) h.delegate(id, { message: id });
    const task = h.ctx.brain.list()[0]!;
    expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(1);
    expect(h.ctx.brain.pipesOf(task.id)).toHaveLength(2);
    await advance(h);
    h.llm.release(final('Done'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(2));
    h.delegate('new_task', { message: 'New task after completion' });
    for (const id of ['first', 'next']) h.delegate(id, { message: 'Replay' });
    expect(h.ctx.brain.list()).toHaveLength(2);
    expect(h.results()).toHaveLength(2);
    const active = h.ctx.brain.list().find((item) => item.status === 'running')!;
    expect(h.ctx.brain.snapshot(active.id)?.pendingSends).toBe(0);
  });

  it('creates a new task when the previous task cannot consume another message', async () => {
    const h = await createHarness({ maxRounds: 1 });
    h.delegate('first', { message: 'First task' });
    h.delegate('second', { message: 'Follow-up at the last round' });
    expect(h.ctx.brain.list()).toHaveLength(2);
    expect(h.llm.requests).toHaveLength(2);
    h.llm.release(final('First result'));
    h.llm.release(final('Second result'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(2));
  });

  it('does not append to another session or deduplicate its call ID', async () => {
    const h = await createHarness();
    const other = h.ctx.brain.delegate('Other session', 'default', 'other_session', 'shared_id');
    h.delegate('shared_id', { message: 'This session' });
    expect(h.ctx.brain.list()).toHaveLength(2);
    expect(h.ctx.brain.snapshot(other.id)?.pendingSends).toBe(0);
    expect(h.ctx.brain.list().find((task) => task.id !== other.id)?.sessionId).not.toBe('other_session');
  });

  it.each(['done', 'failed', 'cancelled'] as const)('never replies twice after an intermediate reply then %s', async (outcome) => {
    const h = await createHarness();
    h.delegate('first', { message: 'First question' });
    h.delegate('next', { message: 'Another question' });
    const task = h.ctx.brain.list()[0]!;
    await advance(h, toolRound('【回复:first】First answer'));
    expect(h.results()).toHaveLength(1);
    h.delegate('first', { message: 'Retransmitted' });
    if (outcome === 'done') h.llm.release(final('Second answer'));
    else if (outcome === 'failed') h.llm.fail();
    else expect(h.ctx.brain.control({ action: 'cancel', task_id: task.id }).ok).toBe(true);
    await vi.waitFor(() => expect(h.results()).toHaveLength(2));
    expect(h.results().map((result) => result.tool_call_id)).toEqual(['first', 'next']);
    expect(h.ctx.brain.observe(task.id)?.status).toBe(outcome);
  });

  it('closes evicted pipes once, even when the old call is retransmitted', async () => {
    const h = await createHarness();
    for (let i = 0; i < 6; i++) h.delegate(`call_${i}`, { message: `Question ${i}` });
    const task = h.ctx.brain.list()[0]!;
    expect(h.ctx.brain.pipesOf(task.id)).toHaveLength(4);
    await vi.waitFor(() => expect(h.results()).toHaveLength(2));
    for (let i = 0; i < 2; i++) h.delegate(`call_${i}`, { message: 'Replay' });
    expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(5);
    await advance(h);
    h.llm.release(final('Latest answer'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(6));
    expect(new Set(h.results().map((result) => result.tool_call_id)).size).toBe(6);
  });

  it.each(['failed', 'cancelled'] as const)('closes all open calls on %s without duplicate completion', async (outcome) => {
    const h = await createHarness();
    for (const id of ['first', 'second', 'third']) h.delegate(id, { message: id });
    const task = h.ctx.brain.list()[0]!;
    if (outcome === 'failed') h.llm.fail();
    else h.ctx.brain.cancel(task.id);
    await vi.waitFor(() => expect(h.results()).toHaveLength(3));
    expect(new Set(h.results().map((result) => result.tool_call_id)).size).toBe(3);
    expect(h.ctx.brain.observe(task.id)?.status).toBe(outcome);
    expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(0);
    for (const id of ['first', 'second', 'third']) h.delegate(id, { message: 'Replay' });
    expect(h.results()).toHaveLength(3);
  });

  it('routes separate final answers without exposing routing markers', async () => {
    const h = await createHarness();
    h.delegate('first', { message: 'First question' });
    h.delegate('next', { message: 'Second question' });
    await advance(h);
    h.llm.release(final('【回复:first】First answer\n【回复:next】Second answer'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(2));
    expect(h.results().find((result) => result.tool_call_id === 'first')!.result).toContain('First answer');
    expect(h.results().find((result) => result.tool_call_id === 'next')!.result).toContain('Second answer');
    expect(h.results().every((result) => !result.result.includes('【回复:'))).toBe(true);
  });

  it('cancels work on session close without writing results to the closed connection', async () => {
    const h = await createHarness();
    h.delegate('first', { message: 'First question' });
    h.delegate('next', { message: 'Second question' });
    const task = h.ctx.brain.list()[0]!;
    const other = h.ctx.brain.delegate('Unrelated task', 'default', 'other_session');
    h.duplex.stop();
    await tick();
    expect(h.ctx.brain.observe(task.id)?.status).toBe('cancelled');
    expect(h.ctx.brain.snapshot(task.id)?.pendingSends).toBe(0);
    expect(h.ctx.brain.observe(other.id)?.status).toBe('running');
    expect(h.results()).toHaveLength(0);
  });

  it('preserves fixed protocols with old flags, custom prompts and a long front prompt', async () => {
    const h = await createHarness({ legacy: 'db', longPrompt: true });
    const initText = JSON.stringify(h.init.system);
    // 自定义任务提示词排在双工协议之后（2026-10-16 起）：预算放到 3000 才轮得到它，见 delegation-harness longPrompt
    expect(initText).toContain('Custom front prompt');
    expect(initText).toContain('唯一委派入口是 delegate_task');
    // 2026-10-16 版协议：查进度也走带 message 的委派（旧版「不要调用 delegation_control」一句已去掉）
    expect(initText).toContain('进度查询需要进行一次查询委派');
    expect(h.ctx.configCenter.get('interaction', 'delegationContract', '')).toBe('Custom delegation rules');
    h.delegate('first', { message: 'A new task' });
    const system = h.llm.requests[0]![0]!.content;
    expect(system).toContain('Custom background prompt');
    expect(system).toContain(brainPlugin.BACKGROUND_DELEGATION_PROTOCOL);
  });
});

describe('foreground protocol budget', () => {
  it.each([1, 500, 1000])('reserves the complete protocol at budget %s', (budget) => {
    const prompt = bridgePlugin.buildForegroundTaskPrompt(['x'.repeat(5000)], budget, true);
    expect(prompt).toContain(bridgePlugin.FOREGROUND_DELEGATION_PROTOCOL);
    expect(prompt.length).toBeLessThanOrEqual(Math.max(budget, bridgePlugin.FOREGROUND_DELEGATION_PROTOCOL.length));
  });

  it('does not inject the protocol when delegation is disabled', () => {
    expect(bridgePlugin.buildForegroundTaskPrompt(['x'.repeat(100)], 20, false)).toBe('x'.repeat(20));
  });
});
