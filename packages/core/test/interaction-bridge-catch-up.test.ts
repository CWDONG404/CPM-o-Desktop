/**
 * interaction-bridge × 冷启动追帧（只改「什么时候对外宣布就绪」，不改发给模型的帧、不改 ACK 流控）：
 * - semantic-v4 形状：等 session.created 期间上行压在 ACK 冷启动缓冲里（台账实测 23–24 拍）——created 到了照报 preparing
 *   + catchUp 进度，积压追到 ≤1 拍才报 ready；committed 不带 input_id 的真机 ACK 形状照样推进；
 * - 保底：就绪后到点仍没追上 → 照报 ready + catchUp.lagging（后端比实时慢），追平后清掉；
 * - 积压 < CATCH_UP_GATE_MIN_UNITS（v3 台账 created 时 2–3 拍）、gpt-live（不走 ACK）、会话级关工具调用（旁路 ACK）：
 *   created 一到即 ready，与改动前完全一样；
 * - 发给模型的帧不变：追帧期间 input.append 照旧逐拍、按 ACK 放行；会话结束即停表。
 * - 显示值不跳（集成树实测 17→22→14→16→18→13→23→15）：进度只在 1 秒定时器里算，其余 emitState 原样复用；剩余秒数 / 待处理拍数
 *   只降不升（连续 3 拍都更大才回升、每拍 +1）；保底后「比实时慢约 N 秒」的 N 变化 ≥2 才改。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { UNIT_PCM16_BYTES, type InteractionServerMessage, type O5ClientEvent } from '@cpmo/protocol';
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
import { CATCH_UP_GATE_MIN_UNITS } from '../src/plugins/interaction-bridge';
import type { LlmClient } from '../src/plugins/brain';

const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
const V4 = { dialect: 'semantic-v4', systemRefAudioPath: BUILTIN, ttsPromptAudioPath: BUILTIN, backendWsUrl: 'wss://203.0.113.10:7029/e/demo/v1/realtime?mode=audio' };
const contexts: Context[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const stubLlm: LlmClient = { chat: async () => ({ content: '好的。', toolCalls: [] }) };
const UNIT = Buffer.alloc(UNIT_PCM16_BYTES).toString('base64');
type SessionState = Extract<InteractionServerMessage, { type: 'session.state' }>;

afterEach(async () => {
  vi.useRealTimers();
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

/** 只假装 setInterval 与 Date（追帧定时器与 ACK 时刻）；setImmediate / setTimeout 照真的走（推流、插件收发不受影响）。 */
function fakeClock(): void {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: Date.now() });
}

const pad = (n: number): string => String(n).padStart(3, '0');

async function createHarness(config: Record<string, unknown>, options: { fc?: boolean; catchUpReadyTimeoutMs?: number } = {}) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
  for (const [key, value] of Object.entries(config)) ctx.configCenter.set('o5-adapter', key, value);
  ctx.plugin(wireLedgerPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: stubLlm });
  ctx.plugin(bridgePlugin, {
    connect: async () => {},
    ...(options.catchUpReadyTimeoutMs !== undefined ? { catchUpReadyTimeoutMs: options.catchUpReadyTimeoutMs } : {}),
  });
  await tick();
  contexts.push(ctx);
  const messages: InteractionServerMessage[] = [];
  const outbound: O5ClientEvent[] = [];
  ctx.o5.onOutbound((event) => outbound.push(event));
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, ...(options.fc !== undefined ? { fc: options.fc } : {}) } });
  // v4 init 要先读随包参考音频（异步）：等会话 active（backendUp）再推流，否则早到的块按「后端不可用」安静丢弃
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (messages.some((m) => m.type === 'session.state' && m.active)) break;
    await sleep(5);
  }
  await tick();
  let seq = 0;
  /** 浏览器推 n 秒音频（每块正好 1 个 unit；逐块让出事件循环——Fork 慢消费者队列满会丢帧）。 */
  const pushUnits = async (n: number): Promise<void> => {
    for (let index = 0; index < n; index += 1) {
      duplex.handleClientMessage({ type: 'audio.chunk', pcm16: UNIT, seq: seq++ });
      await tick();
      await tick();
    }
  };
  const states = (): SessionState[] => messages.filter((m): m is SessionState => m.type === 'session.state');
  const lastState = (): SessionState | undefined => states().at(-1);
  const appends = (): string[] => outbound.filter((event) => event.type === 'input.append').map((event) => (event as { input_id: string }).input_id);
  const notes = (type: string): Array<Record<string, unknown>> =>
    (ctx.sqlite.db.prepare('SELECT event_json FROM wire_events WHERE event_type = ? ORDER BY id').all(`bridge.${type}`) as Array<{ event_json: string }>).map(
      (row) => JSON.parse(row.event_json) as Record<string, unknown>,
    );
  return { ctx, duplex, messages, outbound, pushUnits, states, lastState, appends, notes };
}

