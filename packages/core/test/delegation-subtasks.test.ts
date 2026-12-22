/**
 * 子任务（run_subtask）对前台的隔离——真实 bridge + o5-adapter + brain 整栈、桩 LLM：
 * - 对话页不出子任务卡、不透传子任务的中间消息；前台调用只由父任务按管道纪律闭合一次；
 * - 前台查进度：父任务那句带「子任务 k/N 已完成」；拿子任务号来查也只回父任务（子任务不单独口播）；
 * - 停止：父任务停止时子任务一起停，对话页只有父任务的停止状态，前台调用只收一次停止说明；
 * - 主动进度口播（standalone）：子任务绝不进主动进度的跟踪名单；
 * - 子任务的授权卡：父任务进度说「在等你确认」（子任务自己不出声）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { InteractionServerMessage } from '@cpmo/protocol';
import { ProactiveProgress } from '../src/plugins/interaction-bridge/proactive-progress';
import { PROGRESS_REPEAT_NOTICE } from '../src/plugins/interaction-bridge/progress-speech';
import { RouterStub, cleanupHarnesses, createHarness, expectEachClosedOnce, final, toolRound, type Harness } from './delegation-harness';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupHarnesses();
});

const subtaskRound = (goal: string) => ({
  content: '交给子任务查',
  toolCalls: [{ id: `sub_${goal.length}`, name: 'run_subtask', arguments: JSON.stringify({ goal }) }],
});

/** 某任务在对话页出现过的帧（任务卡状态 / 中间消息）。 */
function framesOf(h: Harness, taskId: string): InteractionServerMessage[] {
  return h.events.filter(
    (event) => (event.type === 'delegation.update' || event.type === 'delegation.message') && event.delegationId === taskId,
  );
}

async function startWithSubtask(h: Harness, goal: string): Promise<{ parentId: string; childId: string }> {
  h.delegate('tc_main', { message: '帮我调研一下甲公司' });
  await vi.waitFor(() => expect(h.llm.pending).toBe(1));
  const parent = h.ctx.brain.list().find((task) => task.parentTaskId === undefined)!;
  h.llm.release(subtaskRound(goal));
  await vi.waitFor(() => expect(h.llm.indexOf(goal)).toBeGreaterThanOrEqual(0));
  const child = h.ctx.brain.subtasksOf(parent.id)[0]!;
  return { parentId: parent.id, childId: child.id };
}

