/**
 * wire-events 台账单测：
 * - sanitizeWireEvent：base64 媒体字段摘要化（audio/pcm16/jpeg/*_b64/video_frames）、
 *   字节量统计、非媒体字段原样保留；
 * - WireLedgerService：ordinal 会话内单调（跨 generation 连续）、committed/unitIndex
 *   推导、媒体帧按秒聚合成 media.summary、环形保留（超上限删最旧会话）、开关；
 * - 查询：listSessions / listEvents(filter) / stats；
 * - o5-adapter 接入：上行（ws.send 语义层观测）与下行（handleServerEvent）落账。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { WireMediaSummary } from '@cpmo/protocol';
import { MEMORY_DB, WIRE_EVENT_TYPE_MEDIA_SUMMARY } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { sanitizeWireEvent } from '../src/services/wire-ledger';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as wireLedgerPlugin from '../src/plugins/wire-ledger';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';

const contexts: Context[] = [];

async function createTestContext(extraPlugins: unknown[] = []): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(wireLedgerPlugin);
  for (const plugin of extraPlugins) ctx.plugin(plugin as Parameters<Context['plugin']>[0]);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

/** n 字节内容的 base64（解码字节数恰为 n）。 */
const b64 = (n: number): string => Buffer.alloc(n, 0x41).toString('base64');

