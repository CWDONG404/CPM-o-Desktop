/**
 * 结束会话的两种收尾（结束弹窗二选一 → session.end 帧；或不带帧直接断连）：
 * - 让后台做完（session.end keepBackground=true）：本连接的委派不取消，会话关闭后继续跑完——
 *   brain_tasks 落 done、本会话 tool_call_log 收口为 done；全程不再写已关闭的 O5 连接、
 *   不给浏览器发帧，紧接着开的下一个会话也收不到上一会话的回填；
 *   会话级授权（「本会话都允许」）留给这些任务用，最后一个任务收尾才清；
 * - 停止（session.end keepBackground=false / 直接断连）：未完成的委派随会话停止（打断线停止状态机，
 *   cancelReason=session_end：cancelled 落库、in-flight LLM 被中断）。总线照常发 cancelling / cancelled
 *   （落库、管理 WS 推界面），但本会话的回填订阅已随会话注销：不回填、不给浏览器发帧，会话级授权立即清；
 *   这些调用的 tool_call_log（首调用 + 追加管道）由管道台账收口成一条 cancelled 终态记录（停止原因说法
 *   「会话结束，任务已停止」，会话详情显示「被打断」），不留 running，之后不再写新记录；
 * - 连接中途结束（O5 握手还没完成就 stop）：connect 返回后关掉本会话建的那条 O5 连接，
 *   不再置 backendUp / 不发帧；下一个会话已重建的连接不受影响。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import type { BusMessage, InteractionServerMessage, O5ClientEvent, ToolDefinition } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import { createInteractionBridgeGateway } from '../src/plugins/interaction-bridge';
import { buildO5Doc } from '../src/services/o5-doc';
import { CANCEL_ERROR_NOTICES } from '../src/plugins/brain';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

const contexts: Context[] = [];
const CONCLUSION = '纪要已整理好，共三条待办。';

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * 闸门 LLM：ReAct 轮（带工具定义）挂起到测试 release，或被 AbortSignal 中断——
 * 模拟「结束会话时后台还在推理」；预热 / 提炼这类不带工具的旁路调用立即返回。
 */
class GatedLlm implements LlmClient {
  started = 0;
  aborted = 0;
  private readonly pending: Array<(response: LlmChatResponse) => void> = [];

  chat(_messages: LlmMessage[], tools?: ToolDefinition[], signal?: AbortSignal): Promise<LlmChatResponse> {
    if (tools === undefined) return Promise.resolve({ content: 'pong', toolCalls: [] });
    this.started += 1;
    return new Promise((resolve, reject) => {
      this.pending.push(resolve);
      signal?.addEventListener(
        'abort',
        () => {
          this.aborted += 1;
          reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        },
        { once: true },
      );
    });
  }

  /** 放行全部挂起的推理轮：一句话结论、无工具调用（任务随即 done）。 */
  release(content: string): void {
    for (const resolve of this.pending.splice(0)) resolve({ content, toolCalls: [] });
  }
}

/**
 * 闸门 O5 连接：每次 session.start 的 connect 挂起，由测试按顺序放行——
 * 模拟「O5 握手还没完成（连接中）就结束会话」。
 */
class GatedConnect {
  private readonly calls: Array<() => void> = [];

  readonly connect = (): Promise<void> => new Promise((resolve) => this.calls.push(resolve));

  /** 已发起的连接次数（每次 session.start 一次）。 */
  get count(): number {
    return this.calls.length;
  }

  /** 放行第 index 次连接（从 0 数，按 session.start 先后）：握手完成。 */
  resolve(index: number): void {
    this.calls[index]?.();
  }
}

async function createCtx(llm: LlmClient, connect: () => Promise<void> = async () => {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime'); // 连接由测试注入，端点只需「已配置」
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm });
  ctx.plugin(userPromptPlugin);
  ctx.plugin(bridgePlugin, { connect });
  await tick();
  contexts.push(ctx);
  return ctx;
}

interface LiveSession {
  duplex: ReturnType<Context['interactionBridge']['createDuplex']>;
  sessionId: string;
  /** 浏览器收到的下行帧。 */
  messages: InteractionServerMessage[];
  /** 本会话 O5 连接的上行事件（session.start 重建了连接，之后才挂观测）。 */
  outbound: O5ClientEvent[];
}

async function openSession(ctx: Context): Promise<LiveSession> {
  const messages: InteractionServerMessage[] = [];
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
  await tick();
  await tick();
  const outbound: O5ClientEvent[] = [];
  ctx.o5.ws.onOutbound((event) => outbound.push(event));
  const state = messages.find((m) => m.type === 'session.state' && m.sessionId !== undefined) as
    | Extract<InteractionServerMessage, { type: 'session.state' }>
    | undefined;
  if (state?.sessionId === undefined) throw new Error('session not started');
  return { duplex, sessionId: state.sessionId, messages, outbound };
}

