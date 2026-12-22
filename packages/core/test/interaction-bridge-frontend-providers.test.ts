/**
 * interaction-bridge × 第三方前台模型 provider（gemini-live / qwen-omni-realtime；按方言能力分支）：
 * - init：工具面照常下发（前台模型自己调工具）、任务段带工具路由 / 委派纪律，但不拼 O5 训练协议段（[前台协议]）与 O5 配方；
 * - 委派：tool_call.done(delegate_task) → brain → 回填（与 O5 同口径包口播指令），不起 force_listen 开口兜底；
 * - 打断：发 input.interrupt，下一拍 unit 不带 force_listen；视频意图 → 纯语音。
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

async function createHarness(dialect: string, options: { video?: boolean } = {}) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'wss://provider.invalid/v1/realtime');
  ctx.configCenter.set('o5-adapter', 'dialect', dialect);
  // 切到第三方 provider 之前用过 O5 留下的配方：不得混进 init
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

describe.each([
  ['gemini-live', false],
  ['qwen-omni-realtime', false],
  ['moss-live', true],
] as const)('interaction-bridge × %s', (dialect, videoSupported) => {
  it('init：下发工具面与工具提示，不混入 MiniCPM-o 5.5 训练协议段 / 配方', async () => {
    const { ctx, outbound } = await createHarness(dialect);
    const init = outbound.find((event): event is SessionInitEvent => event.type === 'session.init');
    expect(init).toBeDefined();
    const names = init!.system.tools.map((tool) => tool.function.name);
    expect(names).toContain('delegate_task');
    expect(names.length).toBeGreaterThan(1);
    expect(init!.system.segments.every((segment) => segment.kind === 'text')).toBe(true);
    const text = init!.system.segments.map((segment) => (segment.kind === 'text' ? segment.text : '')).join('');
    expect(text).not.toContain('MiniCPM-o 5.5 训练壳');
    expect(text).not.toContain('[前台协议');
    expect(init!.tts_prompt_audio).toBeUndefined();
    const preview = ctx.interactionBridge.previewForegroundPrompt({});
    expect(preview.enabledTools).toEqual(names);
  });

  it('委派：delegate_task → brain → 回填到同一 tool_call_id；不起 force_listen 开口兜底', async () => {
    const { ctx, duplex, outbound } = await createHarness(dialect);
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'call_p1',
      name: 'delegate_task',
      args_raw: JSON.stringify({ message: '帮我查明天北京天气' }),
    });
    await waitFor(() => outbound.some((event) => event.type === 'input.tool_result'));
    const result = outbound.find((event): event is Extract<O5ClientEvent, { type: 'input.tool_result' }> => event.type === 'input.tool_result')!;
    expect(result.tool_call_id).toBe('call_p1');
    expect(result.result).toContain(CONCLUSION);
    await new Promise((resolve) => setTimeout(resolve, 3_200)); // 超过 speakNudgeTimeoutMs 默认值（3s）
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64'), seq: 0 });
    const units = outbound.filter((event): event is Extract<O5ClientEvent, { type: 'input.append' }> => event.type === 'input.append');
    expect(units.length).toBeGreaterThan(0);
    expect(units.every((unit) => unit.input.force_listen !== true)).toBe(true);
  }, 10_000);

  it('打断：发 input.interrupt，下一拍 unit 不带 force_listen；视频意图按纯语音', async () => {
    const { duplex, outbound, messages } = await createHarness(dialect, { video: true });
    // MOSS-Live 保留 tagged-v1 视频输入；Gemini / Qwen 只接音频
    expect(states(messages).find((state) => state.active)?.mediaMode).toBe(videoSupported ? 'video' : 'audio');
    duplex.handleClientMessage({ type: 'control', action: 'interrupt' });
    expect(outbound.filter((event) => event.type === 'input.interrupt')).toHaveLength(1);
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64'), seq: 0 });
    const unit = outbound.find((event): event is Extract<O5ClientEvent, { type: 'input.append' }> => event.type === 'input.append');
    expect(unit?.input.force_listen).toBeUndefined();
  });
});
