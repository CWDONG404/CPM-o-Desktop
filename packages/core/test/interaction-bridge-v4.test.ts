/**
 * interaction-bridge × semantic-v4（不打桩方言能力，走 o5-adapter 的真实判定；连接由测试注入、不真连）：
 * - v4 + 工具调用开：session.state.textChannel=true，键入文字 → input.standalone（origin 缺省 typed）；
 * - 后台提问 voicePromptMode=auto → 文本通道念（origin=prompt）；主动进度 proactiveProgress=standalone → 经文本通道发（origin=progress）；
 * - v4 + 关工具调用（fc=false）：文本通道关，键入文字不发 standalone；
 * - 参考音频读不出来（v4 TTS 空 / 本机文件不存在；v3 填 builtin:）：session.start 直接报 errorKind=unconfigured +
 *   errorField（出错的配置键），不连接、不占通道（之后改好配置照常开会话）；
 * - v3 不变：文本通道关，提问不走 standalone；
 * - describeBackendClosed：方言与部署的协议版本不匹配（requires protocol_version='4' / '3'）给出该切哪个方言。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import type { InteractionServerMessage, O5ClientEvent, SessionInitEvent } from '@cpmo/protocol';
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
import type { LlmClient } from '../src/plugins/brain';
import { RouterStub, advance, askRound, cleanupHarnesses, createHarness as createDelegationHarness, taskIdIn, toolRound } from './delegation-harness';

const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
const contexts: Context[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const stubLlm: LlmClient = { chat: async () => ({ content: '好的。', toolCalls: [] }) };

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  await cleanupHarnesses();
});

/** 只装会话主干（不连真端点）；config 在插件装载前写进 o5-adapter。 */
async function createHarness(config: Record<string, unknown>, options: { fc?: boolean } = {}) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'wss://203.0.113.10:7029/e/demo/v1/realtime?mode=audio');
  for (const [key, value] of Object.entries(config)) ctx.configCenter.set('o5-adapter', key, value);
  ctx.plugin(metricsPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: stubLlm });
  let connects = 0;
  ctx.plugin(bridgePlugin, { connect: async () => void (connects += 1) });
  await tick();
  contexts.push(ctx);
  const messages: InteractionServerMessage[] = [];
  const outbound: O5ClientEvent[] = [];
  ctx.o5.onOutbound((event) => outbound.push(event));
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  const start = async (): Promise<void> => {
    duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, ...(options.fc !== undefined ? { fc: options.fc } : {}) } });
    await tick();
    await tick();
  };
  await start();
  return { ctx, duplex, messages, outbound, connects: () => connects, start };
}

const lastState = (messages: InteractionServerMessage[]) =>
  [...messages].reverse().find((m): m is Extract<InteractionServerMessage, { type: 'session.state' }> => m.type === 'session.state');

