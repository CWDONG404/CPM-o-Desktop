/**
 * 会话开场预热（interaction.sessionOpenerEnabled / sessionOpenerPrompt）：O5 会话 session.created 后、用户开口前，
 * 自动注入一条 standalone 引子（origin=typed，由方言 codec 包成「当作用户在跟你说话」），让语音模型主动说一句开场白，
 * 缓解「停在 listen 不回复」。纪律：
 * - 开关开 + O5 语音模型（semantic-v4）+ standaloneEnabled 开 + 首个后端会话建立 → 发一次（默认文案 / 自定义文案）；记 session_opener_sent。
 * - 方言不支持（semantic-v3 / realtime-plain）或总开关关 → 不发，记 session_opener_skipped(channel_unsupported)。
 * - gpt-live（支持 standalone 但非 O5 语音模型）→ 不发，记 session_opener_skipped(dialect_excluded)。
 * - 细开关关（sessionOpenerEnabled=false）→ 不发，记 session_opener_skipped(disabled)。
 * - 每会话只注入一次：第二次 session.created（轮换 / 重连）不重发，记 session_opener_skipped(already_fired)。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { InteractionServerMessage, O5ClientEvent } from '@cpmo/protocol';
import { UNIT_PCM16_BYTES } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as wireLedgerPlugin from '../src/plugins/wire-ledger';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import type { LlmClient } from '../src/plugins/brain';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import * as codingAgentPlugin from '../src/plugins/coding-agent';
import { ExecutorService } from '../src/services/executor';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
const V4 = { dialect: 'semantic-v4', systemRefAudioPath: BUILTIN, ttsPromptAudioPath: BUILTIN };
const LIVE = { dialect: 'gpt-live', backendWsUrl: 'wss://live.invalid/v1/live/sessions' };
/** 与 interaction-bridge DEFAULT_SESSION_OPENER_PROMPT 逐字一致（内置默认引子）。 */
const DEFAULT_OPENER = '用户刚刚接通语音，还没开口。请你主动、自然地用一句话简短打招呼，并询问有什么可以帮忙的。保持口语、简短。';
const contexts: Context[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const stubLlm: LlmClient = { chat: async () => ({ content: '好的。', toolCalls: [] }) };
type Standalone = Extract<O5ClientEvent, { type: 'input.standalone' }>;
const standalones = (events: readonly O5ClientEvent[]) => events.filter((event): event is Standalone => event.type === 'input.standalone');

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

/** 只装会话主干（不连真端点）；o5-adapter / interaction config 在插件装载前写入；created !== false 时派发首个 session.created。 */
async function createHarness(
  config: Record<string, unknown>,
  options: { fc?: boolean; created?: boolean; interaction?: Record<string, unknown>; coding?: Record<string, unknown>; surface?: 'coding' | 'cua'; cuaFrame?: string } = {},
) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  // coding 前台插件（给了 coding 配置才装）：开场白在 coding 前台会话里另看 coding-agent.sessionOpenerEnabled
  if (options.coding !== undefined) ctx.plugin(ExecutorService, { workspacesRoot: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-opener-')), 'workspaces') });
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  for (const [key, value] of Object.entries(options.coding ?? {})) ctx.configCenter.set('coding-agent', key, value);
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'wss://203.0.113.10:7029/e/demo/v1/realtime?mode=audio');
  for (const [key, value] of Object.entries(config)) ctx.configCenter.set('o5-adapter', key, value);
  for (const [key, value] of Object.entries(options.interaction ?? {})) ctx.configCenter.set('interaction', key, value);
  ctx.plugin(wireLedgerPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: stubLlm });
  if (options.coding !== undefined) {
    ctx.plugin(userPromptPlugin);
    ctx.plugin(agentRunnerPlugin);
    ctx.plugin(codingAgentPlugin);
  }
  if (options.surface === 'cua') {
    // 假 cua 插件：O5 路线 live 会话 + 视频帧泵；captureVideoFrame 永远截回同一帧（模拟 cua-helper 的真实屏幕帧）。
    const frame = options.cuaFrame ?? Buffer.from([0xff, 0xd8, 0xc0]).toString('base64');
    ctx.provide('cua', {
      warmUp: () => undefined,
      openLiveSession: () => ({ commandId: 'cua-live-test', callTool: async () => ({ ok: true, text: '{}' }), close: () => undefined }),
      captureVideoFrame: async () => frame,
      o5Prompt: () => 'CUA_O5_PROMPT',
    } as never);
  }
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  contexts.push(ctx);
  const messages: InteractionServerMessage[] = [];
  const outbound: O5ClientEvent[] = [];
  ctx.o5.onOutbound((event) => outbound.push(event));
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, ...(options.fc !== undefined ? { fc: options.fc } : {}), ...(options.surface !== undefined ? { surface: options.surface } : {}) } });
  await tick();
  await tick();
  const fireCreated = async (sessionId: string): Promise<void> => {
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: sessionId });
    await tick();
  };
  if (options.created !== false) await fireCreated('stub-sess-1');
  const notes = (type: string): Array<Record<string, unknown>> =>
    (ctx.sqlite.db.prepare('SELECT event_json FROM wire_events WHERE event_type = ? ORDER BY id').all(`bridge.${type}`) as Array<{ event_json: string }>).map(
      (row) => JSON.parse(row.event_json) as Record<string, unknown>,
    );
  return { ctx, duplex, messages, outbound, fireCreated, notes };
}

