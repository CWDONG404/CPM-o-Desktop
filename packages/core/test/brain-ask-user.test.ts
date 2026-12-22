/**
 * 后台澄清（ask_user）在 ReAct 里的三条纪律：
 * - 等用户回答时进度 phase=awaiting_user、note=问题本身（前台查进度据此说「还在等你确认：…」）；
 * - 等用户（提问 / 授权）期间任务总超时暂停计时；
 * - ask_user 所在轮不计入轮数预算：最后一轮提问不会以超轮数失败，等待期间的追加不被当成收尾拒收。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import { TaskClock } from '../src/plugins/brain/task-clock';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) {
    // 还挂在提问上的任务先收掉，免得停插件时它被唤醒、再往已停的总线上写
    for (const task of ctx.brain?.list() ?? []) ctx.brain.cancel(task.id, { sessionClosed: true });
    await ctx.stop();
  }
});

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await wait(5);
  }
}

const ASK = (question: string): LlmChatResponse => ({
  content: '',
  toolCalls: [{ id: 'ask_1', name: 'ask_user', arguments: JSON.stringify({ question, options: ['北京', '上海'] }) }],
});

/** 脚本化 LLM：第一轮提问，之后每轮直接出结论（结论里带上看到的用户回答，便于断言）。 */
function scriptedLlm(first: LlmChatResponse): { llm: LlmClient; requests: LlmMessage[][] } {
  const requests: LlmMessage[][] = [];
  const llm: LlmClient = {
    async chat(messages) {
      requests.push(messages.map((message) => ({ ...message })));
      if (requests.length === 1) return first;
      const answer = [...messages].reverse().find((message) => message.role === 'tool')?.content ?? '';
      return { content: `按回答查好了：${answer}`, toolCalls: [] };
    },
  };
  return { llm, requests };
}

async function createCtx(llm: LlmClient, config: Record<string, unknown> = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  for (const [key, value] of Object.entries(config)) ctx.configCenter.set('brain', key, value);
  ctx.plugin(brainPlugin, { llm });
  ctx.plugin(userPromptPlugin);
  await wait(0);
  contexts.push(ctx);
  return ctx;
}