/** 小脑发起一次委派，等到后台进入挂起的推理轮；返回委派 id。 */
async function delegate(ctx: Context, llm: GatedLlm, live: LiveSession, toolCallId: string): Promise<string> {
  const before = llm.started;
  ctx.o5.handleServerEvent({
    type: 'response.tool_call.done',
    tool_call_id: toolCallId,
    name: 'delegate_task',
    args_raw: JSON.stringify({ request: '把昨天的会议纪要整理成待办' }),
  });
  await waitFor(() => llm.started > before);
  const running = live.messages.find((m) => m.type === 'delegation.update' && m.status === 'running') as
    | Extract<InteractionServerMessage, { type: 'delegation.update' }>
    | undefined;
  if (running === undefined) throw new Error('delegation not started');
  return running.delegationId;
}

const toolResults = (events: O5ClientEvent[]) => events.filter((event) => event.type === 'input.tool_result');

function toolLog(ctx: Context, toolCallId: string): { status: string; result: string | null } {
  return ctx.sqlite.db.prepare('SELECT status, result FROM tool_call_log WHERE tool_call_id = ?').get(toolCallId) as {
    status: string;
    result: string | null;
  };
}

function taskRow(ctx: Context, taskId: string): { status: string; result: string | null; session_id: string } {
  return ctx.sqlite.db.prepare('SELECT status, result, session_id FROM brain_tasks WHERE id = ?').get(taskId) as {
    status: string;
    result: string | null;
    session_id: string;
  };
}

function cancelledMessages(ctx: Context): BusMessage[] {
  const seen: BusMessage[] = [];
  ctx.bus.subscribe('brain.task.cancelled', (message) => {
    seen.push(message);
  }, { subscriber: 'test:session-end' });
  return seen;
}

/** 在会话里登记一条「本会话都允许」的 shell 授权（standard 档位下 shell 属高风险工具）。 */
async function grantShellForSession(ctx: Context, sessionId: string, taskId: string): Promise<void> {
  const decision = ctx.userPrompt.requestAuthorization({ taskId, sessionId, toolName: 'shell', argsRaw: '{"cmd":"ls"}' });
  const prompt = ctx.userPrompt.list(sessionId)[0];
  if (prompt === undefined) throw new Error('authorize prompt not opened');
  expect(ctx.userPrompt.respond(prompt.id, { decision: 'session' })).toBe(true);
  expect(await decision).toBe('session');
  expect(ctx.userPrompt.shouldConfirm('shell', sessionId)).toBe(false);
}

