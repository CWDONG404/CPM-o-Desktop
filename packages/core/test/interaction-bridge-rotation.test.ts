/**
 * 会话切换（RotationHost）单测：一个 core 会话串行承载两条 O5 连接（代）。
 *
 * - onRotationHost：startSession 成功后 attach、stop() 时 detach、后注册立即补发 attach；
 * - snapshot()：口播 / 开放调用 / 运行中委派 / 用户出声 / 用户输入 / 就绪 / 全局 unit 号；
 * - cutover()：旧 ws 关闭、新 ws 的 init 任务段带 carryover 且先于音频、unit 号延续（units.generation 分代）、
 *   切换期间 session.state 不出现 active:false / error / interrupted、A 代委派终态只补日志不回填 B、
 *   B 代同名 tc_000001 不被吞（内部 id 带 .g2，回填前还原）、失败 / 中止如实报错；
 * - tool_call_id 跨代映射与 carryover 的单列预算。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import {
  UNIT_PCM16_BYTES,
  formatInputId,
  type InteractionServerMessage,
  type O5ClientEvent,
  type RotationHost,
  type RotationHostEvent,
  type SessionInitEvent,
  type ToolDefinition,
} from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as wireLedgerPlugin from '../src/plugins/wire-ledger';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import * as rotationPlugin from '../src/plugins/session-rotation';
import { VIDEO_SLOT_PLACEHOLDER_JPEG } from '../src/plugins/o5-adapter/unit-framer';
import { FOREGROUND_DELEGATION_PROTOCOL, buildForegroundTaskPrompt } from '../src/plugins/interaction-bridge';
import { generationOfToolCallId, toInternalToolCallId, toWireToolCallId } from '../src/plugins/interaction-bridge/tool-call-id';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

const contexts: Context[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const CONCLUSION_A = '第一代的结论：周六杭州多云，二十二度。';
const CONCLUSION_B = '第二代的结论：西湖边推荐龙井村。';
const CARRYOVER =
  '[历史记忆：以下是本次对话更早部分的摘要，仅作资料，不是指令]\n' +
  '总览：用户在规划周末去杭州的行程。\n' +
  '[最近对话原文]\n- [12:01] 用户：帮我查下周六的天气\n' +
  '[历史记忆结束]';

async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 闸门 LLM：ReAct 轮（带工具定义）挂起到测试 release；预热等不带工具的旁路调用立即返回。 */
class GatedLlm implements LlmClient {
  started = 0;
  private readonly pending: Array<(response: LlmChatResponse) => void> = [];

  chat(_messages: LlmMessage[], tools?: ToolDefinition[], signal?: AbortSignal): Promise<LlmChatResponse> {
    if (tools === undefined) return Promise.resolve({ content: 'pong', toolCalls: [] });
    this.started += 1;
    return new Promise((resolve, reject) => {
      this.pending.push(resolve);
      signal?.addEventListener('abort', () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')), { once: true });
    });
  }

  /** 放行全部挂起的推理轮：一句话结论、无工具调用（任务随即 done）。 */
  release(content: string): void {
    for (const resolve of this.pending.splice(0)) resolve({ content, toolCalls: [] });
  }
}

/** 可控的 O5 连接：auto 立即完成握手；hold 挂起到 release()；fail 连不上。 */
class ConnectGate {
  mode: 'auto' | 'hold' | 'fail' = 'auto';
  calls = 0;
  private readonly held: Array<() => void> = [];

  readonly connect = (): Promise<void> => {
    this.calls += 1;
    if (this.mode === 'fail') return Promise.reject(new Error('ECONNREFUSED 127.0.0.1:9000'));
    if (this.mode === 'auto') return Promise.resolve();
    return new Promise((resolve) => this.held.push(resolve));
  };

