/**
 * 内置子任务 run_subtask（子 brain）：
 * - 成功：子任务记录（mode=subtask、parentTaskId、沿用父会话）、独立的子任务提示词、剔除 ask_user / run_subtask 的工具面、
 *   预算尾注；结果（≤8KB）作为父任务的工具结果；父任务进度带「子任务 k/N」；子任务不做记忆提炼；
 * - 超时 / 失败：父任务收到错误工具结果（带已拿到的线索），父任务照常收尾；
 * - 禁止递归、不能提问：误调只回说明，不建孙任务、不弹提问卡；
 * - 级联停止：父任务停止时子任务以同一原因停止，父任务的落定等子任务都落定；
 * - 对外隔离：路由视图 / 活任务 / 最新活跃任务 / 前台查进度都不含子任务；子任务的总线消息不带会话号；
 * - 并发上限 maxSubtasks（超出排队）、总开关 subtaskEnabled（关掉不暴露工具）、重启回灌恢复父子关系。
 * 全部桩 LLM，不连任何模型。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import type { BusMessage, DelegationStatusEvent, ToolDefinition } from '@cpmo/protocol';
import { BRAIN_SUBTASK_MAX_ROUNDS, MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import { SUBTASK_SYSTEM_PROMPT, type LlmChatResponse, type LlmClient, type LlmMessage, type LlmToolCall } from '../src/plugins/brain';
import type { BrainTool } from '../src/plugins/brain/tools';

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) {
    for (const task of ctx.brain?.list() ?? []) ctx.brain.cancel(task.id, { sessionClosed: true });
    await ctx.stop();
  }
});

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await wait(5);
  }
}

const subtaskCall = (id: string, goal: string, extra: Record<string, unknown> = {}): LlmToolCall => ({
  id,
  name: 'run_subtask',
  arguments: JSON.stringify({ goal, ...extra }),
});

interface ChatRecord {
  messages: LlmMessage[];
  tools: string[];
  subtask: boolean;
}

type Handler = (messages: LlmMessage[], signal?: AbortSignal) => Promise<LlmChatResponse> | LlmChatResponse;

/** 按 system 段分流：子任务请求走 child，其余走 parent；records 留痕（工具面 / 消息）。 */
function routedLlm(parent: Handler, child: Handler): { llm: LlmClient; records: ChatRecord[] } {
  const records: ChatRecord[] = [];
  const llm: LlmClient = {
    async chat(messages, tools?: ToolDefinition[], signal?: AbortSignal) {
      const subtask = messages[0]?.content === SUBTASK_SYSTEM_PROMPT;
      records.push({ messages: messages.map((message) => ({ ...message })), tools: (tools ?? []).map((tool) => tool.function.name), subtask });
      return subtask ? child(messages, signal) : parent(messages, signal);
    },
  };
  return { llm, records };
}

/** 父任务：第一轮派给定的子任务，拿到工具结果后用它们写结论。 */
function parentDispatching(calls: LlmToolCall[]): Handler {
  return (messages) => {
    const results = messages.filter((message) => message.role === 'tool');
    if (results.length === 0) return { content: '拆开同时查', toolCalls: calls };
    return { content: `汇总：${results.map((message) => message.content).join(' | ')}`, toolCalls: [] };
  };
}

/** 只认取消信号的挂起（模拟慢模型）。 */
function hang(signal?: AbortSignal): Promise<LlmChatResponse> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
  });
}

async function createCtx(llm: LlmClient, config: Record<string, unknown> = {}, options: { userPrompt?: boolean; cancelGraceMs?: number } = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  for (const [key, value] of Object.entries(config)) ctx.configCenter.set('brain', key, value);
  ctx.plugin(brainPlugin, { llm, ...(options.cancelGraceMs !== undefined ? { cancelGraceMs: options.cancelGraceMs } : {}) });
  if (options.userPrompt === true) ctx.plugin(userPromptPlugin);
  await wait(0);
  contexts.push(ctx);
  return ctx;
}

const terminal = (status: string | undefined): boolean => status === 'done' || status === 'failed' || status === 'cancelled';
const childrenOf = (ctx: Context, parentId: string) => ctx.brain.list().filter((task) => task.parentTaskId === parentId);

