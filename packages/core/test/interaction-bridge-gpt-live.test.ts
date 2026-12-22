/**
 * interaction-bridge × gpt-live 方言（按 o5-adapter 方言能力分支，bridge 里不比方言名）：
 * - init：工具面不下发、任务段不拼工具提示 / 委派协议、残留 O5 配方不混进来；提示词预览与真实 init 同口径；
 * - 委派：tool_call.done(delegate_task) → brain → 回填不包口播指令、不起开口兜底；
 * - 打断：发 input.interrupt，下一拍不带 force_listen；
 * - 视频意图 → 纯语音 + session.rotation{failed, trigger:media} 提示；中途 media.video.on 同样拒绝；
 * - 会话切换：不挂 RotationHost；键入文字走 standalone（origin 缺省 typed），文本通道可用。
 * 连接由测试注入（不真连）；下行事件经 ctx.o5.handleServerEvent 注入。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { UNIT_PCM16_BYTES, type InteractionServerMessage, type O5ClientEvent, type SessionInitEvent } from '@cpmo/protocol';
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

const contexts: Context[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const CONCLUSION = '明天北京晴，适合出门。';
const stubLlm: LlmClient = { chat: async () => ({ content: CONCLUSION, toolCalls: [] }) };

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

async function createHarness(options: { video?: boolean } = {}) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'wss://live.invalid/v1/live/sessions');
  ctx.configCenter.set('o5-adapter', 'dialect', 'gpt-live');
  ctx.configCenter.set('o5-adapter', 'standaloneEnabled', true); // 文本通道用例：总开关打开（默认关）
  // 切到 gpt-live 之前用过 O5 留下的配方：不得混进 init
  ctx.configCenter.set('o5-adapter', 'systemSegments', ['<MiniCPM-o 5.5 训练壳>']);
  ctx.configCenter.set('o5-adapter', 'systemRefAudioPath', '/srv/ref06.wav');
  ctx.configCenter.set('o5-adapter', 'ttsPromptAudioPath', '/srv/ref06.wav');
  ctx.configCenter.set('interaction', 'speakNudgeMaxAttempts', 2);
  ctx.plugin(metricsPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: stubLlm });
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  contexts.push(ctx);
  const rotationEvents: string[] = [];
  ctx.interactionBridge.onRotationHost((event) => rotationEvents.push(event.type));
  const messages: InteractionServerMessage[] = [];
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  // init 在 session.start 里同步入 outbox：先挂 adapter 级观测口（跨 resetTransport 存活）
  const outbound: O5ClientEvent[] = [];
  ctx.o5.onOutbound((event) => outbound.push(event));
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, ...(options.video !== undefined ? { video: options.video } : {}) } });
  await tick();
  await tick();
  return { ctx, duplex, messages, outbound, rotationEvents };
}

const states = (messages: InteractionServerMessage[]) =>
  messages.filter((m): m is Extract<InteractionServerMessage, { type: 'session.state' }> => m.type === 'session.state');

describe('interaction-bridge × gpt-live', () => {
  it('init：无工具面、任务段不拼工具提示 / 固定委派协议，MiniCPM-o 5.5 配方不混入；预览与 init 同口径；文本通道可用', async () => {
    const { ctx, messages, outbound } = await createHarness();
    const init = outbound.find((event): event is SessionInitEvent => event.type === 'session.init');
    expect(init).toBeDefined();
    expect(init!.system.tools).toEqual([]);
    expect(init!.system.segments.every((segment) => segment.kind === 'text')).toBe(true);
    const text = init!.system.segments.map((segment) => (segment.kind === 'text' ? segment.text : '')).join('');
    expect(text).not.toContain('MiniCPM-o 5.5 训练壳');
    expect(text).not.toContain('[委派协议');
    expect(text).not.toContain('当前启用工具路由');
    expect(init!.tts_prompt_audio).toBeUndefined();
    const preview = ctx.interactionBridge.previewForegroundPrompt({});
    expect(preview.enabledTools).toEqual(['delegate_task']);
    expect(preview.generatedToolHints).toBe('');
    expect(preview.policySegments).toEqual([]);
    expect(states(messages).at(-1)).toMatchObject({ active: true, textChannel: true, mediaMode: 'audio' });
  });

  it('委派：delegate_task → brain → 回填原文（不包口播指令），且不起 force_listen 开口兜底', async () => {
    const { ctx, duplex, outbound } = await createHarness();
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'item_live_1',
      name: 'delegate_task',
      args_raw: JSON.stringify({ message: '帮我查明天北京天气' }),
    });
    await waitFor(() => outbound.some((event) => event.type === 'input.tool_result'));
    const result = outbound.find((event): event is Extract<O5ClientEvent, { type: 'input.tool_result' }> => event.type === 'input.tool_result')!;
    expect(result.tool_call_id).toBe('item_live_1');
    expect(result.result).toContain(CONCLUSION);
    expect(result.result).not.toContain('请立即用一句话');
    await new Promise((resolve) => setTimeout(resolve, 3_200)); // 超过 speakNudgeTimeoutMs 默认值（3s）
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64'), seq: 0 });
    const units = outbound.filter((event): event is Extract<O5ClientEvent, { type: 'input.append' }> => event.type === 'input.append');
    expect(units.length).toBeGreaterThan(0);
    expect(units.every((unit) => unit.input.force_listen !== true)).toBe(true);
  }, 10_000);

  it('打断：发 input.interrupt（编码成「立刻停下」指示），下一拍 unit 不带 force_listen', async () => {
    const { duplex, outbound, messages } = await createHarness();
    duplex.handleClientMessage({ type: 'control', action: 'interrupt' });
    expect(outbound.filter((event) => event.type === 'input.interrupt')).toHaveLength(1);
    expect(states(messages).at(-1)?.interrupted).toBe(true);
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64'), seq: 0 });
    const unit = outbound.find((event): event is Extract<O5ClientEvent, { type: 'input.append' }> => event.type === 'input.append');
    expect(unit?.input.force_listen).toBeUndefined();
  });

  it('视频意图 → 按纯语音建连并提示；中途 media.video.on 同样如实拒绝；不挂 RotationHost', async () => {
    const { duplex, messages, rotationEvents } = await createHarness({ video: true });
    expect(states(messages).find((state) => state.active)?.mediaMode).toBe('audio');
    const notices = () =>
      messages.filter((m): m is Extract<InteractionServerMessage, { type: 'session.rotation' }> => m.type === 'session.rotation');
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatchObject({ phase: 'failed', trigger: 'media', mediaMode: 'video' });
    expect(notices()[0]!.error).toContain('不支持视频');
    duplex.handleClientMessage({ type: 'control', action: 'media.video.on' });
    await waitFor(() => notices().length === 2);
    expect(rotationEvents).toEqual([]);
  });

  it('键入文字 → input.standalone（origin 缺省 = typed）', async () => {
    const { duplex, outbound } = await createHarness();
    duplex.handleClientMessage({ type: 'text.input', text: '顺便看看后天' });
    await tick();
    expect(outbound.find((event) => event.type === 'input.standalone')).toEqual({ type: 'input.standalone', text: '顺便看看后天' });
  });
});