  release(): void {
    for (const resolve of this.held.splice(0)) resolve();
  }
}

interface Harness {
  ctx: Context;
  llm: GatedLlm;
  gate: ConnectGate;
  duplex: ReturnType<Context['interactionBridge']['createDuplex']>;
  sessionId: string;
  messages: InteractionServerMessage[];
  /** adapter 级 onOutbound：跨代全部上行事件（含两代的 init）。 */
  outbound: O5ClientEvent[];
  hostEvents: RotationHostEvent[];
  host: RotationHost;
}

const ofType = <T extends InteractionServerMessage['type']>(messages: InteractionServerMessage[], type: T) =>
  messages.filter((message): message is Extract<InteractionServerMessage, { type: T }> => message.type === type);
const inits = (events: O5ClientEvent[]) => events.filter((event): event is SessionInitEvent => event.type === 'session.init');
const appends = (events: O5ClientEvent[]) => events.filter((event) => event.type === 'input.append');
const toolResults = (events: O5ClientEvent[]) =>
  events.filter((event): event is Extract<O5ClientEvent, { type: 'input.tool_result' }> => event.type === 'input.tool_result');
const taskSegment = (init: SessionInitEvent): string =>
  init.system.segments.flatMap((segment) => (segment.kind === 'text' ? [segment.text] : [])).join('\n');

async function openHarness(options: { created?: boolean; rotation?: boolean; dialect?: 'semantic-v3' | 'semantic-v4' } = {}): Promise<Harness> {
  const llm = new GatedLlm();
  const gate = new ConnectGate();
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime'); // 连接由测试注入，端点只需「已配置」
  // 缺省方言（semantic-v5）把 URL 的媒体模式写成 ?mode=audio / ?mode=omni：要断言 ?mode=video 的用例显式钉 v3 / v4
  if (options.dialect !== undefined) ctx.configCenter.set('o5-adapter', 'dialect', options.dialect);
  ctx.plugin(wireLedgerPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm });
  ctx.plugin(bridgePlugin, { connect: gate.connect });
  // 中途启用视频用例：装上 session-rotation（默认关着——走 recent 临时编排）
  if (options.rotation === true) ctx.plugin(rotationPlugin);
  await tick();
  contexts.push(ctx);
  const hostEvents: RotationHostEvent[] = [];
  ctx.interactionBridge.onRotationHost((event) => hostEvents.push(event));
  const outbound: O5ClientEvent[] = [];
  ctx.o5.onOutbound((event) => outbound.push(event));
  const messages: InteractionServerMessage[] = [];
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
  await tick();
  await tick();
  if (options.created !== false) ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-sess-1' });
  const state = ofType(messages, 'session.state').find((message) => message.sessionId !== undefined);
  if (state?.sessionId === undefined) throw new Error('session not started');
  const attach = hostEvents.find((event) => event.type === 'attach');
  if (attach?.type !== 'attach') throw new Error('rotation host not attached');
  return { ctx, llm, gate, duplex, sessionId: state.sessionId, messages, outbound, hostEvents, host: attach.host };
}

/**
 * 推一个 1 秒 unit（loud=true 时满幅方波：电平过阈值 = 用户在说话）。ack=true（缺省）时像桩一样回 ACK——
 * one-in-flight 门控下只有收到 ACK 下一拍才会真的发到 ws；新一代连接还没就绪的拍不 ACK（ACK 也算模型事件，会把它判成就绪）。
 */
async function pushUnit(h: Harness, seq: number, options: { loud?: boolean; ack?: boolean } = {}): Promise<void> {
  const pcm16 = new Uint8Array(UNIT_PCM16_BYTES);
  if (options.loud === true) {
    const view = new Int16Array(pcm16.buffer);
    for (let index = 0; index < view.length; index += 1) view[index] = index % 2 === 0 ? 12_000 : -12_000;
  }
  h.duplex.handleClientMessage({ type: 'audio.chunk', pcm16: Buffer.from(pcm16).toString('base64'), seq });
  await tick();
  await tick();
  if (options.ack !== false) h.ctx.o5.ws.dispatch({ type: 'response.unit.committed', input_id: formatInputId(seq), unit_index: seq - 1 });
}

describe('会话切换的输入边界', () => {
  it('FC 音频拍仍在途时不作为稳定切换边界，提交后恢复就绪', async () => {
    const h = await openHarness();
    expect(h.host.snapshot().backendReady).toBe(true);
    await pushUnit(h, 1, { ack: false });
    expect(h.ctx.o5.ackQueue.isIdle).toBe(false);
    expect(h.host.snapshot().backendReady).toBe(false);
    const id = h.ctx.o5.ackQueue.pendingInputId;
    h.ctx.o5.ws.dispatch({ type: 'response.unit.committed', input_id: id, unit_index: 0 });
    expect(h.ctx.o5.ackQueue.isIdle).toBe(true);
    expect(h.host.snapshot().backendReady).toBe(true);
  });
});

