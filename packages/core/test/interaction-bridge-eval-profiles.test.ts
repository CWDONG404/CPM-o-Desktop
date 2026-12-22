/**
 * 评测 / 运行档位在回路上的落实（interaction-bridge × eval-profiles）：
 * - 未知档位 createDuplex 抛错；listProfiles 读 interaction.profiles 热生效；
 * - frontend-only：init 工具面只含纯本地工具（+ frontendTools）、提示词不含委派契约；不在工具面的调用
 *   （delegate_task / web_search / 幻觉名字 / show_card 的 tool_call_id 形态）回填 backend_disabled 并记 foreground_tool_rejected，
 *   brain.delegate 从未被调用；card.event 不交 brain；不挂 RotationHost；session.state 带 agentMode；
 * - frontendTools 命中 → brain.executeTool(surface=frontend) 直调并回填（含 card.update）；full 模式也可追加；
 * - duplex-only：init fc_duplex=false、无工具面；
 * - full：行为不变（含委派协议、未知工具名仍静默 {status:ok}）；taskPrompt 优先级 请求方 > 档位 > 配置。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { METRIC_KIND, type InteractionServerMessage, type O5ClientEvent, type SessionInitEvent } from '@cpmo/protocol';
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
import { getDuplexProfile } from '../src/plugins/interaction-bridge';
import { BACKEND_DISABLED_BACKFILL } from '../src/plugins/interaction-bridge/profile-surface';
import type { EvalProfileSpec } from '../src/plugins/interaction-bridge/eval-profiles';
import type { LlmClient } from '../src/plugins/brain';

const contexts: Context[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const stubLlm: LlmClient = { chat: async () => ({ content: '后台结论', toolCalls: [] }) };

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

/** 一个 brain 工具替身（frontendTools 直调目标）：回显参数；带 card 时产一张卡。 */
const ECHO_TOOL = 'echo_tool';
function registerEchoTool(ctx: Context): void {
  ctx.brain.toolExecutor.register({
    definition: {
      type: 'function',
      function: { name: ECHO_TOOL, description: '回显', parameters: { type: 'object', properties: { message: { type: 'string' } } } },
    },
    execute: async (args) => ({
      spoken: `echo:${String(args.message ?? '')}`,
      ...(args.card === true ? { card: { type: 'text', title: '回显', lines: [String(args.message ?? '')], emoji: null, tone: 'info' } } : {}),
    }),
  });
}

async function createHarness(options: { profiles?: EvalProfileSpec[]; profile?: string; taskPrompt?: string; fc?: boolean; beforeDuplex?: (ctx: Context) => void } = {}) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
  // 纯本地三件全开、定位 / 卡片事件默认关：工具面断言确定
  ctx.configCenter.set('o5-adapter', 'calculateEnabled', true);
  ctx.configCenter.set('o5-adapter', 'timeEnabled', true);
  ctx.configCenter.set('o5-adapter', 'showCardEnabled', true);
  ctx.configCenter.set('o5-adapter', 'contentBlockEnabled', true);
  if (options.profiles !== undefined) ctx.configCenter.set('interaction', 'profiles', options.profiles);
  ctx.plugin(metricsPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: stubLlm });
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  contexts.push(ctx);
  options.beforeDuplex?.(ctx);
  const rotationEvents: string[] = [];
  ctx.interactionBridge.onRotationHost((event) => rotationEvents.push(event.type));
  const delegateSpy = vi.spyOn(ctx.brain, 'delegate');
  const executeSpy = vi.spyOn(ctx.brain, 'executeTool');
  const messages: InteractionServerMessage[] = [];
  const duplex = ctx.interactionBridge.createDuplex({
    ...(options.profile !== undefined ? { profile: options.profile } : {}),
    ...(options.taskPrompt !== undefined ? { taskPrompt: options.taskPrompt } : {}),
  });
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  // init 在 session.start 里同步入 outbox：先挂 adapter 级观测口（跨 resetTransport 存活）
  const outbound: O5ClientEvent[] = [];
  ctx.o5.onOutbound((event) => outbound.push(event));
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, ...(options.fc !== undefined ? { fc: options.fc } : {}) } });
  await tick();
  await tick();
  const init = outbound.find((event): event is SessionInitEvent => event.type === 'session.init');
  if (init === undefined) throw new Error('missing session.init');
  const taskText = init.system.segments.map((segment) => (segment.kind === 'text' ? segment.text : '')).join('\n');
  const call = (name: string, id: string, args: Record<string, unknown> | string = {}) =>
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: id, name, args_raw: typeof args === 'string' ? args : JSON.stringify(args) });
  const resultOf = async (id: string): Promise<string> => {
    await waitFor(() => outbound.some((event) => event.type === 'input.tool_result' && event.tool_call_id === id));
    return (outbound.find((event) => event.type === 'input.tool_result' && event.tool_call_id === id) as { result: string }).result;
  };
  const state = () => [...messages].reverse().find((m): m is Extract<InteractionServerMessage, { type: 'session.state' }> => m.type === 'session.state');
  const rejected = () => ctx.metrics.recent({ kind: METRIC_KIND.FOREGROUND_TOOL_REJECTED });
  return { ctx, duplex, messages, outbound, init, taskText, call, resultOf, state, rejected, rotationEvents, delegateSpy, executeSpy };
}