/** duplex 的后端链路标记：backendUp / active 不单独经下行帧暴露（收尾后监听已摘），只能直接读。 */
function linkState(duplex: LiveSession['duplex']): { backendUp: boolean; active: boolean } {
  const inner = duplex as unknown as { backendUp: boolean; active: boolean };
  return { backendUp: inner.backendUp, active: inner.active };
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

describe('结束会话 · 让后台做完（session.end keepBackground=true）', () => {
  it('委派不取消：会话关闭后照常跑完，brain_tasks 落 done，tool_call_log 收口；不写已关闭的连接、不再发浏览器帧', async () => {
    const llm = new GatedLlm();
    const ctx = await createCtx(llm);
    const cancelled = cancelledMessages(ctx);
    const live = await openSession(ctx);
    const taskId = await delegate(ctx, llm, live, 'tc_keep');

    live.duplex.handleClientMessage({ type: 'session.end', keepBackground: true });
    const framesAtEnd = live.messages.length;
    // 浏览器随后断连：stop() 幂等，不会补做取消
    live.duplex.stop();
    await tick();

    expect(llm.aborted).toBe(0);
    expect(ctx.brain.observe(taskId)?.status).toBe('running');
    const sessionRow = ctx.sqlite.db.prepare('SELECT status FROM sessions WHERE id = ?').get(live.sessionId) as { status: string };
    expect(sessionRow.status).toBe('closed');
    // 收尾后的残留上行帧一律丢弃（不再出 unit.tick 等任何下行）
    live.duplex.handleClientMessage({ type: 'text.input', text: '还在吗' });

    llm.release(CONCLUSION);
    await waitFor(() => ctx.brain.observe(taskId)?.status === 'done');
    await waitFor(() => toolLog(ctx, 'tc_keep').status === 'done');

    // 正常落库：任务台账（任务页「会话已结束 · 后台继续」的数据源）+ 本会话的工具日志
    const row = taskRow(ctx, taskId);
    expect(row.status).toBe('done');
    expect(row.result).toContain(CONCLUSION);
    expect(row.session_id).toBe(live.sessionId);
    expect(toolLog(ctx, 'tc_keep').result).toContain(CONCLUSION);
    const detail = createInteractionBridgeGateway(ctx.interactionBridge).sessionDetail(live.sessionId);
    expect(detail?.toolCalls.find((call) => call.toolName === 'delegate_task')?.status).toBe('success');
    // 会话关闭后才补记的结论没送达 O5：送达方式保持 session_gone，训练导出只留调用、不落回填段
    expect(ctx.sqlite.db.prepare('SELECT close_kind FROM tool_call_log WHERE tool_call_id = ?').pluck().get('tc_keep')).toBe('session_gone');
    const exported = buildO5Doc(ctx.sqlite.db, live.sessionId)!.doc;
    expect(exported.tracks.ai_non_spoken.segments.map((segment) => (segment.content as { tool_call_id?: string }).tool_call_id)).toContain('tc_keep');
    expect(exported.tracks.input_event.segments.map((segment) => segment.event.tool_call_id)).not.toContain('tc_keep');

    // 不写垂死连接：O5 一条 tool_result 都没收到；浏览器在结束后没再收到任何帧
    expect(toolResults(live.outbound)).toHaveLength(0);
    expect(live.messages).toHaveLength(framesAtEnd);
    expect(cancelled).toHaveLength(0);
  });

  it('紧接着开下一个会话：上一会话的任务收尾不会回填进新会话的 MiniCPM-o 5.5 连接，也不发给新会话的浏览器', async () => {
    const llm = new GatedLlm();
    const ctx = await createCtx(llm);
    const first = await openSession(ctx);
    const taskId = await delegate(ctx, llm, first, 'tc_prev');
    first.duplex.handleClientMessage({ type: 'session.end', keepBackground: true });
    first.duplex.stop();

    // 单通道已释放：下一个会话能立即拿到小脑连接（共享的 o5 适配器重建了 transport）
    const second = await openSession(ctx);
    expect(second.sessionId).not.toBe(first.sessionId);
    expect(ctx.brain.observe(taskId)?.status).toBe('running');

    llm.release(CONCLUSION);
    await waitFor(() => toolLog(ctx, 'tc_prev').status === 'done');
    await tick();

    expect(taskRow(ctx, taskId).status).toBe('done');
    expect(toolResults(second.outbound)).toHaveLength(0);
    expect(toolResults(first.outbound)).toHaveLength(0);
    expect(second.messages.some((m) => m.type === 'delegation.update' && m.delegationId === taskId)).toBe(false);
    // 新会话自己的委派照常回填（旧会话的残留订阅不会抢它的结论）
    const ownTask = await delegate(ctx, llm, second, 'tc_next');
    llm.release('新会话的结论。');
    await waitFor(() => toolResults(second.outbound).length === 1);
    expect((toolResults(second.outbound)[0] as { tool_call_id: string }).tool_call_id).toBe('tc_next');
    expect(ctx.brain.observe(ownTask)?.status).toBe('done');
    second.duplex.stop();
  });

  it('会话级授权留给后台任务用：会话结束后仍免问，最后一个任务收尾才清', async () => {
    const llm = new GatedLlm();
    const ctx = await createCtx(llm);
    const live = await openSession(ctx);
    const taskId = await delegate(ctx, llm, live, 'tc_grant');
    await grantShellForSession(ctx, live.sessionId, taskId);

    live.duplex.handleClientMessage({ type: 'session.end', keepBackground: true });
    live.duplex.stop();
    expect(ctx.userPrompt.shouldConfirm('shell', live.sessionId)).toBe(false);

    llm.release(CONCLUSION);
    await waitFor(() => ctx.brain.observe(taskId)?.status === 'done');
    await waitFor(() => ctx.userPrompt.shouldConfirm('shell', live.sessionId));
  });

  it('让后台做完后任务被暂停：暂停的任务不再干活，会话级授权随即清掉（不永远等下去）', async () => {
    const llm = new GatedLlm();
    const ctx = await createCtx(llm);
    const live = await openSession(ctx);
    const taskId = await delegate(ctx, llm, live, 'tc_pause');
    await grantShellForSession(ctx, live.sessionId, taskId);

    live.duplex.handleClientMessage({ type: 'session.end', keepBackground: true });
    live.duplex.stop();
    expect(ctx.userPrompt.shouldConfirm('shell', live.sessionId)).toBe(false); // 还在跑：授权留着用
    expect(ctx.brain.pause(taskId)).toBe(true);
    await waitFor(() => ctx.userPrompt.shouldConfirm('shell', live.sessionId));
    expect(ctx.brain.observe(taskId)?.status).toBe('paused');
  });

  it('会话结束后用户在任务页停掉它：照常 cancelled，工具日志补记一次 cancelled 但送达方式仍是 session_gone、不回填', async () => {
    const llm = new GatedLlm();
    const ctx = await createCtx(llm);
    const live = await openSession(ctx);
    const taskId = await delegate(ctx, llm, live, 'tc_later_stop');
    live.duplex.handleClientMessage({ type: 'session.end', keepBackground: true });
    live.duplex.stop();

    expect(ctx.brain.cancel(taskId)).toBe(true); // POST /delegations/:id/stop 的核心通路
    await waitFor(() => toolLog(ctx, 'tc_later_stop').status === 'cancelled');
    // 会话关闭后才补记的结论没送达 O5：送达方式保持会话结束时的 session_gone（训练导出不落回填段，徽标「被打断」）
    expect(ctx.sqlite.db.prepare('SELECT close_kind FROM tool_call_log WHERE tool_call_id = ?').pluck().get('tc_later_stop')).toBe('session_gone');
    expect(llm.aborted).toBe(1);
    expect(taskRow(ctx, taskId).status).toBe('cancelled');
    expect(toolResults(live.outbound)).toHaveLength(0);
  });
});

describe('结束会话 · 停止（session.end keepBackground=false / 直接断连）', () => {
  it('session.end 不保留后台：委派随会话停止（session_end），不回填、不发浏览器帧，会话级授权立即清', async () => {
    const llm = new GatedLlm();
    const ctx = await createCtx(llm);
    const cancelled = cancelledMessages(ctx);
    const live = await openSession(ctx);
    const taskId = await delegate(ctx, llm, live, 'tc_stop');
    await grantShellForSession(ctx, live.sessionId, taskId);

    live.duplex.handleClientMessage({ type: 'session.end', keepBackground: false });
    await tick();
    await tick();

    expect(ctx.brain.observe(taskId)?.status).toBe('cancelled');
    expect(llm.aborted).toBe(1);
    expect(taskRow(ctx, taskId).status).toBe('cancelled');
    // 停止状态机照常发 cancelled（落库 / 管理 WS 推界面）；本会话的回填订阅已注销，没有任何回填
    expect(cancelled).toHaveLength(1);
    expect(ctx.brain.observe(taskId)?.cancelReason).toBe('session_end');
    expect(toolResults(live.outbound)).toHaveLength(0);
    expect(ctx.userPrompt.shouldConfirm('shell', live.sessionId)).toBe(true);
  });

  it('不带 session.end 直接断连（刷新 / 断网）：与「停止」同义，委派随会话取消', async () => {
    const llm = new GatedLlm();
    const ctx = await createCtx(llm);
    const live = await openSession(ctx);
    const taskId = await delegate(ctx, llm, live, 'tc_drop');

    live.duplex.stop();
    await tick();

    expect(ctx.brain.observe(taskId)?.status).toBe('cancelled');
    expect(llm.aborted).toBe(1);
    expect(toolResults(live.outbound)).toHaveLength(0);
  });

  it.each<[string, (live: LiveSession) => void]>([
    ['session.end{keepBackground:false}', (live) => live.duplex.handleClientMessage({ type: 'session.end', keepBackground: false })],
    ['直接断连', (live) => live.duplex.stop()],
  ])('%s：被停止委派的工具日志（首调用 + 追加管道）收口成一条 cancelled 终态记录，不回填、不发浏览器帧', async (_how, end) => {
    const llm = new GatedLlm();
    const ctx = await createCtx(llm);
    const cancelled = cancelledMessages(ctx);
    const live = await openSession(ctx);
    const taskId = await delegate(ctx, llm, live, 'tc_first');
    // 任务在跑时小脑又调一次 delegate_task：追加进同一任务的 mailbox，登记为第二条回传管道
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_pipe',
      name: 'delegate_task',
      args_raw: JSON.stringify({ message: '顺便按优先级排个序' }),
    });
    expect(ctx.brain.pipesOf(taskId).map((pipe) => pipe.toolCallId)).toEqual(['tc_first', 'tc_pipe']);
    expect(toolLog(ctx, 'tc_first').status).toBe('running');
    expect(toolLog(ctx, 'tc_pipe').status).toBe('running');
    const framesAtEnd = live.messages.length;

    end(live);
    await tick();
    await tick();

    expect(ctx.brain.observe(taskId)?.status).toBe('cancelled');
    // 两次前台调用都收口：会话详情页不再对已结束的会话显示「运行中」
    expect(toolLog(ctx, 'tc_first')).toEqual({ status: 'cancelled', result: CANCEL_ERROR_NOTICES.session_end });
    expect(toolLog(ctx, 'tc_pipe')).toEqual({ status: 'cancelled', result: CANCEL_ERROR_NOTICES.session_end });
    const detail = createInteractionBridgeGateway(ctx.interactionBridge).sessionDetail(live.sessionId);
    // cancelled 的徽标词是 aborted（界面「被打断」，不是「失败」）
    expect(detail?.toolCalls.filter((call) => call.toolName === 'delegate_task').map((call) => call.status)).toEqual([
      'aborted',
      'aborted',
    ]);
    // 只落日志——不回填 O5、不给浏览器发帧；cancelled 总线消息照常发（没有活订阅接它）
    expect(toolResults(live.outbound)).toHaveLength(0);
    await waitFor(() => cancelled.length === 1);
    expect(live.messages).toHaveLength(framesAtEnd);
    // 停止落定后也不再写新记录（台账拒收迟到回填）
    await tick();
    expect(toolLog(ctx, 'tc_first')).toEqual({ status: 'cancelled', result: CANCEL_ERROR_NOTICES.session_end });
  });
});