describe('interaction-bridge × semantic-v4：文本通道', () => {
  it('v4 + 工具调用开 + standaloneEnabled：init 是 v4（base64 音频），textChannel=true，键入文字发 input.standalone', async () => {
    const { duplex, messages, outbound } = await createHarness({ dialect: 'semantic-v4', systemRefAudioPath: BUILTIN, ttsPromptAudioPath: BUILTIN, standaloneEnabled: true });
    const init = outbound.find((event): event is SessionInitEvent => event.type === 'session.init')!;
    expect(init).toMatchObject({ protocol_version: '4', fc_duplex: true, tts_prompt_audio: { source: 'base64', format: 'wav' } });
    expect(lastState(messages)).toMatchObject({ active: true, textChannel: true });
    duplex.handleClientMessage({ type: 'text.input', text: '顺便看看后天' });
    await tick();
    expect(outbound.filter((event) => event.type === 'input.standalone')).toEqual([{ type: 'input.standalone', text: '顺便看看后天' }]);
  });

  it('v4 + 关工具调用（fc=false）：总开关开着文本通道也关，键入文字不上 wire（只进 Fork 给后台）', async () => {
    const { duplex, messages, outbound } = await createHarness({ dialect: 'semantic-v4', ttsPromptAudioPath: BUILTIN, standaloneEnabled: true }, { fc: false });
    expect(lastState(messages)).toMatchObject({ active: true, textChannel: false, fcEnabled: false });
    duplex.handleClientMessage({ type: 'text.input', text: '你好' });
    await tick();
    expect(outbound.some((event) => event.type === 'input.standalone')).toBe(false);
  });

  it('v3 不变（总开关开着也一样）：文本通道关，键入文字不发 standalone', async () => {
    // 缺省方言已改为 semantic-v5（支持 standalone）：v3 要显式钉住才测得到「方言不支持文本通道」
    const { duplex, messages, outbound } = await createHarness({ dialect: 'semantic-v3', standaloneEnabled: true });
    expect(outbound.find((event): event is SessionInitEvent => event.type === 'session.init')?.protocol_version).toBe('3');
    expect(lastState(messages)).toMatchObject({ active: true, textChannel: false });
    duplex.handleClientMessage({ type: 'text.input', text: '你好' });
    await tick();
    expect(outbound.some((event) => event.type === 'input.standalone')).toBe(false);
  });
});

describe('interaction-bridge × semantic-v4：参考音频读不出来就不开会话', () => {
  it('v4 生成音频但 TTS Prompt 音频为空：errorKind=unconfigured，原因指路 builtin:，不连接；改好后照常开会话', async () => {
    const { ctx, messages, connects, start } = await createHarness({ dialect: 'semantic-v4' });
    const state = lastState(messages)!;
    expect(state).toMatchObject({ active: false, errorKind: 'unconfigured', errorField: 'o5-adapter.ttsPromptAudioPath' });
    expect(state.error).toContain('语音模型配置有误：semantic-v4 生成音频需要 TTS Prompt 音频');
    expect(state.error).toContain(BUILTIN);
    expect(state.sessionId).toBeUndefined(); // 会话没建、通道没占
    expect(connects()).toBe(0);
    ctx.configCenter.set('o5-adapter', 'ttsPromptAudioPath', BUILTIN);
    await start();
    expect(lastState(messages)).toMatchObject({ active: true });
    expect(connects()).toBe(1);
  });

  it('v4 本机文件不存在 / v3 填了 builtin:：同样在开会话前如实拒绝', async () => {
    const v4 = await createHarness({ dialect: 'semantic-v4', ttsPromptAudioPath: '/no/such/ref.wav' });
    expect(lastState(v4.messages)?.error).toMatch(/找不到本机文件 \/no\/such\/ref\.wav/);
    expect(lastState(v4.messages)?.errorField).toBe('o5-adapter.ttsPromptAudioPath');
    expect(v4.connects()).toBe(0);
    const ref = await createHarness({ dialect: 'semantic-v4', ttsPromptAudioPath: BUILTIN, systemRefAudioPath: 'relative/ref.wav' });
    expect(lastState(ref.messages)).toMatchObject({ active: false, errorKind: 'unconfigured', errorField: 'o5-adapter.systemRefAudioPath' });
    // v3 档显式钉方言：缺省已是 semantic-v5，而 v5 的音色走 URL 的 ref_audio_lang、根本不读参考音频
    const v3 = await createHarness({ dialect: 'semantic-v3', ttsPromptAudioPath: BUILTIN });
    expect(lastState(v3.messages)).toMatchObject({ active: false, errorKind: 'unconfigured', errorField: 'o5-adapter.ttsPromptAudioPath' });
    expect(lastState(v3.messages)?.error).toContain('semantic-v3 需要部署服务器上的路径');
    expect(v3.connects()).toBe(0);
  });

  it('预检之后 init 才组装失败（预检与组装之间文件变坏）：如实报错、不连接、进程不崩', async () => {
    const { ctx, duplex, messages, connects } = await createHarness({ dialect: 'semantic-v4', ttsPromptAudioPath: BUILTIN });
    expect(lastState(messages)).toMatchObject({ active: true });
    duplex.handleClientMessage({ type: 'session.end' });
    await tick();
    vi.spyOn(ctx.o5, 'buildInit').mockImplementation(() => {
      throw new o5AdapterPlugin.InitAudioError('TTS Prompt 音频读不了 /x.wav（EACCES）：检查文件权限', 'o5-adapter.ttsPromptAudioPath');
    });
    // 新的浏览器连接（duplex 一次性：结束后不复用）
    const next = ctx.interactionBridge.createDuplex();
    const nextMessages: InteractionServerMessage[] = [];
    next.onMessage((message) => nextMessages.push(message));
    next.start();
    next.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
    await tick();
    await tick();
    const state = lastState(nextMessages)!;
    expect(state).toMatchObject({ active: false, errorKind: 'unconfigured', errorField: 'o5-adapter.ttsPromptAudioPath' });
    expect(state.error).toBe('语音模型配置有误：TTS Prompt 音频读不了 /x.wav（EACCES）：检查文件权限');
    expect(connects()).toBe(1); // 只有第一个会话连过
    next.stop();
  });
});

