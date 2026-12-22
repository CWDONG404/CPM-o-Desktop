/**
 * 接着上次通话（coding 前台，session.start.continueCall）：
 * - renderCallHistory：上一通里 O5 的完整原文（用户 / O5 说的话与思考 / 后台消息 / 工具调用与结果），界面连接错误不进；超出上限留最近的；
 * - 整条链：coding 前台的 session.start 带 continueCall → 新连接 init 的任务段里有上一通（及它接续的更早一通）的原文；
 *   记下接续关系（callChain）、选中会话的「上次通话」改成这一通；原管理界面的会话 / 开关关着 / 那一通不存在时不带。
 * - 画面：coding 前台的视频连接（开始就开着画面 / 通话中开画面换一代连接）才在提示词里加「你能看到什么」。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context } from 'cordis';
import { afterEach, describe, expect, it } from 'vitest';
import type { O5ClientEvent, RotationHost, SessionInitEvent } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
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
import { renderCallHistory } from '../src/plugins/interaction-bridge/call-history';
import type { LlmClient } from '../src/plugins/brain';

const contexts: Context[] = [];
const tmpRoots: string[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const llm: LlmClient = {
  chat: async () => {
    throw new Error('not used');
  },
};

async function setup(): Promise<Context> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-continue-'));
  tmpRoots.push(root);
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'workspaces') });
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  contexts.push(ctx);
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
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
  return ctx;
}

/** 造一通已经结束的电话：sessions 行 + 转写 + 工具调用。 */
function seedCall(ctx: Context, base: number, rows: Array<[role: string, source: string, text: string, meta?: object]>, tools: Array<{ name: string; args: string; result?: string; status?: string }> = []): string {
  const id = ctx.taskSession.create().id;
  const db = ctx.sqlite.db;
  rows.forEach(([role, source, text, meta], index) => {
    db.prepare('INSERT INTO session_transcript (session_id, seq, ts, role, source, text, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      id,
      index,
      base + index * 1_000,
      role,
      source,
      text,
      meta !== undefined ? JSON.stringify(meta) : null,
    );
  });
  tools.forEach((tool, index) => {
    db.prepare('INSERT INTO tool_call_log (session_id, tool_call_id, name, args_raw, result, status, created_at, duration_ms, close_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      id,
      `tc_${index}`,
      tool.name,
      tool.args,
      tool.result ?? null,
      tool.status ?? 'done',
      base + 1_500 + index * 1_000,
      200,
      'result',
    );
  });
  return id;
}

async function startSession(ctx: Context, options: Record<string, unknown>): Promise<{ init: SessionInitEvent; taskText: string; sessionId: string }> {
  const outbound: O5ClientEvent[] = [];
  const off = ctx.o5.onOutbound((event) => outbound.push(event));
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, ...options } } as never);
  await tick();
  await tick();
  off();
  const init = outbound.find((event): event is SessionInitEvent => event.type === 'session.init');
  if (init === undefined) throw new Error('missing session.init');
  const taskText = init.system.segments.map((segment) => (segment.kind === 'text' ? segment.text : '')).join('\n');
  const sessionId = (ctx.sqlite.db.prepare('SELECT id FROM sessions ORDER BY rowid DESC LIMIT 1').get() as { id: string }).id;
  duplex.stop();
  await tick();
  return { init, taskText, sessionId };
}