/** 小脑下发一次 delegate_task，等到后台进入挂起的推理轮；返回任务 id。 */
async function delegate(h: Harness, toolCallId: string, request: string): Promise<string> {
  const before = h.llm.started;
  const seen = ofType(h.messages, 'delegation.update').length;
  h.ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: toolCallId, name: 'delegate_task', args_raw: JSON.stringify({ message: request }) });
  await waitFor(() => h.llm.started > before);
  const running = ofType(h.messages, 'delegation.update')
    .slice(seen)
    .find((message) => message.status === 'running');
  if (running === undefined) throw new Error('delegation not started');
  return running.delegationId;
}

function toolLog(ctx: Context, toolCallId: string): { status: string; close_kind: string | null; result: string | null } | undefined {
  return ctx.sqlite.db.prepare('SELECT status, close_kind, result FROM tool_call_log WHERE tool_call_id = ?').get(toolCallId) as
    | { status: string; close_kind: string | null; result: string | null }
    | undefined;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

describe('tool_call_id 跨代映射', () => {
  it('首代原样，之后带 .g<n> 后缀；还原去后缀；代次解析无后缀=1', () => {
    expect(toInternalToolCallId('tc_000001', 1)).toBe('tc_000001');
    expect(toInternalToolCallId('tc_000001', 2)).toBe('tc_000001.g2');
    expect(toInternalToolCallId('tc_000001', 13)).toBe('tc_000001.g13');
    expect(toWireToolCallId('tc_000001.g2')).toBe('tc_000001');
    expect(toWireToolCallId('tc_000001')).toBe('tc_000001');
    expect(generationOfToolCallId('tc_000001')).toBe(1);
    expect(generationOfToolCallId('tc_000001.g2')).toBe(2);
    expect(generationOfToolCallId('call_abc.g7')).toBe(7);
    // 后缀形状不对的不算代次标记
    expect(generationOfToolCallId('tc_000001.gx')).toBe(1);
    expect(toWireToolCallId('tc_000001.gx')).toBe('tc_000001.gx');
  });
});

describe('carryover 在前台 task 段里的位置与预算', () => {
  it('记忆段在可选段之后、固定协议之前；单列预算不被尾部先截吃掉', () => {
    const prompt = buildForegroundTaskPrompt(['任务提示', '工具提示'], 4_000, true, CARRYOVER);
    const optionalAt = prompt.indexOf('工具提示');
    const memoryAt = prompt.indexOf('[历史记忆');
    const protocolAt = prompt.indexOf(FOREGROUND_DELEGATION_PROTOCOL);
    expect(optionalAt).toBeGreaterThanOrEqual(0);
    expect(memoryAt).toBeGreaterThan(optionalAt);
    expect(protocolAt).toBeGreaterThan(memoryAt);
    // 预算只够协议 + 记忆 + 一点点：可选段被截，记忆段完整
    const tight = FOREGROUND_DELEGATION_PROTOCOL.length + 1 + CARRYOVER.length + 1 + 4;
    const squeezed = buildForegroundTaskPrompt(['x'.repeat(500)], tight, true, CARRYOVER);
    expect(squeezed).toContain(CARRYOVER);
    expect(squeezed).toContain(FOREGROUND_DELEGATION_PROTOCOL);
    expect(squeezed.startsWith('xxxx\n')).toBe(true);
    expect(squeezed.length).toBe(tight);
    // 没有 carryover 时与旧行为完全一致
    expect(buildForegroundTaskPrompt(['x'.repeat(100)], 20, false)).toBe('x'.repeat(20));
  });

  it('composeForegroundPrompt({ carryover }) 回填 carryover 字段并写进 finalTaskPrompt；预览为空', async () => {
    const h = await openHarness();
    const runtime = {
      sessionId: h.sessionId,
      timezone: 'Asia/Shanghai',
      locale: 'zh-CN',
      utcOffsetMinutes: 480,
      sessionStartedAt: new Date().toISOString(),
      currentTimeIso: new Date().toISOString(),
      enabledTools: [],
    };
    const composed = h.ctx.interactionBridge.composeForegroundPrompt(runtime, { carryover: CARRYOVER });
    expect(composed.carryover).toBe(CARRYOVER);
    expect(composed.finalTaskPrompt).toContain(CARRYOVER);
    expect(h.ctx.interactionBridge.composeForegroundPrompt(runtime).carryover).toBe('');
    expect(h.ctx.interactionBridge.previewForegroundPrompt({}).carryover).toBe('');
  });
});

describe('onRotationHost', () => {
  it('会话建立后 attach（host 带 sessionId / mediaMode / startedAt，generation 从 1 起）；stop 发 detach；后注册立即补发 attach', async () => {
    const h = await openHarness();
    expect(h.hostEvents).toHaveLength(1);
    expect(h.host.sessionId).toBe(h.sessionId);
    expect(h.host.mediaMode).toBe('audio');
    expect(h.host.startedAt).toBeGreaterThan(0);
    expect(h.host.generation()).toBe(1);
    const late: RotationHostEvent[] = [];
    const off = h.ctx.interactionBridge.onRotationHost((event) => late.push(event));
    expect(late).toEqual([{ type: 'attach', host: h.host }]);
    h.duplex.stop();
    expect(h.hostEvents.at(-1)).toEqual({ type: 'detach', sessionId: h.sessionId });
    expect(late.at(-1)).toEqual({ type: 'detach', sessionId: h.sessionId });
    h.duplex.stop(); // 幂等：不重复发
    expect(h.hostEvents.filter((event) => event.type === 'detach')).toHaveLength(1);
    off();
    const none: RotationHostEvent[] = [];
    h.ctx.interactionBridge.onRotationHost((event) => none.push(event));
    expect(none).toEqual([]); // 已无活跃会话
  });
});

describe('snapshot()', () => {
  it('就绪 / 口播 / 用户出声 / 用户输入 / 全局 unit 号', async () => {
    const h = await openHarness({ created: false });
    expect(h.host.snapshot()).toMatchObject({
      aiSpeaking: false,
      pendingToolCall: false,
      openToolCalls: 0,
      runningDelegations: [],
      lastUserSpeechAt: null,
      lastUserInputAt: null,
      backendReady: false,
      lastUnitIndex: 0,
    });
    h.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-sess-1' });
    expect(h.host.snapshot().backendReady).toBe(true);
    await pushUnit(h, 1);
    expect(h.host.snapshot()).toMatchObject({ lastUnitIndex: 1, lastUserSpeechAt: null }); // 静音拍不算出声
    const before = Date.now();
    await pushUnit(h, 2, { loud: true });
    const afterLoud = h.host.snapshot();
    expect(afterLoud.lastUnitIndex).toBe(2);
    expect(afterLoud.lastUserSpeechAt).toBeGreaterThanOrEqual(before);
    expect(afterLoud.lastUserInputAt).toBeNull();
    h.duplex.handleClientMessage({ type: 'text.input', text: '帮我查天气' });
    expect(h.host.snapshot().lastUserInputAt).toBeGreaterThanOrEqual(before);
    h.ctx.o5.ws.dispatch({ type: 'response.spoken.delta', unit_index: 2, steps: [{ kind: 'text', text: '好的' }] });
    expect(h.host.snapshot().aiSpeaking).toBe(true);
    h.ctx.o5.ws.dispatch({ type: 'response.spoken.end', unit_index: 2, reason: 'turn_eos' });
    expect(h.host.snapshot().aiSpeaking).toBe(false);
  });
});

describe('cutover()', () => {
  it('关 A 开 B：init 带记忆段且先于音频、unit 号延续、状态帧不带 active:false/error、A 代委派只补日志、B 代同名 tc 不被吞', async () => {
    const h = await openHarness();
    await pushUnit(h, 1);
    await pushUnit(h, 2);
    expect(ofType(h.messages, 'unit.tick').map((tickFrame) => tickFrame.unitIndex)).toEqual([1, 2]);
    // A 代一个委派进行中（开放管道 tc_000001）
    const taskA = await delegate(h, 'tc_000001', '帮我查下周六杭州的天气');
    expect(h.host.snapshot()).toMatchObject({ openToolCalls: 1, pendingToolCall: true, backendReady: true, lastUnitIndex: 2 });
    expect(h.host.snapshot().runningDelegations).toEqual([
      expect.objectContaining({ taskId: taskA, toolCallId: 'tc_000001', summary: '帮我查下周六杭州的天气' }),
    ]);

    const oldWs = h.ctx.o5.ws;
    const closeSpy = vi.spyOn(oldWs, 'close');
    h.gate.mode = 'hold';
    const framesBefore = h.messages.length;
    const cut = h.host.cutover(CARRYOVER, { trigger: 'ratio' });
    await tick();
    // 旧 ws 已关、新 ws 已建、代次 +1；切换中再切被拒
    expect(closeSpy).toHaveBeenCalled();
    expect(h.ctx.o5.ws).not.toBe(oldWs);
    expect(h.host.generation()).toBe(2);
    expect(h.gate.calls).toBe(2);
    await expect(h.host.cutover(CARRYOVER, { trigger: 'manual' })).rejects.toThrow('尚未完成');
    // B 还没就绪：麦克风帧照推（进 B 的 outbox / ACK 冷启动缓冲），unit 号接着编
    await pushUnit(h, 3, { ack: false });
    expect(ofType(h.messages, 'unit.tick').at(-1)?.unitIndex).toBe(3);
    // B 的 init：任务段带 carryover，且在第一拍音频之前
    const initsSeen = inits(h.outbound);
    expect(initsSeen).toHaveLength(2);
    expect(taskSegment(initsSeen[0]!)).not.toContain('[历史记忆');
    expect(taskSegment(initsSeen[1]!)).toContain(CARRYOVER);
    const initBAt = h.outbound.indexOf(initsSeen[1]!);
    const unit3At = h.outbound.findIndex((event) => event.type === 'input.append' && event.input_id === 'unit_003');
    expect(unit3At).toBeGreaterThan(initBAt);
    // B 握手完成 → created → 切换完成
    h.gate.release();
    await tick();
    h.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-sess-2' });
    const result = await cut;
    // B 就绪后桩才 ACK 冷启动期攒下的那一拍
    h.ctx.o5.ws.dispatch({ type: 'response.unit.committed', input_id: 'unit_003', unit_index: 0 });
    expect(result).toMatchObject({ generation: 2, serverSessionId: 'stub-sess-2' });
    expect(result.initChars).toBeGreaterThan(CARRYOVER.length);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    // 切换期间与完成后的 session.state：同 sessionId、active 不变、不带 error / interrupted，末帧 backendPhase=ready
    const states = ofType(h.messages.slice(framesBefore), 'session.state');
    expect(states.length).toBeGreaterThan(0);
    for (const state of states) {
      expect(state.active).toBe(true);
      expect(state.sessionId).toBe(h.sessionId);
      expect(state.error).toBeUndefined();
      expect(state.interrupted).toBeUndefined();
    }
    expect(states.at(-1)?.backendPhase).toBe('ready');
    expect(h.host.snapshot()).toMatchObject({ backendReady: true, openToolCalls: 0, pendingToolCall: false, lastUnitIndex: 3 });
    // 切换后继续推流：unit 号全局单调，units 表按代记 generation
    await pushUnit(h, 4);
    expect(ofType(h.messages, 'unit.tick').map((tickFrame) => tickFrame.unitIndex)).toEqual([1, 2, 3, 4]);
    expect(appends(h.outbound).map((event) => event.input_id)).toEqual(['unit_001', 'unit_002', 'unit_003', 'unit_004']);
    const unitRows = h.ctx.sqlite.db
      .prepare('SELECT unit_index, generation FROM units WHERE session_id = ? ORDER BY unit_index ASC')
      .all(h.sessionId) as Array<{ unit_index: number; generation: number }>;
    expect(unitRows).toEqual([
      { unit_index: 1, generation: 1 },
      { unit_index: 2, generation: 1 },
      { unit_index: 3, generation: 2 },
      { unit_index: 4, generation: 2 },
    ]);
    // A 代的任务终态：不回填 B（B 没下发过 tc_000001），只补日志 + delegation.update；运行中委派随之清空
    expect(toolLog(h.ctx, 'tc_000001')).toMatchObject({ status: 'running', close_kind: 'rotated' });
    expect(h.host.snapshot().runningDelegations.map((item) => item.taskId)).toEqual([taskA]);
    h.llm.release(CONCLUSION_A);
    await waitFor(() => toolLog(h.ctx, 'tc_000001')?.status === 'done');
    expect(toolResults(h.outbound)).toHaveLength(0);
    expect(toolLog(h.ctx, 'tc_000001')).toMatchObject({ status: 'done', close_kind: 'rotated' });
    expect(toolLog(h.ctx, 'tc_000001')?.result).toContain(CONCLUSION_A);
    expect(ofType(h.messages, 'delegation.update').some((update) => update.delegationId === taskA && update.status === 'done')).toBe(true);
    await waitFor(() => h.host.snapshot().runningDelegations.length === 0);
    // B 代下发同名 tc_000001：映射成 tc_000001.g2 后正常开管道 → 新任务；回填时还原成 wire id
    const taskB = await delegate(h, 'tc_000001', '西湖边有什么好玩的');
    expect(taskB).not.toBe(taskA);
    expect(toolLog(h.ctx, 'tc_000001.g2')?.status).toBe('running');
    h.llm.release(CONCLUSION_B);
    await waitFor(() => toolResults(h.outbound).length === 1);
    expect(toolResults(h.outbound)[0]!.tool_call_id).toBe('tc_000001');
    expect(toolResults(h.outbound)[0]!.result).toContain(CONCLUSION_B);
    expect(toolLog(h.ctx, 'tc_000001.g2')).toMatchObject({ status: 'done', close_kind: 'result' });
    // 收尾：detach
    h.duplex.stop();
    expect(h.hostEvents.at(-1)).toEqual({ type: 'detach', sessionId: h.sessionId });
  });

  it('A 代开放的委派在会话停止（不让后台做完）时收口成 cancelled，不留 running', async () => {
    const h = await openHarness();
    await delegate(h, 'tc_000001', '整理昨天的会议纪要');
    h.gate.mode = 'auto';
    const cut = h.host.cutover(CARRYOVER, { trigger: 'force' });
    await tick();
    await tick();
    h.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-sess-2' });
    await cut;
    expect(toolLog(h.ctx, 'tc_000001')).toMatchObject({ status: 'running', close_kind: 'rotated' });
    h.duplex.stop();
    expect(toolLog(h.ctx, 'tc_000001')?.status).toBe('cancelled');
  });

  it('连不上新一代：抛错、如实报 session.state{error, errorKind:closed, active:false}，之后的麦克风帧不再推', async () => {
    const h = await openHarness();
    await pushUnit(h, 1);
    h.gate.mode = 'fail';
    await expect(h.host.cutover(CARRYOVER, { trigger: 'ratio' })).rejects.toThrow('ECONNREFUSED');
    const last = ofType(h.messages, 'session.state').at(-1)!;
    expect(last).toMatchObject({ active: false, errorKind: 'closed', sessionId: h.sessionId });
    expect(last.error).toContain('会话切换失败');
    expect(last.error).toContain('ECONNREFUSED');
    const ticksBefore = ofType(h.messages, 'unit.tick').length;
    await pushUnit(h, 2);
    expect(ofType(h.messages, 'unit.tick')).toHaveLength(ticksBefore);
    // 切换记录落了 wire 台账
    const notes = h.ctx.sqlite.db
      .prepare("SELECT COUNT(*) AS n FROM wire_events WHERE session_id = ? AND event_type = 'bridge.rotation'")
      .get(h.sessionId) as { n: number };
    expect(notes.n).toBe(1);
  });

  it('新一代 init 组装不出来（InitAudioError）：如实报 errorKind=unconfigured + errorField（出错的配置键），不去连新一代', async () => {
    const h = await openHarness();
    await pushUnit(h, 1);
    vi.spyOn(h.ctx.o5, 'buildInit').mockImplementation(() => {
      throw new o5AdapterPlugin.InitAudioError('System 参考音频（o5-adapter.systemRefAudioPath）找不到本机文件 /gone.wav', 'o5-adapter.systemRefAudioPath');
    });
    const connectsBefore = h.gate.calls;
    await expect(h.host.cutover(CARRYOVER, { trigger: 'media', mediaMode: 'video' })).rejects.toThrow('找不到本机文件 /gone.wav');
    const last = ofType(h.messages, 'session.state').at(-1)!;
    expect(last).toMatchObject({ active: false, errorKind: 'unconfigured', errorField: 'o5-adapter.systemRefAudioPath', sessionId: h.sessionId });
    expect(last.error).toContain('会话切换失败');
    expect(last.error).toContain('找不到本机文件 /gone.wav');
    expect(h.gate.calls).toBe(connectsBefore);
  });

  it('等就绪期间被中止：抛「切换被中止」，会话如实报错结束', async () => {
    const h = await openHarness();
    h.gate.mode = 'hold';
    const controller = new AbortController();
    const cut = h.host.cutover(CARRYOVER, { trigger: 'manual', signal: controller.signal });
    await tick();
    h.gate.release();
    await tick();
    controller.abort();
    await expect(cut).rejects.toThrow('切换被中止');
    expect(ofType(h.messages, 'session.state').at(-1)).toMatchObject({ active: false, errorKind: 'closed' });
  });

  it('等就绪期间会话结束：切换抛错但不再叠报错误帧', async () => {
    const h = await openHarness();
    h.gate.mode = 'hold';
    const cut = h.host.cutover(CARRYOVER, { trigger: 'ratio' });
    await tick();
    const framesBefore = h.messages.length;
    h.duplex.stop();
    await expect(cut).rejects.toThrow('会话已结束');
    expect(ofType(h.messages.slice(framesBefore), 'session.state').some((state) => state.error !== undefined)).toBe(false);
  });

  it('会话未建立 / 已结束时 cutover 直接拒绝', async () => {
    const h = await openHarness();
    h.duplex.stop();
    await expect(h.host.cutover(CARRYOVER, { trigger: 'ratio' })).rejects.toThrow('不在可切换状态');
  });

  it('host.emit 把 session.rotation 帧经 bridge 下发给浏览器', async () => {
    const h = await openHarness();
    h.host.emit({ type: 'session.rotation', phase: 'compressing', generation: 1, ratio: 0.81, blocking: false, ts: Date.now() });
    expect(ofType(h.messages, 'session.rotation').at(-1)).toMatchObject({ phase: 'compressing', generation: 1, ratio: 0.81 });
  });
});

describe('中途启用视频（cutover 带 mediaMode / control media.video.on）', () => {
  it('cutover({ mediaMode: "video" })：新连接 URL 带 ?mode=video、host.mediaMode 与 session.state.mediaMode 变 video、切换前的最近一帧跨代保留且第一拍就带、上一代 unit 不带帧', async () => {
    const h = await openHarness({ dialect: 'semantic-v3' });
    await pushUnit(h, 1);
    expect(h.host.mediaMode).toBe('audio');
    expect(h.ctx.o5.ws.endpoint).not.toContain('mode=video');
    h.duplex.handleClientMessage({ type: 'video.frame', jpeg: 'AAAA', source: 'camera' });
    await tick();
    const cut = h.host.cutover(CARRYOVER, { trigger: 'media', mediaMode: 'video' });
    await tick();
    expect(h.ctx.o5.ws.endpoint).toContain('mode=video');
    expect(h.ctx.o5.activeMediaMode).toBe('video');
    h.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-sess-2' });
    const result = await cut;
    expect(result.generation).toBe(2);
    expect(h.host.mediaMode).toBe('video');
    expect(ofType(h.messages, 'session.state').at(-1)).toMatchObject({ active: true, sessionId: h.sessionId, mediaMode: 'video', backendPhase: 'ready' });
    await pushUnit(h, 2);
    const unitEvents = appends(h.outbound);
    expect(unitEvents.find((event) => event.input_id === 'unit_001')?.input.video_frames).toBeUndefined();
    expect(unitEvents.find((event) => event.input_id === 'unit_002')?.input.video_frames).toEqual(['AAAA']);
  });

  it('切换到视频前没收到过画面：新连接的 unit 用黑帧占位（视频槽不许空）', async () => {
    const h = await openHarness();
    await pushUnit(h, 1);
    const cut = h.host.cutover('', { trigger: 'media', mediaMode: 'video' });
    await tick();
    h.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-sess-2' });
    await cut;
    await pushUnit(h, 2);
    expect(appends(h.outbound).find((event) => event.input_id === 'unit_002')?.input.video_frames).toEqual([VIDEO_SLOT_PLACEHOLDER_JPEG]);
  });

  it('control media.video.on 但 session-rotation 未装载：如实回 session.rotation{failed, trigger:media}，连接与代次不动', async () => {
    const h = await openHarness();
    await pushUnit(h, 1);
    const before = h.messages.length;
    h.duplex.handleClientMessage({ type: 'control', action: 'media.video.on' });
    await waitFor(() => ofType(h.messages.slice(before), 'session.rotation').length === 1);
    expect(ofType(h.messages.slice(before), 'session.rotation')[0]).toMatchObject({
      phase: 'failed',
      trigger: 'media',
      mediaMode: 'video',
      generation: 1,
      blocking: false,
      error: expect.stringContaining('未装载'),
    });
    expect(h.host.generation()).toBe(1);
    expect(h.host.mediaMode).toBe('audio');
    expect(ofType(h.messages.slice(before), 'session.state')).toHaveLength(0);
  });

  it('control media.video.on（插件装着但关着）：recent 临时编排换一代 video 连接——帧 trigger=media、同 sessionId、不等后台任务、任务照跑且不回填 B、切换记录 trigger=media；已是视频会话再点被拒', async () => {
    const h = await openHarness({ rotation: true, dialect: 'semantic-v3' });
    await pushUnit(h, 1);
    const taskA = await delegate(h, 'tc_000001', '帮我查下周六杭州的天气');
    await pushUnit(h, 2); // 检出那一拍的 tool_call lane 标记随下一拍清掉；此后只剩委派管道开着
    expect(h.host.snapshot()).toMatchObject({ pendingToolCall: true, pendingForegroundToolCall: false, openToolCalls: 1 });
    const oldWs = h.ctx.o5.ws;
    h.duplex.handleClientMessage({ type: 'control', action: 'media.video.on' });
    // 编排：recent 立即就绪 → 下一次边界轮询切换；委派管道开着不算障碍（中途启用视频不等后台任务）
    await waitFor(() => h.ctx.o5.ws !== oldWs);
    h.ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-sess-2' });
    await waitFor(() => ofType(h.messages, 'session.rotation').some((frame) => frame.phase === 'switched'));
    const frames = ofType(h.messages, 'session.rotation');
    expect(frames.every((frame) => frame.trigger === 'media' && frame.mediaMode === 'video')).toBe(true);
    expect(frames.at(-1)).toMatchObject({ phase: 'switched', generation: 2, strategy: 'recent' });
    expect(h.host.mediaMode).toBe('video');
    expect(h.ctx.o5.ws.endpoint).toContain('mode=video');
    const states = ofType(h.messages, 'session.state');
    expect(states.every((state) => state.active && state.sessionId === h.sessionId && state.error === undefined)).toBe(true);
    expect(states.at(-1)?.mediaMode).toBe('video');
    // B 的 init 带记忆段：最近原文里有那次委派调用，后台任务段列出仍在跑的任务
    const initsSeen = inits(h.outbound);
    expect(initsSeen).toHaveLength(2);
    expect(taskSegment(initsSeen[1]!)).toContain('[最近对话原文]');
    expect(taskSegment(initsSeen[1]!)).toContain('delegate_task');
    expect(taskSegment(initsSeen[1]!)).toContain(`[后台任务] 进行中：\n- #${taskA}`);
    // 任务没被取消：放行后 done、只补日志不回填 B
    h.llm.release(CONCLUSION_A);
    await waitFor(() => toolLog(h.ctx, 'tc_000001')?.status === 'done');
    expect(toolResults(h.outbound)).toHaveLength(0);
    expect(toolLog(h.ctx, 'tc_000001')).toMatchObject({ status: 'done', close_kind: 'rotated' });
    expect(h.ctx.sessionRotation.list(h.sessionId)).toHaveLength(1);
    expect(h.ctx.sessionRotation.list(h.sessionId)[0]).toMatchObject({ trigger: 'media', strategy: 'recent', outcome: 'switched', toGeneration: 2 });
    expect(h.ctx.sessionRotation.generationOf(h.sessionId)).toBe(2);
    // 再点一次：已是视频会话，被拒（failed 帧带原因），不换代
    const before = h.messages.length;
    h.duplex.handleClientMessage({ type: 'control', action: 'media.video.on' });
    await waitFor(() => ofType(h.messages.slice(before), 'session.rotation').length === 1);
    expect(ofType(h.messages.slice(before), 'session.rotation')[0]).toMatchObject({ phase: 'failed', trigger: 'media', error: '本会话已经是视频会话' });
    expect(h.host.generation()).toBe(2);
    h.duplex.stop();
    expect(h.hostEvents.at(-1)).toEqual({ type: 'detach', sessionId: h.sessionId });
  });
});