describe('describeBackendClosed：方言与部署不匹配的人话提示', () => {
  it("v4 部署收到 v3 init（实测 A 原文）→ 提示切到 semantic-v4 + 参考音频怎么填；v3 部署收到 v4 init → 提示切回 semantic-v3", () => {
    // 面向用户的文案里「方言」已统一改叫「协议」（配置键与内部类型仍是 dialect / WireDialect）
    const v4Deploy = "FC Semantic Realtime API requires protocol_version='4' (audio as base64 WAV; server paths are not accepted); received '3'";
    expect(bridgePlugin.describeBackendClosed('backend_error', v4Deploy)).toBe(
      `语音模型关闭了会话：backend_error（${v4Deploy}）。提示：这是 v4 部署：把后端协议切到 semantic-v4，参考音频填本机 WAV 或 ${BUILTIN}`,
    );
    const v3Deploy = "FC Semantic Realtime API requires protocol_version='3'; received '4'";
    expect(bridgePlugin.describeBackendClosed('backend_error', v3Deploy)).toBe(
      `语音模型关闭了会话：backend_error（${v3Deploy}）。提示：这是 v3 部署：把后端协议切回 semantic-v3，参考音频填模型部署服务器上的路径（v3 不收本机文件 / 随包音频）`,
    );
  });

  it('其它原文不加提示；Checkpoint Profile 冲突 / 部署忙的提示不受影响', () => {
    expect(bridgePlugin.describeBackendClosed('backend_error', 'unsupported runtime message type')).toBe('语音模型关闭了会话：backend_error（unsupported runtime message type）');
    expect(bridgePlugin.describeBackendClosed('backend_error', 'checkpoint_profile_id=cp_demo3 conflicts with Checkpoint Profile value 0930')).toContain('提示：本地填的 Checkpoint Profile');
    expect(bridgePlugin.describeBackendClosed('worker_busy', "requires protocol_version='4'")).not.toContain('这是 v4 部署');
  });
});

/** 判定替身：有待答提问就当回答，否则追加到「机票」任务。 */
const answerOrAppend = () =>
  new RouterStub((messages) => {
    const promptId = /id=(prompt_[A-Za-z0-9]+)/.exec(messages.find((m) => m.role === 'user')?.content ?? '')?.[1];
    return promptId !== undefined ? JSON.stringify({ route: 'answer', promptId }) : JSON.stringify({ route: 'append', taskId: taskIdIn(messages, '机票') });
  });

