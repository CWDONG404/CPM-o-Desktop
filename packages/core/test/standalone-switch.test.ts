/**
 * standalone 总开关（o5-adapter.standaloneEnabled）× 协议 × 工具调用 的真值表，以及四条无管道通知源的接线：
 * - textChannelSupported 只在「开关开 且 协议支持（semantic-v4 / semantic-v5 需 fc 开 / gpt-live / 第三方 provider）」为 true；
 *   v3 / realtime-plain 任何组合都 false（红线 §14.8：发了被掐会话）；
 * - 开关关着（默认）：session.state.textChannel=false，键入文字不上 wire，规则闸 speak / 任务无管道收尾一条 standalone 都不发——
 *   与开关出现之前的 v3 行为完全一致；
 * 夹具一律显式写 dialect：缺省协议是 semantic-v5（支持 standalone），不写就测不到 v3 那几行。
 * - 开关开 + v4：规则闸 G3 speak → input.standalone(origin=notice)（同规则 60 s 去重）+ standalone_notice 指标；
 *   任务管道被模型放弃后收尾 → 一条 notice 且不回填（有管道的任务照常回填、不发 notice）；
 *   上一会话「让后台做完」的任务在新会话开场前做完 → 新会话模型就绪后一句回顾；
 * - gpt-live：notice 译成 session.commentary.append。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import type { InteractionServerMessage, O5ClientEvent } from '@cpmo/protocol';
import { METRIC_KIND } from '@cpmo/protocol';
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
import * as ruleGatePlugin from '../src/plugins/rule-gate';
import type { LlmClient } from '../src/plugins/brain';
import { GptLiveCodec } from '../src/plugins/o5-adapter/wire-dialect-gpt-live';
import { cleanupHarnesses, createHarness as createDelegationHarness, final, tick, type Harness } from './delegation-harness';

const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
const contexts: Context[] = [];
const stubLlm: LlmClient = { chat: async () => ({ content: '好的。', toolCalls: [] }) };
type Standalone = Extract<O5ClientEvent, { type: 'input.standalone' }>;
const standalones = (events: readonly O5ClientEvent[]) => events.filter((event): event is Standalone => event.type === 'input.standalone');
const lastState = (messages: InteractionServerMessage[]) =>
  [...messages].reverse().find((m): m is Extract<InteractionServerMessage, { type: 'session.state' }> => m.type === 'session.state');

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  await cleanupHarnesses();
});

/** 只装会话主干（不连真端点）；config 在插件装载前写进 o5-adapter；created=true 时派发 session.created（模型就绪）。 */
async function createHarness(config: Record<string, unknown>, options: { fc?: boolean; created?: boolean; ruleGate?: boolean } = {}) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'wss://203.0.113.10:7029/e/demo/v1/realtime?mode=audio');
  for (const [key, value] of Object.entries(config)) ctx.configCenter.set('o5-adapter', key, value);
  // 开场引子默认开、会在 session.created 时也发一条 standalone——本文件测的是无管道通知 / 真值表，关掉它以免污染 standalone 断言（开场引子另有 interaction-bridge-session-opener.test.ts 专测）
  ctx.configCenter.set('interaction', 'sessionOpenerEnabled', false);
  ctx.plugin(metricsPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: stubLlm });
  if (options.ruleGate) ctx.plugin(ruleGatePlugin);
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  contexts.push(ctx);
  const messages: InteractionServerMessage[] = [];
  const outbound: O5ClientEvent[] = [];
  ctx.o5.onOutbound((event) => outbound.push(event));
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, ...(options.fc !== undefined ? { fc: options.fc } : {}) } });
  await tick();
  await tick();
  if (options.created !== false) {
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-sess-1' });
    await tick();
  }
  return { ctx, duplex, messages, outbound };
}

const V4 = { dialect: 'semantic-v4', systemRefAudioPath: BUILTIN, ttsPromptAudioPath: BUILTIN };
const V5 = { dialect: 'semantic-v5' };
const V3 = { dialect: 'semantic-v3' };
const LIVE = { dialect: 'gpt-live', backendWsUrl: 'wss://live.invalid/v1/live/sessions' };