describe('renderCallHistory', () => {
  it('完整原文按时间顺序：用户 / 思考 / 说的话 / 后台消息 / 工具调用与结果；界面连接错误不进', async () => {
    const ctx = await setup();
    const call = seedCall(
      ctx,
      Date.UTC(2026, 11, 3, 9, 0, 0),
      [
        ['user', 'asr', '帮我看一下这个项目有几个分支'],
        ['think', 'think', '要查代码仓库，转交后台。'],
        ['assistant', 'model', '好，我这就去查。'],
        ['system', 'notice', '【后台提问】要算上远程分支吗？', { promptId: 'p1', kind: 'question' }],
        ['user', 'typed', '算上'],
        ['system', 'notice', '语音模型关闭了会话：upstream_unavailable', { errorKind: 'closed' }],
        ['assistant', 'model', '本地一个，远程七十八个。'],
      ],
      [{ name: 'delegate_task', args: '{"message":"查分支数，含远程"}', result: '本地 1 个，远程 78 个。' }],
    );
    const history = renderCallHistory(ctx.sqlite.db, [call], { maxChars: 10_000, base: 'zh-CN', timezone: 'Asia/Shanghai' });
    expect(history).toMatchObject({ calls: 1, omitted: 0 });
    const text = history.text;
    expect(text.startsWith('[上次通话原文]')).toBe(true);
    expect(text.endsWith('[上次通话原文结束]')).toBe(true);
    expect(text).toContain('—— 一通电话（12/03 17:00:00 开始）——');
    expect(text).toContain('[17:00:00] 用户：帮我看一下这个项目有几个分支');
    expect(text).toContain('你（思考）：要查代码仓库，转交后台。');
    expect(text).toContain('后台消息：【后台提问】要算上远程分支吗？');
    expect(text).toContain('用户（打字）：算上');
    expect(text).toContain('你调用 delegate_task：{"message":"查分支数，含远程"}');
    expect(text).toContain('delegate_task 的结果：本地 1 个，远程 78 个。');
    expect(text).not.toContain('upstream_unavailable');
    // 按时间：工具调用落在 +1.5s（思考 +1s 之后、「好，我这就去查」+2s 之前），结果在调用 200ms 后
    const order = ['用户：帮我看', '你（思考）', '你调用 delegate_task', 'delegate_task 的结果', '你：好，我这就去查', '后台消息：【后台提问】', '用户（打字）', '你：本地一个'];
    const positions = order.map((needle) => text.indexOf(needle));
    expect(positions.every((value) => value >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // 英文会话用英文的框
    expect(renderCallHistory(ctx.sqlite.db, [call], { maxChars: 10_000, base: 'en' }).text).toContain('[Earlier call transcript]');
  });

  it('超出上限：从最早的开始省略（标明条数），留最近的；没有内容 = 空串', async () => {
    const ctx = await setup();
    const rows: Array<[string, string, string]> = Array.from({ length: 40 }, (_, index) => ['user', 'asr', `第 ${index} 句话，${'内容'.repeat(20)}`]);
    const call = seedCall(ctx, Date.UTC(2026, 11, 3, 9, 0, 0), rows);
    const history = renderCallHistory(ctx.sqlite.db, [call], { maxChars: 1_200, base: 'zh-CN' });
    expect(history.text.length).toBeLessThanOrEqual(1_200);
    expect(history.omitted).toBeGreaterThan(0);
    expect(history.lines + history.omitted).toBe(40);
    expect(history.text).toContain(`（更早的 ${history.omitted} 条省略）`);
    expect(history.text).toContain('第 39 句话');
    expect(history.text).not.toContain('第 0 句话');
    const empty = seedCall(ctx, Date.UTC(2026, 11, 3, 10, 0, 0), []);
    expect(renderCallHistory(ctx.sqlite.db, [empty], { maxChars: 1_200, base: 'zh-CN' })).toMatchObject({ text: '', calls: 0 });
  });
});

describe('整条链：coding 前台接着上次通话开口', () => {
  it('init 任务段带上前几通的原文；记下接续链、选中会话的上次通话改成这一通', async () => {
    const ctx = await setup();
    const first = seedCall(ctx, Date.UTC(2026, 11, 3, 8, 0, 0), [['user', 'asr', '最早那通里说的话'], ['assistant', 'model', '最早那通的回答']]);
    const second = seedCall(ctx, Date.UTC(2026, 11, 3, 9, 0, 0), [['user', 'asr', '帮我看一下这个项目有几个分支'], ['assistant', 'model', '本地一个，远程七十八个。']], [
      { name: 'delegate_task', args: '{"message":"查分支数"}', result: '本地 1 个，远程 78 个。' },
    ]);
    // second 是接着 first 开的；一个 coding 会话的上次通话是 second
    ctx.sqlite.db.prepare('INSERT INTO coding_call_links (voice_session_id, continued_from, coding_session_id, created_at) VALUES (?, ?, NULL, ?)').run(second, first, Date.now());
    ctx.sqlite.db
      .prepare(`INSERT INTO coding_sessions (id, profile, cwd, isolation, title, status, turn_count, created_at, updated_at, last_voice_session_id) VALUES ('cs_a', 'claude', '/tmp', 'direct', '查分支', 'idle', 1, 1, 1, ?)`)
      .run(second);

    const { taskText, sessionId } = await startSession(ctx, { surface: 'coding', continueCall: { voiceSessionId: second, codingSessionId: 'cs_a' } });
    expect(taskText).toContain('[上次通话原文]');
    expect(taskText).toContain('最早那通里说的话');
    expect(taskText).toContain('用户：帮我看一下这个项目有几个分支');
    expect(taskText).toContain('delegate_task 的结果：本地 1 个，远程 78 个。');
    expect(taskText.indexOf('最早那通里说的话')).toBeLessThan(taskText.indexOf('帮我看一下这个项目'));
    // 拼在 coding 专用提示词之后
    expect(taskText.indexOf('coding 语音助手')).toBeLessThan(taskText.indexOf('[上次通话原文]'));
    expect(ctx.codingAgent.callChain(sessionId)).toEqual([first, second, sessionId]);
    expect(ctx.codingAgent.getSession('cs_a')?.session.lastVoiceSessionId).toBe(sessionId);
  });

  it('通话中途换连接（会话切换）：新一代 init 仍带上次通话原文，排在本场记忆段之前', async () => {
    const ctx = await setup();
    const call = seedCall(ctx, Date.UTC(2026, 11, 3, 9, 0, 0), [['user', 'asr', '上一通说的话']]);
    const hosts: RotationHost[] = [];
    ctx.interactionBridge.onRotationHost((event) => {
      if (event.type === 'attach') hosts.push(event.host);
    });
    const outbound: O5ClientEvent[] = [];
    ctx.o5.onOutbound((event) => outbound.push(event));
    const duplex = ctx.interactionBridge.createDuplex();
    duplex.start();
    duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, surface: 'coding', continueCall: { voiceSessionId: call } } });
    await tick();
    await tick();
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-1' });
    await tick();
    const host = hosts[0]!;
    const cut = host.cutover('[本场记忆] 刚才聊到分支', { trigger: 'manual' });
    await tick();
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-2' });
    await cut;
    const inits = outbound.filter((event): event is SessionInitEvent => event.type === 'session.init');
    expect(inits).toHaveLength(2);
    const second = inits[1]!.system.segments.map((segment) => (segment.kind === 'text' ? segment.text : '')).join('\n');
    expect(second).toContain('上一通说的话');
    expect(second).toContain('[本场记忆] 刚才聊到分支');
    expect(second.indexOf('[上次通话原文结束]')).toBeLessThan(second.indexOf('[本场记忆]'));
    duplex.stop();
  });

  it('不带：原管理界面的会话、开关关着、那一通不存在', async () => {
    const ctx = await setup();
    const call = seedCall(ctx, Date.UTC(2026, 11, 3, 9, 0, 0), [['user', 'asr', '上一通说的话']]);
    expect((await startSession(ctx, { continueCall: { voiceSessionId: call } })).taskText).not.toContain('上一通说的话');
    ctx.configCenter.set('coding-agent', 'continueCallHistory', false);
    expect((await startSession(ctx, { surface: 'coding', continueCall: { voiceSessionId: call } })).taskText).not.toContain('上一通说的话');
    ctx.configCenter.set('coding-agent', 'continueCallHistory', true);
    const missing = await startSession(ctx, { surface: 'coding', continueCall: { voiceSessionId: 'sess_missing' } });
    expect(missing.taskText).not.toContain('[上次通话原文]');
    expect(ctx.codingAgent.callChain(missing.sessionId)).toEqual([missing.sessionId]);
    expect((await startSession(ctx, { surface: 'coding', continueCall: { voiceSessionId: call } })).taskText).toContain('上一通说的话');
  });

  it('desktop 前台带 surface=desktop 时也能接着上一通', async () => {
    const ctx = await setup();
    const call = seedCall(ctx, Date.UTC(2026, 11, 3, 9, 0, 0), [['user', 'asr', 'desktop 上一通说的话']]);
    expect((await startSession(ctx, { surface: 'desktop', continueCall: { voiceSessionId: call } })).taskText).toContain('desktop 上一通说的话');
  });

  it('desktop 连续接续时沿整条通话链带入更早的原文', async () => {
    const ctx = await setup();
    const first = seedCall(ctx, Date.UTC(2026, 11, 3, 9, 0, 0), [['user', 'asr', '第一通健身计划'], ['assistant', 'model', '第一通里的哑铃深蹲']]);
    const second = await startSession(ctx, { surface: 'desktop', continueCall: { voiceSessionId: first } });
    const third = await startSession(ctx, { surface: 'desktop', continueCall: { voiceSessionId: second.sessionId } });
    expect(third.taskText).toContain('第一通健身计划');
    expect(third.taskText).toContain('第一通里的哑铃深蹲');
    expect(ctx.codingAgent.callChain(third.sessionId)).toEqual([first, second.sessionId, third.sessionId]);
  });
});