describe('结束会话 · 连接中途结束（MiniCPM-o 5.5 握手还没完成就 stop）', () => {
  it('连接中点结束 / 断网 / 刷新：握手完成后关掉本会话那条 MiniCPM-o 5.5 连接，不置 backendUp，不发任何下行帧', async () => {
    const gate = new GatedConnect();
    const ctx = await createCtx(new GatedLlm(), gate.connect);
    const messages: InteractionServerMessage[] = [];
    const duplex = ctx.interactionBridge.createDuplex();
    duplex.onMessage((message) => messages.push(message));
    duplex.start();
    duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
    expect(gate.count).toBe(1);
    // session.start 同步重建了连接层：这就是本会话的那条连接（init 已入 outbox，等握手完成冲刷）
    const transport = ctx.o5.ws;
    const closeTransport = vi.spyOn(transport, 'close');

    duplex.stop(); // 此刻 backendUp 还是 false
    gate.resolve(0); // 握手随后完成
    await tick();
    await tick();

    expect(closeTransport).toHaveBeenCalled();
    expect(linkState(duplex)).toEqual({ backendUp: false, active: false });
    expect(messages).toEqual([]);
    expect(ctx.sqlite.db.prepare('SELECT status FROM sessions').all()).toEqual([{ status: 'closed' }]);
  });

  it('连接中结束后紧接着开下一个会话：上一会话迟到的握手不碰新会话的连接，新会话照常回填', async () => {
    const gate = new GatedConnect();
    const llm = new GatedLlm();
    const ctx = await createCtx(llm, gate.connect);
    const first = ctx.interactionBridge.createDuplex();
    first.start();
    first.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
    const firstTransport = ctx.o5.ws;
    first.stop();

    // 单通道已释放：下一个会话立即拿到小脑连接，共享的 o5 适配器重建了 transport
    const messages: InteractionServerMessage[] = [];
    const second = ctx.interactionBridge.createDuplex();
    second.onMessage((message) => messages.push(message));
    second.start();
    second.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
    expect(gate.count).toBe(2);
    const secondTransport = ctx.o5.ws;
    expect(secondTransport).not.toBe(firstTransport);
    const closeSecond = vi.spyOn(secondTransport, 'close');
    gate.resolve(1); // 新会话先连上
    await tick();
    const state = messages.find((m) => m.type === 'session.state' && m.active) as
      | Extract<InteractionServerMessage, { type: 'session.state' }>
      | undefined;
    if (state?.sessionId === undefined) throw new Error('second session not started');
    const outbound: O5ClientEvent[] = [];
    secondTransport.onOutbound((event) => outbound.push(event));

    gate.resolve(0); // 上一会话的握手这时才完成
    await tick();
    await tick();

    expect(closeSecond).not.toHaveBeenCalled();
    expect(linkState(first)).toEqual({ backendUp: false, active: false });
    expect(linkState(second)).toEqual({ backendUp: true, active: true });
    const live: LiveSession = { duplex: second, sessionId: state.sessionId, messages, outbound };
    await delegate(ctx, llm, live, 'tc_after');
    llm.release(CONCLUSION);
    await waitFor(() => toolResults(outbound).length === 1);
    expect((toolResults(outbound)[0] as { tool_call_id: string }).tool_call_id).toBe('tc_after');
    second.stop();
  });
});