describe('sanitizeWireEvent', () => {
  it('base64 媒体字段被替换为 {__media, kind, bytes, preview48}，大小统计正确', () => {
    const payload = {
      type: 'audio.chunk',
      pcm16: b64(3_000),
      seq: 7,
      nested: { jpeg: b64(1_200), note: 'hello' },
      raw_b64: b64(300),
    };
    const { sanitized, stats } = sanitizeWireEvent(payload);
    const out = sanitized as Record<string, unknown>;
    const pcm = out.pcm16 as WireMediaSummary;
    expect(pcm.__media).toBe(true);
    expect(pcm.kind).toBe('audio');
    expect(pcm.bytes).toBe(3_000);
    expect(pcm.preview48).toHaveLength(48);
    const jpeg = (out.nested as Record<string, unknown>).jpeg as WireMediaSummary;
    expect(jpeg.kind).toBe('image/jpeg');
    expect(jpeg.bytes).toBe(1_200);
    const raw = out.raw_b64 as WireMediaSummary;
    expect(raw.kind).toBe('base64');
    // 非媒体字段原样保留
    expect(out.seq).toBe(7);
    expect((out.nested as Record<string, unknown>).note).toBe('hello');
    // 字节量累计
    expect(stats.mediaBytes).toBe(3_000 + 1_200 + 300);
    expect(stats.audioBytes).toBe(3_000);
    expect(stats.videoBytes).toBe(1_200);
    expect(stats.base64Fields).toEqual(['pcm16', 'nested.jpeg', 'raw_b64']);
    // 落库前提：序列化结果不含任何原始 base64 长串
    expect(JSON.stringify(sanitized)).not.toContain(b64(3_000).slice(48, 120));
    // 原对象不被修改
    expect(payload.pcm16).toBe(b64(3_000));
  });

  it('video_frames 数组逐帧摘要化并计帧数', () => {
    const { sanitized, stats } = sanitizeWireEvent({
      type: 'input.append',
      input: { audio: b64(64_000), input_id: 'u1', video_frames: [b64(2_000), b64(2_500)] },
    });
    const input = (sanitized as Record<string, unknown>).input as Record<string, unknown>;
    const frames = input.video_frames as WireMediaSummary[];
    expect(frames).toHaveLength(2);
    expect(frames[0]?.kind).toBe('image/jpeg');
    expect(frames[1]?.bytes).toBe(2_500);
    expect(frames[1]?.index).toBe(1);
    expect(stats.videoFrameCount).toBe(2);
    expect(stats.audioBytes).toBe(64_000);
    expect(stats.videoBytes).toBe(4_500);
  });

  it('规则可注入覆盖（mediaKeys / previewChars）', () => {
    const { sanitized } = sanitizeWireEvent({ blob: b64(90) }, { mediaKeys: ['blob'], previewChars: 8 });
    const blob = (sanitized as Record<string, unknown>).blob as WireMediaSummary;
    expect(blob.__media).toBe(true);
    expect(blob.preview48).toHaveLength(8);
  });

  it('静态图片与客户端定位进入台账前会脱敏', () => {
    const image = b64(3_000);
    const imageResult = sanitizeWireEvent({
      type: 'image.input',
      data: image,
      mimeType: 'image/jpeg',
      source: 'upload',
    });
    const imagePayload = imageResult.sanitized as Record<string, unknown>;
    expect(imagePayload.data).toMatchObject({ __media: true, kind: 'image/jpeg', bytes: 3_000 });
    expect(JSON.stringify(imagePayload)).not.toContain(image.slice(48, 120));

    const locationResult = sanitizeWireEvent({
      type: 'client.location.result',
      requestId: 'loc_1',
      status: 'granted',
      latitude: 31.2304,
      longitude: 121.4737,
      accuracyMeters: 25,
    });
    expect(locationResult.sanitized).toMatchObject({
      latitude: '[redacted]',
      longitude: '[redacted]',
      accuracyMeters: 25,
    });
  });

  it('semantic-v4：{source:base64} 音频引用的 data、*_base64 键（audio_base64 / voice.*_audio_base64）摘要化，path 引用原样', () => {
    const wav = b64(200_000);
    const pcm = b64(64_000);
    const { sanitized, stats } = sanitizeWireEvent({
      type: 'session.init',
      payload: {
        protocol_version: '4',
        system: {
          segments: [
            { kind: 'text', text: '任务' },
            { kind: 'audio', audio: { source: 'base64', format: 'wav', data: wav } },
            { kind: 'audio', audio: { source: 'path', file_path: '/srv/ref06.wav' } },
          ],
        },
        tts_prompt_audio: { source: 'base64', format: 'wav', data: wav },
        voice: { ref_audio_base64: pcm, tts_ref_audio_base64: pcm },
      },
    });
    const text = JSON.stringify(sanitized);
    expect(text).not.toContain(wav.slice(48, 200));
    expect(text).not.toContain(pcm.slice(48, 200));
    expect(text.length).toBeLessThan(2_000);
    const payload = (sanitized as { payload: Record<string, any> }).payload;
    expect(payload.system.segments[1].audio).toMatchObject({ source: 'base64', format: 'wav', data: { __media: true, kind: 'audio', bytes: 200_000 } });
    expect(payload.system.segments[2].audio).toEqual({ source: 'path', file_path: '/srv/ref06.wav' });
    expect(payload.tts_prompt_audio.data).toMatchObject({ __media: true, kind: 'audio' });
    expect(payload.voice.ref_audio_base64).toMatchObject({ __media: true, kind: 'audio', bytes: 64_000 });
    expect(payload.voice.tts_ref_audio_base64).toMatchObject({ __media: true, kind: 'audio' });
    expect(stats.audioBytes).toBe(2 * 200_000 + 2 * 64_000);
    // v4 input.append 文档形
    const append = sanitizeWireEvent({ type: 'input.append', input: { input_id: 'unit_001', audio_base64: pcm, sample_rate: 16000 } });
    expect((append.sanitized as { input: Record<string, unknown> }).input).toMatchObject({
      input_id: 'unit_001',
      sample_rate: 16000,
      audio_base64: { __media: true, kind: 'audio', bytes: 64_000 },
    });
  });
});