describe('子任务对前台隔离（interaction-bridge）', () => {
  it('对话页不出子任务卡、不透传子任务消息；查进度带「子任务 0/1 已完成」；结论由父任务按管道纪律回填一次', async () => {
    const h = await createHarness({ router: 'fallback' });
    const goal = '查甲公司 2025 年营收';
    const { parentId, childId } = await startWithSubtask(h, goal);
    // 子任务做一步工具：产生 progress / tool_result 中间消息
    h.llm.release(toolRound('先查一下'), h.llm.indexOf(goal));
    await vi.waitFor(() => expect(h.ctx.brain.observe(childId)?.rounds).toBe(2));

    h.call('delegate_task', 'probe', { task_id: parentId });
    expect(h.resultOf('probe')).toContain('1个子任务都还在做');
    // 拿子任务号来查：不认子任务，按本会话在办任务（只有父任务）回答——刚说过同样的进度，所以回「和刚才一样」
    h.call('delegate_task', 'probe_child', { task_id: childId });
    expect(h.resultOf('probe_child')).toContain(PROGRESS_REPEAT_NOTICE);
    expect(h.resultOf('probe_child')).not.toContain(goal);

    h.llm.release(final('甲公司 2025 年营收 10 亿'), h.llm.indexOf(goal));
    await vi.waitFor(() => expect(h.ctx.brain.observe(childId)?.status).toBe('done'));
    await vi.waitFor(() => expect(h.llm.pending).toBe(1)); // 父任务第 2 轮
    h.llm.release(final('甲公司 2025 年营收 10 亿元。'));
    await vi.waitFor(() => expect(h.resultOf('tc_main')).toBeDefined());
    expectEachClosedOnce(h, ['tc_main', 'probe', 'probe_child']);
    expect(h.resultOf('tc_main')).toContain('10 亿');

    expect(framesOf(h, childId)).toHaveLength(0);
    expect(framesOf(h, parentId).some((event) => event.type === 'delegation.update')).toBe(true);
    // 父任务的中间消息里能看到「派出子任务」与子任务结果（这是父任务自己的消息）
    expect(framesOf(h, parentId).some((event) => event.type === 'delegation.message' && event.content.includes('【派出子任务】'))).toBe(true);
  });

  it('停止父任务：子任务一起停；对话页只有父任务的停止状态，前台调用只收一次停止说明', async () => {
    const h = await createHarness({ router: 'fallback' });
    const { parentId, childId } = await startWithSubtask(h, '查一个很慢的东西');
    expect(h.ctx.brain.cancel(parentId, { reason: 'voice' })).toBe(true);
    expect(h.ctx.brain.observe(childId)).toMatchObject({ status: 'cancelling', cancelReason: 'voice' });
    await vi.waitFor(() => expect(h.ctx.brain.observe(parentId)?.status).toBe('cancelled'));
    expect(h.ctx.brain.observe(childId)?.status).toBe('cancelled');
    expectEachClosedOnce(h, ['tc_main']);
    expect(h.resultOf('tc_main')).toContain('已经停了');
    expect(framesOf(h, childId)).toHaveLength(0);
    expect(framesOf(h, parentId).some((event) => event.type === 'delegation.update' && event.status === 'cancelling')).toBe(true);
  });

  it('主动进度口播（standalone）：子任务绝不进主动进度的跟踪名单（只跟踪父任务）', async () => {
    const offered: string[] = [];
    vi.spyOn(ProactiveProgress.prototype, 'track').mockImplementation(function (this: ProactiveProgress, taskId: string) {
      offered.push(taskId);
    });
    const h = await createHarness({
      router: 'fallback',
      interaction: { proactiveProgress: 'standalone' },
      beforeSession: (ctx) => {
        Object.defineProperty(ctx.o5, 'textChannelSupported', { get: () => true, configurable: true });
        vi.spyOn(ctx.o5, 'sendStandalone').mockImplementation(() => undefined);
      },
    });
    const goal = '查乙公司';
    const { parentId, childId } = await startWithSubtask(h, goal);
    h.llm.release(toolRound('子任务先查一步'), h.llm.indexOf(goal)); // 子任务进入工具轮（phase=tool）
    await vi.waitFor(() => expect(h.ctx.brain.observe(childId)?.rounds).toBe(2));
    expect(offered).toContain(parentId);
    expect(offered).not.toContain(childId);
  });

  it('子任务的授权卡：父任务查进度说「在等你确认」，子任务自己不出声', async () => {
    const h = await createHarness({ router: 'fallback', userPrompt: true });
    h.ctx.configCenter.set('permission', 'tier', 'cautious');
    h.delegate('tc_main', { message: '帮我调研一下甲公司' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    const parent = h.ctx.brain.list().find((task) => task.parentTaskId === undefined)!;
    // 谨慎档：run_subtask 本身先过一张授权卡
    h.llm.release(subtaskRound('查甲公司官网'));
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(1));
    h.ctx.userPrompt.respond(h.ctx.userPrompt.list(h.sessionId)[0]!.id, { decision: 'session' });
    await vi.waitFor(() => expect(h.llm.indexOf('查甲公司官网')).toBeGreaterThanOrEqual(0));
    const child = h.ctx.brain.subtasksOf(parent.id)[0]!;
    // 子任务要读网页：再弹一张授权卡，归属子任务
    h.llm.release(
      { content: '', toolCalls: [{ id: 'rw', name: 'read_web', arguments: JSON.stringify({ url: 'https://example.invalid/' }) }] },
      h.llm.indexOf('查甲公司官网'),
    );
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(1));
    const prompt = h.ctx.userPrompt.list(h.sessionId)[0]!;
    expect(prompt.taskId).toBe(child.id);
    h.call('delegate_task', 'probe', { task_id: parent.id });
    expect(h.resultOf('probe')).toContain('在等你在屏幕上确认是否允许读网页');
    expect(h.resultOf('probe')).not.toContain('read_web'); // 不念英文工具名与参数（网址）
    expect(h.resultOf('probe')).not.toContain('example.invalid');
    h.ctx.userPrompt.respond(prompt.id, { decision: 'deny' });
    await vi.waitFor(() => expect(h.llm.indexOf('查甲公司官网')).toBeGreaterThanOrEqual(0));
    expect(framesOf(h, child.id)).toHaveLength(0);
  });
});

