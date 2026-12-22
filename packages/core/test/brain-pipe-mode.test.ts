/**
 * dev_feature 融合 P0/P1 单测：
 * - deferForMailbox：结论轮 return 前 mailbox 有新追加 → 不提交过期结论，草稿留历史带追加再跑一轮；
 * - sendPipe：活任务期间追加 → mailbox 注入 + 新管道登记；重传去重；管道上限最旧【忽略】闭合；
 * - 多管道收尾：无标记→最新管道得结论、旧管道 leftovers；【回复:id】→分别路由；takeReplies 一次性；
 * - 中途回复：工具轮前导带【回复:id】→ front_reply 总线即时回填该管道并从任务摘除；
 * - roster：多管道时本次请求尾部临时拼【前台未闭合】（不写任务历史）；
 * - scratchpad：任务结束抽取 tool_result 要点，同会话下一任务尾部注入，不进 system；
 * - 遗留 delegationControlEnabled 不再暴露独立控制工具。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { BusMessage, ToolDefinition } from '@cpmo/protocol';
import { BUS_TOPIC_TASK_FRONT_REPLY, MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as memoryPlugin from '../src/plugins/memory';
import * as brainPlugin from '../src/plugins/brain';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import { PIPE_IGNORE_ACK } from '../src/plugins/brain';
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

/** 可逐轮放行的脚本化 LLM（捕获每轮收到的完整消息列表）。 */
class SteppedLlm implements LlmClient {
  readonly seenRounds: LlmMessage[][] = [];
  private readonly gates: Array<(response: LlmChatResponse) => void> = [];
  chat(messages: LlmMessage[]): Promise<LlmChatResponse> {
    this.seenRounds.push(messages.map((message) => ({ ...message })));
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

async function createCtx(llm: LlmClient, options: { withO5?: boolean } = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(memoryPlugin);
  if (options.withO5) ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm });
  await ctx.start();
  ctx.configCenter.set('memory', 'distillSkipTrivial', false);
  ctx.configCenter.set('memory', 'distillEnabled', false); // 本套不测提炼
  contexts.push(ctx);
  return ctx;
}

const finalRound = (content: string): LlmChatResponse => ({ content, toolCalls: [] });
const toolRound = (content: string, id = 'c1'): LlmChatResponse => ({
  content,
  toolCalls: [{ id, name: 'no_such_tool', arguments: '{}' }],
});

describe('deferForMailbox：结论轮前二次取 mailbox', () => {
  it('生成期间到了追加 → 不提交过期结论，带追加再跑一轮；无追加时正常收尾', async () => {
    const llm = new SteppedLlm();
    const ctx = await createCtx(llm);
    const task = ctx.brain.delegate('查北京天气', 'default', 'sess_d');
    await waitFor(() => llm.pending === 1);
    // 第 1 轮 in-flight 时追加（模拟"结论生成期间用户改口"）
    expect(ctx.brain.send(task.id, '改成上海').sent).toBe(true);
    llm.release(finalRound('北京明天晴。')); // 这份结论已过期
    await waitFor(() => llm.pending === 1);
    // 未收尾：又跑了一轮，历史里有过期草稿 + 追加指令
    expect(ctx.brain.observe(task.id)?.status).not.toBe('done');
    const round2 = llm.seenRounds[1]!;
    expect(round2.some((m) => m.role === 'assistant' && m.content === '北京明天晴。')).toBe(true);
    expect(round2.some((m) => m.role === 'user' && m.content === '【追加指令】改成上海')).toBe(true);
    llm.release(finalRound('上海明天多云。'));
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    expect(ctx.brain.observe(task.id)?.result).toBe('上海明天多云。');
    expect(ctx.brain.observe(task.id)?.result).not.toContain('未及生效');
  });
});