/** 会话开始前把方言切到 semantic-v4（随包参考音频）并打开 standalone 总开关。 */
const useV4 = (ctx: Context): void => {
  ctx.configCenter.set('o5-adapter', 'dialect', 'semantic-v4');
  ctx.configCenter.set('o5-adapter', 'standaloneEnabled', true);
  ctx.configCenter.set('o5-adapter', 'systemRefAudioPath', BUILTIN);
  ctx.configCenter.set('o5-adapter', 'ttsPromptAudioPath', BUILTIN);
};

describe('interaction-bridge × semantic-v4：后台提问口播 / 主动进度走文本通道', () => {
  it('voicePromptMode=auto：后台 ask_user → 文本通道念（origin=prompt），不借管道回填', async () => {
    const h = await createDelegationHarness({ router: answerOrAppend(), userPrompt: true, beforeSession: useV4 });
    expect(h.init.protocol_version).toBe('4');
    h.delegate('flight', { message: '帮我查明天的机票' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release(askRound('查机票前先确认：从哪个城市出发？', ['北京', '上海']));
    await vi.waitFor(() => expect(h.outbound.some((event) => event.type === 'input.standalone')).toBe(true));
    const spoken = h.outbound.find((event): event is Extract<O5ClientEvent, { type: 'input.standalone' }> => event.type === 'input.standalone')!;
    expect(spoken.origin).toBe('prompt');
    expect(spoken.text).toContain('从哪个城市出发');
    expect(h.results()).toHaveLength(0); // 唯一的调用留给结论
  });

  it('proactiveProgress=standalone（默认）：到点经文本通道发一句带主题的进度（origin=progress，【后台进度】开头）', async () => {
    const h = await createDelegationHarness({ router: 'fallback', interaction: { proactiveProgressFirstMs: 0 }, beforeSession: useV4 });
    h.delegate('first', { message: '帮我查一下明天北京的天气' });
    await advance(h, toolRound());
    await vi.waitFor(() =>
      expect(
        h.outbound.some(
          (event) => event.type === 'input.standalone' && event.origin === 'progress' && event.text.startsWith('【后台进度】「查一下明天北京的天气」还在办：'),
        ),
      ).toBe(true),
    );
  });
});

describe('interaction-bridge：after_spoken 后台注入排队', () => {
  it('后台提问 standalone 在口播期间排队，turn_eos 后发送', async () => {
    const h = await createDelegationHarness({
      router: 'fallback',
      userPrompt: true,
      interaction: { backendInjectionTiming: 'after_spoken' },
      beforeSession: useV4,
    });
    h.ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '我正在处理。' });
    void h.ctx.userPrompt.ask({ taskId: 'task', sessionId: h.sessionId, question: '需要哪个城市？', options: [], multiple: false, allowFreeText: true });
    await vi.waitFor(() => expect(h.events.some((event) => event.type === 'prompt.request')).toBe(true));
    expect(h.outbound.some((event) => event.type === 'input.standalone' && event.origin === 'prompt')).toBe(false);
    h.ctx.o5.handleServerEvent({ type: 'response.spoken.end', reason: 'turn_eos' });
    await vi.waitFor(() => expect(h.outbound.some((event) => event.type === 'input.standalone' && event.origin === 'prompt')).toBe(true));
  });

  it('tool_result 在口播期间排队，spoken.end 后发送', async () => {
    const h = await createDelegationHarness({
      router: 'fallback',
      interaction: { backendInjectionTiming: 'after_spoken' },
      beforeSession: useV4,
    });
    h.ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '请稍等。' });
    h.call('get_current_time', 'deferred_tool', {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.results().some((event) => event.tool_call_id === 'deferred_tool')).toBe(false);
    h.ctx.o5.handleServerEvent({ type: 'response.spoken.end', reason: 'turn_eos' });
    await vi.waitFor(() => expect(h.results().some((event) => event.tool_call_id === 'deferred_tool')).toBe(true));
  });
});
