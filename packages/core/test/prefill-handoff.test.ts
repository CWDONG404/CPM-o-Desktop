import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { WebSocketServer, type WebSocket } from 'ws';
import { UNIT_PCM16_BYTES, type InteractionServerMessage } from '@cpmo/protocol';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as config from '../src/plugins/config-center';
import * as fork from '../src/plugins/fork';
import * as task from '../src/plugins/task-session';
import * as o5 from '../src/plugins/o5-adapter';
import * as brain from '../src/plugins/brain';
import * as bridge from '../src/plugins/interaction-bridge';
import * as transcript from '../src/plugins/session-transcript';
import * as memory from '../src/plugins/foreground-memory';
import { HandoffResults } from '../src/plugins/interaction-bridge/handoff-results';
import { renderHandoffDelta } from '../src/plugins/interaction-bridge/handoff-delta';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10));
async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!condition()) { if (Date.now() > deadline) throw new Error('condition timeout'); await tick(); }
}

async function harness(options: { standalone?: boolean } = {}) {
  const server = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => server.on('listening', resolve));
  const sockets: WebSocket[] = [];
  const frames: Array<Array<any>> = [];
  const pending: string[][] = [];
  let autoCommit = true;
  server.on('connection', (ws) => {
    const n = sockets.push(ws) - 1; frames[n] = []; pending[n] = [];
    ws.send(JSON.stringify({ type: 'session.queue_done' }));
    ws.on('message', (raw) => {
      const frame = JSON.parse(String(raw)); frames[n]!.push(frame);
      if (frame.type === 'session.init' && n === 0) ws.send(JSON.stringify({ type: 'session.created', session_id: 'active' }));
      if (frame.type === 'input.standalone_event') pending[n]!.push(frame.event_id);
      if (frame.type === 'input.append' && autoCommit) commit(n, frame.input.input_id);
      if (frame.type === 'session.close') { ws.send(JSON.stringify({ type: 'session.closed', reason: 'client_closed' })); ws.close(); }
    });
  });
  function send(n: number, frame: unknown) { sockets[n]!.send(JSON.stringify(frame)); }
  function commit(n: number, id: string) {
    const index = Number(id.slice(5)) - 1;
    send(n, { type: 'response.unit.started', input_id: id, unit_index: index, tool_events: [],
      standalone_events: pending[n]!.splice(0).map((event_id) => ({ event_id })) });
    send(n, { type: 'response.spoken.end', unit_index: index, reason: 'listen' });
    send(n, { type: 'response.unit.committed', unit_index: index });
  }
  cleanups.push(async () => { sockets.forEach((ws) => ws.terminate()); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: ':memory:' }); ctx.plugin(AgentBusService); ctx.plugin(config);
  await ctx.start(); cleanups.push(() => ctx.stop());
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', `ws://127.0.0.1:${(server.address() as { port: number }).port}/v1/realtime`);
  ctx.configCenter.set('o5-adapter', 'dialect', 'semantic-v4');
  ctx.configCenter.set('o5-adapter', 'standaloneEnabled', options.standalone ?? true);
  ctx.configCenter.set('o5-adapter', 'generateAudio', false);
  ctx.configCenter.set('o5-adapter', 'systemRefAudioPath', '');
  ctx.configCenter.set('o5-adapter', 'contextEstimateEnabled', false);
  ctx.plugin(fork); ctx.plugin(task); ctx.plugin(o5);
  let finishTask!: (value: any) => void;
  ctx.plugin(brain, { llm: { chat: () => new Promise((resolve) => { finishTask = resolve; }) } });
  ctx.plugin(transcript);
  ctx.plugin(memory, { autoStart: false, compressor: { compress: async (input) => ({ schemaVersion: 1, summary: 'summary', events: [{
    id: null, kind: 'episode', title: '历史', summary: '用户历史', status: 'unknown', time: null, participants: [], legacySource: false,
    sources: input.records.map((r) => ({ recordId: r.id, start: r.offset, end: r.offset + r.text.length })),
  }] }) } });
  ctx.plugin(bridge); await tick();
  const messages: InteractionServerMessage[] = [];
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message)); duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
  await until(() => messages.some((m) => m.type === 'session.state' && m.backendPhase === 'ready'));
  cleanups.push(async () => duplex.stop());
  return { ctx, duplex, frames, messages, sockets, send, commit,
    setAutoCommit: (value: boolean) => { autoCommit = value; },
    finishTask: () => finishTask({ content: '后台结果：北京晴天', toolCalls: [] }),
    trigger: () => send(ctx.o5.sessionGeneration - 1, { type: 'response.unit.committed', unit_index: 99, metrics: { kv_cache_length: 64001 } }),
    ready: (n: number) => send(n, { type: 'session.created', session_id: `standby-${n}` }),
  };
}