/** v4 真机 ACK 形状：started 带 input_id + unit_index（到达序号），committed 只带 unit_index。 */
function ackV4(ctx: Context, inputId: string, unitIndex: number): void {
  ctx.o5.ws.dispatch({ type: 'response.unit.started', input_id: inputId, unit_index: unitIndex, tool_events: [] });
  ctx.o5.ws.dispatch({ type: 'response.unit.committed', unit_index: unitIndex, resume: { status: 'unavailable', reason: 'resume_not_supported' } });
}

describe('冷启动追帧：created 之后积压追平才对外报就绪', () => {
  it('v4：created 时压着 23 拍 → 照报 preparing + 进度；ACK 一拍拍放行（帧不变），积压 ≤1 才报 ready 并不再带 catchUp', async () => {
    const { ctx, pushUnits, states, lastState, appends, notes } = await createHarness(V4);
    expect(lastState()).toMatchObject({ active: true, backendPhase: 'preparing' });
    await pushUnits(24); // 等 created 的 24 秒：unit_001 在途，其余 23 拍压在 ACK 冷启动缓冲
    expect(appends()).toEqual(['unit_001']);
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'sess_v4_stub', mode: 'full_duplex' });
    expect(lastState()).toMatchObject({ active: true, backendPhase: 'preparing', catchUp: { units: 23 } });
    expect(lastState()?.catchUp?.lagging).toBeUndefined();
    const readyBefore = states().filter((state) => state.backendPhase === 'ready').length;
    expect(readyBefore).toBe(0);
    // 快速追帧：服务端逐拍处理，每条 ACK 放行下一拍（发给模型的 input.append 序列与改动前一致）
    for (let index = 0; index < 21; index += 1) {
      ackV4(ctx, `unit_${String(index + 1).padStart(3, '0')}`, index);
      expect(lastState()?.backendPhase).toBe('preparing');
    }
    expect(states().some((state) => state.backendPhase === 'ready')).toBe(false);
    expect(lastState()?.catchUp?.units).toBe(23); // 进度只归 1 秒定时器刷，ACK 只判追平
    // 第 22 条 ACK：排队里只剩 1 拍（另有 1 拍在途）→ 对外报就绪
    ackV4(ctx, 'unit_022', 21);
    expect(lastState()).toMatchObject({ active: true, backendPhase: 'ready' });
    expect(lastState()).not.toHaveProperty('catchUp');
    expect(appends()).toEqual(Array.from({ length: 23 }, (_, index) => `unit_${String(index + 1).padStart(3, '0')}`));
    expect(notes('catch_up_start')).toEqual([expect.objectContaining({ units: 23 })]);
    expect(notes('catch_up_done')).toEqual([expect.objectContaining({ units: 1 })]);
    expect(notes('catch_up_done')[0]).not.toHaveProperty('lagging');
    expect(notes('catch_up_timeout')).toEqual([]);
  });

  it('追帧进度：1 秒一刷，按 ACK 时刻估的剩余秒数（v4 台账形状：单拍约 0.33 秒）；会话中途静音等快照照带 preparing + 同一份进度', async () => {
    const { ctx, duplex, pushUnits, lastState } = await createHarness(V4);
    await pushUnits(24);
    fakeClock();
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'sess_v4_eta', mode: 'full_duplex' });
    expect(lastState()?.catchUp).toEqual({ units: 23 }); // 刚开始追：估不出剩余时间
    let next = 1;
    // 两秒：每秒上行 1 拍，服务端每 333ms 处理 1 拍（净消化约 2 拍 / 秒）
    for (let second = 0; second < 2; second += 1) {
      await pushUnits(1);
      for (let index = 0; index < 3; index += 1) {
        vi.advanceTimersByTime(333);
        ackV4(ctx, `unit_${pad(next)}`, next - 1);
        next += 1;
      }
      vi.advanceTimersByTime(1);
    }
    const progress = lastState();
    expect(progress?.backendPhase).toBe('preparing');
    expect(progress?.catchUp?.units).toBe(23 + 2 - 6);
    // 净消化 ≈ 3 拍/秒 − 1 拍/秒 = 2 → (19 − 1) / 2 ≈ 9 秒
    expect(progress?.catchUp?.etaSeconds).toBeGreaterThanOrEqual(8);
    expect(progress?.catchUp?.etaSeconds).toBeLessThanOrEqual(11);
    // 其余 emitState（这里是静音）原样带定时器算好的那份，不按瞬时积压重算
    ackV4(ctx, `unit_${pad(next)}`, next - 1);
    duplex.handleClientMessage({ type: 'control', action: 'mute' });
    expect(lastState()).toMatchObject({ muted: true, backendPhase: 'preparing', catchUp: progress?.catchUp });
  });

  it('积压 ±1 抖动（1 秒来一拍、0.4 秒走一拍）+ 每拍都有的其他状态帧：对外的剩余秒数与待处理拍数单调不增', async () => {
    const { ctx, duplex, pushUnits, states } = await createHarness(V4);
    await pushUnits(24);
    fakeClock();
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'sess_v4_jitter', mode: 'full_duplex' });
    const from = states().length - 1;
    let next = 1;
    let clock = 0;
    let nextAck = 400;
    const backlogAtFrames: number[] = [];
    // 集成树实测形状：上行每秒 1 拍，服务端每 0.4 秒处理 1 拍；每条 ACK 后切一次静音，额外打出一帧 session.state
    // （模拟上下文用量每拍一次的 emitState——改前每帧按瞬时积压重算，数字来回跳）
    for (let second = 0; second < 12; second += 1) {
      await pushUnits(1);
      backlogAtFrames.push(ctx.o5.inputBacklogUnits);
      const end = (second + 1) * 1000;
      while (nextAck < end) {
        vi.advanceTimersByTime(nextAck - clock);
        clock = nextAck;
        ackV4(ctx, `unit_${pad(next)}`, next - 1);
        next += 1;
        nextAck += 400;
        backlogAtFrames.push(ctx.o5.inputBacklogUnits);
        duplex.handleClientMessage({ type: 'control', action: next % 2 === 0 ? 'mute' : 'unmute' });
      }
      vi.advanceTimersByTime(end - clock); // 定时器在整秒边界上算一次显示值
      clock = end;
    }
    // 确实抖过：额外状态帧那一刻的瞬时积压有升有降
    expect(backlogAtFrames.some((value, index) => index > 0 && value > backlogAtFrames[index - 1]!)).toBe(true);
    const shown = states().slice(from).filter((state) => state.catchUp !== undefined && state.backendPhase === 'preparing');
    const etas = shown.map((state) => state.catchUp!.etaSeconds).filter((value): value is number => value !== undefined);
    const units = shown.map((state) => state.catchUp!.units);
    expect(shown.length).toBeGreaterThan(20); // 额外状态帧都带着进度
    expect(etas.length).toBeGreaterThan(10);
    for (let index = 1; index < etas.length; index += 1) expect(etas[index]!).toBeLessThanOrEqual(etas[index - 1]!);
    for (let index = 1; index < units.length; index += 1) expect(units[index]!).toBeLessThanOrEqual(units[index - 1]!);
    // 首个剩余秒数就在真值附近：净消化 2.5 − 1 = 1.5 拍/秒，起步积压约 20 拍 → 十几秒
    expect(etas[0]!).toBeGreaterThanOrEqual(10);
    expect(etas[0]!).toBeLessThanOrEqual(16);
  });

  it('后端确实变慢：剩余秒数要连续 3 拍都更大才回升，且每拍最多 +1（不一跳好几秒）', async () => {
    const { ctx, pushUnits, states } = await createHarness(V4);
    await pushUnits(24);
    fakeClock();
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'sess_v4_slowdown', mode: 'full_duplex' });
    let next = 1;
    const second = async (acks: number): Promise<void> => {
      await pushUnits(1);
      for (let index = 0; index < acks; index += 1) {
        vi.advanceTimersByTime(Math.floor(900 / acks));
        ackV4(ctx, `unit_${pad(next)}`, next - 1);
        next += 1;
      }
      vi.advanceTimersByTime(1000 - Math.floor(900 / Math.max(1, acks)) * acks);
    };
    for (let index = 0; index < 3; index += 1) await second(4); // 先快：净消化 3 拍/秒
    const before = states().length;
    for (let index = 0; index < 8; index += 1) await second(1); // 再慢：每秒只处理 1 拍，净消化 ≈ 0
    const etas = states()
      .slice(before - 1)
      .map((state) => state.catchUp?.etaSeconds)
      .filter((value): value is number => value !== undefined);
    expect(etas.length).toBeGreaterThan(1);
    for (let index = 1; index < etas.length; index += 1) expect(etas[index]! - etas[index - 1]!).toBeLessThanOrEqual(1);
    expect(etas.at(-1)!).toBeGreaterThan(etas[0]!); // 确实涨上去了（慢慢涨）
  });

  it('保底之后「比实时慢约 N 秒」：积压 ±1 抖动不改措辞，变化 ≥2 秒才改', async () => {
    const { ctx, pushUnits, states, lastState } = await createHarness(V4, { catchUpReadyTimeoutMs: 1_500 });
    await pushUnits(10);
    fakeClock();
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'sess_v4_lag', mode: 'full_duplex' });
    vi.advanceTimersByTime(2_000); // 过保底：积压 9 拍照报 ready + lagging
    expect(lastState()).toMatchObject({ backendPhase: 'ready', catchUp: { units: 9, lagging: true } });
    const from = states().length;
    let next = 1;
    const backlogAtTicks: number[] = [];
    // 每秒上行 1 拍、服务端处理 1 拍：ACK 一会儿落在整秒定时器之前、一会儿之后，定时器读到的积压在 9/10 之间抖
    for (let second = 0; second < 6; second += 1) {
      await pushUnits(1);
      if (second % 2 === 0) {
        vi.advanceTimersByTime(400);
        ackV4(ctx, `unit_${pad(next)}`, next - 1);
        next += 1;
        backlogAtTicks.push(ctx.o5.inputBacklogUnits);
        vi.advanceTimersByTime(600);
      } else {
        backlogAtTicks.push(ctx.o5.inputBacklogUnits);
        vi.advanceTimersByTime(1_000);
        ackV4(ctx, `unit_${pad(next)}`, next - 1);
        next += 1;
      }
    }
    expect(new Set(backlogAtTicks)).toEqual(new Set([9, 10]));
    expect(states().slice(from).filter((state) => state.catchUp !== undefined)).toEqual([]); // 没为 ±1 刷过帧
    // 服务端停摆两秒：积压涨到 11 拍（≥2）→ 改一次
    for (let second = 0; second < 2; second += 1) {
      await pushUnits(1);
      vi.advanceTimersByTime(1_000);
    }
    expect(lastState()).toMatchObject({ backendPhase: 'ready', catchUp: { units: 11, lagging: true } });
  });

  it('保底：到点还没追上照报 ready + lagging（后端比实时慢），追平后再报一帧 ready 清掉；之后不再逐秒刷屏', async () => {
    const { ctx, pushUnits, states, lastState, notes } = await createHarness(V4, { catchUpReadyTimeoutMs: 300 });
    await pushUnits(24);
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'sess_v4_slow', mode: 'full_duplex' });
    expect(lastState()?.backendPhase).toBe('preparing');
    ackV4(ctx, 'unit_001', 0);
    await sleep(1_100); // 定时器第一次检查时已过保底
    expect(lastState()).toMatchObject({ active: true, backendPhase: 'ready', catchUp: { units: 22, lagging: true } });
    expect(lastState()?.catchUp?.etaSeconds).toBeUndefined();
    expect(notes('catch_up_timeout')).toEqual([expect.objectContaining({ units: 22 })]);
    const emitted = states().length;
    await sleep(1_100);
    expect(states()).toHaveLength(emitted); // lagging 之后只等追平
    for (let index = 1; index < 21; index += 1) ackV4(ctx, `unit_${String(index + 1).padStart(3, '0')}`, index);
    expect(lastState()?.catchUp).toMatchObject({ lagging: true }); // 还剩 2 拍积压
    ackV4(ctx, 'unit_022', 21);
    expect(lastState()).toMatchObject({ backendPhase: 'ready' });
    expect(lastState()).not.toHaveProperty('catchUp');
    expect(notes('catch_up_done')).toEqual([expect.objectContaining({ units: 1, lagging: true })]);
  });

  it('积压 < CATCH_UP_GATE_MIN_UNITS（台账 v3 created 时 2–3 拍）：created 一到即 ready，与改动前一样', async () => {
    const { ctx, pushUnits, lastState, notes } = await createHarness({});
    await pushUnits(CATCH_UP_GATE_MIN_UNITS); // 1 在途 + 4 排队
    expect(ctx.o5.inputBacklogUnits).toBe(CATCH_UP_GATE_MIN_UNITS - 1);
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'sess_v3_stub', mode: 'full_duplex' });
    expect(lastState()).toMatchObject({ active: true, backendPhase: 'ready' });
    expect(lastState()).not.toHaveProperty('catchUp');
    expect(notes('catch_up_start')).toEqual([]);
  });

  it('v3 积压到门槛也一样追帧（committed 带 input_id 的 v3 形状）；没发 created 的部署以首个模型事件为就绪时同样追帧', async () => {
    const { ctx, pushUnits, lastState } = await createHarness({});
    await pushUnits(CATCH_UP_GATE_MIN_UNITS + 2); // 1 在途 + 6 排队
    // 不发 created：首个模型下行事件即视为就绪（兜底路径）
    ctx.o5.ws.dispatch({ type: 'response.unit.started', input_id: 'unit_001', unit_index: 0, tool_events: [] });
    expect(lastState()).toMatchObject({ backendPhase: 'preparing', catchUp: { units: 6 } });
    for (let index = 0; index < 5; index += 1) {
      ctx.o5.ws.dispatch({ type: 'response.unit.committed', input_id: `unit_${String(index + 1).padStart(3, '0')}`, unit_index: index });
    }
    expect(lastState()).toMatchObject({ backendPhase: 'ready' });
    expect(lastState()).not.toHaveProperty('catchUp');
  });

  it('会话级关工具调用（旁路 ACK）：积压恒为 0，created 一到即 ready', async () => {
    const { ctx, pushUnits, lastState, appends } = await createHarness(V4, { fc: false });
    await pushUnits(24);
    expect(ctx.o5.inputBacklogUnits).toBe(0);
    expect(appends()).toHaveLength(24); // 旁路：每拍直接上 wire（outbox）
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'sess_plain', mode: 'full_duplex' });
    expect(lastState()).toMatchObject({ active: true, backendPhase: 'ready' });
    expect(lastState()).not.toHaveProperty('catchUp');
  });

  it('gpt-live（不走 ACK）：session.started 一到即 ready，与改动前一样', async () => {
    const { ctx, pushUnits, lastState, notes } = await createHarness({ backendWsUrl: 'wss://live.invalid/v1/live/sessions', dialect: 'gpt-live' });
    await pushUnits(24);
    expect(ctx.o5.inputBacklogUnits).toBe(0);
    ctx.o5.ws.dispatch({
      type: 'session.started',
      session: { id: 'live_stub_catchup', model: 'gpt-live-1', audio: { format: { type: 'audio/pcm', rate: 24000 } }, status: 'active' },
    });
    expect(lastState()).toMatchObject({ active: true, backendPhase: 'ready' });
    expect(lastState()).not.toHaveProperty('catchUp');
    expect(notes('catch_up_start')).toEqual([]);
  });

  it('追帧中结束会话：停表，之后不再下发状态', async () => {
    const { ctx, duplex, pushUnits, messages, notes } = await createHarness(V4, { catchUpReadyTimeoutMs: 200 });
    await pushUnits(24);
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'sess_v4_end', mode: 'full_duplex' });
    duplex.handleClientMessage({ type: 'session.end', keepBackground: false });
    const emitted = messages.length;
    await sleep(1_200);
    expect(messages.slice(emitted).filter((m) => m.type === 'session.state')).toEqual([]);
    expect(notes('catch_up_done')).toEqual([expect.objectContaining({ aborted: true })]);
  });
});
