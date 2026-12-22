/**
 * 会话转写（session_transcript）：
 * - 聚合器（纯逻辑）：助手口播一回合一行（lane 离开 speak 收束）、用户语音识别分段合并、键入一条一行、
 *   思考轨 begin→end 一行、打断标记、系统提示去重、超长分行、无关帧零开销；
 * - 集成：interaction-bridge 下行发射口 → 插件按 core 会话 id（sess_*）落库，会话收尾收束残段，
 *   回放网关按行 id 翻页（next 语义）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { UNIT_PCM16_BYTES, type InteractionServerMessage } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import { createSessionReplayGateway } from '../src/services/session-replay';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as turnTracePlugin from '../src/plugins/turn-trace';
import * as transcriptPlugin from '../src/plugins/session-transcript';
import * as foregroundMemoryPlugin from '../src/plugins/foreground-memory';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import { TranscriptAggregator, type TranscriptRowDraft } from '../src/plugins/session-transcript';

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});
const tick = () => new Promise((resolve) => setImmediate(resolve));

function harness(turnId?: () => string | undefined): { agg: TranscriptAggregator; rows: TranscriptRowDraft[]; clock: { now: number } } {
  const rows: TranscriptRowDraft[] = [];
  const clock = { now: 1_000 };
  const agg = new TranscriptAggregator({ sink: (row) => rows.push(row), now: () => clock.now, ...(turnId !== undefined ? { turnId } : {}) });
  return { agg, rows, clock };
}

describe('转写聚合器', () => {
  it('助手口播：增量拼成一行，lane 离开 speak 才收束；unitIndex 取段首所在拍、turnId 取段首回合', () => {
    let turn: string | undefined = 'turn_a';
    const { agg, rows, clock } = harness(() => turn);
    agg.observe({ type: 'unit.tick', unitIndex: 7, lane: 'listen', ts: 0 });
    agg.observe({ type: 'transcript.delta', role: 'assistant', text: '明天' });
    clock.now = 1_200;
    agg.observe({ type: 'transcript.delta', role: 'assistant', text: '北京晴。' });
    agg.observe({ type: 'unit.tick', unitIndex: 8, lane: 'speak', ts: 0 });
    agg.observe({ type: 'unit.tick', unitIndex: 9, lane: 'tool_call', ts: 0 }); // 口播中的工具调用拍不收束
    expect(rows).toEqual([]);
    turn = 'turn_b';
    agg.observe({ type: 'unit.tick', unitIndex: 10, lane: 'listen', ts: 0 });
    expect(rows).toEqual([
      { ts: 1_000, role: 'assistant', source: 'model', text: '明天北京晴。', unitIndex: 7, turnId: 'turn_a', meta: { endTs: 1_200 } },
    ]);
  });

  it('用户：语音识别相邻分段合并（中文直连、英文补空格），模型开口即收束；键入一条一行', () => {
    const { agg, rows, clock } = harness();
    agg.observe({ type: 'transcript.delta', role: 'user', text: '帮我查', source: 'asr' });
    clock.now = 2_000;
    agg.observe({ type: 'transcript.delta', role: 'user', text: '天气', source: 'asr' });
    agg.observe({ type: 'transcript.delta', role: 'user', text: 'in Beijing', source: 'asr' });
    agg.observe({ type: 'transcript.delta', role: 'user', text: 'tomorrow', source: 'asr' });
    expect(rows).toEqual([]);
    agg.observe({ type: 'transcript.delta', role: 'assistant', text: '好的' });
    expect(rows[0]).toMatchObject({ role: 'user', source: 'asr', text: '帮我查天气in Beijing tomorrow', meta: { segments: 4 } });
    agg.observe({ type: 'transcript.delta', role: 'user', text: '再查上海', source: 'typed' });
    expect(rows.map((row) => [row.role, row.source, row.text])).toEqual([
      ['user', 'asr', '帮我查天气in Beijing tomorrow'],
      ['assistant', 'model', '好的'],
      ['user', 'typed', '再查上海'],
    ]);
  });

  it('语音识别间隔超过 10 秒不合并；缺省 source 按语音识别', () => {
    const { agg, rows, clock } = harness();
    agg.observe({ type: 'transcript.delta', role: 'user', text: '第一句' });
    clock.now += 10_001;
    agg.observe({ type: 'transcript.delta', role: 'user', text: '第二句' });
    agg.flushAll();
    expect(rows.map((row) => [row.source, row.text])).toEqual([
      ['asr', '第一句'],
      ['asr', '第二句'],
    ]);
  });

  it('思考轨：begin→delta→end 一行；缺 end 被下一个 begin 收束并标 unterminated；空思考不落', () => {
    const { agg, rows } = harness();
    agg.observe({ type: 'transcript.think', phase: 'begin', text: '' });
    agg.observe({ type: 'transcript.think', phase: 'delta', text: '用户想' });
    agg.observe({ type: 'transcript.think', phase: 'delta', text: '知道天气' });
    agg.observe({ type: 'transcript.think', phase: 'end', text: '' });
    agg.observe({ type: 'transcript.think', phase: 'begin', text: '再想' });
    agg.observe({ type: 'transcript.think', phase: 'begin', text: '' });
    agg.observe({ type: 'transcript.think', phase: 'end', text: '' });
    expect(rows.map((row) => [row.role, row.source, row.text, row.meta?.unterminated])).toEqual([
      ['think', 'think', '用户想知道天气', undefined],
      ['think', 'think', '再想', true],
    ]);
  });

  it('打断收束口播并标 interrupted；报错与授权请求各落一条系统提示（同一报错只记一次）', () => {
    const { agg, rows } = harness();
    agg.observe({ type: 'transcript.delta', role: 'assistant', text: '我正在说' });
    agg.observe({ type: 'session.state', active: true, muted: false, interrupted: true });
    agg.observe({ type: 'session.state', active: false, muted: false, error: '连接已断开', errorKind: 'closed' });
    agg.observe({ type: 'session.state', active: false, muted: false, error: '连接已断开', errorKind: 'closed' });
    agg.observe({
      type: 'prompt.request',
      prompt: { kind: 'authorize', id: 'p1', taskId: 'task_1', action: '执行 shell：ls', toolName: 'shell' },
    });
    // 子智能体审批卡的突出提示也进转写（在参数摘要之前）
    agg.observe({
      type: 'prompt.request',
      prompt: { kind: 'authorize', id: 'p2', taskId: 'task_1', notice: '越出工作区：/etc/hosts', action: '执行 run_agent:claude:Write：file_path=/etc/hosts', toolName: 'run_agent:claude:Write' },
    });
    expect(rows.map((row) => [row.role, row.source, row.text])).toEqual([
      ['assistant', 'model', '我正在说'],
      ['system', 'notice', '连接已断开'],
      ['system', 'notice', '【授权请求】执行 shell：ls'],
      ['system', 'notice', '【授权请求】越出工作区：/etc/hosts；执行 run_agent:claude:Write：file_path=/etc/hosts'],
    ]);
    expect(rows[0]!.meta).toMatchObject({ interrupted: true });
    expect(rows[1]!.meta).toMatchObject({ errorKind: 'closed' });
    expect(rows[2]!.meta).toMatchObject({ promptId: 'p1', kind: 'authorize', taskId: 'task_1' });
  });

  it('超长口播按 16000 字分行；音频等无关帧不产生任何行；flushAll 按段首时刻先后落库', () => {
    const { agg, rows, clock } = harness();
    agg.observe({ type: 'audio.out', pcm: 'AAAA' });
    agg.observe({ type: 'delegation.update', delegationId: 't', status: 'running', summary: 's', ts: 0 });
    expect(rows).toEqual([]);
    agg.observe({ type: 'transcript.delta', role: 'assistant', text: '长'.repeat(16_000) });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.meta).toMatchObject({ truncated: true });
    clock.now = 5_000;
    agg.observe({ type: 'transcript.think', phase: 'begin', text: '后开的思考' });
    clock.now = 4_000;
    agg.observe({ type: 'transcript.delta', role: 'assistant', text: '续' });
    agg.flushAll();
    expect(rows.slice(1).map((row) => row.text)).toEqual(['续', '后开的思考']);
  });
});

describe('语音识别晚到（真实帧复现：「好，我帮你做一个」/ 用户的话 / 「接宝物的游戏。」）', () => {
  it('识别结果不切开助手正在说的话；用户行时刻取录音段起点，排在回答之前', () => {
    const { agg, rows, clock } = harness();
    agg.observe({ type: 'unit.tick', unitIndex: 3, lane: 'listen', ts: 0 });
    clock.now = 2_500;
    agg.observe({ type: 'unit.tick', unitIndex: 4, lane: 'speak', ts: 0 });
    agg.observe({ type: 'transcript.delta', role: 'assistant', text: '好，我帮你做一个' });
    clock.now = 3_000; // 用户 1.0s 开口的那段话，识别结果这时才到
    agg.observe({ type: 'transcript.delta', role: 'user', source: 'asr', text: '帮我做一个接宝物的游戏', startedAt: 1_000, unitIndex: 1 });
    clock.now = 3_200;
    agg.observe({ type: 'transcript.delta', role: 'assistant', text: '接宝物的游戏。' });
    clock.now = 4_000;
    agg.observe({ type: 'unit.tick', unitIndex: 6, lane: 'listen', ts: 0 });
    expect(rows).toEqual([
      { ts: 1_000, role: 'user', source: 'asr', text: '帮我做一个接宝物的游戏', unitIndex: 1, meta: { segments: 1, endTs: 3_000 } },
      { ts: 2_500, role: 'assistant', source: 'model', text: '好，我帮你做一个接宝物的游戏。', unitIndex: 4, meta: { endTs: 3_200 } },
    ]);
    // 回放按时刻排：用户的话在前
    expect([...rows].sort((a, b) => a.ts - b.ts).map((row) => row.role)).toEqual(['user', 'assistant']);
  });

  it('拿不到录音段起点时用到达时间；助手的话照样不被切开；键入文字仍收束助手段', () => {
    const { agg, rows, clock } = harness();
    agg.observe({ type: 'transcript.delta', role: 'assistant', text: '前半句' });
    clock.now = 1_500;
    agg.observe({ type: 'transcript.delta', role: 'user', source: 'asr', text: '晚到的识别' });
    clock.now = 1_600;
    agg.observe({ type: 'transcript.delta', role: 'assistant', text: '后半句。' });
    clock.now = 2_000;
    agg.observe({ type: 'transcript.delta', role: 'user', source: 'typed', text: '打字插话' });
    expect(rows.map((row) => [row.ts, row.role, row.text])).toEqual([
      [1_500, 'user', '晚到的识别'],
      [1_000, 'assistant', '前半句后半句。'],
      [2_000, 'user', '打字插话'],
    ]);
  });

  it('同一用户段合并的多条识别结果：段首取最早的录音段起点', () => {
    const { agg, rows, clock } = harness();
    clock.now = 5_000;
    agg.observe({ type: 'transcript.delta', role: 'user', source: 'asr', text: '后一句', startedAt: 3_000 });
    clock.now = 5_100;
    agg.observe({ type: 'transcript.delta', role: 'user', source: 'asr', text: '先说的一句', startedAt: 1_000 });
    agg.flushAll();
    expect(rows).toEqual([{ ts: 1_000, role: 'user', source: 'asr', text: '后一句先说的一句', meta: { segments: 2, endTs: 5_100 } }]);
  });
});

describe('语音识别帧补录音段起点（插件）', () => {
  it('按会话 + 识别文本找录音段：时刻 = 录音段起点、拍号 = 起拍；同一句话说两遍各认领各的；找不到用到达时间', async () => {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(transcriptPlugin);
    await ctx.start();
    contexts.push(ctx);
    const insert = ctx.sqlite.db.prepare(
      `INSERT INTO utterances (id, session_id, role, started_at, duration_ms, audio_path, text, text_source, unit_from, unit_to, created_at)
       VALUES (?, ?, 'user', ?, 1000, '', ?, 'asr', ?, ?, ?)`,
    );
    insert.run('utt_early', 'sess_asr', 1_000, '好的', 3, 4, 2_000);
    insert.run('utt_late', 'sess_asr', 9_000, '好的', 11, 12, 10_000);
    insert.run('utt_other', 'sess_other', 20_000, '好的', 30, 31, 21_000); // 别的会话同一句：不认
    const center = ctx.sessionTranscript;
    const before = Date.now();
    center.observe('sess_asr', { type: 'transcript.delta', role: 'user', source: 'asr', text: '好的' });
    center.observe('sess_asr', { type: 'transcript.delta', role: 'assistant', text: '嗯' });
    center.observe('sess_asr', { type: 'transcript.delta', role: 'user', source: 'asr', text: '好的' });
    center.observe('sess_asr', { type: 'transcript.delta', role: 'assistant', text: '收到' });
    center.observe('sess_asr', { type: 'transcript.delta', role: 'user', source: 'asr', text: '没有录音段的一句' });
    center.endSession('sess_asr');
    const users = center.list('sess_asr').filter((row) => row.role === 'user');
    expect(users.slice(0, 2).map((row) => [row.text, row.ts, row.unitIndex])).toEqual([
      ['好的', 9_000, 11], // 最近一段先认领
      ['好的', 1_000, 3], // 已认领的跳过
    ]);
    expect(users[2]).toMatchObject({ text: '没有录音段的一句' });
    expect(users[2]!.ts).toBeGreaterThanOrEqual(before);
    // 助手的话没被识别结果切开
    expect(center.list('sess_asr').filter((row) => row.role === 'assistant').map((row) => row.text)).toEqual(['嗯收到']);
  });
});

describe('会话转写落库（interaction-bridge 集成）', () => {
  it('键入 / 口播 / 思考按 core 会话 id 落库；会话收尾收束残段；回放网关按行 id 翻页', async () => {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(ContentBlockStore);
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    await ctx.start();
    ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
    ctx.plugin(forkPlugin);
    ctx.plugin(taskSessionPlugin);
    ctx.plugin(o5AdapterPlugin);
    ctx.plugin(brainPlugin, { llm: { chat: async () => ({ content: '好', toolCalls: [] }) } });
    ctx.plugin(turnTracePlugin);
    ctx.plugin(transcriptPlugin);
    ctx.plugin(bridgePlugin, { connect: async () => {} });
    const compactInputs: foregroundMemoryPlugin.CompactInput[] = [];
    ctx.plugin(foregroundMemoryPlugin, {
      autoStart: false,
      compressor: { compress: async (input: foregroundMemoryPlugin.CompactInput) => { compactInputs.push(input); return { schemaVersion: 1, summary: '会话摘要', events: [{ id: null, kind: 'episode', title: '会话', summary: '会话摘要', status: 'unknown', time: null, participants: [], legacySource: false, sources: input.records.map((r) => ({ recordId: r.id, start: r.offset, end: r.offset + r.text.length })) }] }; } },
    });
    await tick();
    contexts.push(ctx);

    const messages: InteractionServerMessage[] = [];
    const duplex = ctx.interactionBridge.createDuplex();
    duplex.onMessage((message) => messages.push(message));
    duplex.start();
    duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, memoryNamespace: 'conversation-test' } });
    await tick();
    await tick();
    const sessionId = (messages.find((m) => m.type === 'session.state' && m.sessionId !== undefined) as { sessionId: string })
      .sessionId;
    expect(sessionId).toMatch(/^sess_/);
    expect(ctx.foregroundMemory.get(sessionId, 'conversation-test')?.version).toBe(0);

    duplex.handleClientMessage({ type: 'text.input', text: '你好呀' });
    expect(messages.some((m) => m.type === 'transcript.delta' && m.role === 'user' && m.source === 'typed')).toBe(true);
    const unit = Buffer.alloc(UNIT_PCM16_BYTES).toString('base64');
    const pushUnit = async (seq: number): Promise<void> => {
      duplex.handleClientMessage({ type: 'audio.chunk', pcm16: unit, seq });
      await tick();
      await tick();
    };
    await pushUnit(0); // listen 拍
    ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '你好，' });
    ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '我在。' });
    await pushUnit(1); // speak 拍：不收束
    ctx.o5.handleServerEvent({ type: 'response.spoken.end', reason: 'turn_eos' });
    await pushUnit(2); // listen 拍：口播收束
    expect(messages.filter((m) => m.type === 'unit.tick').map((m) => (m as { lane: string }).lane)).toEqual([
      'listen',
      'speak',
      'listen',
    ]);
    // 思考帧（由打断线解码转发；此处直接喂插件，验证按 type 识别）
    ctx.sessionTranscript.observe(sessionId, { type: 'transcript.think', phase: 'begin', text: '' });
    ctx.sessionTranscript.observe(sessionId, { type: 'transcript.think', phase: 'delta', text: '想一想' });
    ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '最后一句' }); // 会话结束前未收束
    duplex.stop();
    expect(ctx.foregroundMemory.get(sessionId, 'conversation-test')?.closed).toBe(true);
    await ctx.foregroundMemory.tick();
    expect(compactInputs[0]?.records.map((row) => row.text)).toEqual(['你好呀', '你好，我在。', '最后一句']);
    expect(ctx.foregroundMemory.get(sessionId, 'conversation-test')?.version).toBe(1);

    const replay = createSessionReplayGateway(ctx);
    const page = replay.transcript(sessionId);
    expect(page.items.map((item) => [item.seq, item.role, item.source, item.text])).toEqual([
      [1, 'user', 'typed', '你好呀'],
      [2, 'assistant', 'model', '你好，我在。'],
      [3, 'think', 'think', '想一想'],
      [4, 'assistant', 'model', '最后一句'],
    ]);
    expect(page.items[1]!.unitIndex).toBeTypeOf('number');
    expect(page.next).toBe(page.items[3]!.id);
    const second = replay.transcript(sessionId, page.items[1]!.id, 1);
    expect(second.items.map((item) => item.seq)).toEqual([3]);
    expect(second.next).toBe(page.items[2]!.id);
    expect(replay.transcript(sessionId, page.next)).toEqual({ sessionId, items: [], next: page.next });
    expect(replay.transcript('sess_nope').items).toEqual([]);
  });
});
