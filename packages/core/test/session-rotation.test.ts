import { migrateV30ForegroundEvents } from '../src/services/sqlite-v30-foreground-events';
import { migrateV36UnifiedEvents } from '../src/services/sqlite-v36-unified-events';
import { writeConversationEvents } from '../src/plugins/memory/events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as archive from '../src/plugins/foreground-archive';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { WebSocketServer, type WebSocket } from 'ws';
import { UNIT_PCM16_BYTES, type ForegroundMemoryChanges, type InteractionServerMessage, type RotationHost, type SessionInitEvent } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenter from '../src/plugins/config-center';
import * as fork from '../src/plugins/fork';
import * as taskSession from '../src/plugins/task-session';
import * as o5 from '../src/plugins/o5-adapter';
import * as brain from '../src/plugins/brain';
import * as transcript from '../src/plugins/session-transcript';
import * as memory from '../src/plugins/foreground-memory';
import * as bridge from '../src/plugins/interaction-bridge';
import * as rotation from '../src/plugins/session-rotation';
import { buildSessionMemory, contextTokens } from '../src/plugins/interaction-bridge/session-memory';
import { UserSpeechGate } from '../src/plugins/interaction-bridge/user-speech';

const contexts: Context[] = [];
const archiveDirs: string[] = [];
const duplexes: Array<{ stop(): void }> = [];
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const speechPcm = (ms: number, amplitude = 0) => Buffer.from(new Int16Array(16 * ms).fill(amplitude).buffer);
function compactReply(input: memory.CompactInput, summary: string): ForegroundMemoryChanges {
  return { schemaVersion: 1, summary, events: [{
    id: null, kind: 'episode', title: '切换前进展', summary, status: 'completed', time: null, participants: [], legacySource: false,
    sources: input.records.map((r) => ({ recordId: r.id, start: r.offset, end: r.offset + r.text.length })),
  }] };
}
async function until(predicate: () => boolean, timeout = 2000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
afterEach(async () => {
  for (const duplex of duplexes.splice(0)) duplex.stop();
  await tick();
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of archiveDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup(options: { endpoint?: string; timeout?: number; plain?: boolean; archive?: boolean; memory?: memory.ForegroundMemoryOptions; tokenCounter?: o5.O5AdapterConfig['tokenCounter']; connect?: (generation: number) => Promise<void> } = {}) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenter);
  if (options.archive) {
    const root = mkdtempSync(path.join(tmpdir(), 'rotation-l0-'));
    archiveDirs.push(root);
    ctx.plugin(archive, { root });
  }
  await ctx.start();
  contexts.push(ctx);
  // 原始存档默认只存模型帧：本套件还要核对浏览器侧消息，存档范围开到 all
  if (options.archive) ctx.configCenter.set('foreground-archive', 'channels', 'all');
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', options.endpoint ?? 'ws://o5.invalid/v1/realtime');
  // 本套件测的是「单轮 init 换代」（rotateModelSession）：显式钉住走这条路的方言——semantic-v4 / v5 会被
  // interaction.sessionPrefillEnabled 接管成两阶段预热交接（prefillEnabled() 只认 base64 semantic 方言），
  // 那条路由 prefill-handoff.test.ts（钉 semantic-v4）覆盖。缺省方言已改为 semantic-v5，这里不能再吃缺省。
  ctx.configCenter.set('o5-adapter', 'dialect', options.plain ? 'realtime-plain' : 'semantic-v3');
  ctx.plugin(fork);
  ctx.plugin(taskSession);
  ctx.plugin(o5, { tokenCounter: options.tokenCounter });
  ctx.configCenter.set('o5-adapter', 'locationEnabled', true);
  ctx.plugin(brain, { llm: { chat: async () => ({ content: 'ok', toolCalls: [] }) } });
  ctx.plugin(transcript);
  ctx.plugin(memory, { compressor: { compress: async () => ({ schemaVersion: 1, summary: '', events: [] }) },
    ...options.memory, autoStart: false });
  let connections = 0;
  ctx.plugin(bridge, { connect: async () => {
    connections++;
    if (options.endpoint) await ctx.o5.connect();
    else await options.connect?.(connections);
  } });
  await tick();
  // Keep these boundary scenarios at an explicit 20k, independent of the product default.
  ctx.configCenter.set('interaction', 'sessionContextTokenLimit', 20000);
  if (options.timeout) ctx.configCenter.set('interaction', 'sessionSwitchTimeoutMs', options.timeout);
  const inits: SessionInitEvent[] = [];
  const original = ctx.o5.buildInit.bind(ctx.o5);
  vi.spyOn(ctx.o5, 'buildInit').mockImplementation((params) => {
    const init = original(params); inits.push(init); return init;
  });
  const messages: InteractionServerMessage[] = [];
  const duplex = ctx.interactionBridge.createDuplex();
  duplexes.push(duplex);
  duplex.onMessage((message) => messages.push(message));
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, memoryNamespace: 'test-domain' } });
  await tick();
  const states = () => messages.filter((m) => m.type === 'session.state');
  if (options.endpoint) await until(() => states().some((s) => s.active));
  else ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'worker-one' });
  const id = states().at(-1)!.sessionId!;
  const commit = (tokens?: number, inputId?: string) => ctx.o5.handleServerEvent({
    type: 'response.unit.committed', ...(tokens === undefined ? {} : { metrics: { kv_cache_length: tokens } }),
    ...(inputId ? { input_id: inputId } : {}),
  });
  const text = (value: string) => duplex.handleClientMessage({ type: 'text.input', text: value });
  const initText = (index: number) => inits[index]!.system.segments.filter((s) => s.kind === 'text').map((s) => s.text).join('\n');
  return { ctx, duplex, messages, states, id, commit, text, inits, initText, connections: () => connections };
}

