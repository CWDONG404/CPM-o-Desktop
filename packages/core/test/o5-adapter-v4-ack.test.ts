/**
 * o5-adapter × semantic-v4 的 one-in-flight ACK（review 致命项）：v4 的 response.unit.committed 不带 input_id
 * （10-13 真机 B/C/E/F/G/H/I/J/J2 全部 0 条带），只有 unit_index；unit_index 是服务端按到达计的序号。旧回退
 * 「unit_index+1 重建 id」在丢帧 / 换代续号之后必错，in-flight 永不释放 → 整场失聪。
 *
 * 这里用真实的 o5-adapter（AckQueue + O5WsClient + SemanticV4Codec 解码）配一个照真机形状回帧的模拟服务端：
 * 每收到一条 input.append 回 response.unit.started{input_id, unit_index=到达序号} + committed{unit_index}（不带 input_id）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { UNIT_PCM16_BYTES } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';

const contexts: Context[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const FULL_UNIT = new Uint8Array(UNIT_PCM16_BYTES);

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function createCtx(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/e/demo/v1/realtime'); // 只需「已配置」，不会真连
  ctx.configCenter.set('o5-adapter', 'dialect', 'semantic-v4');
  ctx.plugin(o5AdapterPlugin);
  await tick();
  contexts.push(ctx);
  return ctx;
}

/**
 * 照真机形状回帧的模拟 v4 服务端：记下真正上了 wire 的 unit（adapter 级 onOutbound），serve() 把还没处理的逐条处理——
 * unit_index 是本连接的到达序号（从 0 起），committed 只带 unit_index（+ resume / server_send_ts，真机原样）。
 * committed 释放 in-flight 后 adapter 立刻发下一条，serve 循环接着处理，直到队列排空。
 */
function realShapeServer(ctx: Context) {
  const received: string[] = [];
  let served = 0;
  const off = ctx.o5.onOutbound((event) => {
    if (event.type === 'input.append') received.push(event.input_id);
  });
  return {
    received,
    /** 换代：新连接从 0 重新计 unit_index。 */
    reconnect(): void {
      received.length = 0;
      served = 0;
    },
    serve(): void {
      while (served < received.length) {
        const unitIndex = served;
        const inputId = received[served]!;
        served += 1;
        ctx.o5.ws.dispatch({ type: 'response.unit.started', input_id: inputId, unit_index: unitIndex, tool_events: [], standalone_events: [] });
        ctx.o5.ws.dispatch({
          type: 'response.unit.committed',
          unit_index: unitIndex,
          resume: { status: 'unavailable', reason: 'resume_not_supported' },
          server_send_ts: 1791864114.16 + unitIndex,
        });
      }
    },
    off,
  };
}

describe('semantic-v4 ACK：committed 不带 input_id 也能持续推进', () => {
  it('队列满丢最旧之后（服务端收到的 id 不连续）：in-flight 照样释放，此后每拍照常上 wire', async () => {
    const ctx = await createCtx();
    ctx.o5.resetTransport({ fc: true });
    const server = realShapeServer(ctx);
    ctx.o5.pushAudio({ pcm16: FULL_UNIT });
    server.serve(); // 首个 ACK：队列暖了，容量回到 2
    // 服务端慢了一拍：unit_002 在途，后面 4 个只留最近 2 个（丢 unit_003 / unit_004）
    for (let index = 0; index < 5; index += 1) ctx.o5.pushAudio({ pcm16: FULL_UNIT });
    server.serve();
    expect(server.received).toEqual(['unit_001', 'unit_002', 'unit_005', 'unit_006']);
    expect(ctx.o5.ackQueue.isIdle).toBe(true);
    // 持续推进：之后每拍都立即上 wire、被 ACK
    for (let index = 0; index < 20; index += 1) {
      expect(ctx.o5.pushAudio({ pcm16: FULL_UNIT }).map((unit) => unit.input_id)).toHaveLength(1);
      server.serve();
    }
    expect(server.received).toHaveLength(24);
    expect(server.received.at(-1)).toBe('unit_026');
    expect(ctx.o5.inputsIdle).toBe(true);
  });

  it('换代续号（startUnitSeq：新连接首个 unit 是 unit_031，服务端 unit_index 从 0 起）：照样释放、持续推进', async () => {
    const ctx = await createCtx();
    ctx.o5.resetTransport({ fc: true });
    const server = realShapeServer(ctx);
    for (let index = 0; index < 30; index += 1) {
      ctx.o5.pushAudio({ pcm16: FULL_UNIT });
      server.serve();
    }
    expect(server.received.at(-1)).toBe('unit_030');
    // 会话中途开视频：换一代连接，unit 号接着上一代
    ctx.o5.resetTransport({ fc: true, mediaMode: 'video', startUnitSeq: 30 });
    server.reconnect();
    for (let index = 0; index < 10; index += 1) {
      ctx.o5.pushAudio({ pcm16: FULL_UNIT, videoFrames: ['/9j/frame'] });
      server.serve();
    }
    expect(server.received).toEqual(Array.from({ length: 10 }, (_, index) => `unit_0${31 + index}`));
    expect(ctx.o5.ackQueue.isIdle).toBe(true);
  });
});