describe('v4 two-stage handoff', () => {
  it('prewarms and hands off with the standalone master switch off', async () => {
    const h = await harness({ standalone: false });
    expect(h.ctx.o5.textChannelSupported).toBe(false);
    h.send(0, { type: 'response.tool_call.done', tool_call_id: 'tc_1', call: { name: 'delegate_task', arguments: { message: '查询天气' } } });
    await until(() => h.messages.some((m) => m.type === 'delegation.update' && m.status === 'running'));
    h.trigger();
    await until(() => h.frames[1]?.some((f) => f.type === 'session.init') === true);
    expect(h.messages.filter((m) => m.type === 'session.state').at(-1)).toMatchObject({ switching: false });
    h.ready(1);
    await until(() => h.ctx.o5.sessionGeneration === 2);
    expect(h.frames[1]!.find((f) => f.type === 'input.standalone_event').event_id).toMatch(/^memory_/);
    h.finishTask();
    await until(() => h.frames[1]!.some((f) => f.type === 'input.standalone_event' && f.content.includes('北京晴天')));
  });
  it('single-shot rotation still backfills a call opened during its drain to A', async () => {
    const h = await harness();
    h.ctx.configCenter.set('interaction', 'sessionPrefillEnabled', false);
    h.trigger();
    h.send(0, { type: 'response.tool_call.done', tool_call_id: 'tc_1', call: { name: 'delegate_task', arguments: { message: '查询天气' } } });
    await until(() => h.messages.some((m) => m.type === 'delegation.update' && m.status === 'running'));
    expect(h.messages.filter((m) => m.type === 'session.state').at(-1)).toMatchObject({ switching: true });
    h.finishTask();
    await until(() => h.frames[0]!.some((f) => f.type === 'input.tool_result' && JSON.stringify(f).includes('北京晴天')));
  });
  it('warms without pausing, preserves background execution, adopts without init and repeats', async () => {
    const h = await harness();
    h.duplex.handleClientMessage({ type: 'text.input', text: '这段未压缩历史必须进入预热事件' });
    h.send(0, { type: 'response.tool_call.done', tool_call_id: 'tc_1', call: { name: 'delegate_task', arguments: { message: '查询天气' } } });
    await until(() => h.messages.some((m) => m.type === 'delegation.update' && m.status === 'running'));
    h.trigger();
    await until(() => h.frames[1]?.some((f) => f.type === 'session.init') === true);
    expect(JSON.stringify(h.frames[1]!.find((f) => f.type === 'session.init'))).toContain('用户历史');
    expect(h.messages.filter((m) => m.type === 'session.state').at(-1)).toMatchObject({ switching: false });
    h.duplex.handleClientMessage({ type: 'text.input', text: '预热期间喜欢上海申花' });
    await until(() => h.frames[0]!.some((f) => f.type === 'input.standalone_event'));
    h.ready(1);
    await until(() => h.ctx.o5.sessionGeneration === 2);
    expect(h.frames[1]!.filter((f) => f.type === 'session.init')).toHaveLength(1);
    expect(h.frames[1]!.find((f) => f.type === 'input.standalone_event').content).toContain('上海申花');
    expect(h.frames[1]!.find((f) => f.type === 'input.standalone_event').content).not.toContain('请当作用户在跟你说话');
    expect(h.frames[1]!.find((f) => f.type === 'input.standalone_event').event_id).toMatch(/^memory_/);
    expect(h.frames[1]!.find((f) => f.type === 'session.init').payload.config.decoding_policy).toBe('constrained_decoding');
    h.finishTask();
    await until(() => h.frames[1]!.some((f) => f.type === 'input.standalone_event' && f.content.includes('北京晴天')));
    expect(h.frames[1]!.some((f) => f.type === 'input.tool_result')).toBe(false);
    h.trigger(); await until(() => h.frames[2]?.some((f) => f.type === 'session.init') === true);
    h.ready(2); await until(() => h.ctx.o5.sessionGeneration === 3);
    expect(h.frames[2]!.filter((f) => f.type === 'session.init')).toHaveLength(1);
  });

  it('waits for foreground speech and routes a completion during prefill to B once', async () => {
    const h = await harness();
    h.send(0, { type: 'response.tool_call.done', tool_call_id: 'tc_1', call: { name: 'delegate_task', arguments: { message: '查询天气' } } });
    await until(() => h.messages.some((m) => m.type === 'delegation.update' && m.status === 'running'));
    h.send(0, { type: 'response.spoken.delta', steps: [{ kind: 'text', text: '我正在说话' }] });
    h.trigger(); await until(() => h.frames[1]?.some((f) => f.type === 'session.init') === true);
    h.ready(1); await tick(); await tick();
    expect(h.frames[1]!.some((f) => f.type === 'input.standalone_event')).toBe(false);
    h.setAutoCommit(false);
    h.send(0, { type: 'response.spoken.end', reason: 'turn_eos' }); h.trigger();
    await until(() => h.frames[1]!.some((f) => f.type === 'input.append'));
    h.finishTask(); await until(() => h.messages.some((m) => m.type === 'delegation.update' && m.status === 'done'));
    expect(h.frames[0]!.some((f) => f.type === 'input.tool_result')).toBe(false);
    h.commit(1, 'unit_001'); await until(() => h.ctx.o5.sessionGeneration === 2);
    await until(() => h.frames[1]!.some((f) => f.type === 'input.standalone_event' && f.content.includes('北京晴天')));
    expect(h.frames[1]!.filter((f) => f.type === 'input.standalone_event' && f.content.includes('北京晴天'))).toHaveLength(1);
  });

  it('rejects wrong acknowledgement and retries a fresh B while keeping input paused', async () => {
    const h = await harness(); h.setAutoCommit(false); h.trigger();
    await until(() => h.frames[1]?.some((f) => f.type === 'session.init') === true); h.ready(1);
    await until(() => h.frames[1]!.some((f) => f.type === 'input.append'));
    h.send(1, { type: 'response.unit.started', unit_index: 0, input_id: 'unit_001', standalone_events: [{ event_id: 'wrong' }], tool_events: [] });
    h.send(1, { type: 'response.unit.committed', unit_index: 0 }); await tick();
    expect(h.ctx.o5.sessionGeneration).toBe(1);
    h.sockets[1]!.close();
    await until(() => h.frames[2]?.some((f) => f.type === 'session.init') === true);
    expect(h.messages.filter((m) => m.type === 'session.state').at(-1)).toMatchObject({ switching: true });
    expect(h.sockets[0]!.readyState).toBe(1);
    h.setAutoCommit(true); h.ready(2);
    await until(() => h.ctx.o5.sessionGeneration === 2);
    expect(h.frames[2]!.filter((f) => f.type === 'session.init')).toHaveLength(1);
  });

  it('waits for two seconds of observed user silence and continues unit numbering after promotion', async () => {
    const h = await harness();
    const audio = (seq: number, loud: boolean) => {
      const pcm = Buffer.alloc(UNIT_PCM16_BYTES);
      if (loud) for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(12000, i);
      h.duplex.handleClientMessage({ type: 'audio.chunk', seq, pcm16: pcm.toString('base64') });
    };
    audio(1, true); h.trigger();
    await until(() => h.frames[1]?.some((f) => f.type === 'session.init') === true);
    h.ready(1); await tick();
    audio(2, false); await tick(); await tick();
    expect(h.ctx.o5.sessionGeneration).toBe(1);
    audio(3, false);
    await until(() => h.ctx.o5.sessionGeneration === 2);
    audio(4, false);
    await until(() => h.frames[1]!.filter((f) => f.type === 'input.append').length === 2);
    expect(h.frames[1]!.filter((f) => f.type === 'input.append').map((f) => f.input.input_id)).toEqual(['unit_001', 'unit_002']);
    await until(() => h.ctx.o5.inputsIdle);
  });

  it('reports active disconnect during prefill instead of reviving a dead A', async () => {
    const h = await harness(); h.setAutoCommit(false); h.trigger();
    await until(() => h.frames[1]?.some((f) => f.type === 'session.init') === true); h.ready(1);
    await until(() => h.frames[1]!.some((f) => f.type === 'input.append'));
    h.sockets[0]!.close();
    await until(() => h.messages.some((m) => m.type === 'session.state' && m.errorKind === 'closed'));
    expect(h.ctx.o5.sessionGeneration).toBe(1);
    await until(() => h.sockets[1]!.readyState === 3);
  });

  it('cancels both connections when stopped during prefill', async () => {
    const h = await harness(); h.setAutoCommit(false); h.trigger();
    await until(() => h.frames[1]?.some((f) => f.type === 'session.init') === true); h.ready(1);
    await until(() => h.frames[1]!.some((f) => f.type === 'input.append'));
    h.duplex.stop();
    await until(() => h.sockets.every((ws) => ws.readyState === 3));
    expect(h.ctx.o5.sessionGeneration).toBe(1);
  });

  it('keeps input paused until the shared handoff timeout and then reports failure', async () => {
    const h = await harness();
    h.ctx.configCenter.set('interaction', 'sessionSwitchTimeoutMs', 150);
    h.setAutoCommit(false); h.trigger();
    await until(() => h.frames[1]?.some((f) => f.type === 'session.init') === true); h.ready(1);
    await until(() => h.frames[1]!.some((f) => f.type === 'input.append'));
    expect(h.messages.filter((m) => m.type === 'session.state').at(-1)).toMatchObject({ switching: true });
    await until(() => h.messages.some((m) => m.type === 'session.state' && m.error?.includes('增量交接超时')));
    expect(h.ctx.o5.sessionGeneration).toBe(1);
  });

  it('rejects standby speech without playing it and reinitializes another B', async () => {
    const h = await harness(); h.setAutoCommit(false); h.trigger();
    await until(() => h.frames[1]?.some((f) => f.type === 'session.init') === true); h.ready(1);
    await until(() => h.frames[1]!.some((f) => f.type === 'input.append'));
    h.send(1, { type: 'response.spoken.delta', steps: [{ kind: 'text', text: '不应播放的预热口播' }] });
    await until(() => h.frames[2]?.some((f) => f.type === 'session.init') === true);
    expect(JSON.stringify(h.messages)).not.toContain('不应播放的预热口播');
    expect(h.ctx.o5.sessionGeneration).toBe(1);
    h.setAutoCommit(true); h.ready(2);
    await until(() => h.ctx.o5.sessionGeneration === 2);
  });

  it('keeps partial rows and late ASR after the snapshot, and refuses to truncate oversized delta', async () => {
    const h = await harness();
    const sessionId = h.messages.find((m) => m.type === 'session.state' && m.sessionId)?.sessionId as string;
    const db = h.ctx.sqlite.db;
    const insert = db.prepare("INSERT INTO session_transcript (session_id, role, text, ts, seq, source) VALUES (?, ?, ?, ?, ?, 'user-asr')");
    const id = Number(insert.run(sessionId, 'user', '已压缩尾部原文', 2000, 100).lastInsertRowid);
    insert.run(sessionId, 'user', '迟到转写', 1000, 101);
    const delta = renderHandoffDelta(db, sessionId, { id, offset: 3 }, 1000);
    expect(delta).toContain('尾部原文'); expect(delta).toContain('迟到转写'); expect(delta).not.toContain('已压缩');
    expect(() => renderHandoffDelta(db, sessionId, { id, offset: 3 }, 50)).toThrow();
  });
});

it('result ledger preserves sends without consumption and isolates snapshot watermarks', () => {
  const ledger = new HandoffResults();
  const a = ledger.add('a', 'result a'); a.sentGeneration = 1;
  const mark = ledger.watermark;
  const snapshot = ledger.snapshotWatermark;
  expect(ledger.carry(mark)).toEqual([a]);
  ledger.consumeCall('a'); expect(ledger.carry(mark)).toEqual([]);
  expect(ledger.carry(snapshot)).toEqual([a]);
  const b = ledger.add('b', 'result b'); ledger.consumeEvent(b.id);
  expect(ledger.carry(mark)).toEqual([b]);
  expect(ledger.add('b', 'duplicate')).toBe(b);
});
