/**
 * 委派任务双层超时单测：
 * - 单轮 LLM 超时（AbortSignal.timeout → TimeoutError）人话化：task.error 含「第 N 轮」「timeoutMs」
 *   指路文案（给人看）；bus summary / 回填前台只给简短中文（可口播，不念配置键名）；
 * - 整任务墙钟 totalTimeoutMs：到点走停止路径（cancelling，cancelReason=timeout）——中断 in-flight LLM
 *   与工具（ToolContext.signal）、等执行器清零后落 failed；
 * - 回填闭环（interaction-bridge）：超时后小脑拿到的 tool_result 是可口播的中文。
 */
import { afterEach, describe, expect, it } from 'vitest';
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
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

const contexts: Context[] = [];

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 模拟 AbortSignal.timeout 抛出的 DOMException（name='TimeoutError'）。 */
function makeTimeoutError(): Error {
  const error = new Error('The operation was aborted due to timeout');
  error.name = 'TimeoutError';
  return error;
}

/** 前 N-1 轮正常出 tool_call，第 N 轮抛 TimeoutError（模拟单轮 LLM 超时）。 */
class TimeoutAtRoundLlm implements LlmClient {
  rounds = 0;
  constructor(private readonly timeoutRound: number) {}

  async chat(_messages: LlmMessage[], _tools?: ToolDefinition[]): Promise<LlmChatResponse> {
    this.rounds += 1;
    if (this.rounds >= this.timeoutRound) throw makeTimeoutError();
    return {
      content: '',
      toolCalls: [{ id: `call_${this.rounds}`, name: 'nonexistent_tool', arguments: '{}' }],
    };
  }
}

/** 挂起可中断的假 LLM（模拟 in-flight fetch；abort 时按 reason reject）。 */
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

describe('brain 超时错误人话化（单轮 timeoutMs）', () => {
  it('第 3 轮 LLM 超时：task.error / bus summary 含「第 3 轮」「timeoutMs」指路文案', async () => {
    const llm = new TimeoutAtRoundLlm(3);
    const ctx = await createBrainCtx(llm);
    const failed: BusMessage[] = [];
    ctx.bus.subscribe('brain.task.failed', (message) => failed.push(message), { subscriber: 'test:brain-timeout' });

    const task = ctx.brain.delegate('生成一篇很长的文档', 'default', 'sess_t');
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'failed');

    const observed = ctx.brain.observe(task.id)!;
    expect(observed.rounds).toBe(3);
    expect(observed.error).toContain('第 3 轮');
    expect(observed.error).toContain('模型调用超时');
    expect(observed.error).toContain('timeoutMs');
    // 不再是裸 TimeoutError 英文（人话化）
    expect(observed.error).not.toContain('aborted due to tim');

    await tick();
    expect(failed).toHaveLength(1);
    // 总线摘要 = 回填前台的话：简短中文，不带配置键名/轮次细节
    expect(failed[0]!.summary).toBe('任务失败：后台模型响应超时了，这次没能做完');
    expect(failed[0]!.summary).not.toContain('timeoutMs');

    // 落库：同款文案
    const row = ctx.sqlite.db.prepare('SELECT error FROM brain_tasks WHERE id = ?').get(task.id) as {
      error: string;
    };
    expect(row.error).toContain('第 3 轮');
  });
});

