/**
 * 委派任务手动停止（brain.cancel）单测：
 * - cancel 中断 in-flight LLM（假 LLM 挂起、AbortSignal 可中断）：状态 running → cancelling → cancelled
 *   （等 ReAct 退出才落定）落库、先发 brain.task.cancelling 再发 brain.task.cancelled、不被改写为 failed；
 * - 幂等：cancelling 中再调回 true 且不重复发消息；已结束（done/cancelled）/不存在的任务 cancel 返回 false；
 * - 回填闭环（interaction-bridge）：cancel 后给原 tool_call_id 回填 tool_result
 *   「后台任务已取消。」（一句话收口让小脑能继续）防悬空 tool_call，delegation.update 置 cancelled；
 * - createBrainGateway：list 出真表、stop 语义同 cancel（admin-server 404/200 判据）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { BusMessage, InteractionServerMessage, O5ClientEvent } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import { createBrainGateway } from '../src/plugins/brain';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';
import type { ToolDefinition } from '@cpmo/protocol';

const contexts: Context[] = [];

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 挂起可中断的假 LLM：chat 永不 resolve，只在 AbortSignal 触发时 reject（模拟 in-flight fetch）。 */
class HangingLlm implements LlmClient {
  started = 0;
  aborted = 0;

  chat(_messages: LlmMessage[], _tools?: ToolDefinition[], signal?: AbortSignal): Promise<LlmChatResponse> {
    this.started += 1;
    return new Promise((_resolve, reject) => {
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
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function createBrainCtx(llm: LlmClient): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, { llm });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

describe('brain.cancel 手动停止', () => {
  it('中断 in-flight LLM：状态置 cancelled 落库 + brain.task.cancelled 总线消息 + 不被 failed 覆盖', async () => {
    const llm = new HangingLlm();
    const ctx = await createBrainCtx(llm);
    const cancelled: BusMessage[] = [];
    const failed: BusMessage[] = [];
    ctx.bus.subscribe('brain.task.cancelled', (message) => cancelled.push(message), { subscriber: 'test:brain-cancel' });
    ctx.bus.subscribe('brain.task.failed', (message) => failed.push(message), { subscriber: 'test:brain-cancel' });

    const task = ctx.brain.delegate('一个会挂起的重活', 'default', 'sess_1');
    await waitFor(() => llm.started === 1);
    expect(ctx.brain.observe(task.id)?.status).toBe('running');

    expect(ctx.brain.cancel(task.id)).toBe(true);
    // in-flight LLM 请求被 AbortSignal 中断；状态先到 cancelling（停止已决定，等 ReAct 退出）
    expect(llm.aborted).toBe(1);
    expect(ctx.brain.observe(task.id)?.status).toBe('cancelling');
    expect(ctx.brain.observe(task.id)?.cancelReason).toBe('user_stop');
    expect(ctx.brain.observe(task.id)?.error).toContain('取消');
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'cancelled');

    // 总线消息：cancelled 发出一次；ReAct 捕获 abort 后静默让位，不发 failed
    await tick();
    await tick();
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]!.body_ref).toBe(task.id);
    expect(cancelled[0]!.summary).toContain('任务已被用户取消');
    expect(failed).toHaveLength(0);
    expect(ctx.brain.observe(task.id)?.status).toBe('cancelled'); // 未被 catch 改写为 failed

    // 落库：brain_tasks 状态 cancelled
    const row = ctx.sqlite.db.prepare('SELECT status, error, cancel_reason FROM brain_tasks WHERE id = ?').get(task.id) as {
      status: string;
      error: string;
      cancel_reason: string;
    };
    expect(row.status).toBe('cancelled');
    expect(row.error).toContain('取消');
    expect(row.cancel_reason).toBe('user_stop');
  });

  it('cancelling → cancelled 迁移：先发 cancelling 再发 cancelled，进度快照同步，口头取消记 voice', async () => {
    const llm = new HangingLlm();
    const ctx = await createBrainCtx(llm);
    const order: string[] = [];
    ctx.bus.subscribe('brain.task.cancelling', (message) => order.push(`cancelling:${message.summary}`), { subscriber: 'test:brain-cancel' });
    ctx.bus.subscribe('brain.task.cancelled', (message) => order.push(`cancelled:${message.summary}`), { subscriber: 'test:brain-cancel' });
    const task = ctx.brain.delegate('帮我查一下明天北京的天气', 'default', 'sess_v');
    await waitFor(() => llm.started === 1);
    expect(ctx.brain.cancel(task.id, { reason: 'voice' })).toBe(true);
    expect(ctx.brain.latestActive('sess_v')).toBeUndefined(); // 停止中不再算「最新活跃任务」
    expect(ctx.brain.send(task.id, '再加一个条件')).toMatchObject({ sent: false, code: 'terminal' });
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'cancelled');
    await waitFor(() => order.length === 2);
    expect(order).toEqual(['cancelling:用户口头取消了任务', 'cancelled:用户口头取消了任务']);
    expect(ctx.brain.observe(task.id)?.cancelReason).toBe('voice');
    expect(ctx.brain.latestProgress(task.id)?.phase).toBe('cancelled');
  });