describe('sendPipe：单工具投信管道', () => {
  it('活任务期间追加 → mailbox 注入 + 管道登记；重传去重；结论按最新管道路由、旧管道 leftovers', async () => {
    const llm = new SteppedLlm();
    const ctx = await createCtx(llm);
    const task = ctx.brain.delegate('明天北京天气', 'default', 'sess_p', 'tc_1');
    await waitFor(() => llm.pending === 1);
    expect(ctx.brain.pipesOf(task.id).map((p) => p.toolCallId)).toEqual(['tc_1']);
    expect(ctx.brain.sendPipe(task.id, 'empty', ' ')).toMatchObject({ sent: false, code: 'empty' });

    expect(ctx.brain.sendPipe(task.id, 'tc_2', '那上海呢')).toEqual({ sent: true });
    expect(ctx.brain.sendPipe(task.id, 'tc_2', '那上海呢')).toEqual({ sent: true }); // 重传去重
    expect(ctx.brain.pipesOf(task.id).map((p) => p.toolCallId)).toEqual(['tc_1', 'tc_2']);

    llm.release(toolRound('先查北京'));
    await waitFor(() => llm.pending === 1);
    const round2 = llm.seenRounds[1]!;
    // 追加指令带 tool_call_id 注入；roster 临时拼在请求尾部（多管道）
    expect(round2.some((m) => m.content.includes('【追加指令】那上海呢（tool_call_id=tc_2）'))).toBe(true);
    expect(round2[round2.length - 1]!.content).toContain('【前台未闭合】');
    expect(round2[round2.length - 1]!.content).toContain('tc_2');

    llm.release(finalRound('北京上海明天都是晴天。')); // 无标记 → 最新管道
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    const replies = ctx.brain.takeReplies(task.id);
    expect(replies).toEqual([{ toolCallId: 'tc_2', text: '北京上海明天都是晴天。' }]);
    expect(ctx.brain.takeReplies(task.id)).toEqual([]); // 一次性
    // roster 不写任务历史：第 3 轮（若有）不应累积——此处以 round2 不含前一轮 roster 副本佐证
    expect(round2.filter((m) => m.content.includes('【前台未闭合】'))).toHaveLength(1);
  });

  it('【回复:id】分段路由；口播文本不含标记', async () => {
    const llm = new SteppedLlm();
    const ctx = await createCtx(llm);
    const task = ctx.brain.delegate('北京天气', 'default', 'sess_r', 'tc_1');
    await waitFor(() => llm.pending === 1);
    ctx.brain.sendPipe(task.id, 'tc_2', '上海天气');
    llm.release(toolRound('先查')); // 工具轮：下一轮请求前 drain mailbox（追加注入）
    await waitFor(() => llm.pending === 1);
    llm.release(finalRound('【回复:tc_1】北京晴。\n【回复:tc_2】上海多云。'));
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    expect(ctx.brain.takeReplies(task.id)).toEqual([
      { toolCallId: 'tc_1', text: '北京晴。' },
      { toolCallId: 'tc_2', text: '上海多云。' },
    ]);
    expect(ctx.brain.observe(task.id)?.result).toBe('北京晴。\n上海多云。');
    expect(ctx.brain.observe(task.id)?.result).not.toContain('【回复');
  });

  it('中途回复：工具轮前导带【回复:id】→ front_reply 即时回填该管道并摘除', async () => {
    const llm = new SteppedLlm();
    const ctx = await createCtx(llm);
    const frontReplies: BusMessage[] = [];
    ctx.bus.subscribe(BUS_TOPIC_TASK_FRONT_REPLY, (m) => frontReplies.push(m), { subscriber: 'test:front' });
    const task = ctx.brain.delegate('北京天气', 'default', 'sess_f', 'tc_1');
    await waitFor(() => llm.pending === 1);
    ctx.brain.sendPipe(task.id, 'tc_2', '顺便查下上海');
    llm.release(toolRound('【回复:tc_1】北京晴。我再查上海。'));
    await waitFor(() => frontReplies.length === 1);
    expect(frontReplies[0]!.summary).toBe('tc_1|北京晴。我再查上海。');
    expect(ctx.brain.pipesOf(task.id).map((p) => p.toolCallId)).toEqual(['tc_2']);
    const pending = ctx.brain.snapshot(task.id)?.pendingSends;
    expect(ctx.brain.sendPipe(task.id, 'tc_1', '重传已回复调用')).toEqual({ sent: true });
    expect(ctx.brain.snapshot(task.id)?.pendingSends).toBe(pending);
    expect(ctx.brain.pipesOf(task.id).map((p) => p.toolCallId)).toEqual(['tc_2']);
    await waitFor(() => llm.pending === 1);
    llm.release(finalRound('上海多云。'));
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    expect(ctx.brain.takeReplies(task.id)).toEqual([{ toolCallId: 'tc_2', text: '上海多云。' }]);
  });

  it('管道上限：超出时最旧管道以【忽略】ACK 即时闭合', async () => {
    const llm = new SteppedLlm();
    const ctx = await createCtx(llm);
    const frontReplies: BusMessage[] = [];
    ctx.bus.subscribe(BUS_TOPIC_TASK_FRONT_REPLY, (m) => frontReplies.push(m), { subscriber: 'test:cap' });
    const task = ctx.brain.delegate('q1', 'default', 'sess_c', 'tc_1');
    await waitFor(() => llm.pending === 1);
    for (let i = 2; i <= 5; i += 1) ctx.brain.sendPipe(task.id, `tc_${i}`, `q${i}`);
    expect(ctx.brain.pipesOf(task.id)).toHaveLength(4);
    await waitFor(() => frontReplies.length === 1);
    expect(frontReplies[0]!.summary).toBe(`tc_1|${PIPE_IGNORE_ACK}`);
    llm.release(finalRound('done'));
  });
});

