/**
 * 长任务体验单测：
 * - 进度心跳：单轮推理迟迟不出结果时按 progressHeartbeatMs 发 progress 中间消息
 *   （"模型推理中（第 N 轮，任务已运行 Xs）"），任务视图 lastMessage 露出最新一条；
 * - 琐碎任务提炼闸：单轮且内容很短的任务不做记忆提炼（memory.distillSkipTrivial）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { ToolDefinition } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as memoryPlugin from '../src/plugins/memory';
import * as brainPlugin from '../src/plugins/brain';
import { createBrainGateway } from '../src/plugins/brain';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

const contexts: Context[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 挂起 holdMs 后出结论的 LLM（模拟长推理轮）。 */
class SlowLlm implements LlmClient {
  distillCalls = 0;
  constructor(private readonly holdMs: number) {}

  async chat(messages: LlmMessage[], _tools?: ToolDefinition[]): Promise<LlmChatResponse> {
    // 提炼调用（system 含"提炼"字样）直接返回合法 JSON
    if (messages[0]?.role === 'system' && messages[0].content.includes('提炼')) {
      this.distillCalls += 1;
      return {
        content: '{"l2Summary":"总结","l1Brief":"简报","userFacts":[],"reusableIntent":false}',
        toolCalls: [],
      };
    }
    await new Promise((resolve) => setTimeout(resolve, this.holdMs));
    return { content: '慢结论', toolCalls: [] };
  }
}

async function createCtx(llm: LlmClient): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(memoryPlugin);
  ctx.plugin(brainPlugin, { llm });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

describe('长任务进度心跳', () => {
  it('推理超过心跳间隔：结构化 progress 快照持续产生，任务视图 lastProgress 露出', async () => {
    const llm = new SlowLlm(2_500); // 单轮挂 2.5s，心跳 1s → 至少 1~2 条 progress
    const ctx = await createCtx(llm);
    ctx.configCenter.set('brain', 'progressHeartbeatMs', 1000); // schema 下限 1000
    const gateway = createBrainGateway(ctx.brain);
    const task = ctx.brain.delegate('一个很慢的任务');
    // 长推理无工具调用 → 心跳补 phase=thinking 的结构化快照
    await waitFor(() => {
      const messages = ctx.brain.messages(task.id, 0) ?? [];
      return messages.filter((m) => m.kind === 'progress' && m.progress?.phase === 'thinking').length >= 1;
    });
    const view = gateway.observe(task.id)!;
    // 任务视图同时露出人话摘要与结构化进度体
    expect(view.lastMessage).toContain('推理中');
    expect(view.lastProgress?.phase).toBe('thinking');
    expect(view.lastProgress?.maxRounds).toBeGreaterThan(0);
    expect(view.lastProgress?.elapsedMs).toBeGreaterThan(0);
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done', 5_000);
    // 终态：进度快照收在 done 相位
    expect(ctx.brain.snapshot(task.id)?.progress?.phase).toBe('done');
    // 收尾后心跳停止：终态时的消息数不再增长
    const settled = (ctx.brain.messages(task.id, 0) ?? []).length;
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect((ctx.brain.messages(task.id, 0) ?? []).length).toBe(settled);
  }, 10_000);
});

describe('琐碎任务提炼闸（memory.distillSkipTrivial）', () => {
  it('单轮短任务不提炼；关闸后恢复提炼', async () => {
    const llm = new SlowLlm(0);
    const ctx = await createCtx(llm);
    const task = ctx.brain.delegate('算 1+1'); // 单轮 + 内容极短 → 琐碎
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(llm.distillCalls).toBe(0);
    expect(ctx.memory.l2List()).toHaveLength(0);

    ctx.configCenter.set('memory', 'distillSkipTrivial', false);
    const task2 = ctx.brain.delegate('算 2+2');
    await waitFor(() => ctx.brain.observe(task2.id)?.status === 'done');
    await waitFor(() => llm.distillCalls === 1);
    expect(ctx.memory.l2List()).toHaveLength(1);
  });

  it('长请求即使单轮也照常提炼（闸只拦琐碎）', async () => {
    const llm = new SlowLlm(0);
    const ctx = await createCtx(llm);
    const longRequest = '请整理一份详细的出差安排：' + '内容'.repeat(120);
    const task = ctx.brain.delegate(longRequest);
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    await waitFor(() => llm.distillCalls === 1);
    expect(ctx.memory.l2List()).toHaveLength(1);
  });
});