describe('foreground single-init session rotation', () => {
  it('uses only the explicitly enabled rotation orchestrator and resumes foreground thresholds when disabled', async () => {
    const live = await setup();
    live.ctx.plugin(rotation);
    await tick();
    live.ctx.configCenter.set('rotation', 'enabled', true);
    live.commit(20000);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(live.connections()).toBe(1);
    expect(live.states().at(-1)?.switching).toBe(false);
    expect(live.ctx.sessionRotation.status(live.id)?.phase).toBe('idle');
    live.ctx.configCenter.set('rotation', 'enabled', false);
    live.commit(20000);
    await until(() => live.connections() === 2);
    live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'second-worker' });
    await until(() => live.states().at(-1)?.switching === false);
    expect(live.ctx.sessionRotation.generationOf(live.id)).toBe(2);
  });

  it('shares generations with RotationHost and rejects concurrent cutover while foreground init is pending', async () => {
    const live = await setup();
    let host!: RotationHost;
    const off = live.ctx.interactionBridge.onRotationHost((event) => {
      if (event.type === 'attach') host = event.host;
    });
    const retrieve = vi.spyOn(live.ctx.foregroundMemory, 'retrieve').mockResolvedValue({ mode: 'bm25', events: [] });
    const results = vi.spyOn(live.ctx.o5, 'pushToolResult');
    const call = () => live.ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'same-id',
      name: 'retrieve_memory', args_raw: '{"query":"杭州"}' });
    call();
    await until(() => results.mock.calls.length === 1);
    live.commit(20000);
    await until(() => live.connections() === 2);
    expect(host.snapshot().backendReady).toBe(false);
    await expect(host.cutover('competing memory', { trigger: 'manual' })).rejects.toThrow();
    expect(live.connections()).toBe(2);
    live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'second-worker' });
    await until(() => live.states().at(-1)?.switching === false);
    expect(host.generation()).toBe(2);
    expect(live.ctx.o5.sessionGeneration).toBe(2);
    call();
    await until(() => results.mock.calls.length === 2);
    expect(retrieve).toHaveBeenCalledTimes(2);
    expect(results.mock.calls.map(([id]) => id)).toEqual(['same-id', 'same-id']);
    expect(live.ctx.sqlite.db.prepare('SELECT tool_call_id FROM tool_call_log ORDER BY tool_call_id').all())
      .toEqual([{ tool_call_id: 'same-id' }, { tool_call_id: 'same-id.g2' }]);
    off();
  });

  it('joins an in-flight batch, compresses the remaining tail and only then builds init', async () => {
    const inputs: memory.CompactInput[] = [];
    const releases: Array<() => void> = [];
    const live = await setup({ memory: { compressor: { compress: async (input) => {
      inputs.push(input);
      const batch = inputs.length;
      await new Promise<void>((resolve) => { releases.push(resolve); });
      return compactReply(input, `切换补齐摘要 ${batch}`);
    } } } });
    live.text('旧批次原文');
    live.ctx.sqlite.db.prepare('UPDATE foreground_memory SET next_compact_at = 1 WHERE session_id = ?').run(live.id);
    const scheduled = live.ctx.foregroundMemory.tick();
    expect(inputs).toHaveLength(1);
    live.text('最后不足五分钟的原文');
    const flush = vi.spyOn(live.ctx.foregroundMemory, 'flushForHandoff');
    live.commit(20000);
    await until(() => flush.mock.calls.length === 1);
    expect(live.states().at(-1)).toMatchObject({ active: true, switching: true });
    expect(live.connections()).toBe(1);
    releases[0]!();
    await until(() => inputs.length === 2);
    live.text('暂停期间不接收');
    live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: speechPcm(1000).toString('base64') });
    expect(live.connections()).toBe(1);
    expect(live.inits).toHaveLength(1);
    expect(live.ctx.sessionTranscript.list(live.id).some((r) => r.text === '暂停期间不接收')).toBe(false);
    releases[1]!();
    await scheduled;
    await until(() => live.connections() === 2);
    expect(inputs.map((input) => input.records.map((r) => r.text))).toEqual([['旧批次原文'], ['最后不足五分钟的原文']]);
    expect(live.initText(1)).toContain('切换补齐摘要 2');
    expect(live.initText(1)).toContain('切换补齐摘要 1');
    expect(live.initText(1)).not.toContain('最后不足五分钟的原文');
    expect(live.ctx.foregroundMemory.readTail(live.id, undefined, 'test-domain')?.chars).toBe(0);
    expect(live.states().at(-1)?.switching).toBe(true);
    live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'worker-two' });
    await until(() => live.states().at(-1)?.switching === false);
  });

  it('compresses fresh sub-window tails on each successive rotation', async () => {
    const inputs: memory.CompactInput[] = [];
    const live = await setup({ memory: { compressor: { compress: async (input) => {
      inputs.push(input); return compactReply(input, `第 ${inputs.length} 次切换摘要`);
    } } } });
    for (let round = 1; round <= 3; round++) {
      live.text(`第 ${round} 轮尾部`);
      await live.ctx.foregroundMemory.tick();
      expect(inputs).toHaveLength(round - 1);
      live.commit(20000);
      await until(() => live.connections() === round + 1);
      expect(inputs).toHaveLength(round);
      expect(inputs.at(-1)!.records.map((r) => r.text)).toEqual([`第 ${round} 轮尾部`]);
      expect(live.initText(round)).toContain(`第 ${round} 次切换摘要`);
      live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: `worker-${round + 1}` });
      await until(() => live.states().at(-1)?.switching === false);
      live.commit(100);
    }
    expect(live.ctx.foregroundMemory.get(live.id, 'test-domain')?.version).toBe(3);
  });

  it('keeps switching blocked during compression retry and uses the successful result', async () => {
    let calls = 0;
    const live = await setup({ memory: { compressor: { compress: async (input) => {
      if (++calls === 1) throw new Error('compression_http_503');
      return compactReply(input, '重试后的尾部摘要');
    } } } });
    live.ctx.configCenter.set('foreground-memory', 'retryMs', 1000);
    live.text('待重试原文');
    live.commit(20000);
    await until(() => live.ctx.foregroundMemory.get(live.id, 'test-domain')?.failures === 1);
    expect(live.states().at(-1)).toMatchObject({ active: true, switching: true });
    expect(live.states().some((s) => s.error)).toBe(false);
    expect(live.connections()).toBe(1);
    await until(() => live.connections() === 2);
    expect(calls).toBe(2);
    expect(live.initText(1)).toContain('重试后的尾部摘要');
  });

  it('holds the automatic switch while foreground memory is disabled and keeps the old connection alive', async () => {
    const live = await setup();
    live.ctx.configCenter.set('foreground-memory', 'enabled', false);
    live.text('停用期间的原文');
    const flush = vi.spyOn(live.ctx.foregroundMemory, 'flushForHandoff');
    live.commit(20000);
    live.commit(20000);
    await tick();
    expect(flush).not.toHaveBeenCalled();
    expect(live.connections()).toBe(1);
    expect(live.states().at(-1)).toMatchObject({ active: true });
    expect(live.states().some((s) => s.switching || s.error)).toBe(false);
    live.ctx.configCenter.set('foreground-memory', 'enabled', true);
    live.commit(20000);
    await until(() => live.connections() === 2);
  });

  it('holds the automatic switch while background compression keeps failing, then switches once it recovers', async () => {
    let failing = true;
    const live = await setup({ memory: { compressor: { compress: async (input) => {
      if (failing) throw new Error('compression_http_401');
      return compactReply(input, '恢复后的摘要');
    } } } });
    live.text('压缩失败期间的原文');
    live.ctx.sqlite.db.prepare('UPDATE foreground_memory SET next_compact_at = 1 WHERE session_id = ?').run(live.id);
    await live.ctx.foregroundMemory.tick();
    expect(live.ctx.foregroundMemory.get(live.id, 'test-domain')?.failures).toBe(1);
    const flush = vi.spyOn(live.ctx.foregroundMemory, 'flushForHandoff');
    live.commit(20000);
    await tick();
    expect(flush).not.toHaveBeenCalled();
    expect(live.connections()).toBe(1);
    expect(live.states().some((s) => s.switching || s.error)).toBe(false);
    failing = false;
    live.ctx.sqlite.db.prepare('UPDATE foreground_memory SET retry_at = 0 WHERE session_id = ?').run(live.id);
    await live.ctx.foregroundMemory.tick();
    expect(live.ctx.foregroundMemory.get(live.id, 'test-domain')?.failures).toBe(0);
    live.commit(20000);
    await until(() => live.connections() === 2);
    expect(live.initText(1)).toContain('恢复后的摘要');
  });

  it.each(['end', 'timeout'])('cancels tail compression on %s without opening a new session or committing a late result', async (reason) => {
    let signal: AbortSignal | undefined;
    let release!: () => void;
    const live = await setup({ timeout: reason === 'timeout' ? 150 : undefined, memory: { compressor: { compress: async (input, abort) => {
      signal = abort;
      await new Promise<void>((resolve) => { release = resolve; });
      return compactReply(input, '迟到摘要');
    } } } });
    live.text('尚未压缩');
    live.commit(20000);
    await until(() => signal !== undefined);
    if (reason === 'end') live.duplex.handleClientMessage({ type: 'session.end' });
    await until(() => signal!.aborted);
    if (reason === 'timeout') expect(live.states().at(-1)?.error).toContain('剩余文本压缩');
    release();
    await tick();
    expect(live.connections()).toBe(1);
    expect(live.inits).toHaveLength(1);
    expect(live.ctx.foregroundMemory.get(live.id, 'test-domain')?.version).toBe(0);
  });

  it('defers and cancels tail compression when in-flight speech arrives, then catches up after silence', async () => {
    let signal: AbortSignal | undefined;
    let release!: () => void;
    let calls = 0;
    const live = await setup({ memory: { compressor: { compress: async (input, abort) => {
      if (++calls === 1) {
        signal = abort;
        await new Promise<void>((resolve) => { release = resolve; });
      }
      return compactReply(input, '继续对话后的摘要');
    } } } });
    const old = live.ctx.o5.ws;
    old.onOutbound((event) => {
      if (event.type === 'input.append') queueMicrotask(() => live.commit(undefined, event.input_id));
    });
    live.text('切换前原文');
    live.commit(20000);
    await until(() => signal !== undefined);
    live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: speechPcm(1000, 8000).toString('base64') });
    await until(() => live.states().at(-1)?.switching === false);
    expect(signal!.aborted).toBe(true);
    expect(live.ctx.o5.ws).toBe(old);
    expect(live.connections()).toBe(1);
    release();
    await tick();
    expect(live.ctx.foregroundMemory.get(live.id, 'test-domain')?.version).toBe(0);
    live.text('继续发言原文');
    live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: speechPcm(2000).toString('base64') });
    live.commit(21000);
    await until(() => live.connections() === 2);
    expect(live.initText(1)).toContain('继续对话后的摘要');
    // The cancelled window keeps its old cutoff; the resumed speech belongs to the next batch.
    expect(live.ctx.foregroundMemory.get(live.id, 'test-domain')?.version).toBe(2);
    expect(live.ctx.foregroundMemory.readTail(live.id, undefined, 'test-domain')?.chars).toBe(0);
  });

  it.each([false, true])('rotates twice using local estimates when the server only reports init zero (plain=%s)', async (plain) => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const sockets: WebSocket[] = [];
    server.on('connection', (socket) => {
      sockets.push(socket);
      let unit = 0;
      socket.on('message', (data) => {
        const frame = JSON.parse(String(data));
        if (frame.type === 'session.init') socket.send(JSON.stringify({ type: 'session.created', session_id: 'worker', metrics: { kv_cache_length: 0 } }));
        if (frame.type === 'input.append') {
          unit++;
          socket.send(JSON.stringify(plain
            ? { type: 'response.output.delta', kind: 'listen', input_id: `unit_${String(unit).padStart(3, '0')}` }
            : { type: 'response.unit.committed', input_id: frame.input.input_id, unit_index: unit }));
        }
      });
      socket.send(JSON.stringify({ type: 'session.queue_done' }));
    });
    let live: Awaited<ReturnType<typeof setup>> | undefined;
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('missing address');
      live = await setup({ plain, endpoint: `ws://127.0.0.1:${address.port}/v1/realtime`,
        tokenCounter: { count: async () => ({ tokens: 10, method: 'sdk' }) } });
      live.ctx.configCenter.set('interaction', 'sessionContextTokenLimit', 120);
      for (let round = 1; round <= 2; round++) {
        await until(() => live!.ctx.o5.contextUsage !== undefined && live!.states().at(-1)?.switching === false);
        expect(live.ctx.o5.contextUsage!.tokens).toBeLessThan(120);
        const generation = live.connections();
        for (let n = 0; n < 10 && live.connections() === generation && !live.states().at(-1)?.switching; n++) {
          live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64') });
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await until(() => live!.connections() === round + 1 && live!.states().at(-1)?.switching === false);
        expect(live.states().at(-1)).toMatchObject({ sessionId: live.id, modelGeneration: round + 1 });
      }
      expect(live.states().some((s) => s.contextUsage?.source === 'local-estimate' && s.contextUsage.tokens >= 120)).toBe(true);
      expect(live.states().some((s) => s.error)).toBe(false);
    } finally {
      live?.duplex.stop();
      for (const socket of sockets) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('exposes retrieve_memory and returns original event text through the foreground tool pipe', async () => {
    const live = await setup();
    expect(live.inits[0]!.system.tools.some((tool) => tool.function.name === 'retrieve_memory')).toBe(true);
    const original = '用户原话：明天去杭州';
    live.text(original);
    const row = live.ctx.sqlite.db.prepare('SELECT id FROM session_transcript WHERE session_id = ?').get(live.id) as { id: number };
    const event = { id: 'travel-1', kind: 'task' as const, title: 'travel', summary: '出行摘要', status: 'open' as const, time: '明天', participants: [],
      sources: [{ recordId: row.id, start: 0, end: original.length }], legacySource: false };
    writeConversationEvents(live.ctx.sqlite.db, 'test-domain', live.id, [{ event, position: 0 }], 0);
    await live.ctx.foregroundMemory.tick();
    live.ctx.configCenter.set('memory', 'namespace', 'different-domain');
    const retrieve = vi.spyOn(live.ctx.foregroundMemory, 'retrieve');
    const results = vi.spyOn(live.ctx.o5, 'pushToolResult');
    const call = { type: 'response.tool_call.done' as const, tool_call_id: 'retrieve-1', name: 'retrieve_memory', args_raw: '{"query":"travel"}' };
    live.ctx.o5.handleServerEvent(call);
    live.ctx.o5.handleServerEvent(call);
    await until(() => results.mock.calls.length === 1);
    expect(retrieve).toHaveBeenCalledTimes(1);
    expect(retrieve.mock.calls[0]?.slice(0, 2)).toEqual(['travel', 'test-domain']);
    const result = JSON.parse(results.mock.calls[0]![1]);
    expect(result.events[0].original[0].text).toBe(original);
    expect(result.events[0].eventId).toBe('travel-1');
    expect(live.ctx.sqlite.db.prepare('SELECT COUNT(*) AS n FROM brain_tasks').get()).toEqual({ n: 0 });
  });

  it('rejects invalid retrieve arguments and discards results after the model aborts the call', async () => {
    const live = await setup();
    let release!: (result: { mode: 'bm25'; events: [] }) => void;
    const retrieve = vi.spyOn(live.ctx.foregroundMemory, 'retrieve').mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const results = vi.spyOn(live.ctx.o5, 'pushToolResult');
    live.ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'bad-retrieve', name: 'retrieve_memory', args_raw: '{"query":"","namespace":"other"}' });
    expect(retrieve).not.toHaveBeenCalled();
    expect(results.mock.calls[0]?.[1]).toContain('参数错误');
    live.ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'abort-retrieve', name: 'retrieve_memory', args_raw: '{"query":"travel"}' });
    const signal = retrieve.mock.calls[0]?.[2];
    live.ctx.o5.handleServerEvent({ type: 'response.tool_call.aborted', tool_call_id: 'abort-retrieve', stage: 'executing', reason: 'aborted', source: 'abort' });
    expect(signal?.aborted).toBe(true);
    release({ mode: 'bm25', events: [] });
    await tick();
    expect(results).toHaveBeenCalledTimes(1);
  });

  it('archives ignored in-flight ingress without accepting it as dialogue and keeps one logical archive', async () => {
    const live = await setup({ archive: true });
    const held = { type: 'text.input' as const, text: 'ignored in-flight text' };
    live.text('before rotation');
    const retired = live.ctx.o5.ws;
    live.commit(20000);
    live.duplex.handleClientMessage(held);
    await until(() => live.connections() === 2);
    live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'second-worker', extra: 'raw value' });
    await until(() => live.states().at(-1)?.switching === false);
    expect(live.ctx.sessionTranscript.list(live.id).some((row) => row.text === held.text)).toBe(false);
    retired.dispatch({ type: 'unknown_late_output', original: 'old-generation' });
    live.duplex.handleClientMessage({ type: 'session.end' });
    live.ctx.o5.ws.dispatch({ type: 'final_raw_after_end', original: 'closed-worker' });
    await live.ctx.foregroundArchive.flush(live.id);
    const rows = readFileSync(path.join(live.ctx.foregroundArchive.root, live.id, 'events.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as archive.ArchiveRecord);
    expect(rows.filter((r) => r.channel === 'interaction' && r.direction === 'in' && JSON.stringify(r.payload) === JSON.stringify(held))).toHaveLength(1);
    expect(rows.filter((r) => (r.payload as { type: string }).type === 'session.start')).toHaveLength(1);
    expect(rows.filter((r) => (r.payload as { type: string }).type === 'session.end')).toHaveLength(1);
    const late = rows.find((r) => (r.payload as { type: string }).type === 'unknown_late_output')!;
    const next = rows.find((r) => (r.payload as { extra?: string }).extra === 'raw value')!;
    expect(late.sessionId).toBe(live.id);
    expect(late.generation).toBeLessThan(next.generation);
    expect(rows.find((r) => (r.payload as { type: string }).type === 'final_raw_after_end')?.sessionId).toBe(live.id);
  });

  it('defers while the user speaks, including short pauses, without recording or proactive speech enabled', async () => {
    const live = await setup({ timeout: 100 });
    live.ctx.o5.ws.onOutbound((event) => {
      if (event.type === 'input.append') queueMicrotask(() => live.commit(undefined, event.input_id));
    });
    const audio = (ms: number, amplitude = 0) => live.duplex.handleClientMessage({
      type: 'audio.chunk', pcm16: speechPcm(ms, amplitude).toString('base64'),
    });
    audio(100, 8000);
    live.commit(20000);
    // Wall-clock silence / missing packets must not release the gate or start the switch timeout.
    await new Promise((resolve) => setTimeout(resolve, 120));
    live.commit(21000);
    expect(live.connections()).toBe(1);
    expect(live.states().at(-1)).toMatchObject({ active: true, switching: false });
    audio(400);
    live.commit();
    expect(live.states().at(-1)?.switching).toBe(false);
    audio(100, 8000); // User continues: the 400ms pause does not count toward the next silence.
    audio(1980);
    live.commit();
    expect(live.states().at(-1)?.switching).toBe(false);
    audio(20);
    live.commit();
    await until(() => live.connections() === 2);
    live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'two' });
    await until(() => live.states().at(-1)?.switching === false);
    expect(live.states().some((s) => s.error)).toBe(false);
  });

  it('honors the configured user silence interval', async () => {
    const live = await setup();
    live.ctx.configCenter.set('interaction', 'sessionSwitchSilenceMs', 1500);
    live.ctx.o5.ws.onOutbound((event) => {
      if (event.type === 'input.append') queueMicrotask(() => live.commit(undefined, event.input_id));
    });
    for (const [ms, amplitude] of [[100, 8000], [1000, 0]] as const) {
      live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: speechPcm(ms, amplitude).toString('base64') });
    }
    live.commit(20000);
    expect(live.states().at(-1)?.switching).toBe(false);
    live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: speechPcm(500).toString('base64') });
    live.commit();
    await until(() => live.connections() === 2);
  });

  it('resumes the old session if the user starts speaking while handoff awaits ASR', async () => {
    const live = await setup();
    const old = live.ctx.o5.ws;
    let release!: () => void;
    let flushStarted = false;
    live.ctx.provide('recording', {
      flushForHandoff: async () => {
        flushStarted = true;
        await new Promise<void>((resolve) => { release = resolve; });
      },
      feedUserAudio: () => {},
      noteUnit: () => {},
      endSession: () => {},
    } as Context['recording']);
    const samples: number[] = [];
    old.onOutbound((event) => {
      if (event.type !== 'input.append') return;
      samples.push(Math.round(Buffer.from(event.input.audio, 'base64').readFloatLE(0) * 32768));
      queueMicrotask(() => live.commit(undefined, event.input_id));
    });
    live.commit(20000);
    await until(() => flushStarted);
    live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: speechPcm(1000, 8000).toString('base64') });
    // Does not need ASR to resolve before forwarding the continuing speech to the old connection.
    await until(() => live.states().at(-1)?.switching === false);
    expect(samples).toEqual([8000]);
    expect(live.ctx.o5.ws).toBe(old);
    expect(live.connections()).toBe(1);
    expect(live.states().at(-1)).toMatchObject({ active: true, backendPhase: 'ready', modelGeneration: 1 });
    release();
    await tick();
    live.commit(22000);
    expect(live.connections()).toBe(1);
    expect(live.states().some((s) => s.error)).toBe(false);
  });

  it('defers before old input draining if speech starts immediately after the threshold event, then retries after silence', async () => {
    const live = await setup();
    const old = live.ctx.o5.ws;
    old.onOutbound((event) => {
      if (event.type === 'input.append') queueMicrotask(() => live.commit(undefined, event.input_id));
    });
    live.commit(20000);
    live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: speechPcm(100, 8000).toString('base64') });
    await until(() => live.states().at(-1)?.switching === false);
    expect(live.connections()).toBe(1);
    live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: speechPcm(2000).toString('base64') });
    live.commit();
    await until(() => live.connections() === 2);
    expect(live.states().some((s) => s.error)).toBe(false);
  });

  it('cannot revive an old connection that closes just as speech defers the handoff', async () => {
    const live = await setup();
    live.commit(20000);
    live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: speechPcm(100, 8000).toString('base64') });
    live.ctx.o5.ws.dispatch({ type: 'session.closed', reason: 'worker_shutdown' });
    await until(() => live.states().at(-1)?.active === false);
    expect(live.states().at(-1)?.error).toContain('worker_shutdown');
    expect(live.connections()).toBe(1);
  });

  it('over real WebSockets sends exactly one init first, then waits for created before audio', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const sockets: WebSocket[] = [];
    const frames: Array<Array<{ type: string; input?: { input_id: string }; payload?: unknown }>> = [];
    server.on('connection', (socket) => {
      const index = sockets.length;
      sockets.push(socket);
      frames.push([]);
      socket.on('message', (data) => {
        const event = JSON.parse(data.toString());
        frames[index]!.push(event);
        if (event.type === 'session.init' && index === 0) socket.send(JSON.stringify({ type: 'session.created', session_id: 'one' }));
        if (event.type === 'input.append') socket.send(JSON.stringify({ type: 'response.unit.committed',
          input_id: event.input.input_id, metrics: { kv_cache_length: 100 } }));
      });
      socket.send(JSON.stringify({ type: 'session.queue_done' }));
    });
    let live: Awaited<ReturnType<typeof setup>> | undefined;
    try {
      const address = server.address();
      if (typeof address !== 'object' || !address) throw new Error('no address');
      live = await setup({ endpoint: `ws://127.0.0.1:${address.port}/v1/realtime` });
      await until(() => live!.states().at(-1)?.backendPhase === 'ready');
      live.text('记住我们在讨论会话切换');
      sockets[0]!.send(JSON.stringify({ type: 'response.unit.committed', metrics: { kv_cache_length: 20000 } }));
      await until(() => live!.states().at(-1)?.switching === true);
      live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64') });
      await until(() => frames[1]?.length === 1);
      expect(frames[1]![0]?.type).toBe('session.init');
      expect(JSON.stringify(frames[1]![0])).not.toContain('记住我们在讨论会话切换');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(frames[1]).toHaveLength(1);
      sockets[1]!.send(JSON.stringify({ type: 'session.created', session_id: 'two' }));
      await until(() => live!.states().at(-1)?.switching === false);
      expect(frames[1]!.map((frame) => frame.type)).toEqual(['session.init']);
      live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64') });
      await until(() => frames[1]?.length === 2);
      expect(frames[1]!.map((frame) => frame.type)).toEqual(['session.init', 'input.append']);
    } finally {
      live?.duplex.stop();
      for (const socket of sockets) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('uses real occupancy, blocks input until created, injects only events and keeps the logical session', async () => {
    const live = await setup();
    const { ctx, id } = live;
    live.text('已经压缩/尚未压缩');
    const row = ctx.sqlite.db.prepare('SELECT id FROM session_transcript WHERE session_id = ?').get(id) as { id: number };
    ctx.sqlite.db.prepare('UPDATE foreground_memory SET text = ?, cursor_id = ?, cursor_offset = 5 WHERE session_id = ?')
      .run('用户喜欢茶', row.id, id);
    migrateV30ForegroundEvents(ctx.sqlite.db);
    migrateV36UnifiedEvents(ctx.sqlite.db);
    // Namespace remains pinned when global setting changes.
    ctx.configCenter.set('memory', 'namespace', 'another-domain');
    live.commit(19999);
    await tick();
    expect(live.connections()).toBe(1);
    live.commit(20000);
    live.text('初始化期间新说的话');
    expect(live.states().at(-1)?.switching).toBe(true);
    expect(ctx.sessionTranscript.list(id).some((r) => r.text === '初始化期间新说的话')).toBe(false);
    await until(() => live.connections() === 2);
    expect(live.initText(1)).toContain('用户喜欢茶');
    expect(live.initText(1)).not.toContain('尚未压缩');
    expect(live.initText(1)).not.toContain('已经压缩');
    expect(live.initText(1)).not.toContain('初始化期间新说的话');
    expect(live.states().at(-1)?.switching).toBe(true); // WS open alone is insufficient
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'worker-two' });
    await until(() => live.states().at(-1)?.switching === false);
    expect(live.states().at(-1)).toMatchObject({ active: true, sessionId: id, modelGeneration: 2, backendPhase: 'ready' });
    expect(ctx.sessionTranscript.list(id).filter((r) => r.text === '初始化期间新说的话')).toHaveLength(0);
    live.text('初始化完成后新说的话');
    expect(ctx.sessionTranscript.list(id).filter((r) => r.text === '初始化完成后新说的话')).toHaveLength(1);
    expect(ctx.sqlite.db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 });
    expect(ctx.foregroundMemory.get(id, 'test-domain')?.closed).toBe(false);
  });

  it('does not inject uncompressed transcript pages into init', async () => {
    const live = await setup();
    for (let n = 0; n < 70; n++) live.text(`第${n}句`);
    const options = { contextTokenLimit: 200000, memoryRatio: 0.1, maxChars: 32000 };
    const { text } = buildSessionMemory(live.ctx.sqlite.db, live.id, 'test-domain', options);
    expect(text).toBe('');
    expect(live.ctx.sessionTranscript.list(live.id, 0, 100).length).toBe(70);
  });

  it('waits for a spoken turn boundary and flushes its buffered transcript', async () => {
    const live = await setup();
    live.ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '还在说话' });
    live.commit(20000);
    await tick();
    expect(live.connections()).toBe(1);
    live.ctx.o5.handleServerEvent({ type: 'response.spoken.end', reason: 'turn_eos' });
    live.commit();
    await until(() => live.connections() === 2);
    expect(live.initText(1)).not.toContain('还在说话');
    expect(live.ctx.sessionTranscript.list(live.id).some((row) => row.text === '还在说话')).toBe(true);
  });

  it('applies the configured memory ratio to the actual init segment', async () => {
    const live = await setup();
    live.ctx.configCenter.set('o5-adapter', 'systemSegments', ['voice shell']);
    live.ctx.configCenter.set('o5-adapter', 'systemRefAudioPath', '/voice.wav');
    live.ctx.configCenter.set('interaction', 'sessionMemoryRatio', 0.05);
    live.ctx.sqlite.db.prepare('UPDATE foreground_memory SET text = ? WHERE session_id = ?')
      .run('历史事件'.repeat(20), live.id);
    migrateV30ForegroundEvents(live.ctx.sqlite.db);
    migrateV36UnifiedEvents(live.ctx.sqlite.db);
    live.text('必须保留的最近原文');
    live.commit(20000);
    await until(() => live.connections() === 2);
    // 壳文本段按现配置；参考音频在会话开始时定下（o5-adapter.pinSessionAudio），中途改 systemRefAudioPath 不进新一代
    expect(live.inits[1]!.system.segments.map((s) => s.kind)).toEqual(['text', 'text']);
    const segment = live.inits[1]!.system.segments[1]!;
    if (segment.kind !== 'text') throw new Error('missing task segment');
    const { taskPrompt, memoryText } = vi.mocked(live.ctx.o5.buildInit).mock.calls[1]![0];
    expect(segment.text).toBe(`${taskPrompt}\n\n${memoryText}`);
    expect(Buffer.byteLength(memoryText!, 'utf8')).toBeLessThanOrEqual(1000);
    expect(segment.text).not.toContain('必须保留的最近原文');
    expect(segment.text).toContain('历史事件');
    expect(live.ctx.foregroundMemory.get(live.id, 'test-domain')?.events).toHaveLength(1);
  });

  it('rotates without injecting large uncompressed history', async () => {
    const live = await setup();
    live.text('原文'.repeat(1000));
    live.commit(20000);
    await until(() => live.connections() === 2);
    expect(live.initText(1)).not.toContain('原文原文');
    expect(live.states().some((state) => state.error)).toBe(false);
  });

  it('preserves metrics on decoded spoken frames and does not cut a tool argument stream across units', async () => {
    const live = await setup();
    live.ctx.o5.ws.dispatch({ type: 'response.spoken.delta', steps: [{ kind: 'text', text: '准备调用' }],
      metrics: { kv_cache_length: 20000 } });
    live.ctx.o5.handleServerEvent({ type: 'response.tool_call.delta', tool_call_id: 'args-1', args_delta: '{' });
    live.ctx.o5.handleServerEvent({ type: 'response.spoken.end', reason: 'turn_eos' });
    live.commit();
    await tick();
    expect(live.connections()).toBe(1);
    live.ctx.o5.ws.dispatch({ type: 'response.tool_call.abort', tool_call_id: 'args-1' });
    live.commit();
    await until(() => live.connections() === 2);
  });

  it('waits for pending tools but does not append their results to init', async () => {
    const live = await setup();
    live.ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: 'location-1',
      name: 'get_client_location', args_raw: '{}' });
    await until(() => live.messages.some((m) => m.type === 'client.location.request'));
    live.commit(20000);
    await tick();
    expect(live.connections()).toBe(1);
    const request = live.messages.find((m) => m.type === 'client.location.request')!;
    if (request.type !== 'client.location.request') throw new Error('missing request');
    live.duplex.handleClientMessage({ type: 'client.location.result', requestId: request.requestId,
      status: 'granted', latitude: 39.9, longitude: 116.4, accuracyMeters: 10 });
    await tick();
    live.commit();
    await until(() => live.connections() === 2);
    expect(live.initText(1)).not.toContain('39.9');
    expect(live.initText(1)).not.toContain('切换收尾期间已完成的工具结果');
  });

  it('ignores old transport events, supports repeated rotations and preserves logical unit indices', async () => {
    const live = await setup();
    const { ctx } = live;
    const audio = { type: 'audio.chunk' as const, pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64') };
    live.duplex.handleClientMessage(audio);
    await tick();
    live.commit(20000, ctx.o5.ackQueue.pendingInputId);
    const old = ctx.o5.ws;
    await until(() => live.connections() === 2);
    old.dispatch({ type: 'response.spoken.delta', text: '旧连接迟到输出' });
    old.dispatch({ type: 'session.closed', reason: 'late close' });
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'two' });
    await until(() => live.states().at(-1)?.switching === false);
    expect(live.messages.some((m) => m.type === 'transcript.delta' && m.text === '旧连接迟到输出')).toBe(false);
    live.duplex.handleClientMessage(audio);
    await tick();
    live.commit(100, ctx.o5.ackQueue.pendingInputId);
    expect(live.messages.filter((m) => m.type === 'unit.tick').map((m) => m.unitIndex)).toEqual([1, 2]);
    live.commit(20000);
    await until(() => live.connections() === 3);
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'three' });
    await until(() => live.states().at(-1)?.switching === false);
    expect(live.inits).toHaveLength(3);
  });

  it.each([false, true])('repeats four rotations with fresh event snapshots and no inherited threshold request (plain=%s)', async (plain) => {
    let now = 1000;
    let batches = 0;
    const live = await setup({ plain, memory: { now: () => now, compressor: { compress: async (input) => {
      batches++;
      return { schemaVersion: 1, summary: `本批进展 ${batches}`, events: [{
        id: input.history.at(-1)?.eventIds[0] ?? null,
        kind: 'task', title: '持续任务', summary: `进展版本 ${batches}`, status: 'open', time: null, participants: [], legacySource: false,
        sources: input.records.map((row) => ({ recordId: row.id, start: row.offset, end: row.offset + row.text.length })),
      }] };
    } } } });
    const report = (tokens: number): void => {
      if (plain) live.ctx.o5.ws.dispatch({ type: 'response.output.delta', kind: 'listen', metrics: { kv_cache_length: tokens } });
      else live.commit(tokens);
    };
    let eventId: string | undefined;
    for (let round = 1; round <= 4; round++) {
      live.text(`第 ${round} 轮原始对话`);
      now += 300001;
      await live.ctx.foregroundMemory.tick();
      const snapshot = live.ctx.foregroundMemory.get(live.id, 'test-domain')!;
      expect(snapshot.version).toBe(round);
      eventId ??= snapshot.events[0]!.id;
      expect(snapshot.events[0]!.id).toBe(eventId);
      report(20000);
      report(21000); // A final high-usage report from the retiring session must not arm the next generation.
      const ignored = `第 ${round} 次切换期间的输入`;
      live.text(ignored);
      await until(() => live.connections() === round + 1);
      expect(live.inits).toHaveLength(round + 1);
      const segment = live.inits[round]!.system.segments.at(-1)!;
      if (segment.kind !== 'text') throw new Error('missing task segment');
      const { taskPrompt, memoryText } = vi.mocked(live.ctx.o5.buildInit).mock.calls[round]![0];
      expect(live.inits[round]!.system.segments).toHaveLength(live.inits[0]!.system.segments.length);
      expect(memoryText).toBe(`标题：持续任务\n状态：未完成\n时间：未明确\n摘要：进展版本 ${round}`);
      expect(segment.text).toBe(`${taskPrompt}\n\n${memoryText}`);
      expect(Buffer.byteLength(memoryText!)).toBeLessThanOrEqual(2000);
      expect(live.ctx.foregroundMemory.get(live.id, 'test-domain')?.cursor).toEqual(snapshot.cursor);
      expect(live.ctx.sessionTranscript.list(live.id).some((row) => row.text === ignored)).toBe(false);
      live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: `worker-${round + 1}` });
      await until(() => live.states().at(-1)?.switching === false);
      expect(live.ctx.sessionTranscript.list(live.id).filter((row) => row.text === ignored)).toHaveLength(0);
      report(100);
      report(19999);
      expect(live.states().at(-1)).toMatchObject({ active: true, switching: false, sessionId: live.id, modelGeneration: round + 1 });
      expect(live.connections()).toBe(round + 1);
      expect(live.ctx.foregroundMemory.get(live.id, 'test-domain')?.closed).toBe(false);
    }
    expect(live.ctx.sqlite.db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 });
    const retrieved = await live.ctx.foregroundMemory.retrieve('持续任务', 'test-domain');
    expect(retrieved.events[0]?.original.some((row) => row.text === '第 1 轮原始对话')).toBe(true);
    expect(retrieved.events[0]?.original.some((row) => row.text === '第 4 轮原始对话')).toBe(true);
    expect(live.states().some((state) => state.error)).toBe(false);
  });

  it('requires a new two-second silence after speech in every generation', async () => {
    const live = await setup();
    for (let round = 1; round <= 3; round++) {
      const transport = live.ctx.o5.ws;
      transport.onOutbound((event) => {
        if (event.type === 'input.append') queueMicrotask(() => live.commit(undefined, event.input_id));
      });
      const audio = (ms: number, amplitude = 0): void => live.duplex.handleClientMessage({
        type: 'audio.chunk', pcm16: speechPcm(ms, amplitude).toString('base64'),
      });
      audio(100, 8000);
      live.commit(20000);
      audio(1980);
      live.commit();
      expect(live.states().at(-1)?.switching).toBe(false);
      expect(live.connections()).toBe(round);
      audio(20);
      live.commit();
      await until(() => live.connections() === round + 1);
      live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: `worker-${round + 1}` });
      await until(() => live.states().at(-1)?.switching === false);
      live.commit(100);
      expect(live.states().at(-1)).toMatchObject({ active: true, switching: false, modelGeneration: round + 1 });
    }
    expect(live.states().some((state) => state.error)).toBe(false);
  });

  it('does not rotate on missing/per-unit metrics and respects configuration and disabling', async () => {
    const live = await setup();
    for (const metrics of [{ n_tokens: 99999 }, { kv_cache_length: '20000' }, { kv_cache_length: -1 }]) {
      live.ctx.o5.handleServerEvent({ type: 'response.unit.committed', metrics });
    }
    live.ctx.configCenter.set('interaction', 'sessionContextTokenLimit', 0);
    live.commit(99999);
    await tick();
    expect(live.connections()).toBe(1);
    live.ctx.configCenter.set('interaction', 'sessionContextTokenLimit', 5000);
    live.commit(5000);
    await until(() => live.connections() === 2);
    expect(contextTokens({ context_tokens: 100 })).toBe(100);
  });

  it('plain mode keeps occupancy from listen frames without manufacturing ACKs', async () => {
    const live = await setup({ plain: true });
    live.ctx.o5.ws.dispatch({ type: 'response.output.delta', kind: 'listen', metrics: { kv_cache_length: 20000 } });
    await until(() => live.connections() === 2);
    expect(live.inits).toHaveLength(2);
  });

  it('plain mode waits for outstanding output before replacing the connection', async () => {
    const live = await setup({ plain: true });
    live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64') });
    await tick();
    live.ctx.o5.ws.dispatch({ type: 'response.output.delta', kind: 'listen', input_id: 'unit_000', metrics: { kv_cache_length: 20000 } });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(live.connections()).toBe(1);
    live.ctx.o5.ws.dispatch({ type: 'response.output.delta', kind: 'listen', input_id: 'unit_001', metrics: { kv_cache_length: 20100 } });
    await until(() => live.connections() === 2);
  });

  it('does not dispatch any paused media to the Fork, perception or recording', async () => {
    const live = await setup();
    live.commit(20000);
    await until(() => live.connections() === 2);
    const publish = vi.spyOn(live.ctx.forkHub, 'publish');
    const feedUserAudio = vi.fn();
    const feedAudio = vi.fn();
    const feedFrame = vi.fn();
    live.ctx.provide('recording', { feedUserAudio, endSession: () => {} } as unknown as Context['recording']);
    live.ctx.provide('perception', { feedAudio, feedFrame } as unknown as Context['perception']);
    live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: speechPcm(100, 8000).toString('base64') });
    live.duplex.handleClientMessage({ type: 'video.frame', jpeg: 'aW1hZ2U=', source: 'camera' });
    live.duplex.handleClientMessage({ type: 'image.input', data: 'aW1hZ2U=', mimeType: 'image/jpeg', source: 'upload' });
    live.text('切换期间文字');
    expect(publish).not.toHaveBeenCalled();
    expect(feedUserAudio).not.toHaveBeenCalled();
    expect(feedAudio).not.toHaveBeenCalled();
    expect(feedFrame).not.toHaveBeenCalled();
    live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'ready' });
    await until(() => live.states().at(-1)?.switching === false);
    expect(publish).not.toHaveBeenCalled();
    live.text('恢复后文字');
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('reports init timeout and never accepts paused input', async () => {
    const live = await setup({ timeout: 100 });
    live.commit(20000);
    live.text('不能提前投递');
    await until(() => live.states().some((s) => s.error?.includes('切换超时')));
    expect(live.states().at(-1)?.active).toBe(false);
    live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'too-late' });
    await tick();
    expect(live.states().at(-1)?.active).toBe(false);
    expect(live.ctx.sessionTranscript.list(live.id).some((r) => r.text === '不能提前投递')).toBe(false);
  });

  it('drains old ACKs, ignores paused audio and accepts fresh audio after readiness', async () => {
    const live = await setup();
    const audio = (sample: number) => ({ type: 'audio.chunk' as const,
      pcm16: Buffer.from(new Int16Array(UNIT_PCM16_BYTES / 2).fill(sample).buffer).toString('base64') });
    live.duplex.handleClientMessage(audio(1));
    live.duplex.handleClientMessage(audio(2));
    await tick();
    live.commit(20000, live.ctx.o5.ackQueue.pendingInputId);
    const oldPending = live.ctx.o5.ackQueue.pendingInputId;
    for (let i = 3; i <= 8; i++) live.duplex.handleClientMessage(audio(i));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(live.connections()).toBe(1); // second old input has not committed
    live.commit(undefined, oldPending);
    await until(() => live.connections() === 2);
    const received: string[] = [];
    live.ctx.o5.ws.onOutbound((event) => {
      if (event.type !== 'input.append') return;
      received.push(event.input.audio);
      queueMicrotask(() => live.commit(100, event.input_id));
    });
    expect(received).toHaveLength(0);
    live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'two' });
    await until(() => live.states().at(-1)?.switching === false);
    expect(received).toHaveLength(0);
    live.duplex.handleClientMessage(audio(9));
    await until(() => received.length === 1);
    expect(received.map((value) => Math.round(Buffer.from(value, 'base64').readFloatLE(0) * 32768))).toEqual([9]);
  });

  it('waits for the received speech transcription before constructing init', async () => {
    const inputs: memory.CompactInput[] = [];
    const live = await setup({ memory: { compressor: { compress: async (input) => {
      inputs.push(input); return compactReply(input, '最后语音的压缩摘要');
    } } } });
    let release!: () => void;
    let started = false;
    live.ctx.provide('recording', {
      flushForHandoff: async () => {
        started = true;
        await new Promise<void>((resolve) => { release = resolve; });
        live.ctx.sessionTranscript.observe(live.id, { type: 'transcript.delta', role: 'user', text: '最后一句转写', source: 'asr' });
      },
      endSession: () => {},
    } as Context['recording']);
    live.commit(20000);
    await until(() => started);
    expect(live.connections()).toBe(1);
    expect(inputs).toHaveLength(0);
    release();
    await until(() => live.connections() === 2);
    expect(inputs[0]?.records.map((r) => r.text)).toEqual(['最后一句转写']);
    expect(live.initText(1)).toContain('最后语音的压缩摘要');
    expect(live.initText(1)).not.toContain('最后一句转写');
    expect(live.ctx.sessionTranscript.list(live.id).some((row) => row.text === '最后一句转写')).toBe(true);
  });

  it('keeps input blocked after connection rejection and retries until init succeeds', async () => {
    const live = await setup({ connect: async (generation) => {
      if (generation === 2) throw new Error('worker refused init');
    } });
    live.commit(20000);
    live.text('切换期间忽略');
    await until(() => live.connections() === 2);
    await tick();
    expect(live.states().at(-1)).toMatchObject({ active: true, switching: true });
    expect(live.states().some((s) => s.error)).toBe(false);
    expect(live.ctx.sessionTranscript.list(live.id).some((r) => r.text === '切换期间忽略')).toBe(false);
    await until(() => live.connections() === 3, 4000);
    live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'recovered' });
    await until(() => live.states().at(-1)?.switching === false);
    expect(live.states().at(-1)).toMatchObject({ active: true, modelGeneration: 3, sessionId: live.id });
    expect(live.ctx.sessionTranscript.list(live.id).filter((r) => r.text === '切换期间忽略')).toHaveLength(0);
    expect(live.inits[2]).toEqual(live.inits[1]);
  });

  it('retries a gateway HTTP 403 error over real WebSockets with input paused until created', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const sockets: WebSocket[] = [];
    const frames: Array<Array<{ type: string; input?: { input_id: string; audio: string } }>> = [];
    server.on('connection', (socket) => {
      const index = sockets.length;
      sockets.push(socket); frames.push([]);
      socket.on('message', (data) => {
        const frame = JSON.parse(String(data));
        frames[index]!.push(frame);
        if (frame.type === 'session.init' && index === 0) socket.send(JSON.stringify({ type: 'session.created', session_id: 'original' }));
        if (frame.type === 'session.init' && index === 1) {
          socket.send(JSON.stringify({ type: 'error', error: { code: 'session_failed', message: 'server rejected WebSocket connection: HTTP 403' } }));
          socket.close();
        }
        if (frame.type === 'input.append') socket.send(JSON.stringify({ type: 'response.unit.committed', input_id: frame.input.input_id,
          metrics: { kv_cache_length: 100 } }));
      });
      socket.send(JSON.stringify({ type: 'session.queue_done' }));
    });
    let live: Awaited<ReturnType<typeof setup>> | undefined;
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw Error('missing address');
      live = await setup({ endpoint: `ws://127.0.0.1:${address.port}/v1/realtime`,
        tokenCounter: { count: async () => ({ tokens: 10, method: 'sdk' }) } });
      await until(() => live!.states().at(-1)?.backendPhase === 'ready');
      live.commit(20000);
      live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64') });
      await until(() => frames[1]?.length === 1);
      expect(live.states().at(-1)).toMatchObject({ active: true, switching: true });
      expect(live.states().some((s) => s.error)).toBe(false);
      await until(() => frames[2]?.length === 1, 4000);
      expect(frames[1]!.map((f) => f.type)).toEqual(['session.init']);
      expect(frames[2]!.map((f) => f.type)).toEqual(['session.init']);
      sockets[2]!.send(JSON.stringify({ type: 'session.created', session_id: 'recovered' }));
      await until(() => live!.states().at(-1)?.switching === false);
      expect(frames[2]!.map((f) => f.type)).toEqual(['session.init']);
      live.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.alloc(UNIT_PCM16_BYTES).toString('base64') });
      await until(() => frames[2]?.length === 2);
      expect(frames[2]!.map((f) => f.type)).toEqual(['session.init', 'input.append']);
      expect(live.states().at(-1)).toMatchObject({ active: true, sessionId: live.id, modelGeneration: 3 });
      expect(live.states().some((s) => s.error)).toBe(false);
    } finally {
      live?.duplex.stop();
      for (const socket of sockets) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('ignores failed-attempt late frames while waiting for another init', async () => {
    const live = await setup();
    live.commit(20000);
    live.text('不应回放');
    await until(() => live.connections() === 2);
    const failed = live.ctx.o5.ws;
    failed.dispatch({ type: 'error', error: { code: 'session_failed', message: 'HTTP 403' } });
    await tick();
    failed.dispatch({ type: 'session.created', session_id: 'late' });
    failed.dispatch({ type: 'response.spoken.delta', text: '迟到口播' });
    expect(live.states().at(-1)?.switching).toBe(true);
    expect(live.messages.some((m) => m.type === 'transcript.delta' && m.text === '迟到口播')).toBe(false);
    await until(() => live.connections() === 3, 4000);
    failed.dispatch({ type: 'session.closed', reason: 'late close' });
    live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'new' });
    await until(() => live.states().at(-1)?.switching === false);
    expect(live.ctx.sessionTranscript.list(live.id).filter((r) => r.text === '不应回放')).toHaveLength(0);
    expect(live.states().some((s) => s.error)).toBe(false);
  });

  it('cancels the retry backoff immediately when the user ends the session', async () => {
    const live = await setup({ connect: async (generation) => {
      if (generation > 1) throw new Error('HTTP 403');
    } });
    live.commit(20000);
    await until(() => live.connections() === 2);
    await tick();
    live.duplex.stop();
    const count = live.messages.length;
    await new Promise((resolve) => setTimeout(resolve, 2100));
    expect(live.connections()).toBe(2);
    expect(live.messages).toHaveLength(count);
  });

  it('新一代 init 组装不出来（InitAudioError，参考音频读不出来）：立即终止换代、报可读原因 + errorField，不退避重试、不再加代次', async () => {
    const live = await setup();
    vi.mocked(live.ctx.o5.buildInit).mockImplementation(() => {
      throw new o5.InitAudioError('TTS Prompt 音频（o5-adapter.ttsPromptAudioPath）找不到本机文件 /gone/ref.wav：请确认路径', 'o5-adapter.ttsPromptAudioPath');
    });
    const startedAt = Date.now();
    live.commit(20000);
    await until(() => live.states().some((s) => s.errorKind === 'unconfigured'));
    expect(Date.now() - startedAt).toBeLessThan(1_500); // 不按 2s / 4s… 退避重试到 10 分钟切换超时
    const failed = live.states().at(-1)!;
    expect(failed).toMatchObject({ active: false, switching: false, errorKind: 'unconfigured', errorField: 'o5-adapter.ttsPromptAudioPath', sessionId: live.id });
    expect(failed.error).toBe('会话切换失败：语音模型配置有误：TTS Prompt 音频（o5-adapter.ttsPromptAudioPath）找不到本机文件 /gone/ref.wav：请确认路径。改好后重新开始会话。');
    await new Promise((resolve) => setTimeout(resolve, 2_300)); // 过了首个退避间隔（2s）也没有再试
    expect(vi.mocked(live.ctx.o5.buildInit)).toHaveBeenCalledTimes(2); // 首代 + 这一次
    expect(live.connections()).toBe(1); // 没去连新一代
    expect(live.ctx.o5.sessionGeneration).toBe(2);
    expect(live.states().filter((s) => s.error !== undefined)).toHaveLength(1);
  });

  it('times out the entire retry period, not just an individual connection attempt', async () => {
    const live = await setup({ timeout: 2500, connect: async (generation) => {
      if (generation > 1) throw new Error('HTTP 403');
    } });
    live.commit(20000);
    await until(() => live.connections() === 3, 4000);
    expect(live.states().at(-1)).toMatchObject({ active: true, switching: true });
    await until(() => live.states().some((s) => s.error?.includes('切换超时')));
    expect(live.states().at(-1)?.error).toContain('HTTP 403');
    expect(live.states().at(-1)).toMatchObject({ active: false, switching: false });
    expect(live.connections()).toBe(3);
  });

  it('accepts the ten-minute timeout and discards ten minutes of input without replay', async () => {
    const live = await setup();
    expect(live.ctx.configCenter.get('interaction', 'sessionSwitchTimeoutMs', 0)).toBe(600000);
    live.commit(20000);
    await until(() => live.connections() === 2);
    const chunk = { type: 'audio.chunk' as const, pcm16: speechPcm(100).toString('base64') };
    for (let n = 0; n < 6000; n++) live.duplex.handleClientMessage(chunk);
    await tick();
    expect(live.states().at(-1)).toMatchObject({ active: true, switching: true });
    expect(live.states().some((s) => s.error)).toBe(false);
    const received: unknown[] = [];
    live.ctx.o5.ws.onOutbound((event) => received.push(event));
    live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'ready' });
    await until(() => live.states().at(-1)?.switching === false);
    expect(received).toHaveLength(0);
  });

  it('keeps adapter tool IDs native after rotation; generation mapping belongs to the bridge', async () => {
    const live = await setup();
    const events: Array<{ type: string; tool_call_id?: string }> = [];
    live.ctx.o5.onServerEvent((event) => events.push(event));
    live.commit(20000);
    await until(() => live.connections() === 2);
    live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'two' });
    await until(() => live.states().at(-1)?.switching === false);
    live.ctx.o5.ws.dispatch({ type: 'response.tool_call.delta', tool_call_id: 'call_1', args_delta: '1+1' });
    const id = events.at(-1)!.tool_call_id!;
    expect(id).toBe('call_1');
    expect(live.ctx.o5.pushToolResult(id, '2')[0]).toMatchObject({ tool_call_id: 'call_1' });
  });

  it('ending during init cancels rotation and late readiness cannot revive the session', async () => {
    const live = await setup();
    live.commit(20000);
    await until(() => live.connections() === 2);
    live.duplex.stop();
    const count = live.messages.length;
    live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'late' });
    await tick();
    expect(live.messages).toHaveLength(count);
    expect(live.ctx.foregroundMemory.get(live.id, 'test-domain')?.closed).toBe(true);
  });

  it('does not endlessly rotate when injected context already exceeds the threshold', async () => {
    const live = await setup();
    live.commit(20000);
    await until(() => live.connections() === 2);
    live.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'two' });
    await until(() => live.states().at(-1)?.switching === false);
    live.commit(20000);
    expect(live.states().at(-1)?.error).toContain('首个上下文用量');
    expect(live.connections()).toBe(2);
  });
});

describe('user speech boundary detection', () => {
  it('detects quiet speech at the end of a mostly silent chunk; empty/malformed audio cannot open the gate', () => {
    const gate = new UserSpeechGate();
    expect(gate.canSwitch(800)).toBe(true);
    // 20ms speech at -40dBFS; averaging the full second would hide it below -45dBFS.
    expect(gate.observe(Buffer.concat([speechPcm(980), speechPcm(20, 328)]), -45)).toBe(true);
    expect(gate.canSwitch(800)).toBe(false);
    gate.observe(speechPcm(780), -45);
    gate.observe(Buffer.alloc(0), -45);
    expect(gate.canSwitch(800)).toBe(false);
    gate.observe(speechPcm(20), -45);
    expect(gate.canSwitch(800)).toBe(true);
    gate.observe(Buffer.alloc(1), -45);
    expect(gate.canSwitch(800)).toBe(false);
  });
});
