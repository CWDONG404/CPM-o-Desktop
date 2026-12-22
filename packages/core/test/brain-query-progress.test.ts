/**
 * query_task_progress 后端实现（brain.queryProgress）单测：
 * - 参数只有平铺 {task_id?, after?}（前台工具面定义如此，无 action）；
 * - 省 after → status 快照；给 after → messages 增量（next 游标随最新 seq）；
 * - 省 task_id → 本会话最新活跃任务；显式 task_id 精确命中；
 * - 无活跃任务时给「没有进行中任务」指路；带 action/message 这种控制面参数一律拒绝（只读面）；
 * - 只读：查询不改任务状态（running 仍 running）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';
import type { ToolDefinition } from '@cpmo/protocol';

const contexts: Context[] = [];

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 挂起可中断的假 LLM：让任务停在 running 便于查进度。 */
class HangingLlm implements LlmClient {
  started = 0;
  chat(_messages: LlmMessage[], _tools?: ToolDefinition[], signal?: AbortSignal): Promise<LlmChatResponse> {
    this.started += 1;
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  }
}

/** 步进式假 LLM：放行一轮才出下一轮（观察轮边界的结构化进度上报）。 */
class SteppedLlm implements LlmClient {
  private readonly gates: Array<(response: LlmChatResponse) => void> = [];

  chat(): Promise<LlmChatResponse> {
    return new Promise((resolve) => this.gates.push(resolve));
  }

  release(response: LlmChatResponse): void {
    const gate = this.gates.shift();
    if (!gate) throw new Error('no pending llm round');
    gate(response);
  }

  get pending(): number {
    return this.gates.length;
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

describe('brain.queryProgress（query_task_progress 后端）', () => {
  it('省 after → status 快照；省 task_id → 本会话最新活跃任务；查询只读不改状态', async () => {
    const llm = new HangingLlm();
    const ctx = await createBrainCtx(llm);
    const task = ctx.brain.delegate('挂起的重活', 'default', 'sess_q');
    await waitFor(() => llm.started === 1);

    const outcome = ctx.brain.queryProgress({}, 'sess_q');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error('unreachable');
    expect(outcome.action).toBe('status');
    if (outcome.action !== 'status') throw new Error('unreachable');
    expect(outcome.task.id).toBe(task.id);
    expect(outcome.task.status).toBe('running');
    expect(outcome.task.request).toBe('挂起的重活');
    // 只读：查完仍 running
    expect(ctx.brain.observe(task.id)?.status).toBe('running');
  });

  it('给 after → messages 增量，next 游标随最新 seq；显式 task_id 精确命中', async () => {
    const llm = new HangingLlm();
    const ctx = await createBrainCtx(llm);
    const task = ctx.brain.delegate('挂起的重活', 'default', 'sess_q');
    await waitFor(() => llm.started === 1);

    const outcome = ctx.brain.queryProgress({ task_id: task.id, after: 0 });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error('unreachable');
    expect(outcome.action).toBe('messages');
    if (outcome.action !== 'messages') throw new Error('unreachable');
    expect(outcome.taskId).toBe(task.id);
    expect(Array.isArray(outcome.messages)).toBe(true);
    // 增量语义：所有返回消息 seq > after
    for (const message of outcome.messages) expect(message.seq).toBeGreaterThan(0);
    // next = 最新 seq（无消息则回传 after）
    const expectedNext = outcome.messages.length > 0 ? outcome.messages[outcome.messages.length - 1]!.seq : 0;
    expect(outcome.next).toBe(expectedNext);
  });

  it('无活跃任务 → ok:false 指路 delegate_task；不存在的 task_id → ok:false 找不到', async () => {
    const ctx = await createBrainCtx(new HangingLlm());
    const none = ctx.brain.queryProgress({}, 'sess_empty');
    expect(none.ok).toBe(false);
    if (none.ok) throw new Error('unreachable');
    expect(none.error).toContain('没有进行中的后台任务');

    const missing = ctx.brain.queryProgress({ task_id: 'task_missing' });
    expect(missing.ok).toBe(false);
    if (missing.ok) throw new Error('unreachable');
    expect(missing.error).toContain('task_missing');
  });

  it('只读面：非法参数（after 负数 / task_id 空串）被拒绝并说明只支持 task_id / after', async () => {
    const llm = new HangingLlm();
    const ctx = await createBrainCtx(llm);
    ctx.brain.delegate('挂起的重活', 'default', 'sess_q');
    await waitFor(() => llm.started === 1);

    const negative = ctx.brain.queryProgress({ after: -1 }, 'sess_q');
    expect(negative.ok).toBe(false);
    if (negative.ok) throw new Error('unreachable');
    expect(negative.error).toContain('只支持 task_id / after');

    const empty = ctx.brain.queryProgress({ task_id: '' }, 'sess_q');
    expect(empty.ok).toBe(false);
  });

  it('status 快照带结构化进度：轮次/阶段/已耗时（前端口播"第几步、在做什么"的数据源）', async () => {
    const llm = new SteppedLlm();
    const ctx = await createBrainCtx(llm);
    const task = ctx.brain.delegate('调个工具的任务', 'default', 'sess_p');
    await waitFor(() => llm.pending === 1);
    // 首轮直接进工具轮：上报 phase=tool ，带工具名与轮次
    llm.release({ content: '先查一下', toolCalls: [{ id: 'c1', name: 'no_such_tool', arguments: '{}' }] });

    await waitFor(() => ctx.brain.queryProgress({ task_id: task.id })?.ok === true);
    await waitFor(() => {
      const outcome = ctx.brain.queryProgress({ task_id: task.id }, 'sess_p');
      return outcome.ok && outcome.action === 'status' && outcome.task.progress?.phase === 'tool';
    });
    const outcome = ctx.brain.queryProgress({ task_id: task.id }, 'sess_p');
    if (!outcome.ok || outcome.action !== 'status') throw new Error('unreachable');
    expect(outcome.task.progress?.round).toBe(1);
    expect(outcome.task.progress?.maxRounds).toBeGreaterThan(0);
    expect(outcome.task.progress?.tool).toBe('no_such_tool');
    expect(outcome.task.progress?.elapsedMs).toBeGreaterThanOrEqual(0);
    // 增量消息里的 progress 体与快照同源
    const inc = ctx.brain.queryProgress({ task_id: task.id, after: 0 }, 'sess_p');
    if (!inc.ok || inc.action !== 'messages') throw new Error('unreachable');
    expect(inc.messages.some((m) => m.kind === 'progress' && m.progress?.phase === 'tool')).toBe(true);
  });
});
