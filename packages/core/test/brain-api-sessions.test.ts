/**
 * 对外委派会话（Brain-as-a-Service 会话版）单测：
 * - 建会话/提交一轮：任务结论自动写回会话（user+assistant 成对）；
 * - 第二轮携带既往上下文注入 ReAct（system 之后、本轮请求之前）；
 * - busy：上一轮进行中提交被拒（409 语义）；
 * - 轮数上限：用尽后拒收 turns_exhausted；
 * - 上下文预算：超预算时最旧轮先淘汰；
 * - 删会话：进行中任务结论不再写回；
 * - 落库可恢复：直接查表验证消息持久化。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { ToolDefinition } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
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

/** 每次 chat 直接出结论（无工具轮）；记录收到的完整消息列表供上下文断言。 */
class EchoLlm implements LlmClient {
  calls: LlmMessage[][] = [];
  reply = '结论A';

  async chat(messages: LlmMessage[], _tools?: ToolDefinition[]): Promise<LlmChatResponse> {
    this.calls.push(messages.map((message) => ({ ...message })));
    return { content: this.reply, toolCalls: [] };
  }
}

/** 挂起直到手动放行的 LLM（busy 场景用）。 */
class GatedLlm implements LlmClient {
  private release: (() => void) | null = null;

  open(): void {
    this.release?.();
    this.release = null;
  }

  chat(_messages: LlmMessage[]): Promise<LlmChatResponse> {
    return new Promise((resolve) => {
      this.release = () => resolve({ content: '放行结论', toolCalls: [] });
    });
  }
}

async function createCtx(llm: LlmClient): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, { llm });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

describe('对外委派会话（api-sessions）', () => {
  it('提交一轮：结论自动写回会话，turns/lastActiveAt 更新', async () => {
    const llm = new EchoLlm();
    const ctx = await createCtx(llm);
    const session = ctx.brain.apiSessions.create('测试会话');
    expect(session.id).toMatch(/^bsess_/);

    const outcome = ctx.brain.apiSessions.post(session.id, '查天气');
    expect(outcome.accepted).toBe(true);
    await waitFor(() => (ctx.brain.apiSessions.get(session.id)?.turns ?? 0) === 1);

    const messages = ctx.brain.apiSessions.messages(session.id)!;
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ seq: 1, role: 'user', content: '查天气' });
    expect(messages[1]).toMatchObject({ seq: 2, role: 'assistant', content: '结论A' });
    expect(messages[1]!.taskId).toBe(outcome.task!.id);
    // 落库验证（重启可恢复的根据）
    const rows = ctx.sqlite.db
      .prepare('SELECT COUNT(*) AS n FROM brain_api_session_messages WHERE session_id = ?')
      .get(session.id) as { n: number };
    expect(rows.n).toBe(2);
    expect(ctx.brain.apiSessions.get(session.id)?.activeTaskId).toBeUndefined();
  });

  it('第二轮携带既往上下文（system 之后、本轮请求之前，按时间序）', async () => {
    const llm = new EchoLlm();
    const ctx = await createCtx(llm);
    const session = ctx.brain.apiSessions.create();
    ctx.brain.apiSessions.post(session.id, '明天北京天气如何');
    await waitFor(() => (ctx.brain.apiSessions.get(session.id)?.turns ?? 0) === 1);

    llm.reply = '结论B';
    ctx.brain.apiSessions.post(session.id, '那后天呢');
    await waitFor(() => (ctx.brain.apiSessions.get(session.id)?.turns ?? 0) === 2);

    const secondCall = llm.calls[1]!;
    expect(secondCall.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user']);
    // 既往轮按会话库原文注入（不带当时的运行时上下文）；本轮请求尾部挂这一轮的 [会话运行时上下文]
    expect(secondCall[1]!.content).toBe('明天北京天气如何');
    expect(secondCall[2]!.content).toBe('结论A');
    expect(secondCall[3]!.content.split('\n\n[会话运行时上下文]')[0]).toBe('那后天呢');
    expect(secondCall[3]!.content).toContain(`session_id=${session.id}`);
  });

  it('busy：上一轮进行中提交被拒（code=busy 带 taskId 指路）', async () => {
    const llm = new GatedLlm();
    const ctx = await createCtx(llm);
    const session = ctx.brain.apiSessions.create();
    const first = ctx.brain.apiSessions.post(session.id, '慢任务');
    expect(first.accepted).toBe(true);

    const rejected = ctx.brain.apiSessions.post(session.id, '并发提交');
    expect(rejected).toMatchObject({ accepted: false, code: 'busy' });
    expect(rejected.reason).toContain(first.task!.id);

    llm.open();
    await waitFor(() => (ctx.brain.apiSessions.get(session.id)?.turns ?? 0) === 1);
    // 收尾后可继续
    expect(ctx.brain.apiSessions.post(session.id, '下一轮').accepted).toBe(true);
    llm.open();
  });

  it('轮数上限：用尽后拒收 turns_exhausted', async () => {
    const llm = new EchoLlm();
    const ctx = await createCtx(llm);
    ctx.configCenter.set('brain', 'apiSessionMaxTurns', 1);
    const session = ctx.brain.apiSessions.create();
    ctx.brain.apiSessions.post(session.id, '第一轮');
    await waitFor(() => (ctx.brain.apiSessions.get(session.id)?.turns ?? 0) === 1);
    expect(ctx.brain.apiSessions.post(session.id, '第二轮')).toMatchObject({
      accepted: false,
      code: 'turns_exhausted',
    });
  });

  it('上下文预算：超预算时最旧轮先淘汰（新请求恒保留）', async () => {
    const llm = new EchoLlm();
    const ctx = await createCtx(llm);
    ctx.configCenter.set('brain', 'apiSessionContextMaxChars', 12); // 只装得下最近一两条
    const session = ctx.brain.apiSessions.create();
    ctx.brain.apiSessions.post(session.id, '很长很长的第一轮请求内容');
    await waitFor(() => (ctx.brain.apiSessions.get(session.id)?.turns ?? 0) === 1);
    ctx.brain.apiSessions.post(session.id, '第二轮');
    await waitFor(() => (ctx.brain.apiSessions.get(session.id)?.turns ?? 0) === 2);
    const secondCall = llm.calls[1]!;
    // 预算 12 字符：从最新往回装——只保住上一轮结论（3 字），第一轮长请求被淘汰
    const contents = secondCall.map((message) => message.content);
    expect(contents).not.toContain('很长很长的第一轮请求内容');
    expect(contents).toContain('结论A');
  });

  it('删会话：进行中任务结论不再写回；查询回 404 语义', async () => {
    const llm = new GatedLlm();
    const ctx = await createCtx(llm);
    const session = ctx.brain.apiSessions.create();
    const outcome = ctx.brain.apiSessions.post(session.id, '删前提交');
    expect(ctx.brain.apiSessions.delete(session.id)).toBe(true);
    expect(ctx.brain.apiSessions.get(session.id)).toBeUndefined();
    expect(ctx.brain.apiSessions.messages(session.id)).toBeUndefined();
    llm.open();
    // 任务照常终态，但不再写回（无表行残留）
    await waitFor(() => ctx.brain.observe(outcome.task!.id)?.status === 'done');
    const rows = ctx.sqlite.db
      .prepare('SELECT COUNT(*) AS n FROM brain_api_session_messages WHERE session_id = ?')
      .get(session.id) as { n: number };
    expect(rows.n).toBe(0);
  });
});