describe('standaloneEnabled × 方言 × fc 真值表（adapter.textChannelSupported / session.state.textChannel）', () => {
  it.each([
    ['semantic-v4 + fc + 开关开 → true', { ...V4, standaloneEnabled: true }, {}, true, true],
    ['semantic-v4 + fc + 开关关（默认）→ false', { ...V4 }, {}, true, false],
    ['semantic-v4 + fc=false + 开关开 → false（plain 通道没验证过 standalone）', { ...V4, standaloneEnabled: true }, { fc: false }, false, false],
    ['semantic-v5（缺省方言）+ fc + 开关开 → true', { ...V5, standaloneEnabled: true }, {}, true, true],
    ['semantic-v5（缺省方言）+ fc + 开关关（默认）→ false', { ...V5 }, {}, true, false],
    ['semantic-v5 + fc=false + 开关开 → false（同 v4：plain 通道没验证过 standalone）', { ...V5, standaloneEnabled: true }, { fc: false }, false, false],
    ['semantic-v3 + 开关开 → false（worker 不支持，发了被掐会话）', { ...V3, standaloneEnabled: true }, {}, false, false],
    ['semantic-v3 + 开关关 → false', { ...V3 }, {}, false, false],
    ['realtime-plain + 开关开 → false', { dialect: 'realtime-plain', standaloneEnabled: true }, {}, false, false],
    ['gpt-live + 开关开 → true', { ...LIVE, standaloneEnabled: true }, {}, true, true],
    ['gpt-live + 开关关 → false', { ...LIVE }, {}, true, false],
  ] as const)('%s', async (_name, config, options, dialectSupported, expected) => {
    const { ctx, messages } = await createHarness({ ...config }, { ...options });
    expect(lastState(messages)).toMatchObject({ active: true, textChannel: expected });
    expect(ctx.o5.standaloneDialectSupported).toBe(dialectSupported);
    expect(ctx.o5.textChannelSupported).toBe(expected);
  });

  it('开关关着：v4 + fc 下键入文字不上 wire（只进 Fork 给后台）；开关开则发 input.standalone', async () => {
    const off = await createHarness({ ...V4 });
    off.duplex.handleClientMessage({ type: 'text.input', text: '顺便看看后天' });
    await tick();
    expect(standalones(off.outbound)).toEqual([]);
    const on = await createHarness({ ...V4, standaloneEnabled: true });
    on.duplex.handleClientMessage({ type: 'text.input', text: '顺便看看后天' });
    await tick();
    expect(standalones(on.outbound)).toEqual([{ type: 'input.standalone', text: '顺便看看后天' }]);
  });
});