describe('coding 前台开着画面（视频连接）', () => {
  it('视频连接才加「你能看到什么」一段；纯语音、原管理界面的视频会话不加', async () => {
    const ctx = await setup();
    const video = await startSession(ctx, { surface: 'coding', video: true });
    expect(video.taskText).toContain('【你能看到什么】');
    expect(video.taskText).toContain('coding agent 看不到画面');
    // 有拍照工具（默认）：先用 take_photo 拍下来随委派交过去；关了拍照：写进 message
    expect(video.taskText).toContain('先用 take_photo 拍下来，照片会随你的委派交给它');
    expect(video.taskText.indexOf('coding 语音助手')).toBeLessThan(video.taskText.indexOf('【你能看到什么】'));
    expect((await startSession(ctx, { surface: 'coding', video: false })).taskText).not.toContain('【你能看到什么】');
    expect((await startSession(ctx, { video: true })).taskText).not.toContain('【你能看到什么】');
    const en = await startSession(ctx, { surface: 'coding', video: true, locale: 'en-US' });
    expect(en.taskText).toContain('[What you can see]');
    expect(en.taskText).toContain('first capture it with take_photo');
    ctx.configCenter.set('coding-agent', 'photoTool', false);
    const noPhoto = await startSession(ctx, { surface: 'coding', video: true });
    expect(noPhoto.taskText).toContain('把相关的内容写进 message');
    expect(noPhoto.taskText).not.toContain('take_photo');
  });

  it('通话中途开画面（media.video.on → 换一代视频连接）：新一代 init 带上这一段', async () => {
    const ctx = await setup();
    const hosts: RotationHost[] = [];
    ctx.interactionBridge.onRotationHost((event) => {
      if (event.type === 'attach') hosts.push(event.host);
    });
    const outbound: O5ClientEvent[] = [];
    ctx.o5.onOutbound((event) => outbound.push(event));
    const duplex = ctx.interactionBridge.createDuplex();
    duplex.start();
    duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, surface: 'coding', video: false } });
    await tick();
    await tick();
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-1' });
    await tick();
    const cut = hosts[0]!.cutover('', { trigger: 'media', mediaMode: 'video' });
    await tick();
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-2' });
    await cut;
    const inits = outbound.filter((event): event is SessionInitEvent => event.type === 'session.init');
    expect(inits).toHaveLength(2);
    const text = (init: SessionInitEvent): string => init.system.segments.map((segment) => (segment.kind === 'text' ? segment.text : '')).join('\n');
    expect(text(inits[0]!)).not.toContain('【你能看到什么】');
    expect(text(inits[1]!)).toContain('【你能看到什么】');
    duplex.stop();
  });
});