describe('会话开场预热：session.created 后主动注入一条开场引子', () => {
  it('v4 + 文本通道开 + 首次 created：发一次默认引子（origin=typed，outbound 不带 origin 字段），记 session_opener_sent', async () => {
    const { outbound, notes } = await createHarness({ ...V4, standaloneEnabled: true });
    expect(standalones(outbound)).toEqual([{ type: 'input.standalone', text: DEFAULT_OPENER }]);
    expect(notes('session_opener_sent')).toEqual([expect.objectContaining({ chars: Array.from(DEFAULT_OPENER).length })]);
    expect(notes('session_opener_skipped')).toEqual([]);
  });

  it('coding 前台会话：默认不打招呼（coding-agent.sessionOpenerEnabled 默认关），记 skipped(coding_surface_disabled)；打开就照常发', async () => {
    const off = await createHarness({ ...V4, standaloneEnabled: true }, { coding: {}, surface: 'coding' });
    await tick();
    expect(standalones(off.outbound)).toEqual([]);
    expect(off.notes('session_opener_skipped')).toEqual([expect.objectContaining({ reason: 'coding_surface_disabled' })]);
    const on = await createHarness({ ...V4, standaloneEnabled: true }, { coding: { sessionOpenerEnabled: true }, surface: 'coding' });
    expect(standalones(on.outbound)).toEqual([{ type: 'input.standalone', text: DEFAULT_OPENER }]);
    // session.state 回报发起界面（台账据此标会话、coding 前台只回灌自己的）
    const states = on.messages.filter((message) => message.type === 'session.state');
    expect(states.length).toBeGreaterThan(0);
    expect(states.every((message) => message.type === 'session.state' && message.surface === 'coding')).toBe(true);
  });

  it('原管理界面会话（不带 surface）：coding 前台的开关关着也照常打招呼；session.state 不带 surface', async () => {
    const { outbound, messages } = await createHarness({ ...V4, standaloneEnabled: true }, { coding: {} });
    expect(standalones(outbound)).toEqual([{ type: 'input.standalone', text: DEFAULT_OPENER }]);
    expect(messages.some((message) => message.type === 'session.state' && message.surface !== undefined)).toBe(false);
  });

  it('自定义引子文案：发自定义文案（非默认）', async () => {
    const custom = '你好呀，我在，有什么可以帮你的吗？';
    const { outbound } = await createHarness({ ...V4, standaloneEnabled: true }, { interaction: { sessionOpenerPrompt: custom } });
    expect(standalones(outbound)).toEqual([{ type: 'input.standalone', text: custom }]);
  });

  it('gpt-live + 文本通道开：开场引子是 MiniCPM-o 5.5 语音模型特性，不对 gpt-live 注入，记 skipped(dialect_excluded)', async () => {
    // gpt-live 的就绪 lifecycle(session.created) 由解码服务端 session.started 帧产生（见 wire-dialect-gpt-live）
    const { ctx, outbound, notes } = await createHarness({ ...LIVE, standaloneEnabled: true }, { created: false });
    ctx.o5.ws.dispatch({ type: 'session.started', session: { id: 'live-1' } });
    await tick();
    expect(standalones(outbound)).toEqual([]);
    expect(notes('session_opener_sent')).toEqual([]);
    expect(notes('session_opener_skipped')).toEqual([expect.objectContaining({ reason: 'dialect_excluded' })]);
  });

  it('semantic-v3（方言不支持 standalone）+ 开关开：不发，记 skipped(channel_unsupported)', async () => {
    // 缺省方言已是 semantic-v5（支持 standalone）：显式钉住 semantic-v3 才是本用例要的「方言不支持」场景
    const { outbound, notes } = await createHarness({ dialect: 'semantic-v3', standaloneEnabled: true });
    expect(standalones(outbound)).toEqual([]);
    expect(notes('session_opener_sent')).toEqual([]);
    expect(notes('session_opener_skipped')).toEqual([expect.objectContaining({ reason: 'channel_unsupported' })]);
  });

  it('v4 + standalone 总开关关（默认）：文本通道不可用，不发，记 skipped(channel_unsupported)', async () => {
    const { outbound, notes } = await createHarness({ ...V4 });
    expect(standalones(outbound)).toEqual([]);
    expect(notes('session_opener_skipped')).toEqual([expect.objectContaining({ reason: 'channel_unsupported' })]);
  });

  it('细开关 sessionOpenerEnabled=false（总开关 + 方言都支持）：不发，记 skipped(disabled)', async () => {
    const { outbound, notes } = await createHarness({ ...V4, standaloneEnabled: true }, { interaction: { sessionOpenerEnabled: false } });
    expect(standalones(outbound)).toEqual([]);
    expect(notes('session_opener_sent')).toEqual([]);
    expect(notes('session_opener_skipped')).toEqual([expect.objectContaining({ reason: 'disabled' })]);
  });

  it('第二次 session.created（轮换 / 重连）：不重发，记 skipped(already_fired)', async () => {
    const h = await createHarness({ ...V4, standaloneEnabled: true });
    expect(standalones(h.outbound)).toHaveLength(1);
    await h.fireCreated('stub-sess-2');
    expect(standalones(h.outbound)).toHaveLength(1); // 仍只有首次那一条
    expect(h.notes('session_opener_skipped')).toEqual([expect.objectContaining({ reason: 'already_fired' })]);
  });
});