describe('规则闸 G3 speak → 前台通知器（noticeOnRuleHit）', () => {
  const speak = (ctx: Context, id: string, text: string) =>
    ctx.ruleGate.fireReflex({
      rule: { id, source: 'user', priority: 2, cooldown_ms: 0, enabled: true, trigger: { kind: 'face', params: {} }, action: { kind: 'speak', payload: { text } } },
      matchedAt: Date.now(),
      matched: '张三',
    });

  it('v4 + 开关开：summary 经 input.standalone(origin=notice) 发出，同规则 60 s 内只一次，记 standalone_notice 指标', async () => {
    const { ctx, outbound } = await createHarness({ ...V4, standaloneEnabled: true }, { ruleGate: true });
    await speak(ctx, 'rule_face', '张三来了，你好呀');
    await tick();
    expect(standalones(outbound)).toEqual([{ type: 'input.standalone', text: '张三来了，你好呀', origin: 'notice' }]);
    await speak(ctx, 'rule_face', '张三来了，你好呀');
    await tick();
    expect(standalones(outbound)).toHaveLength(1);
    const metrics = ctx.metrics.recent({ kind: METRIC_KIND.STANDALONE_NOTICE });
    expect(metrics).toHaveLength(1);
    expect(metrics[0]!.payload).toMatchObject({ origin: 'notice', dedupeKey: 'rule:rule_face' });
  });

  it('开关关着（v4）/ v3 + 开关开：规则闸 speak 一条 standalone 都不发（反射弧本身仍 ok）', async () => {
    for (const config of [{ ...V4 }, { ...V3, standaloneEnabled: true }]) {
      const { ctx, outbound } = await createHarness(config, { ruleGate: true });
      const outcome = await speak(ctx, 'rule_face', '张三来了');
      await tick();
      expect(outcome.status).toBe('ok');
      expect(standalones(outbound)).toEqual([]);
      expect(ctx.metrics.recent({ kind: METRIC_KIND.STANDALONE_NOTICE })).toHaveLength(0);
    }
  });

  it('模型正在说：排队，turn_eos 后才发', async () => {
    const { ctx, outbound } = await createHarness({ ...V4, standaloneEnabled: true }, { ruleGate: true });
    ctx.o5.ws.dispatch({ type: 'response.spoken.delta', text: '我在说', unit_index: 1 });
    await tick();
    await speak(ctx, 'rule_face', '张三来了');
    await tick();
    expect(standalones(outbound)).toEqual([]);
    ctx.o5.ws.dispatch({ type: 'response.spoken.end', reason: 'turn_eos', unit_index: 1 });
    await tick();
    expect(standalones(outbound).map((event) => event.text)).toEqual(['张三来了']);
  });

  it('gpt-live 方言：notice 译成 session.commentary.append（会被转述念出）', () => {
    const codec = new GptLiveCodec();
    expect(codec.encode({ type: 'input.standalone', text: '「查天气」已完成：明天晴', origin: 'notice' })).toMatchObject({
      type: 'session.commentary.append',
      delegation_id: null,
      content: '「查天气」已完成：明天晴',
    });
  });
});

/** 会话开始前把方言切到 semantic-v4（随包参考音频）并打开总开关。 */
const useV4 = (enabled: boolean) => (ctx: Context): void => {
  ctx.configCenter.set('o5-adapter', 'dialect', 'semantic-v4');
  ctx.configCenter.set('o5-adapter', 'systemRefAudioPath', BUILTIN);
  ctx.configCenter.set('o5-adapter', 'ttsPromptAudioPath', BUILTIN);
  ctx.configCenter.set('o5-adapter', 'standaloneEnabled', enabled);
  // 开场回顾用例手动派发 session.created——关掉默认开的开场引子，避免它也发一条 standalone 污染断言（开场引子另有专测）
  ctx.configCenter.set('interaction', 'sessionOpenerEnabled', false);
};

const abortCall = (h: Harness, id: string) => h.ctx.o5.ws.dispatch({ type: 'response.tool_call.abort', tool_call_id: id, unit_index: 5 });