describe('scratchpad 会话便签', () => {
  it('任务结束抽取 tool_result 要点；同会话下一任务尾部注入、不进 system；他会话不可见', async () => {
    const llm = new SteppedLlm();
    const ctx = await createCtx(llm);
    const t1 = ctx.brain.delegate('查汇率', 'default', 'sess_s');
    await waitFor(() => llm.pending === 1);
    llm.release(toolRound('查一下'));
    await waitFor(() => llm.pending === 1);
    llm.release(finalRound('美元兑人民币 7.1。'));
    await waitFor(() => ctx.brain.observe(t1.id)?.status === 'done');

    const t2 = ctx.brain.delegate('那日元呢', 'default', 'sess_s');
    await waitFor(() => llm.pending === 1);
    const first = llm.seenRounds[2]!;
    expect(first[0]!.role).toBe('system');
    expect(first[0]!.content).not.toContain('[后台笔记]');
    const userMsg = first.find((m) => m.role === 'user')!;
    expect(userMsg.content.startsWith('那日元呢')).toBe(true);
    expect(userMsg.content).toContain('[后台笔记]');
    expect(userMsg.content).toContain('no_such_tool'); // 上一任务的 tool_result 摘要（未知工具回填文案）
    llm.release(finalRound('ok'));
    await waitFor(() => ctx.brain.observe(t2.id)?.status === 'done');

    const t3 = ctx.brain.delegate('别的会话', 'default', 'sess_other');
    await waitFor(() => llm.pending === 1);
    expect(llm.seenRounds[3]!.find((m) => m.role === 'user')!.content).not.toContain('[后台笔记]');
    llm.release(finalRound('ok'));
    await waitFor(() => ctx.brain.observe(t3.id)?.status === 'done');
  });
});

describe('遗留 delegationControlEnabled 不再生效', () => {
  it('无论旧配置如何，始终过滤控制工具', async () => {
    const llm = new SteppedLlm();
    const ctx = await createCtx(llm, { withO5: true });
    const tools: ToolDefinition[] = ['show_card', 'delegate_task', 'delegation_control'].map((name) => ({
      type: 'function',
      function: { name, parameters: { type: 'object' } },
    }));
    const names = (): string[] =>
      ctx.o5.buildInit({ taskPrompt: 'x', tools }).system.tools.map((tool) => tool.function.name);
    expect(names()).toEqual(['show_card', 'delegate_task']);
    ctx.configCenter.set('o5-adapter', 'delegationControlEnabled', true);
    expect(names()).toEqual(['show_card', 'delegate_task']);
    ctx.configCenter.set('o5-adapter', 'delegateTaskEnabled', false);
    expect(names()).toEqual(['show_card']); // 委派关 → 控制面随之剔除
  });
});
