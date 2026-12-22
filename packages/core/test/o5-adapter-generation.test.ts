/**
 * o5-adapter 多代（会话切换）单测：
 * - UnitFramer 构造参数 startSeq：下一个 unit = startSeq + 1；
 * - resetTransport({ startUnitSeq }) 透传给新分帧器，不传回到 unit_001；
 * - adapter 级 onOutbound 跨 resetTransport 存活（与 onUnitFramed 同模式），退订后不再回调；
 * - setSession(sessionId, generation)：代次 ≥ 2 时指标 payload 带 generation，首代不带（老口径不变）；
 * - 已 close() 的旧连接忽略一切迟到帧（不再进共享适配器的 ACK 队列 / 上层回调）；
 * - outbox 音频 unit 上限：超出丢最旧并回调（adapter 记 unit_dropped，reason=outbox_overflow）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { METRIC_KIND, UNIT_PCM16_BYTES, formatInputId, type InputAppendEvent, type O5ClientEvent, type O5ServerEvent } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as metricsPlugin from '../src/plugins/metrics';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import { UnitFramer } from '../src/plugins/o5-adapter/unit-framer';
import { O5WsClient, OUTBOX_MAX_INPUT_UNITS } from '../src/plugins/o5-adapter/ws-client';

const contexts: Context[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const FULL_UNIT = new Uint8Array(UNIT_PCM16_BYTES);

async function createCtx(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime'); // 只需「已配置」，不会真连
  ctx.plugin(metricsPlugin);
  ctx.plugin(o5AdapterPlugin);
  await tick();
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

const appendEvent = (seq: number): InputAppendEvent => ({
  type: 'input.append',
  input_id: formatInputId(seq),
  input: { audio: '', input_id: formatInputId(seq) },
});

describe('UnitFramer startSeq', () => {
  it('下一个 unit 从 startSeq + 1 编号；缺省从 unit_001 起；非法 startSeq 当 0', () => {
    expect(new UnitFramer('audio', 5).push({ pcm16: FULL_UNIT })[0]!.input_id).toBe('unit_006');
    const framer = new UnitFramer('audio', 5);
    expect(framer.lastSeq).toBe(5);
    framer.push({ pcm16: FULL_UNIT });
    expect(framer.lastSeq).toBe(6);
    expect(new UnitFramer().push({ pcm16: FULL_UNIT })[0]!.input_id).toBe('unit_001');
    expect(new UnitFramer('audio', -3).push({ pcm16: FULL_UNIT })[0]!.input_id).toBe('unit_001');
    expect(new UnitFramer('audio', Number.NaN).push({ pcm16: FULL_UNIT })[0]!.input_id).toBe('unit_001');
  });
});

describe('O5Adapter 多代', () => {
  it('resetTransport({ startUnitSeq }) 让新分帧器接着上一代编号；不传回到 unit_001', async () => {
    const ctx = await createCtx();
    ctx.o5.resetTransport({ startUnitSeq: 10 });
    expect(ctx.o5.pushAudio({ pcm16: FULL_UNIT }).map((unit) => unit.input_id)).toEqual(['unit_011']);
    expect(ctx.o5.framer.lastSeq).toBe(11);
    ctx.o5.resetTransport({});
    expect(ctx.o5.pushAudio({ pcm16: FULL_UNIT }).map((unit) => unit.input_id)).toEqual(['unit_001']);
  });

  it('adapter 级 onOutbound 跨 resetTransport 存活；退订后不再回调', async () => {
    const ctx = await createCtx();
    const seen: O5ClientEvent[] = [];
    const off = ctx.o5.onOutbound((event) => seen.push(event));
    ctx.o5.pushToolResult('tc_000001', '第一代的回填');
    expect(seen.map((event) => event.type)).toEqual(['input.tool_result']);
    ctx.o5.resetTransport({ startUnitSeq: 1 });
    ctx.o5.pushToolResult('tc_000001', '第二代的回填');
    ctx.o5.pushAudio({ pcm16: FULL_UNIT });
    expect(seen.map((event) => event.type)).toEqual(['input.tool_result', 'input.tool_result', 'input.append']);
    expect((seen[2] as InputAppendEvent).input_id).toBe('unit_002');
    off();
    ctx.o5.pushToolResult('tc_000002', '退订后');
    expect(seen).toHaveLength(3);
  });

  it('setSession(sessionId, generation)：代次 ≥ 2 的指标 payload 带 generation，首代不带', async () => {
    const ctx = await createCtx();
    const speakTurn = (): void => {
      ctx.o5.ws.dispatch({ type: 'response.spoken.delta', unit_index: 1, steps: [{ kind: 'text', text: '你好' }] });
      ctx.o5.ws.dispatch({ type: 'response.spoken.end', unit_index: 1, reason: 'turn_eos' });
    };
    ctx.o5.setSession('sess_a', 2);
    expect(ctx.o5.sessionGeneration).toBe(2);
    speakTurn();
    const second = ctx.metrics.recent({ kind: METRIC_KIND.SENTENCE })[0];
    expect(second).toMatchObject({ sessionId: 'sess_a', payload: { reason: 'turn_eos', generation: 2 } });

    ctx.o5.setSession('sess_a');
    expect(ctx.o5.sessionGeneration).toBe(1);
    speakTurn();
    const first = ctx.metrics.recent({ kind: METRIC_KIND.SENTENCE })[0];
    expect(first?.payload).toEqual({ reason: 'turn_eos' });
    // 非法代次当 1
    ctx.o5.setSession('sess_a', 0);
    expect(ctx.o5.sessionGeneration).toBe(1);
  });

  it('已 close() 的旧连接忽略迟到帧：不进上层回调，也不碰新连接的 ACK 队列', async () => {
    const ctx = await createCtx();
    const old = ctx.o5.ws;
    ctx.o5.resetTransport({});
    expect(old.isClosed).toBe(true);
    expect(ctx.o5.ws.isClosed).toBe(false);
    const seen: O5ServerEvent[] = [];
    ctx.o5.onServerEvent((event) => seen.push(event));
    // 新连接冷启动中：第一个 unit 在途，之后的排队（冷启动缓冲容量 30，不丢）
    ctx.o5.pushAudio({ pcm16: FULL_UNIT });
    ctx.o5.pushAudio({ pcm16: FULL_UNIT });
    expect(ctx.o5.ackQueue.pendingInputId).toBe('unit_001');
    // 旧连接的迟到 ACK：一律忽略——否则会把新队列误判为已暖（容量回落到 2）并错配 in-flight
    old.dispatch({ type: 'response.unit.committed', input_id: 'unit_001', unit_index: 0 });
    old.dispatch({ type: 'response.spoken.end', unit_index: 1, reason: 'turn_eos' });
    expect(seen).toHaveLength(0);
    expect(ctx.o5.ackQueue.pendingInputId).toBe('unit_001');
    // 新连接的帧照常
    ctx.o5.ws.dispatch({ type: 'response.unit.committed', input_id: 'unit_001', unit_index: 0 });
    expect(seen.map((event) => event.type)).toEqual(['response.unit.committed']);
    expect(ctx.o5.ackQueue.pendingInputId).toBe('unit_002');
  });

  it('outbox 音频 unit 上限：超出丢最旧并回调，非音频事件不丢；默认上限 ≥ 30 个 unit', () => {
    expect(OUTBOX_MAX_INPUT_UNITS).toBeGreaterThanOrEqual(30);
    const dropped: InputAppendEvent[] = [];
    const client = new O5WsClient('ws://o5.invalid/v1/realtime', {
      outboxMaxInputUnits: 2,
      onOutboxDropped: (event) => dropped.push(event),
    });
    client.send({ type: 'input.standalone', text: '非音频事件' });
    client.send(appendEvent(1));
    client.send(appendEvent(2));
    expect(client.queuedInputUnits).toBe(2);
    expect(dropped).toHaveLength(0);
    client.send(appendEvent(3));
    expect(dropped.map((event) => event.input_id)).toEqual(['unit_001']);
    expect(client.queuedInputUnits).toBe(2);
    client.send({ type: 'input.tool_result', tool_call_id: 'tc_000001', result: '结论' });
    expect(client.queuedInputUnits).toBe(2);
    expect(dropped).toHaveLength(1);
  });

  it('adapter 把 outbox 丢帧记成 unit_dropped（reason=outbox_overflow）', async () => {
    const ctx = await createCtx();
    ctx.o5.setSession('sess_b', 2);
    // 普通双工（fc=false）：ACK 队列旁路，音频直接进 outbox——连接未建立时靠 outbox 上限保实时
    ctx.o5.resetTransport({ fc: false });
    for (let index = 0; index < OUTBOX_MAX_INPUT_UNITS + 1; index += 1) ctx.o5.pushAudio({ pcm16: FULL_UNIT });
    expect(ctx.o5.ws.queuedInputUnits).toBe(OUTBOX_MAX_INPUT_UNITS);
    const drops = ctx.metrics.recent({ kind: METRIC_KIND.UNIT_DROPPED, sessionId: 'sess_b' });
    expect(drops).toHaveLength(1);
    expect(drops[0]).toMatchObject({ refId: 'unit_001', payload: { reason: 'outbox_overflow', generation: 2 } });
  });
});