describe('ask_user 在 ReAct 里', () => {
  it('最后一轮提问：该轮不计入预算，回答后照常出结论；等待期间 phase=awaiting_user、追加不被拒收', async () => {
    const { llm, requests } = scriptedLlm(ASK('查机票前先确认：从哪个城市出发？'));
    const ctx = await createCtx(llm, { maxRounds: 1 });
    const task = ctx.brain.delegate('帮我查明天的机票', 'default', 'sess_ask');
    await waitFor(() => ctx.userPrompt.list('sess_ask').length === 1);

    const progress = ctx.brain.latestProgress(task.id);
    expect(progress).toMatchObject({ phase: 'awaiting_user', tool: 'ask_user', note: '查机票前先确认：从哪个城市出发？' });
    expect(ctx.brain.snapshot(task.id)?.progress?.maxRounds).toBe(2);
    // 等回答期间（第 1 轮=原预算最后一轮）来的追加：预算已补 1 轮，不会被当成「正在收尾」拒收
    expect(ctx.brain.send(task.id, '要经济舱').sent).toBe(true);

    const [prompt] = ctx.userPrompt.list('sess_ask');
    ctx.userPrompt.respond(prompt!.id, { freeText: '上海', source: 'voice' });
    // 答完进度立刻离开 awaiting_user（查进度不会还说「在等你回答」）
    await waitFor(() => ctx.brain.latestProgress(task.id)?.phase !== 'awaiting_user');
    await waitFor(() => ctx.brain.observe(task.id)?.status !== 'waiting_tool' && ctx.brain.observe(task.id)?.status !== 'running');
    expect(ctx.brain.observe(task.id)?.status).toBe('done');
    expect(ctx.brain.observe(task.id)?.result).toContain('[用户回答·口头] 补充：上海');
    expect(requests).toHaveLength(2);
    expect(requests[1]!.some((message) => message.content.includes('要经济舱'))).toBe(true);
  });

  it('等用户回答期间任务总超时暂停：等得比 totalTimeoutMs 还久也不以总超时失败', async () => {
    const { llm } = scriptedLlm(ASK('从哪个城市出发？'));
    const ctx = await createCtx(llm, { totalTimeoutMs: 150 });
    const task = ctx.brain.delegate('查机票', 'default', 'sess_clock');
    await waitFor(() => ctx.userPrompt.list('sess_clock').length === 1);
    await wait(400); // 远超 150ms 总超时
    expect(ctx.brain.observe(task.id)?.status).toBe('waiting_tool');
    ctx.userPrompt.respond(ctx.userPrompt.list('sess_clock')[0]!.id, { values: ['opt_2'] });
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done' || ctx.brain.observe(task.id)?.status === 'failed');
    expect(ctx.brain.observe(task.id)?.status).toBe('done');
    expect(ctx.brain.observe(task.id)?.result).toContain('选择：上海');
  });

  it('提问等待不计入总超时；回答后剩余预算到点照样走停止路径（cancelling → failed(timeout)，中断在途推理）', async () => {
    // 第 1 轮提问；第 2 轮推理挂住，只认取消信号（模拟慢模型）
    const signals: AbortSignal[] = [];
    let rounds = 0;
    const llm: LlmClient = {
      chat(_messages, _tools, signal) {
        rounds += 1;
        if (rounds === 1) return Promise.resolve(ASK('从哪个城市出发？'));
        if (signal !== undefined) signals.push(signal);
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
        });
      },
    };
    const ctx = await createCtx(llm, { totalTimeoutMs: 300 });
    const cancelling: string[] = [];
    const failed: string[] = [];
    ctx.bus.subscribe('brain.task.cancelling', (message) => void cancelling.push(message.summary), { subscriber: 'test:ask-clock' });
    ctx.bus.subscribe('brain.task.failed', (message) => void failed.push(message.summary), { subscriber: 'test:ask-clock' });
    const startedAt = Date.now();
    const task = ctx.brain.delegate('查机票', 'default', 'sess_clock_stop');
    await waitFor(() => ctx.userPrompt.list('sess_clock_stop').length === 1);
    await wait(500); // 提问等待远超 300ms 总超时：这段不计时
    expect(ctx.brain.observe(task.id)?.status).toBe('waiting_tool');
    expect(cancelling).toHaveLength(0);
    ctx.userPrompt.respond(ctx.userPrompt.list('sess_clock_stop')[0]!.id, { values: ['opt_1'] });
    await waitFor(() => rounds === 2);
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'failed');
    // 走打断线停止路径：先 cancelling（中断在途推理、杀工具），再落 failed(timeout)
    const observed = ctx.brain.observe(task.id)!;
    expect(observed.cancelReason).toBe('timeout');
    expect(observed.error).toContain('总超时');
    expect(cancelling).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
    await wait(0);
    expect(failed).toEqual(['任务失败：这件事花的时间太长，我没能在限定时间内做完']);
    // 到期时刻 ≥ 预算 300ms + 提问等待 500ms：等待期间确实没走表（留 20ms 计时器抖动余量）
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(780);
  });

  it('工具内部替子智能体向用户提问（卡片 taskId=父任务）期间同样暂停总超时：等得比 totalTimeoutMs 还久也不超时', async () => {
    // 模拟 run_agent：子智能体经 MCP 桥 / ACP 转来的提问落成本任务名下的提问卡，工具自己 await 回答
    const subAgentRound: LlmChatResponse = { content: '', toolCalls: [{ id: 'sa_1', name: 'sub_agent_like', arguments: '{}' }] };
    const { llm } = scriptedLlm(subAgentRound);
    const ctx = await createCtx(llm, { totalTimeoutMs: 150 });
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
        return { spoken: `子智能体完成：用户选了 ${answer.values.join('、') || answer.freeText}` };
      },
    });
    const task = ctx.brain.delegate('让子智能体改代码', 'default', 'sess_sub');
    await waitFor(() => ctx.userPrompt.list('sess_sub').length === 1);
    await wait(400); // 远超 150ms 总超时：子智能体在等用户，不计时
    expect(ctx.brain.observe(task.id)?.status).toBe('waiting_tool');
    ctx.userPrompt.respond(ctx.userPrompt.list('sess_sub')[0]!.id, { values: ['opt_1'] });
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done' || ctx.brain.observe(task.id)?.status === 'failed');
    expect(ctx.brain.observe(task.id)?.status).toBe('done');
    expect(ctx.brain.observe(task.id)?.result).toContain('子智能体完成');
  });

  it('等授权期间同样暂停总超时；拒绝后模型收到 [已拒绝] 照常收口', async () => {
    const shellRound: LlmChatResponse = { content: '', toolCalls: [{ id: 'c1', name: 'shell', arguments: '{"cmd":"ls"}' }] };
    const { llm } = scriptedLlm(shellRound);
    const ctx = await createCtx(llm, { totalTimeoutMs: 150 });
    const task = ctx.brain.delegate('列目录', 'default', 'sess_auth');
    await waitFor(() => ctx.userPrompt.list('sess_auth').length === 1);
    await wait(400);
    ctx.userPrompt.respond(ctx.userPrompt.list('sess_auth')[0]!.id, { decision: 'deny' });
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done' || ctx.brain.observe(task.id)?.status === 'failed');
    expect(ctx.brain.observe(task.id)?.status).toBe('done');
    expect(ctx.brain.observe(task.id)?.result).toContain('[已拒绝]');
  });

  it('谨慎档不对 ask_user 本身弹授权卡：直接出提问卡', async () => {
    const { llm } = scriptedLlm(ASK('附件带哪些？'));
    const ctx = await createCtx(llm);
    ctx.configCenter.set('permission', 'tier', 'cautious');
    ctx.brain.delegate('发周报', 'default', 'sess_cautious');
    await waitFor(() => ctx.userPrompt.list('sess_cautious').length === 1);
    expect(ctx.userPrompt.list('sess_cautious').map((prompt) => prompt.kind)).toEqual(['question']);
  });
});