describe('WireLedgerService', () => {
  it('ordinal 会话内单调；beginGeneration 重连 +1 后 ordinal 继续递增', async () => {
    const ctx = await createTestContext();
    const ledger = ctx.wireLedger;
    ledger.record({ sessionId: 's1', direction: 'up', payload: { type: 'session.init' } });
    ledger.record({ sessionId: 's1', direction: 'down', payload: { type: 'session.created' } });
    expect(ledger.beginGeneration('s1')).toBe(2);
    ledger.record({ sessionId: 's1', direction: 'up', payload: { type: 'session.init' } });
    const rows = ledger.listEvents({ sessionId: 's1' });
    expect(rows.map((row) => row.ordinal)).toEqual([1, 2, 3]);
    expect(rows.map((row) => row.generation)).toEqual([1, 1, 2]);
    // 其他会话互不影响
    ledger.record({ sessionId: 's2', direction: 'up', payload: { type: 'session.init' } });
    expect(ledger.listEvents({ sessionId: 's2' })[0]?.ordinal).toBe(1);
  });

  it('committed / unitIndex 从事件推导；sizeBytes 为原始序列化字节', async () => {
    const ctx = await createTestContext();
    const payload = { type: 'response.unit.committed', input_id: 'u3', unit_index: 3 };
    const record = ctx.wireLedger.record({ sessionId: 's1', direction: 'down', payload });
    expect(record?.committed).toBe(true);
    expect(record?.unitIndex).toBe(3);
    expect(record?.sizeBytes).toBe(Buffer.byteLength(JSON.stringify(payload), 'utf8'));
    const [row] = ctx.wireLedger.listEvents({ sessionId: 's1' });
    expect(row?.committed).toBe(true);
    expect(row?.unitIndex).toBe(3);
  });

  it('媒体帧按秒聚合成一条 media.summary（帧数/字节累计；非媒体事件先冲刷桶保时序）', async () => {
    const ctx = await createTestContext();
    const ledger = ctx.wireLedger;
    const t0 = 1_000_000_000_000; // 桶分界对齐的基准时刻
    for (let index = 0; index < 5; index++) {
      const out = ledger.record({
        sessionId: 's1',
        direction: 'up',
        payload: { type: 'audio.chunk', pcm16: b64(4_000), seq: index },
        ts: t0 + index * 100,
      });
      expect(out).toBeUndefined(); // 帧进桶，不立即落行
    }
    // 下一秒的帧：旧桶冲刷落账，新桶开启
    ledger.record({ sessionId: 's1', direction: 'up', payload: { type: 'audio.chunk', pcm16: b64(4_000), seq: 5 }, ts: t0 + 1_100 });
    // 非媒体事件：先冲刷本会话在途桶，再落自身（ordinal 时序一致）
    ledger.record({ sessionId: 's1', direction: 'up', payload: { type: 'control', action: 'mute' }, ts: t0 + 1_200 });
    const rows = ledger.listEvents({ sessionId: 's1' });
    expect(rows.map((row) => row.eventType)).toEqual([WIRE_EVENT_TYPE_MEDIA_SUMMARY, WIRE_EVENT_TYPE_MEDIA_SUMMARY, 'control']);
    const first = JSON.parse(rows[0]?.eventJson ?? '{}') as Record<string, unknown>;
    expect(first.source).toBe('audio.chunk');
    expect(first.count).toBe(5);
    expect(first.mediaBytes).toBe(5 * 4_000);
    expect(rows[0]?.sizeBytes).toBeGreaterThan(5 * 4_000); // 原始帧序列化字节累计（base64 膨胀 4/3）
    const second = JSON.parse(rows[1]?.eventJson ?? '{}') as Record<string, unknown>;
    expect(second.count).toBe(1);
    // 台账内绝无原始媒体
    for (const row of rows) expect(row.eventJson).not.toContain(b64(4_000).slice(48, 120));
  });

  it('泄漏回归：连接关闭后巡检只做一次收尾冲刷，之后该 session 无新 ordinal（定时器不再产行）', async () => {
    const ctx = await createTestContext();
    const ledger = ctx.wireLedger;
    // flushStaleBuckets(now) 即 2s 巡检定时器的执行体——显式传 now 等价"假时钟推进"
    const patrol = ledger as unknown as { flushStaleBuckets(now?: number): void };
    const t0 = 1_000_000_000_000;
    // 模拟交互会话最后一秒的媒体帧，随后 WS close（不再有任何新输入）
    ledger.record({ sessionId: 's-close', direction: 'up', payload: { type: 'audio.chunk', pcm16: b64(2_000), seq: 0 }, ts: t0 });
    ledger.record({ sessionId: 's-close', direction: 'up', payload: { type: 'audio.chunk', pcm16: b64(2_000), seq: 1 }, ts: t0 + 300 });
    expect(ledger.listEvents({ sessionId: 's-close' })).toHaveLength(0); // 帧还在桶里

    // 收尾冲刷窗口：close 后首个跨界巡检把最后一桶落成一条 media.summary
    patrol.flushStaleBuckets(t0 + 2_000);
    const afterFlush = ledger.listEvents({ sessionId: 's-close' });
    expect(afterFlush).toHaveLength(1);
    expect(afterFlush[0]?.eventType).toBe(WIRE_EVENT_TYPE_MEDIA_SUMMARY);
    const maxOrdinal = afterFlush[0]!.ordinal;

    // 后续巡检周期（close 后静默期）：绝不再新增行 / 新 ordinal
    patrol.flushStaleBuckets(t0 + 4_000);
    patrol.flushStaleBuckets(t0 + 6_000);
    patrol.flushStaleBuckets(t0 + 60_000);
    const after = ledger.listEvents({ sessionId: 's-close' });
    expect(after).toHaveLength(1);
    expect(after[0]!.ordinal).toBe(maxOrdinal);
    expect(ledger.stats('s-close').eventCount).toBe(1);
  });

  it('环形保留：会话数超过 maxSessions 删最旧会话', async () => {
    const ctx = await createTestContext();
    ctx.configCenter.setMany('wire-ledger', { maxSessions: 2 });
    const ledger = ctx.wireLedger;
    ledger.record({ sessionId: 'old', direction: 'up', payload: { type: 'session.init' } });
    ledger.record({ sessionId: 'mid', direction: 'up', payload: { type: 'session.init' } });
    ledger.record({ sessionId: 'new', direction: 'up', payload: { type: 'session.init' } });
    const sessions = ledger.listSessions();
    expect(sessions.map((session) => session.sessionId).sort()).toEqual(['mid', 'new']);
    expect(ledger.listEvents({ sessionId: 'old' })).toHaveLength(0);
  });

  it('会话列表标发起界面：session.state 带过 surface=coding 的会话标 surface，?surface=coding 只列它们', async () => {
    const ctx = await createTestContext();
    const ledger = ctx.wireLedger;
    ledger.record({ sessionId: 'interaction-1-1', direction: 'down', payload: { type: 'session.state', active: true, muted: false, surface: 'coding' } });
    ledger.record({ sessionId: 'interaction-2-2', direction: 'down', payload: { type: 'session.state', active: true, muted: false } });
    // 文本里恰好提到 surface 的别型帧不算
    ledger.record({ sessionId: 'interaction-2-2', direction: 'down', payload: { type: 'transcript.delta', text: '"surface":"coding"' } });
    const all = ledger.listSessions();
    expect(all.find((item) => item.sessionId === 'interaction-1-1')?.surface).toBe('coding');
    expect(all.find((item) => item.sessionId === 'interaction-2-2')?.surface).toBeUndefined();
    expect(ledger.listSessions(20, 'coding').map((item) => item.sessionId)).toEqual(['interaction-1-1']);
  });

  it('pinned 会话豁免环形保留且不占名额（sessions.pinned=1，v13）', async () => {
    const ctx = await createTestContext();
    ctx.configCenter.setMany('wire-ledger', { maxSessions: 2 });
    const now = Date.now();
    ctx.sqlite.db
      .prepare('INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at, pinned) VALUES (?, ?, ?, ?, ?, ?, 1)')
      .run('keep', '0', null, 'closed', now, now);
    const ledger = ctx.wireLedger;
    ledger.record({ sessionId: 'keep', direction: 'up', payload: { type: 'session.init' } });
    ledger.record({ sessionId: 'a', direction: 'up', payload: { type: 'session.init' } });
    ledger.record({ sessionId: 'b', direction: 'up', payload: { type: 'session.init' } });
    // keep 不占名额：未保留 a/b 恰好 2 个，第 4 会话进来才轮转
    expect(ledger.listSessions().map((s) => s.sessionId).sort()).toEqual(['a', 'b', 'keep']);
    ledger.record({ sessionId: 'c', direction: 'up', payload: { type: 'session.init' } });
    // 未保留 a/b/c 超上限 → 删最旧未保留 a；保留会话 keep（最旧）完好
    expect(ledger.listSessions().map((s) => s.sessionId).sort()).toEqual(['b', 'c', 'keep']);
    expect(ledger.listEvents({ sessionId: 'keep' })).toHaveLength(1);
    expect(ledger.listEvents({ sessionId: 'a' })).toHaveLength(0);
  });

  it('开关关闭即 no-op（已有台账保留可查）', async () => {
    const ctx = await createTestContext();
    ctx.wireLedger.record({ sessionId: 's1', direction: 'up', payload: { type: 'session.init' } });
    ctx.configCenter.setMany('wire-ledger', { enabled: false });
    expect(ctx.wireLedger.record({ sessionId: 's1', direction: 'up', payload: { type: 'control' } })).toBeUndefined();
    expect(ctx.wireLedger.listEvents({ sessionId: 's1' })).toHaveLength(1);
  });

  it('listEvents 过滤（generation/direction/eventType/sinceOrdinal/limit）与 stats 统计', async () => {
    const ctx = await createTestContext();
    const ledger = ctx.wireLedger;
    ledger.record({ sessionId: 's1', direction: 'up', payload: { type: 'session.init' } });
    ledger.record({ sessionId: 's1', direction: 'down', payload: { type: 'session.created' } });
    ledger.beginGeneration('s1');
    ledger.record({ sessionId: 's1', direction: 'up', payload: { type: 'session.init' } });
    ledger.record({ sessionId: 's1', direction: 'down', payload: { type: 'response.spoken.delta', text: '你好' } });
    expect(ledger.listEvents({ sessionId: 's1', generation: 2 })).toHaveLength(2);
    expect(ledger.listEvents({ sessionId: 's1', direction: 'up' })).toHaveLength(2);
    expect(ledger.listEvents({ sessionId: 's1', eventType: 'session.init' })).toHaveLength(2);
    expect(ledger.listEvents({ sessionId: 's1', sinceOrdinal: 3 })).toHaveLength(1);
    expect(ledger.listEvents({ sessionId: 's1', limit: 2 })).toHaveLength(2);
    const stats = ledger.stats('s1');
    expect(stats.eventCount).toBe(4);
    expect(stats.upCount).toBe(2);
    expect(stats.downCount).toBe(2);
    expect(stats.byEventType['session.init']).toBe(2);
    expect(stats.byGeneration).toEqual([
      { generation: 1, eventCount: 2 },
      { generation: 2, eventCount: 2 },
    ]);
    expect(stats.totalBytes).toBeGreaterThan(0);
    // listSessions 汇总
    const [session] = ledger.listSessions();
    expect(session?.sessionId).toBe('s1');
    expect(session?.generations).toBe(2);
    expect(session?.eventCount).toBe(4);
    expect(session?.upCount).toBe(2);
  });
});