  it('幂等：已取消/已完成/不存在的任务 cancel 返回 false，不重复发消息', async () => {
    const llm = new HangingLlm();
    const ctx = await createBrainCtx(llm);
    const cancelled: BusMessage[] = [];
    ctx.bus.subscribe('brain.task.cancelled', (message) => cancelled.push(message), { subscriber: 'test:brain-cancel' });

    const task = ctx.brain.delegate('挂起任务');
    await waitFor(() => llm.started === 1);
    expect(ctx.brain.cancel(task.id)).toBe(true);
    // 停止中再 cancel：幂等 true（REST 200），不重复发消息
    expect(ctx.brain.cancel(task.id)).toBe(true);
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'cancelled');
    // 落定后再 cancel：已结束，false 且不再发消息
    expect(ctx.brain.cancel(task.id)).toBe(false);
    await tick();
    expect(cancelled).toHaveLength(1);
    // 不存在的任务
    expect(ctx.brain.cancel('task_missing')).toBe(false);

    // 已完成的任务（注入的 LLM 一句话收口）cancel 也是 false
    const doneLlm: LlmClient = { chat: async () => ({ content: '已完成', toolCalls: [] }) };
    const ctx2 = await createBrainCtx(doneLlm);
    const doneTask = ctx2.brain.delegate('立即完成的任务');
    await waitFor(() => ctx2.brain.observe(doneTask.id)?.status === 'done');
    expect(ctx2.brain.cancel(doneTask.id)).toBe(false);
  });

  it('createBrainGateway：list 出委派台账、stop 语义同 cancel（200/404 判据）', async () => {
    const llm = new HangingLlm();
    const ctx = await createBrainCtx(llm);
    const gateway = createBrainGateway(ctx.brain);

    const task = ctx.brain.delegate('网关停止的任务');
    await waitFor(() => llm.started === 1);
    const listed = gateway.list();
    expect(listed.map((item) => item.id)).toContain(task.id);
    expect(listed.find((item) => item.id === task.id)?.status).toBe('running');

    const events: string[] = [];
    const unsubscribe = gateway.subscribe!((event) => events.push(`${event.status}:${event.cancelReason ?? ''}`));
    expect(gateway.stop(task.id)).toBe(true);
    expect(gateway.list().find((item) => item.id === task.id)).toMatchObject({ status: 'cancelling', cancelReason: 'user_stop' });
    expect(gateway.stop(task.id)).toBe(true); // 停止中 → 幂等 200
    await waitFor(() => gateway.list().find((item) => item.id === task.id)?.status === 'cancelled');
    expect(gateway.stop(task.id)).toBe(false); // 已结束 → admin-server 回 404
    expect(gateway.stop('task_missing')).toBe(false);
    // 状态迁移推送（管理 WS delegation.event 源）：只在迁移时推，带停止原因
    expect(events).toEqual(['cancelling:user_stop', 'cancelled:user_stop']);
    unsubscribe();
  });
});