describe('TaskClock（可暂停的总超时）', () => {
  it('hold 期间不到期；release 后截止时刻顺延等待时长；多个 hold 全部释放才恢复；release 幂等', () => {
    let now = 1_000;
    let expired = 0;
    const timers: Array<{ at: number; fn: () => void }> = [];
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      const handle = { at: now + ms, fn };
      timers.push(handle);
      return handle as unknown as NodeJS.Timeout;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: unknown) => {
      const index = timers.indexOf(handle as (typeof timers)[number]);
      if (index >= 0) timers.splice(index, 1);
    }) as typeof clearTimeout;
    try {
      const clock = new TaskClock(100, () => (expired += 1), () => now);
      now = 1_050;
      const releaseA = clock.hold();
      const releaseB = clock.hold();
      expect(timers).toHaveLength(0); // 暂停：计时器已撤
      now = 5_000; // 等了很久
      expect(clock.overdue).toBe(false);
      releaseA();
      releaseA();
      expect(timers).toHaveLength(0); // 还有一个 hold
      releaseB();
      expect(timers).toHaveLength(1);
      expect(timers[0]!.at).toBe(5_050); // 截止 1100 + 等待 3950 = 5050
      now = 5_051;
      expect(clock.overdue).toBe(true);
      timers.shift()!.fn();
      expect(expired).toBe(1);
      clock.dispose();
      expect(clock.hold()).toBeTypeOf('function');
      expect(timers).toHaveLength(0);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  });
});

describe('授权放行后的进度（冒烟 D9）', () => {
  it('授权通过后阶段切回执行中并补发进度：查进度不再停在「等待授权」', async () => {
    let finish!: () => void;
    const toolRound: LlmChatResponse = { content: '', toolCalls: [{ id: 'c1', name: 'slow_tool', arguments: '{}' }] };
    const { llm } = scriptedLlm(toolRound);
    const ctx = await createCtx(llm);
    ctx.configCenter.set('permission', 'tier', 'cautious'); // 谨慎档：每个工具都先问
    ctx.brain.toolExecutor.register({
      definition: { type: 'function', function: { name: 'slow_tool', parameters: { type: 'object', properties: {} } } },
      execute: () => new Promise((resolve) => (finish = () => resolve({ spoken: '做完了' }))),
    });
    const task = ctx.brain.delegate('跑一个慢工具', 'default', 'sess_auth_progress');
    await waitFor(() => ctx.userPrompt.list('sess_auth_progress').length === 1);
    expect(ctx.brain.latestProgress(task.id)?.phase).toBe('awaiting_auth');
    ctx.userPrompt.respond(ctx.userPrompt.list('sess_auth_progress')[0]!.id, { decision: 'once' });
    await waitFor(() => ctx.brain.latestProgress(task.id)?.phase === 'tool');
    expect(ctx.brain.latestProgress(task.id)).toMatchObject({ phase: 'tool', tool: 'slow_tool' });
    finish();
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
  });
});