describe('o5-adapter 接入', () => {
  it('上行（pushToolResult → ws.send 观测）与下行（handleServerEvent）均落账', async () => {
    const ctx = await createTestContext([o5AdapterPlugin]);
    ctx.o5.setSession('sess-o5');
    ctx.o5.pushToolResult('tc1', '口播结论');
    ctx.o5.handleServerEvent({ type: 'response.unit.committed', input_id: 'u1' });
    ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '好的' });
    const rows = ctx.wireLedger.listEvents({ sessionId: 'sess-o5' });
    expect(rows.map((row) => [row.direction, row.eventType])).toEqual([
      ['up', 'input.tool_result'],
      ['down', 'response.unit.committed'],
      ['down', 'response.spoken.delta'],
    ]);
    expect(rows[1]?.committed).toBe(true);
    expect(rows.map((row) => row.ordinal)).toEqual([1, 2, 3]);
  });

  it('semantic-v3 sp_tokens 帧原样落账（红线 §14.3「只存」——会话导出的数据源）', async () => {
    const ctx = await createTestContext([o5AdapterPlugin]);
    ctx.o5.setSession('sess-sp');
    // semantic-v3 下 sp_tokens 帧不产生语义事件，走 decode 透传后在下行观测口落账（不译、不丢）
    ctx.o5.ws.dispatch({ type: 'response.output.sp_tokens', token: 'no_action' });
    ctx.o5.ws.dispatch({ type: 'response.output.sp_tokens', token: 'spoken_turn_eos' });
    const rows = ctx.wireLedger.listEvents({ sessionId: 'sess-sp' });
    expect(rows.map((row) => [row.direction, row.eventType])).toEqual([
      ['down', 'response.output.sp_tokens'],
      ['down', 'response.output.sp_tokens'],
    ]);
    expect(JSON.parse(rows[0]?.eventJson ?? '{}')).toEqual({ type: 'response.output.sp_tokens', token: 'no_action' });
    expect(JSON.parse(rows[1]?.eventJson ?? '{}')).toEqual({
      type: 'response.output.sp_tokens',
      token: 'spoken_turn_eos',
    });
  });

  it('生命周期帧（排队 / created / 网关 error）也落账：服务端原帧原样，事件类型按原帧 type', async () => {
    const ctx = await createTestContext([o5AdapterPlugin]);
    ctx.o5.setSession('sess-life');
    // 帧形状照 10-02 一次真实部署实抓
    ctx.o5.ws.dispatch({ type: 'session.queued', position: 1, estimated_wait_s: 18.6, ticket_id: 'q_befaa6ff4f44', queue_length: 1 });
    ctx.o5.ws.dispatch({ type: 'session.queue_done' });
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'sess_3a68772c1e62', mode: 'full_duplex' });
    ctx.o5.ws.dispatch({
      type: 'error',
      error: { code: 'session_failed', message: 'server rejected WebSocket connection: HTTP 403', type: 'server_error' },
    });
    const rows = ctx.wireLedger.listEvents({ sessionId: 'sess-life' });
    expect(rows.map((row) => [row.direction, row.eventType])).toEqual([
      ['down', 'session.queued'],
      ['down', 'session.queue_done'],
      ['down', 'session.created'],
      ['down', 'error'],
    ]);
    expect(JSON.parse(rows[0]?.eventJson ?? '{}')).toMatchObject({ position: 1, estimated_wait_s: 18.6 });
    expect(JSON.parse(rows[2]?.eventJson ?? '{}')).toMatchObject({ session_id: 'sess_3a68772c1e62' });
    expect(JSON.parse(rows[3]?.eventJson ?? '{}')).toMatchObject({ error: { code: 'session_failed' } });
  });

  it('本端合成的生命周期事件（门控超时，没有原帧）记归一字段并标 source=local', () => {
    expect(
      o5AdapterPlugin.lifecycleWirePayload({ type: 'session.closed', reason: 'queue_gate_timeout', message: '等待网关 session.queue_done 超时', raw: {} }),
    ).toEqual({ type: 'session.closed', reason: 'queue_gate_timeout', message: '等待网关 session.queue_done 超时', source: 'local' });
    const raw = { type: 'session.closed', reason: 'backend_error', diagnostic: { message: 'x' } };
    expect(o5AdapterPlugin.lifecycleWirePayload({ type: 'session.closed', reason: 'backend_error', message: 'x', raw })).toBe(raw);
  });
});