describe('pause 不被轮尾覆盖 / destroy 中断', () => {
  it('推理在途时 pause：响应回来后不执行工具、不提交结论，状态保持 paused', async () => {
    let release: ((value: LlmChatResponse) => void) | undefined;
    const llm: LlmClient = {
      chat: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    };
    const ctx = await createBrainCtx(llm);
    let executed = 0;
    ctx.brain.toolExecutor.register({
      definition: { type: 'function', function: { name: 'side_effect', parameters: { type: 'object', properties: {} } } },
      execute: async () => {
        executed += 1;
        return { spoken: '做了' };
      },
    });
    const task = ctx.brain.delegate('会被暂停的任务');
    await waitFor(() => release !== undefined);
    expect(ctx.brain.pause(task.id)).toBe(true);
    release!({ content: '', toolCalls: [{ id: 'p1', name: 'side_effect', arguments: '{}' }] });
    await tick();
    await tick();
    expect(ctx.brain.observe(task.id)?.status).toBe('paused');
    expect(executed).toBe(0);
  });

  it('destroy：中断在途 LLM 并发 brain.task.cancelled（bridge 据此闭合管道）', async () => {
    const llm = new HangingLlm();
    const ctx = await createBrainCtx(llm);
    const cancelled: BusMessage[] = [];
    ctx.bus.subscribe('brain.task.cancelled', (message) => cancelled.push(message), { subscriber: 'test:brain-cancel' });
    const task = ctx.brain.delegate('会被销毁的任务');
    await waitFor(() => llm.started === 1);
    expect(ctx.brain.destroy(task.id)).toBe(true);
    expect(llm.aborted).toBe(1);
    await waitFor(() => cancelled.length === 1);
    expect(cancelled[0]!.summary).toBe('任务已销毁');
    expect(ctx.brain.observe(task.id)?.status).toBe('destroyed');
  });
});

describe('interaction-bridge 停止回填闭环', () => {
  it('cancel 后回填 tool_result「后台任务已取消。」（防悬空 tool_call）+ delegation.update cancelled', async () => {
    const llm = new HangingLlm();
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
    ctx.plugin(bridgePlugin, { connect: async () => {} });
    await tick();
    contexts.push(ctx);

    const messages: InteractionServerMessage[] = [];
    const duplex = ctx.interactionBridge.createDuplex();
    duplex.onMessage((message) => messages.push(message));
    duplex.start();
    duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
    await tick();
    await tick();
    const outbound: O5ClientEvent[] = [];
    ctx.o5.ws.onOutbound((event) => outbound.push(event));

    // 小脑发起委派 → brain 进入挂起的 ReAct
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_stop',
      name: 'delegate_task',
      args_raw: '{"request":"查一个很慢的东西"}',
    });
    await waitFor(() => llm.started === 1);
    const running = messages.find((m) => m.type === 'delegation.update' && m.status === 'running') as
      | Extract<InteractionServerMessage, { type: 'delegation.update' }>
      | undefined;
    expect(running).toBeDefined();

    // 用户点停止（admin-server POST /delegations/:id/stop 的核心通路）
    expect(ctx.brain.cancel(running!.delegationId)).toBe(true);
    await waitFor(() => messages.some((m) => m.type === 'delegation.update' && m.status === 'cancelled'));

    // 回填发出：input.tool_result「后台任务已取消。」（悬空 tool_call 被一句话收口，小脑能继续）
    const backfill = outbound.find((e) => e.type === 'input.tool_result');
    expect(backfill).toBeDefined();
    expect((backfill as { result: string }).result).toBe('后台任务已取消。');
    expect((backfill as { tool_call_id: string }).tool_call_id).toBe('tc_stop');

    // 气泡状态序列 running → cancelling（正在停止…，带原因）→ cancelled
    const updates = messages.filter((m) => m.type === 'delegation.update') as Array<
      Extract<InteractionServerMessage, { type: 'delegation.update' }>
    >;
    expect(updates.map((u) => u.status)).toEqual(['running', 'cancelling', 'cancelled']);
    expect(updates[1]).toMatchObject({ cancelReason: 'user_stop' });
    expect(updates[2]!.summary).toContain('任务已被用户取消');
    // 恰好闭合一次：只有一条回填
    expect(outbound.filter((e) => e.type === 'input.tool_result')).toHaveLength(1);

    // tool_call_log 收口（不悬空在 running）：被停下记 cancelled（不是失败），回填原文照写，送达方式=取消告知
    const toolRow = ctx.sqlite.db
      .prepare('SELECT status, result, close_kind FROM tool_call_log WHERE tool_call_id = ?')
      .get('tc_stop') as { status: string; result: string; close_kind: string };
    expect(toolRow).toMatchObject({ status: 'cancelled', close_kind: 'cancel_notice' });
    expect(toolRow.result).toContain('后台任务已取消');
    // 会话详情徽标：会话中途被停下 =「已停止」（会话结束收口才是「被打断」）
    const sessionId = ctx.sqlite.db.prepare('SELECT session_id FROM tool_call_log WHERE tool_call_id = ?').pluck().get('tc_stop') as string;
    expect(ctx.interactionBridge.sessionDetail(sessionId)?.toolCalls.map((call) => call.status)).toEqual(['stopped']);
  });
});