const toolNames = (init: SessionInitEvent) => init.system.tools.map((tool) => tool.function.name);

describe('interaction-bridge × 评测 / 运行档位', () => {
  it('未知档位 createDuplex 抛错；listProfiles / resolveProfile 读 interaction.profiles 热生效', async () => {
    const h = await createHarness();
    expect(() => h.ctx.interactionBridge.createDuplex({ profile: 'nope' })).toThrow(/未知的运行档位「nope」/);
    expect(h.ctx.interactionBridge.listProfiles().map((profile) => profile.name)).toEqual(['full', 'frontend-only', 'duplex-only']);
    h.ctx.configCenter.set('interaction', 'profiles', [{ name: 'eval-x', mode: 'frontend-only', frontendTools: [ECHO_TOOL] }]);
    expect(h.ctx.interactionBridge.resolveProfile('eval-x')).toEqual({ name: 'eval-x', mode: 'frontend-only', frontendTools: [ECHO_TOOL] });
    const duplex = h.ctx.interactionBridge.createDuplex({ profile: 'eval-x' });
    expect(getDuplexProfile(duplex)?.name).toBe('eval-x');
    expect(getDuplexProfile(h.duplex)?.mode).toBe('full');
    duplex.stop();
  });

  it('frontend-only：init 只含纯本地工具、任务段不含委派契约；session.state 带 agentMode', async () => {
    const h = await createHarness({ profile: 'frontend-only' });
    expect(toolNames(h.init).sort()).toEqual(['calculate', 'get_current_time', 'show_card']);
    expect(h.init.fc_duplex).toBe(true);
    for (const banned of ['[委派协议', 'delegate_task', '委派纪律', '搜索纪律', '进度纪律', 'web_search', '已备好内容卡片']) {
      expect(h.taskText, banned).not.toContain(banned);
    }
    expect(h.taskText).toContain('当前启用工具路由');
    expect(h.taskText).toContain('直接用 calculate');
    expect(h.taskText).toContain('[会话运行时上下文]');
    expect(h.state()).toMatchObject({ active: true, fcEnabled: true, agentMode: 'frontend-only' });
    expect(h.rotationEvents).toEqual([]);
  });

  it('frontend-only：delegate_task / web_search / 幻觉名字 / show_card 的 tool_call_id 形态一律回填 backend_disabled 并记指标，brain.delegate 从未被调用', async () => {
    const h = await createHarness({ profile: 'frontend-only' });
    h.call('delegate_task', 'tc_del', { message: '查天气' });
    expect(await h.resultOf('tc_del')).toBe(BACKEND_DISABLED_BACKFILL);
    h.call('web_search', 'tc_ws', { query: 'x' });
    expect(await h.resultOf('tc_ws')).toBe(BACKEND_DISABLED_BACKFILL);
    h.call('weather', 'tc_hallu', { city: '北京' });
    expect(await h.resultOf('tc_hallu')).toBe(BACKEND_DISABLED_BACKFILL);
    h.call('show_card', 'tc_blk', { tool_call_id: 'tc_del' });
    expect(await h.resultOf('tc_blk')).toBe(BACKEND_DISABLED_BACKFILL);
    expect(h.delegateSpy).not.toHaveBeenCalled();
    expect(h.executeSpy).not.toHaveBeenCalled();
    const sessionId = h.state()?.sessionId;
    const rejected = h.rejected();
    expect(rejected.map((event) => event.payload?.name).sort()).toEqual(['delegate_task', 'show_card', 'weather', 'web_search']);
    expect(rejected[0]?.payload).toMatchObject({ reason: 'backend_disabled', sessionId });
    // 对话流的委派动作标记：只有 delegate_task 出一条「没有转入后台（本会话不接后台）」，别的工具不出
    expect(h.messages.filter((message) => message.type === 'delegation.action')).toEqual([
      expect.objectContaining({ type: 'delegation.action', action: 'rejected', detail: 'backend_off', toolCallId: 'tc_del' }),
    ]);
    // 每个 tool_call_id 恰好闭合一次：工具日志终态 failed、送达方式 result
    const row = h.ctx.sqlite.db.prepare('SELECT status, close_kind FROM tool_call_log WHERE tool_call_id = ?').get('tc_del') as { status: string; close_kind: string };
    expect(row).toEqual({ status: 'failed', close_kind: 'result' });
    expect(h.outbound.filter((event) => event.type === 'input.tool_result' && event.tool_call_id === 'tc_del')).toHaveLength(1);
    // 本地工具照常：时间 / 自产卡片
    h.call('get_current_time', 'tc_time');
    expect(JSON.parse(await h.resultOf('tc_time'))).toHaveProperty('iso');
    h.call('show_card', 'tc_card', { card: { type: 'text', title: '本地', lines: ['卡'], emoji: null, tone: 'info' } });
    expect(JSON.parse(await h.resultOf('tc_card'))).toEqual({ status: 'shown' });
    // 浏览器卡片点选不再交给 brain
    h.duplex.handleClientMessage({ type: 'card.event', actionId: 'a1' });
    await tick();
    expect(h.executeSpy).not.toHaveBeenCalled();
  });

  it('frontendTools 直调：frontend-only 下 init 追加该工具，调用走 brain.executeTool(surface=frontend) 并回填；card 结果发 card.update；未知名字跳过', async () => {
    const warn = vi.fn();
    const h = await createHarness({
      profiles: [{ name: 'fe-tools', mode: 'frontend-only', frontendTools: [ECHO_TOOL, 'no_such_tool'] }],
      profile: 'fe-tools',
      beforeDuplex: (ctx) => {
        registerEchoTool(ctx);
        // cordis logger 是已注册服务，不能整个替换；只替换 warn 方法（与 brain-subtask-workspace 测试同法）
        const logger = ctx.logger as unknown as { warn?: (...args: unknown[]) => void } | undefined;
        if (logger !== undefined) logger.warn = warn;
      },
    });
    expect(toolNames(h.init).sort()).toEqual(['calculate', ECHO_TOOL, 'get_current_time', 'show_card']);
    expect(h.taskText).toContain(ECHO_TOOL);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('no_such_tool');
    h.call(ECHO_TOOL, 'tc_echo', { message: '你好' });
    expect(await h.resultOf('tc_echo')).toBe('echo:你好');
    expect(h.executeSpy).toHaveBeenCalledTimes(1);
    expect(h.executeSpy.mock.calls[0]?.[0]).toBe(ECHO_TOOL);
    expect(h.executeSpy.mock.calls[0]?.[2]).toMatchObject({ surface: 'frontend', sessionId: h.state()?.sessionId });
    expect(h.delegateSpy).not.toHaveBeenCalled();
    h.call(ECHO_TOOL, 'tc_echo_card', { message: '带卡', card: true });
    expect(await h.resultOf('tc_echo_card')).toBe('echo:带卡');
    const update = h.messages.find((m): m is Extract<InteractionServerMessage, { type: 'card.update' }> => m.type === 'card.update');
    expect(update?.card).toMatchObject({ type: 'text', title: '回显' });
    expect(h.rejected()).toHaveLength(0);
  });

  it('full 模式也可经 frontendTools 追加直调工具；标准工具面与委派协议不变', async () => {
    const h = await createHarness({
      profiles: [{ name: 'full-plus', mode: 'full', frontendTools: [ECHO_TOOL] }],
      profile: 'full-plus',
      beforeDuplex: registerEchoTool,
    });
    expect(toolNames(h.init)).toContain('delegate_task');
    expect(toolNames(h.init)).toContain(ECHO_TOOL);
    expect(h.taskText).toContain('[委派协议');
    expect(h.state()?.agentMode).toBe('full');
    h.call(ECHO_TOOL, 'tc_echo', { message: 'full' });
    expect(await h.resultOf('tc_echo')).toBe('echo:full');
    expect(h.executeSpy.mock.calls[0]?.[2]).toMatchObject({ surface: 'frontend' });
  });

  it('duplex-only：init fc_duplex=false、无工具面，session.state fcEnabled=false；仍有调用则 backend_disabled', async () => {
    const h = await createHarness({ profile: 'duplex-only', fc: true });
    expect(h.init.fc_duplex).toBe(false);
    expect(h.init.system.tools).toEqual([]);
    expect(h.taskText).not.toContain('[委派协议');
    expect(h.state()).toMatchObject({ active: true, fcEnabled: false, agentMode: 'duplex-only' });
    h.call('delegate_task', 'tc_del', { message: 'x' });
    expect(await h.resultOf('tc_del')).toBe(BACKEND_DISABLED_BACKFILL);
    expect(h.delegateSpy).not.toHaveBeenCalled();
    expect(h.rotationEvents).toEqual([]);
  });

  it('full（缺省）：行为不变——委派协议在、未知工具名仍静默 {status:ok}、不记 foreground_tool_rejected', async () => {
    const h = await createHarness();
    expect(toolNames(h.init)).toContain('delegate_task');
    expect(h.taskText).toContain('[委派协议');
    expect(h.state()?.agentMode).toBe('full');
    expect(h.rotationEvents).toEqual(['attach']);
    h.call('weather', 'tc_hallu', { city: '北京' });
    expect(JSON.parse(await h.resultOf('tc_hallu'))).toEqual({ status: 'ok' });
    expect(h.rejected()).toHaveLength(0);
  });

  it('taskPrompt 优先级：请求方 DuplexOptions > 档位 taskPrompt > 配置；内置 frontend-only 自带不提后台的提示词', async () => {
    const profiles: EvalProfileSpec[] = [{ name: 'p', mode: 'frontend-only', taskPrompt: '档位提示词 {{timezone}}' }];
    const byProfile = await createHarness({ profiles, profile: 'p' });
    expect(byProfile.taskText).toContain('档位提示词 UTC');
    const byRequest = await createHarness({ profiles, profile: 'p', taskPrompt: '请求方提示词' });
    expect(byRequest.taskText).toContain('请求方提示词');
    expect(byRequest.taskText).not.toContain('档位提示词');
    // 配置里覆盖内置 frontend-only 且不写 taskPrompt：回落 interaction.taskPrompt（配置值）
    const byConfig = await createHarness({
      profiles: [{ name: 'frontend-only', mode: 'frontend-only' }],
      profile: 'frontend-only',
      beforeDuplex: (ctx) => ctx.configCenter.set('interaction', 'taskPrompt', '配置提示词'),
    });
    expect(byConfig.taskText).toContain('配置提示词');
    expect(byConfig.taskText).not.toContain('没有后台协作者');
    // 内置 frontend-only 自带的提示词不提后台 / 委派
    const builtin = await createHarness({ profile: 'frontend-only' });
    expect(builtin.taskText).toContain('没有后台协作者');
    expect(builtin.taskText).not.toContain('后台管家');
  });
  it('frontend-only：设置页关了 calculate / get_current_time 也照样下发（档位强制开启），calculate 照常算', async () => {
    const h = await createHarness({
      profile: 'frontend-only',
      beforeDuplex: (ctx) => {
        ctx.configCenter.set('o5-adapter', 'calculateEnabled', false);
        ctx.configCenter.set('o5-adapter', 'timeEnabled', false);
      },
    });
    // 以前 buildInit 又按开关过滤一遍：提示词里写着「直接用 calculate」，system.tools 里却没有
    expect(toolNames(h.init).sort()).toEqual(['calculate', 'get_current_time', 'show_card']);
    expect(h.taskText).toContain('直接用 calculate');
    h.call('calculate', 'tc_calc_forced', { expression: '3125 * 2512' });
    expect(JSON.parse(await h.resultOf('tc_calc_forced'))).toEqual({
      ok: true,
      result: { type: 'number', value: '7850000', display: '7850000', approximate: false },
    });
    expect(h.rejected()).toHaveLength(0);
  });

  it('full：设置页关了 calculate → 不下发、不进提示词，残留调用回【已停用】', async () => {
    const h = await createHarness({ beforeDuplex: (ctx) => ctx.configCenter.set('o5-adapter', 'calculateEnabled', false) });
    expect(toolNames(h.init)).not.toContain('calculate');
    expect(h.taskText).not.toContain('直接用 calculate');
    h.call('calculate', 'tc_calc_off', { expression: '1 + 1' });
    expect(await h.resultOf('tc_calc_off')).toBe('[已停用] calculate 未向当前前台会话开放。');
  });
});