describe('后台任务无管道收尾 → 前台通知器（noticeOnOrphanTaskDone）', () => {
  it('管道被模型放弃后任务完成：一条 notice（题目 + 结论），不回填（无 input.tool_result）；同任务只一次', async () => {
    const h = await createDelegationHarness({ beforeSession: useV4(true) });
    h.delegate('tc_000001', { message: '帮我查一下明天北京的天气' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    abortCall(h, 'tc_000001');
    await tick();
    h.llm.release(final('明天北京晴，最高 26 度。'));
    await vi.waitFor(() => expect(standalones(h.outbound)).toHaveLength(1));
    expect(standalones(h.outbound)[0]).toEqual({
      type: 'input.standalone',
      text: '【后台通知】「查一下明天北京的天气」已完成：明天北京晴，最高 26 度。',
      origin: 'notice',
    });
    expect(h.results()).toHaveLength(0);
    await tick();
    expect(standalones(h.outbound)).toHaveLength(1);
  });

  it('有管道的任务照常回填结论，不发 notice', async () => {
    const h = await createDelegationHarness({ beforeSession: useV4(true) });
    h.delegate('tc_000001', { message: '帮我查一下明天北京的天气' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release(final('明天北京晴。'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(1));
    await tick();
    expect(standalones(h.outbound)).toEqual([]);
  });

  it('开关关着（v4）：放弃后收尾既不回填也不发 notice——与此前行为一致', async () => {
    const h = await createDelegationHarness({ beforeSession: useV4(false) });
    h.delegate('tc_000001', { message: '帮我查一下明天北京的天气' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    abortCall(h, 'tc_000001');
    await tick();
    h.llm.release(final('明天北京晴。'));
    await vi.waitFor(() => expect(h.ctx.brain.list()[0]?.status).toBe('done'));
    await tick();
    expect(h.results()).toHaveLength(0);
    expect(standalones(h.outbound)).toEqual([]);
  });

  it('细开关 noticeOnOrphanTaskDone=false：总开关开着也不发', async () => {
    const h = await createDelegationHarness({ beforeSession: useV4(true), interaction: { noticeOnOrphanTaskDone: false } });
    h.delegate('tc_000001', { message: '帮我查一下明天北京的天气' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    abortCall(h, 'tc_000001');
    await tick();
    h.llm.release(final('明天北京晴。'));
    await vi.waitFor(() => expect(h.ctx.brain.list()[0]?.status).toBe('done'));
    await tick();
    expect(standalones(h.outbound)).toEqual([]);
  });
});

describe('新会话开场的后台回顾（noticeOnSessionStartRecap）', () => {
  async function openNext(ctx: Context) {
    const messages: InteractionServerMessage[] = [];
    const outbound: O5ClientEvent[] = [];
    const off = ctx.o5.onOutbound((event) => outbound.push(event));
    const duplex = ctx.interactionBridge.createDuplex();
    duplex.onMessage((message) => messages.push(message));
    duplex.start();
    duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
    await vi.waitFor(() => expect(messages.some((m) => m.type === 'session.state' && m.active)).toBe(true));
    return { duplex, messages, outbound, stop: () => { off(); duplex.stop(); } };
  }

  it('上一会话「让后台做完」的任务在开场前做完：模型就绪后一句「上次让后台做的 1 件事已完成：…」；再下一个会话不重复', async () => {
    const h = await createDelegationHarness({ beforeSession: useV4(true) });
    h.delegate('tc_prev', { message: '帮我查一下明天北京的天气' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.duplex.handleClientMessage({ type: 'session.end', keepBackground: true });
    h.duplex.stop();
    // 水位是严格「之后」：真实世界里任务不可能与会话关闭同一毫秒完成，测试里隔开几毫秒
    await new Promise((resolve) => setTimeout(resolve, 5));
    h.llm.release(final('明天北京晴。'));
    await vi.waitFor(() => expect(h.ctx.brain.list()[0]?.status).toBe('done'));
    await tick();

    const next = await openNext(h.ctx);
    expect(standalones(next.outbound)).toEqual([]); // 模型还没就绪：先排队
    h.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-sess-2' });
    await tick();
    expect(standalones(next.outbound)).toEqual([
      { type: 'input.standalone', text: '【后台通知】上次让后台做的 1 件事已完成：查一下明天北京的天气', origin: 'notice' },
    ]);
    expect(next.outbound.some((event) => event.type === 'input.tool_result')).toBe(false);
    next.duplex.handleClientMessage({ type: 'session.end' });
    next.stop();
    await tick();

    const third = await openNext(h.ctx);
    h.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-sess-3' });
    await tick();
    expect(standalones(third.outbound)).toEqual([]);
    third.stop();
  });

  it('开关关着：开场回顾不发（界面提醒另有前端逻辑）', async () => {
    const h = await createDelegationHarness({ beforeSession: useV4(false) });
    h.delegate('tc_prev', { message: '帮我查一下明天北京的天气' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.duplex.handleClientMessage({ type: 'session.end', keepBackground: true });
    h.duplex.stop();
    await tick();
    h.llm.release(final('明天北京晴。'));
    await vi.waitFor(() => expect(h.ctx.brain.list()[0]?.status).toBe('done'));
    const next = await openNext(h.ctx);
    h.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-sess-2' });
    await tick();
    expect(standalones(next.outbound)).toEqual([]);
    next.stop();
  });
});