describe('run_subtask 子任务', () => {
  it('成功：子任务独立提示词与工具面，结果回到父任务，父任务汇总收尾；子任务不做记忆提炼', async () => {
    const { llm, records } = routedLlm(
      parentDispatching([subtaskCall('s1', '查北京明天天气：只要最高最低温', { deliverable: '一句话' })]),
      () => ({ content: '北京明天 12–24 度。', toolCalls: [] }),
    );
    const ctx = await createCtx(llm);
    const distill = vi.spyOn(ctx.brain, 'distillMemory');
    const parent = ctx.brain.delegate('帮我看看明天天气', 'default', 'sess_sub', 'tc_1');
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    expect(ctx.brain.observe(parent.id)?.status).toBe('done');
    expect(ctx.brain.observe(parent.id)?.result).toContain('[子任务完成] 北京明天 12–24 度。');

    const [child] = childrenOf(ctx, parent.id);
    expect(child).toMatchObject({ mode: 'subtask', parentTaskId: parent.id, sessionId: 'sess_sub', status: 'done' });
    expect(child!.toolCallId).toBeUndefined();
    expect(child!.pipes).toBeUndefined();
    expect(ctx.brain.subtasksOf(parent.id).map((task) => task.id)).toEqual([child!.id]);

    const childRequest = records.find((record) => record.subtask)!;
    expect(childRequest.messages[0]!.content).toBe(SUBTASK_SYSTEM_PROMPT);
    const body = childRequest.messages[1]!.content;
    expect(body.startsWith('查北京明天天气：只要最高最低温\n\n【交付物】一句话')).toBe(true);
    expect(body).toContain(`[子任务预算] 最多 ${BRAIN_SUBTASK_MAX_ROUNDS} 轮推理`);
    expect(childRequest.tools).not.toContain('ask_user');
    expect(childRequest.tools).not.toContain('run_subtask');
    expect(childRequest.tools).toContain('run_agent');
    // 父任务的工具面里有 run_subtask
    expect(records.find((record) => !record.subtask)!.tools).toContain('run_subtask');

    // 父任务进度带子任务计数；父任务留了「派出子任务」的 control 消息
    const progress = (ctx.brain.messages(parent.id) ?? []).filter((message) => message.progress?.subtasks !== undefined);
    expect(progress.at(-1)!.progress?.subtasks).toEqual({ total: 1, done: 1 });
    expect((ctx.brain.messages(parent.id) ?? []).some((message) => message.kind === 'control' && message.content.includes('【派出子任务】'))).toBe(true);
    // 子任务不提炼记忆、不生成规则
    expect(distill.mock.calls.map(([task]) => task.id)).toEqual([parent.id]);
    // 落库：parent_task_id
    const row = ctx.sqlite.db.prepare('SELECT parent_task_id, mode FROM brain_tasks WHERE id = ?').get(child!.id) as { parent_task_id: string; mode: string };
    expect(row).toEqual({ parent_task_id: parent.id, mode: 'subtask' });
  });

  it('定时任务发起的父任务：子任务沿用来源（只用于界面归组，落库同样带上）；[定时任务]尾注只挂在父任务正文', async () => {
    const { llm, records } = routedLlm(
      parentDispatching([subtaskCall('s1', '查北京明天天气')]),
      () => ({ content: '北京明天 12–24 度。', toolCalls: [] }),
    );
    const ctx = await createCtx(llm);
    const { task: parent } = ctx.brain.delegateCron({ id: 'cron_sub', prompt: '每天早上汇报北京天气' });
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    const [child] = childrenOf(ctx, parent.id);
    expect(child?.origin).toEqual({ kind: 'cron', jobId: 'cron_sub' });
    expect(child?.sessionId).toBeUndefined();
    const row = ctx.sqlite.db.prepare('SELECT origin FROM brain_tasks WHERE id = ?').get(child!.id) as { origin: string };
    expect(JSON.parse(row.origin)).toEqual({ kind: 'cron', jobId: 'cron_sub' });
    expect(records.find((record) => !record.subtask)!.messages[1]!.content).toContain('[定时任务]');
    expect(records.find((record) => record.subtask)!.messages[1]!.content).not.toContain('[定时任务]');
  });

  it('结果 ≤8KB：超长子任务结果截断后回到父任务', async () => {
    const huge = '数'.repeat(6_000); // 18KB UTF-8
    const { llm, records } = routedLlm(parentDispatching([subtaskCall('s1', '写一份长清单')]), () => ({ content: huge, toolCalls: [] }));
    const ctx = await createCtx(llm);
    const parent = ctx.brain.delegate('要一份长清单');
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    const toolMessage = records.filter((record) => !record.subtask).at(-1)!.messages.find((message) => message.role === 'tool')!;
    expect(Buffer.byteLength(toolMessage.content, 'utf8')).toBeLessThanOrEqual(8_192);
    expect(Buffer.byteLength(toolMessage.content, 'utf8')).toBeGreaterThan(2_048);
    expect(toolMessage.content).toContain('…(截断)');
  });

  it('多个子任务同轮并行：都完成，结果按原调用顺序写回，父任务进度「子任务 2/2」', async () => {
    let concurrent = 0;
    let peak = 0;
    const { llm, records } = routedLlm(parentDispatching([subtaskCall('s1', '查甲公司'), subtaskCall('s2', '查乙公司')]), async (messages) => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await wait(messages[1]!.content.startsWith('查甲') ? 80 : 20);
      concurrent -= 1;
      return { content: messages[1]!.content.startsWith('查甲') ? '甲：营收 10 亿' : '乙：营收 8 亿', toolCalls: [] };
    });
    const ctx = await createCtx(llm);
    const parent = ctx.brain.delegate('对比甲乙两家');
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    expect(peak).toBe(2);
    const written = records.filter((record) => !record.subtask).at(-1)!.messages.filter((message) => message.role === 'tool');
    expect(written.map((message) => message.tool_call_id)).toEqual(['s1', 's2']);
    expect(written[0]!.content).toContain('甲：营收 10 亿');
    expect(ctx.brain.latestProgress(parent.id)?.subtasks).toEqual({ total: 2, done: 2 });
  });

  it('并发上限 maxSubtasks=1：第二个子任务排队（pending），前一个做完才开跑', async () => {
    const releases: Array<() => void> = [];
    const { llm } = routedLlm(parentDispatching([subtaskCall('s1', '第一件'), subtaskCall('s2', '第二件')]), (messages) =>
      new Promise((resolve) => releases.push(() => resolve({ content: `${messages[1]!.content.slice(0, 3)}好了`, toolCalls: [] }))),
    );
    const ctx = await createCtx(llm, { maxSubtasks: 1 });
    const parent = ctx.brain.delegate('两件事');
    await waitFor(() => childrenOf(ctx, parent.id).length === 2 && releases.length === 1);
    await wait(30);
    expect(releases).toHaveLength(1); // 第二个还在排队
    const queued = childrenOf(ctx, parent.id).find((task) => task.status === 'pending')!;
    expect(queued.request).toBe('第二件');
    expect(ctx.brain.latestProgress(queued.id)?.phase).toBe('queued');
    releases[0]!();
    await waitFor(() => releases.length === 2);
    releases[1]!();
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    expect(childrenOf(ctx, parent.id).every((task) => task.status === 'done')).toBe(true);
  });

  it('排队中的子任务被单独停止：立即返回「子任务已停止」，不等前一个让出名额', async () => {
    const releases: Array<() => void> = [];
    const { llm } = routedLlm(parentDispatching([subtaskCall('s1', '第一件'), subtaskCall('s2', '第二件')]), (messages) =>
      new Promise((resolve) => releases.push(() => resolve({ content: `${messages[1]!.content.slice(0, 3)}好了`, toolCalls: [] }))),
    );
    const ctx = await createCtx(llm, { maxSubtasks: 1 });
    const parent = ctx.brain.delegate('两件事');
    await waitFor(() => childrenOf(ctx, parent.id).length === 2 && releases.length === 1);
    const queued = childrenOf(ctx, parent.id).find((task) => task.status === 'pending')!;
    expect(queued.request).toBe('第二件');
    expect(ctx.brain.cancel(queued.id)).toBe(true);
    // 第一件还占着名额（没 release）：第二件的工具结果照样马上回来
    const stoppedResult = (): boolean =>
      (ctx.brain.messages(parent.id) ?? []).some((message) => message.kind === 'tool_result' && message.content.includes('[子任务已停止]'));
    await waitFor(stoppedResult, 1_000);
    expect(ctx.brain.observe(queued.id)?.status).toBe('cancelled');
    expect(releases).toHaveLength(1); // 被停的那件始终没开跑
    releases[0]!();
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    expect(ctx.brain.observe(parent.id)?.status).toBe('done');
    expect(ctx.brain.observe(parent.id)?.result).toContain('[子任务已停止]');
    expect(releases).toHaveLength(1);
  });

  it('失败：子任务模型出错 → 父任务收到「子任务失败」错误结果并照常收尾', async () => {
    const { llm } = routedLlm(parentDispatching([subtaskCall('s1', '查一个会失败的东西')]), () => {
      throw new Error('brain llm http 500: upstream');
    });
    const ctx = await createCtx(llm);
    const parent = ctx.brain.delegate('试试');
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    expect(ctx.brain.observe(parent.id)?.status).toBe('done');
    expect(ctx.brain.observe(parent.id)?.result).toContain('[子任务失败] 模型服务出错：brain llm http 500: upstream');
    expect(childrenOf(ctx, parent.id)[0]!.status).toBe('failed');
  });

  it('失败：子任务用完轮数 → 错误结果带上已拿到的线索', async () => {
    const probe: BrainTool = {
      definition: { type: 'function', function: { name: 'probe_lookup', description: '查', parameters: { type: 'object', properties: {} } } },
      async execute() {
        return { spoken: '查到一半：甲公司 2025 年营收 10 亿' };
      },
    };
    const { llm } = routedLlm(parentDispatching([subtaskCall('s1', '查甲公司全部财报', { max_rounds: 2 })]), () => ({
      content: '',
      toolCalls: [{ id: 'p', name: 'probe_lookup', arguments: '{}' }],
    }));
    const ctx = await createCtx(llm);
    ctx.brain.toolExecutor.register(probe, 'builtin');
    const parent = ctx.brain.delegate('查甲公司');
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    const result = ctx.brain.observe(parent.id)?.result ?? '';
    expect(result).toContain('[子任务失败] 用完 2 轮还没做完');
    expect(result).toContain('已拿到的线索');
    expect(result).toContain('甲公司 2025 年营收 10 亿');
  });

  it('超时：子任务时长受父任务剩余时间约束（并给父任务留收尾余量）→ 父任务收到「子任务超时」并在自己的时限内收尾', async () => {
    const { llm } = routedLlm(parentDispatching([subtaskCall('s1', '一个很慢的子目标')]), (_messages, signal) => hang(signal));
    const ctx = await createCtx(llm, { totalTimeoutMs: 2_400 });
    const startedAt = Date.now();
    const parent = ctx.brain.delegate('慢活');
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status), 6_000);
    expect(ctx.brain.observe(parent.id)?.status).toBe('done');
    expect(ctx.brain.observe(parent.id)?.result).toContain('[子任务超时]');
    expect(Date.now() - startedAt).toBeLessThan(2_400);
    const [child] = childrenOf(ctx, parent.id);
    expect(child).toMatchObject({ status: 'failed', cancelReason: 'timeout' });
    expect(child!.error).toContain('子任务超时');
  });

  it('子任务里的子智能体向用户提问（卡片 taskId=子任务）期间：子任务与父任务的总超时都暂停，等得比两者预算都久也不超时', async () => {
    // 模拟 run_agent：子智能体经 MCP 桥 / ACP 转来的提问落成本任务（这里是子任务）名下的提问卡，工具自己 await 回答
    const childRound: LlmChatResponse = { content: '', toolCalls: [{ id: 'sa_1', name: 'sub_agent_like', arguments: '{}' }] };
    const { llm } = routedLlm(parentDispatching([subtaskCall('s1', '让子智能体改代码')]), (messages) => {
      const answered = messages.find((message) => message.role === 'tool');
      return answered === undefined ? childRound : { content: `子任务完成：${answered.content}`, toolCalls: [] };
    });
    // 父任务 2.4s 预算（派子任务至少要剩 2s）→ 子任务约 1.8s（留 1/4 给父任务收尾）
    const ctx = await createCtx(llm, { totalTimeoutMs: 2_400 }, { userPrompt: true });
    ctx.brain.toolExecutor.register({
      definition: { type: 'function', function: { name: 'sub_agent_like', parameters: { type: 'object', properties: {} } } },
      execute: async (_args, context) => {
        const answer = await ctx.userPrompt.ask({
          taskId: context.taskId,
          ...(context.sessionId !== undefined ? { sessionId: context.sessionId } : {}),
          question: '【子智能体】改哪个分支？',
          options: [{ value: 'opt_1', label: 'main' }],
          multiple: false,
          allowFreeText: true,
        });
        return { spoken: `用户选了 ${answer.values.join('、') || answer.freeText}` };
      },
    });
    const parent = ctx.brain.delegate('让子任务去改代码', 'default', 'sess_sub_prompt');
    await waitFor(() => ctx.userPrompt.list('sess_sub_prompt').length === 1);
    const [child] = childrenOf(ctx, parent.id);
    expect(ctx.userPrompt.list('sess_sub_prompt')[0]!.taskId).toBe(child!.id);
    await wait(3_000); // 远超父任务 2.4s 与子任务约 1.8s 的预算：两边都在等用户，都不计时
    expect(ctx.brain.observe(child!.id)?.status).toBe('waiting_tool');
    expect(ctx.brain.observe(parent.id)?.status).toBe('waiting_tool');

    ctx.userPrompt.respond(ctx.userPrompt.list('sess_sub_prompt')[0]!.id, { values: ['opt_1'] });
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    expect(ctx.brain.observe(child!.id)).toMatchObject({ status: 'done' });
    expect(ctx.brain.observe(parent.id)?.status).toBe('done');
    expect(ctx.brain.observe(parent.id)?.result).toContain('用户选了 opt_1');
  }, 15_000);

  it('禁止递归：子任务里调 run_subtask 只回说明，不建孙任务', async () => {
    let childRounds = 0;
    const { llm, records } = routedLlm(parentDispatching([subtaskCall('s1', '查点东西')]), (messages) => {
      childRounds += 1;
      if (childRounds === 1) return { content: '', toolCalls: [subtaskCall('g1', '再拆一层')] };
      return { content: `自己做完了：${messages.filter((message) => message.role === 'tool').map((message) => message.content).join('')}`, toolCalls: [] };
    });
    const ctx = await createCtx(llm);
    const parent = ctx.brain.delegate('递归试探');
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    const [child] = childrenOf(ctx, parent.id);
    expect(childrenOf(ctx, child!.id)).toHaveLength(0);
    expect(ctx.brain.list().filter((task) => task.mode === 'subtask')).toHaveLength(1);
    expect(child!.result).toContain('[不可用] 子任务里不能再派子任务');
    expect(records.filter((record) => record.subtask).every((record) => !record.tools.includes('run_subtask'))).toBe(true);
  });

  it('不能提问：子任务里调 ask_user 只回说明，不弹提问卡', async () => {
    let childRounds = 0;
    const { llm } = routedLlm(parentDispatching([subtaskCall('s1', '订一张票')]), (messages) => {
      childRounds += 1;
      if (childRounds === 1) return { content: '', toolCalls: [{ id: 'a1', name: 'ask_user', arguments: JSON.stringify({ question: '从哪出发？' }) }] };
      return { content: messages.filter((message) => message.role === 'tool').map((message) => message.content).join(''), toolCalls: [] };
    });
    const ctx = await createCtx(llm, {}, { userPrompt: true });
    const opened: string[] = [];
    ctx.userPrompt.subscribe((event) => {
      if (event.type === 'opened') opened.push(event.prompt.taskId);
    });
    const parent = ctx.brain.delegate('订票', 'default', 'sess_ask');
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    const [child] = childrenOf(ctx, parent.id);
    expect(child!.result).toContain('[不可用] 子任务不能向用户提问');
    expect(opened).toHaveLength(0);
    expect(ctx.userPrompt.list('sess_ask')).toHaveLength(0);
  });

  it('级联停止：父任务停止时子任务以同一原因停止，父任务的落定等子任务都落定', async () => {
    // 子任务里的工具不理取消信号、300ms 后才返回：子任务的 ReAct 要等它退出，父任务的落定必须排在子任务之后
    const stubborn: BrainTool = {
      definition: { type: 'function', function: { name: 'probe_slow', description: '慢', parameters: { type: 'object', properties: {} } } },
      async execute() {
        await wait(300);
        return { spoken: '慢工具完成' };
      },
    };
    const { llm } = routedLlm(parentDispatching([subtaskCall('s1', '慢一'), subtaskCall('s2', '慢二')]), () => ({
      content: '',
      toolCalls: [{ id: 'slow', name: 'probe_slow', arguments: '{}' }],
    }));
    const ctx = await createCtx(llm, {}, { cancelGraceMs: 2_000 });
    ctx.brain.toolExecutor.register(stubborn, 'builtin');
    const settledOrder: string[] = [];
    ctx.brain.onTaskStatus((event: DelegationStatusEvent) => {
      if (event.status === 'cancelled') settledOrder.push(event.delegationId);
    });
    const parent = ctx.brain.delegate('两个慢子任务', 'default', 'sess_cascade', 'tc_c');
    await waitFor(() => childrenOf(ctx, parent.id).filter((task) => task.status === 'waiting_tool').length === 2);
    expect(ctx.brain.cancel(parent.id, { reason: 'voice' })).toBe(true);
    const children = childrenOf(ctx, parent.id);
    expect(children.every((task) => task.status === 'cancelling' && task.cancelReason === 'voice')).toBe(true);
    await waitFor(() => ctx.brain.observe(parent.id)?.status === 'cancelled', 4_000);
    expect(children.every((task) => task.status === 'cancelled')).toBe(true);
    expect(settledOrder.at(-1)).toBe(parent.id); // 父任务最后落定
    expect(settledOrder.slice(0, 2).sort()).toEqual(children.map((task) => task.id).sort());
  });

  it('单独停一个子任务：父任务收到「子任务已停止」照常收尾；子任务登记的内容块并入父任务', async () => {
    const blockTool: BrainTool = {
      definition: { type: 'function', function: { name: 'probe_block', description: '登记内容块', parameters: { type: 'object', properties: {} } } },
      async execute() {
        return { spoken: '已登记长文', contentBlockId: 'blk_child_1' };
      },
    };
    let childRounds = 0;
    const { llm } = routedLlm(parentDispatching([subtaskCall('s1', '写一段长文'), subtaskCall('s2', '会被单独停下的子目标')]), (messages, signal) => {
      if (messages[1]!.content.startsWith('会被单独停下')) return hang(signal);
      childRounds += 1;
      return childRounds === 1 ? { content: '', toolCalls: [{ id: 'b', name: 'probe_block', arguments: '{}' }] } : { content: '长文写好了。', toolCalls: [] };
    });
    const ctx = await createCtx(llm);
    ctx.brain.toolExecutor.register(blockTool, 'builtin');
    const parent = ctx.brain.delegate('两件事');
    await waitFor(() => childrenOf(ctx, parent.id).some((task) => task.request.startsWith('会被单独停下') && task.status === 'running'));
    const doomed = childrenOf(ctx, parent.id).find((task) => task.request.startsWith('会被单独停下'))!;
    await waitFor(() => childrenOf(ctx, parent.id).some((task) => task.request.startsWith('写一段长文') && task.status === 'done'));
    expect(ctx.brain.cancel(doomed.id)).toBe(true);
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    expect(ctx.brain.observe(parent.id)?.status).toBe('done');
    expect(ctx.brain.observe(parent.id)?.result).toContain('[子任务已停止] 任务已被用户取消');
    expect(ctx.brain.observe(parent.id)?.result).toContain('[子任务完成] 长文写好了。');
    expect(ctx.brain.contentBlocksOf(parent.id)).toContain('blk_child_1');
  });

  it('对外隔离：路由视图 / 活任务 / 最新活跃任务 / 前台查进度都不含子任务；子任务总线消息不带会话号', async () => {
    const { llm } = routedLlm(parentDispatching([subtaskCall('s1', '挂着的子目标')]), (_messages, signal) => hang(signal));
    const ctx = await createCtx(llm);
    const bySession: BusMessage[] = [];
    ctx.bus.subscribe('brain.task.message', (message) => bySession.push(message), { subscriber: 'test:isolation' });
    const parent = ctx.brain.delegate('父任务', 'default', 'sess_iso', 'tc_iso');
    await waitFor(() => childrenOf(ctx, parent.id)[0]?.status === 'running');
    const [child] = childrenOf(ctx, parent.id);

    expect(ctx.brain.activeTasks('sess_iso').map((task) => task.id)).toEqual([parent.id]);
    expect(ctx.brain.routingView('sess_iso').map((view) => view.id)).toEqual([parent.id]);
    expect(ctx.brain.latestActive('sess_iso')?.id).toBe(parent.id);
    expect(ctx.brain.latestActive()?.id).toBe(parent.id);
    const query = ctx.brain.queryProgress({ task_id: child!.id }, 'sess_iso');
    expect(query.ok).toBe(false);
    // 前台管道相关一律拒收
    expect(ctx.brain.sendPipe(child!.id, 'tc_x', '追加').sent).toBe(false);
    expect(ctx.brain.attachPipe(child!.id, 'tc_y', '回答').sent).toBe(false);
    expect(ctx.brain.pipesOf(child!.id)).toEqual([]);
    // 子任务的中间消息不带会话号；父任务的照常带
    const childMessages = bySession.filter((message) => message.body_ref === child!.id);
    expect(childMessages.length).toBeGreaterThan(0);
    expect(childMessages.every((message) => message.session_id === undefined)).toBe(true);
    expect(bySession.filter((message) => message.body_ref === parent.id).every((message) => message.session_id === 'sess_iso')).toBe(true);
    // 任务台账照常列出子任务（带 parentTaskId，界面折叠到父任务下）
    const view = brainPlugin.createBrainGateway(ctx.brain).list().find((item) => item.id === child!.id);
    expect(view?.parentTaskId).toBe(parent.id);
  });

  it('总开关 subtaskEnabled=false：工具列表里没有 run_subtask，工具面元数据显示停用并指向 brain 配置', async () => {
    const { llm, records } = routedLlm(() => ({ content: '直接答了。', toolCalls: [] }), () => ({ content: '', toolCalls: [] }));
    const ctx = await createCtx(llm, { subtaskEnabled: false });
    const task = ctx.brain.delegate('简单问题');
    await waitFor(() => terminal(ctx.brain.observe(task.id)?.status));
    expect(records[0]!.tools).not.toContain('run_subtask');
    const info = ctx.brain.toolExecutor.listTools().find((item) => item.name === 'run_subtask')!;
    expect(info.availability).toMatchObject({ status: 'disabled', config: { namespace: 'brain', key: 'subtaskEnabled' } });
    // 误调（in-flight 轮 / 外部直调）也折叠为已停用，不建子任务
    const result = await ctx.brain.toolExecutor.execute('run_subtask', JSON.stringify({ goal: 'x' }), { taskId: task.id });
    expect(result.spoken).toContain('[已停用]');
    expect(ctx.brain.list().some((item) => item.mode === 'subtask')).toBe(false);
  });
});

describe('子任务重启收口', () => {
  it('重启：未结束的父任务与子任务同一条 UPDATE 收口为 failed(restart)，回灌恢复父子关系', async () => {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    await ctx.start();
    contexts.push(ctx);
    const now = Date.now();
    const insert = ctx.sqlite.db.prepare(
      `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, parent_task_id, created_at, updated_at)
       VALUES (?, 'sess_r', ?, ?, ?, 1, ?, ?, ?)`,
    );
    insert.run('task_parent', '父', 'default', 'waiting_tool', null, now - 10, now - 10);
    insert.run('task_child', '子', 'subtask', 'running', 'task_parent', now - 5, now - 5);
    ctx.plugin(brainPlugin, { llm: { chat: async () => ({ content: 'x', toolCalls: [] }) } });
    await wait(0);
    expect(ctx.brain.observe('task_parent')).toMatchObject({ status: 'failed', cancelReason: 'restart' });
    expect(ctx.brain.observe('task_child')).toMatchObject({ status: 'failed', cancelReason: 'restart', parentTaskId: 'task_parent' });
    expect(ctx.brain.subtasksOf('task_parent').map((task) => task.id)).toEqual(['task_child']);
  });
});