describe('brain 整任务墙钟超时（totalTimeoutMs）', () => {
  it('到点中断 in-flight LLM：状态 failed，文案含「总超时」「totalTimeoutMs」', async () => {
    const llm = new HangingLlm();
    const ctx = await createBrainCtx(llm);
    ctx.configCenter.set('brain', 'totalTimeoutMs', 80);
    const failed: BusMessage[] = [];
    ctx.bus.subscribe('brain.task.failed', (message) => failed.push(message), { subscriber: 'test:brain-timeout' });

    const task = ctx.brain.delegate('一个跑不完的任务');
    await waitFor(() => llm.started === 1);
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'failed');

    // 优雅收尾：当前轮 in-flight 请求被中断
    expect(llm.aborted).toBe(1);
    const observed = ctx.brain.observe(task.id)!;
    expect(observed.error).toContain('总超时');
    expect(observed.error).toContain('totalTimeoutMs');
    expect(observed.cancelReason).toBe('timeout');

    await tick();
    expect(failed).toHaveLength(1);
    expect(failed[0]!.summary).toBe('任务失败：这件事花的时间太长，我没能在限定时间内做完');
  });

  it('超时同样走取消路径并杀工具：工具收到取消信号、执行器被要求清零，落 failed(timeout)', async () => {
    // 第 1 轮让模型调一个只认取消信号的慢工具（模拟 web_search/read_web 的 fetch）
    const llm: LlmClient = {
      chat: async () => ({ content: '', toolCalls: [{ id: 'slow_1', name: 'slow_fetch', arguments: '{}' }] }),
    };
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    // 假执行器：停止后该任务还有 1 个运行在退出，前 3 次查运行数都还在、之后清零（停止落定要等它清零）
    const cancelCalls: string[] = [];
    const countCalls: string[] = [];
    ctx.provide('executor');
    (ctx as unknown as { executor: unknown }).executor = {
      cancelTask: (taskId: string) => {
        cancelCalls.push(taskId);
        return 1;
      },
      runningCount: (taskId: string) => {
        countCalls.push(taskId);
        return countCalls.length <= 3 ? 1 : 0;
      },
    };
    ctx.plugin(brainPlugin, { llm });
    await ctx.start();
    contexts.push(ctx);
    ctx.configCenter.set('brain', 'totalTimeoutMs', 80);
    let toolAborted = false;
    ctx.brain.toolExecutor.register({
      definition: { type: 'function', function: { name: 'slow_fetch', parameters: { type: 'object', properties: {} } } },
      execute: (_args, context) =>
        new Promise((resolve, reject) => {
          context.signal?.addEventListener('abort', () => {
            toolAborted = true;
            reject(new Error('fetch aborted'));
          });
          void resolve;
        }),
    });
    const statuses: string[] = [];
    const unsubscribe = ctx.brain.onTaskStatus((event) => statuses.push(event.status));
    const task = ctx.brain.delegate('一个工具跑不完的任务', 'default', 'sess_t2');
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'failed');
    unsubscribe();
    expect(toolAborted).toBe(true);
    // 任务级取消只发两次（进入 cancelling 时中断 + ReAct 退出后补一次），宽限内轮询运行数直到清零
    expect(cancelCalls).toEqual([task.id, task.id]);
    expect(countCalls.length).toBeGreaterThanOrEqual(4);
    expect(countCalls.every((id) => id === task.id)).toBe(true);
    expect(statuses).toContain('cancelling');
    expect(statuses.at(-1)).toBe('failed');
    expect(ctx.brain.observe(task.id)?.cancelReason).toBe('timeout');
    // 工具被打断后的「[已取消]」结果不进中间消息（停止后结果作废）
    expect((ctx.brain.messages(task.id) ?? []).some((message) => message.kind === 'tool_result')).toBe(false);
  });
});

describe('interaction-bridge 超时回填闭环', () => {
  it('单轮超时后回填给小脑的 tool_result 用同款人话文案', async () => {
    const llm = new TimeoutAtRoundLlm(1);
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

    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_timeout',
      name: 'delegate_task',
      args_raw: '{"request":"写一篇长文"}',
    });
    await waitFor(() => messages.some((m) => m.type === 'delegation.update' && m.status === 'failed'));

    const backfill = outbound.find((e) => e.type === 'input.tool_result');
    expect(backfill).toBeDefined();
    // 回填是可口播的中文：说清楚发生了什么，不念配置键名/英文细节
    expect((backfill as { result: string }).result).toContain('任务执行失败：后台模型响应超时了，这次没能做完');
    expect((backfill as { result: string }).result).not.toContain('timeoutMs');

    const update = messages.find((m) => m.type === 'delegation.update' && m.status === 'failed') as
      | Extract<InteractionServerMessage, { type: 'delegation.update' }>
      | undefined;
    expect(update!.summary).toContain('后台模型响应超时');
    // 细节仍在任务 error 字段（任务页可见）
    expect(ctx.brain.observe(update!.delegationId)?.error).toContain('第 1 轮');
  });

  it('超轮数：回填「这件事步骤太多…」，英文细节只进 error 字段', async () => {
    const llm: LlmClient = {
      chat: async () => ({ content: '', toolCalls: [{ id: `c_${Math.random()}`, name: 'nonexistent_tool', arguments: '{}' }] }),
    };
    const ctx = await createBrainCtx(llm);
    ctx.configCenter.set('brain', 'maxRounds', 2);
    const failed: BusMessage[] = [];
    ctx.bus.subscribe('brain.task.failed', (message) => failed.push(message), { subscriber: 'test:brain-timeout' });
    const task = ctx.brain.delegate('一件做不完的事');
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'failed');
    await waitFor(() => failed.length === 1);
    expect(failed[0]!.summary).toBe('任务失败：这件事步骤太多，我没能在限定的 2 轮内做完');
    expect(ctx.brain.observe(task.id)?.error).toContain('max rounds');
    expect(ctx.brain.observe(task.id)?.cancelReason).toBeUndefined();
  });
});