describe('cua surface（桌宠「指令操作」O5 路线）：浏览器黑帧不覆盖 cua 帧泵的屏幕帧', () => {
  it('surface=cua：O5 的 unit 视频帧只认 cua 帧泵截屏，浏览器发来的 video.frame 一律丢弃', async () => {
    const cuaFrame = Buffer.from([0xff, 0xd8, 0x11, 0x22]).toString('base64');
    const blackFrame = Buffer.from([0x00, 0x00, 0x00]).toString('base64');
    const { ctx, duplex, messages } = await createHarness({ ...V4, standaloneEnabled: false }, { surface: 'cua', cuaFrame });
    await tick(); // 视频帧泵第一拍（captureVideoFrame → lastVideoFrame）落定
    const framed: Array<string[] | undefined> = [];
    ctx.o5.onUnitFramed((unit) => framed.push(unit.input.video_frames));
    // 浏览器侧在 unit 切点前发来的占位黑帧（旧客户端会发）：必须被丢弃，不能顶掉 cua 刚截到的屏幕帧
    duplex.handleClientMessage({ type: 'video.frame', jpeg: blackFrame, source: 'camera' });
    duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64'), seq: 0 });
    await tick();
    await tick();
    expect(framed).toEqual([[cuaFrame]]);
    // session.state 回报发起界面（浏览器据此不再发黑帧）：最后一条带 surface=cua
    const states = messages.filter((message) => message.type === 'session.state');
    expect(states.length).toBeGreaterThan(0);
    expect(states.every((message) => message.type === 'session.state' && message.surface === 'cua')).toBe(true);
  });
});