describe('子任务里子智能体的提问卡（审查 P2-8）', () => {
  /** 子任务里的「子智能体」工具：经 user-prompt 弹提问卡（taskId=子任务，卡片带来源标签），await 回答。 */
  function registerSubAgent(h: Harness): void {
    h.ctx.brain.toolExecutor.register({
      definition: { type: 'function', function: { name: 'sub_agent_like', parameters: { type: 'object', properties: {} } } },
      execute: async (_args, context) => {
        const answer = await h.ctx.userPrompt.ask({
          taskId: context.taskId,
          ...(context.sessionId !== undefined ? { sessionId: context.sessionId } : {}),
          question: '【子 Agent claude】文件用中文名还是英文名？',
          options: [
            { value: 'opt_1', label: '中文名' },
            { value: 'opt_2', label: '英文名' },
          ],
          multiple: false,
          allowFreeText: true,
        });
        return { spoken: `用户回答：${answer.freeText || answer.values.join('、')}` };
      },
    });
  }

  async function askInsideSubtask(h: Harness, goal: string): Promise<{ parentId: string; childId: string }> {
    registerSubAgent(h);
    const ids = await startWithSubtask(h, goal);
    h.llm.release({ content: '', toolCalls: [{ id: 'sa_1', name: 'sub_agent_like', arguments: '{}' }] }, h.llm.indexOf(goal));
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(1));
    expect(h.ctx.userPrompt.list(h.sessionId)[0]!.taskId).toBe(ids.childId);
    return ids;
  }

  it('路由视图把子任务的提问归到父任务名下（不带卡片来源标签）；口头回答判成 answer、提交给这张子任务卡，不进父任务 mailbox', async () => {
    const decide = vi.fn((messages: Array<{ role: string; content: string }>) => {
      const id = /id=(prompt_[A-Za-z0-9]+)/.exec(messages.find((m) => m.role === 'user')?.content ?? '')?.[1];
      return JSON.stringify({ route: 'answer', promptId: id });
    });
    const router = new RouterStub(decide);
    // llm 模式：本用例要看判定模型拿到的路由视图（hybrid 下「英文名」命中选项、规则直接判，不发请求——见下一条）
    const h = await createHarness({ router, userPrompt: true, routerConfig: { mode: 'llm' } });
    const goal = '让子智能体写一个文件';
    const { parentId, childId } = await askInsideSubtask(h, goal);
    // 进度句：父任务这句说的是那个问题（不带「【子 Agent claude】」），且它正排在队首——可以直接说
    h.call('delegate_task', 'probe', { task_id: parentId });
    expect(h.resultOf('probe')).toContain('还在等你确认：文件用中文名还是英文名？直接说就行');
    expect(h.resultOf('probe')).not.toContain('子 Agent');

    h.delegate('ans', { message: '英文名' });
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(0));
    const judged = router.requests.at(-1)!.find((m) => m.role === 'user')!.content;
    expect(judged).toContain(`（任务 ${parentId}）：「文件用中文名还是英文名？」`);
    expect(judged).not.toContain('子 Agent');
    expect(h.ctx.brain.snapshot(parentId)?.pendingSends).toBe(0); // 没进父任务 mailbox
    // 回答送到了子任务：子智能体工具拿到「英文名」，子任务继续下一轮
    await vi.waitFor(() => expect(h.llm.indexOf(goal)).toBeGreaterThanOrEqual(0));
    const childRequest = h.llm.requests.at(-1)!;
    expect(childRequest.some((m) => m.role === 'tool' && m.content.includes('英文名'))).toBe(true);
    h.llm.release(final('写好了 hello.txt'), h.llm.indexOf(goal));
    await vi.waitFor(() => expect(h.ctx.brain.observe(childId)?.status).toBe('done'));
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release(final('文件写好了，叫 hello.txt。'));
    await vi.waitFor(() => expect(h.results().map((result) => result.tool_call_id).sort()).toEqual(['ans', 'probe', 'tc_main']));
  });

  it('hybrid（默认）：口头回答命中子任务提问卡的选项——规则直接判 answer（不调模型），提交给这张子任务卡、不进父任务 mailbox', async () => {
    const router = new RouterStub(() => JSON.stringify({ route: 'new' }));
    const h = await createHarness({ router, userPrompt: true });
    const goal = '让子智能体写一个文件';
    const { parentId } = await askInsideSubtask(h, goal);
    h.delegate('ans', { message: '英文名' });
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(0));
    expect(router.requests).toHaveLength(0);
    expect(h.ctx.brain.snapshot(parentId)?.pendingSends).toBe(0);
    await vi.waitFor(() => expect(h.llm.indexOf(goal)).toBeGreaterThanOrEqual(0));
    expect(h.llm.requests.at(-1)!.some((m) => m.role === 'tool' && m.content.includes('英文名'))).toBe(true);
    expect(h.ctx.brain.messages(parentId)?.some((m) => m.kind === 'control' && m.content.includes('规则判定'))).toBe(true);
  });

  it('判定期间子任务那张卡已关闭：如实说一句、这次调用由路由器闭合，不改投父任务 mailbox', async () => {
    let release!: (text: string) => void;
    let promptId = '';
    const router = new RouterStub((messages) => {
      promptId = /id=(prompt_[A-Za-z0-9]+)/.exec(messages.find((m) => m.role === 'user')?.content ?? '')?.[1] ?? '';
      return new Promise<string>((resolve) => {
        release = resolve;
      });
    });
    const h = await createHarness({ router, userPrompt: true, routerConfig: { mode: 'llm' } }); // 要让判定挂起在模型上
    const goal = '让子智能体写一个文件';
    const { parentId } = await askInsideSubtask(h, goal);
    h.delegate('late', { message: '英文名' });
    await vi.waitFor(() => expect(router.requests).toHaveLength(1));
    h.ctx.userPrompt.cancel(promptId); // 判定期间卡片被撤回（子智能体已不需要答案）
    release(JSON.stringify({ route: 'answer', promptId }));
    await vi.waitFor(() => expect(h.resultOf('late')).toBeDefined());
    expect(h.resultOf('late')).toContain('那个问题已经关闭了');
    expect(h.ctx.brain.snapshot(parentId)?.pendingSends).toBe(0);
    expect(h.ctx.brain.pipesOf(parentId).map((pipe) => pipe.toolCallId)).toEqual(['tc_main']);
  });

  it('澄清句 / 文本通道提问指令不带卡片来源标签', async () => {
    const { clarificationSentence, standalonePromptText, spokenPromptText } = await import('../src/plugins/interaction-bridge/progress-speech');
    const prompt = {
      kind: 'question' as const,
      id: 'p',
      taskId: 't',
      createdAt: 0,
      expiresAt: 1,
      multiple: false,
      allowFreeText: true,
      question: '【子 Agent claude】文件用中文名还是英文名？',
      options: [{ value: 'opt_1', label: '中文名' }],
    };
    expect(spokenPromptText(prompt.question)).toBe('文件用中文名还是英文名？');
    expect(clarificationSentence(prompt)).not.toContain('子 Agent');
    expect(standalonePromptText(prompt)).toBe('【后台提问】文件用中文名还是英文名？（可选：中文名）。请简短问用户，用户可以直接说出答案。');
  });
});
