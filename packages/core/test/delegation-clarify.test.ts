/**
 * 后台澄清与汇报的前台落点（interaction-bridge）：
 * - 提问口播分档 interaction.voicePromptMode：auto（≥2 条开放调用才借较早一条回填澄清句）/ backfill（单调用也回填）/ off；
 *   方言支持 standalone 时 auto 走文本通道（授权卡只提醒去屏幕上点）；只念队首；
 * - 查进度回一句可口播的话（带待回答问题、10 秒内重复内容只说「和刚才一样」、after 形态有界摘要）；
 * - 主动进度口播 proactiveProgress=standalone：进入停止即撤（节奏 / 撞车 / v3 留痕见 proactive-progress.test.ts）。
 * 每个前台调用恰好闭合一次（红线 §14.9），回填 ≤2048B。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'cordis';
import * as brainPlugin from '../src/plugins/brain';
import { PROGRESS_REPEAT_NOTICE, clarificationSentence, describeStage, speakProgressUpdates, speakTaskProgress } from '../src/plugins/interaction-bridge/progress-speech';
import { ProactiveProgress } from '../src/plugins/interaction-bridge/proactive-progress';
import type { LlmMessage } from '../src/plugins/brain';
import type { BrainTaskMessage, BrainTaskProgress } from '@cpmo/protocol';
import {
  RouterStub,
  advance,
  askRound,
  cleanupHarnesses,
  createHarness,
  expectEachClosedOnce,
  final,
  taskIdIn,
  tick,
  toolRound,
  type HarnessOptions,
} from './delegation-harness';

afterEach(cleanupHarnesses);

const json = (value: Record<string, unknown>) => JSON.stringify(value);
const promptIdIn = (messages: LlmMessage[]) => /id=(prompt_[A-Za-z0-9]+)/.exec(messages.find((m) => m.role === 'user')?.content ?? '')?.[1];

/** 判定替身：有待答提问就当回答，否则追加到「查机票」任务。 */
const answerOrAppend = () =>
  new RouterStub((messages) => {
    const promptId = promptIdIn(messages);
    return promptId !== undefined ? json({ route: 'answer', promptId }) : json({ route: 'append', taskId: taskIdIn(messages, '机票') });
  });

/** 把方言能力打桩成「支持 standalone」，并收集发出的 standalone 文本。 */
function withStandalone(sent: string[]): HarnessOptions['beforeSession'] {
  return (ctx: Context) => {
    Object.defineProperty(ctx.o5, 'textChannelSupported', { get: () => true, configurable: true });
    vi.spyOn(ctx.o5, 'sendStandalone').mockImplementation((text: string) => void sent.push(text));
  };
}

async function askFlightQuestion(h: Awaited<ReturnType<typeof createHarness>>): Promise<void> {
  h.llm.release(askRound('查机票前先确认：从哪个城市出发？', ['北京', '上海']));
  await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(1));
}

describe('后台提问口播（voicePromptMode）', () => {
  it('auto · 单条调用：只弹卡不回填；追问进度时直接念出问题；口头回答后结论回答复那次调用', async () => {
    const h = await createHarness({ router: answerOrAppend(), userPrompt: true });
    h.delegate('flight', { message: '帮我查明天的机票' });
    await askFlightQuestion(h);
    expect(h.events.some((event) => event.type === 'prompt.request')).toBe(true);
    expect(h.results()).toHaveLength(0); // 唯一的调用留给结论
    // 查进度（语音侧最可靠的问题口播时机）
    const task = h.ctx.brain.list()[0]!;
    h.call('delegate_task', 'probe', { task_id: task.id });
    expect(h.resultOf('probe')).toContain('还在等你确认：查机票前先确认：从哪个城市出发？');
    h.delegate('answer', { message: '上海' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release(final('按上海出发查的：最早 7 点一班'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(3));
    expectEachClosedOnce(h, ['flight', 'probe', 'answer']);
    expect(h.resultOf('answer')).toContain('最早 7 点一班');
    expect(h.resultOf('flight')).toBe(brainPlugin.PIPE_IGNORE_ACK);
  });

  it('auto · ≥2 条调用：较早那条回填一句澄清话（带答案入口），最新那条留给最终结论', async () => {
    const h = await createHarness({ router: answerOrAppend(), userPrompt: true, beforeSession: (ctx) => ctx.configCenter.set('o5-adapter', 'standaloneEnabled', false) });
    h.delegate('flight', { message: '帮我查明天的机票' });
    h.delegate('cabin', { message: '要经济舱' });
    const task = h.ctx.brain.list()[0]!;
    await vi.waitFor(() => expect(h.ctx.brain.pipesOf(task.id)).toHaveLength(2));
    await askFlightQuestion(h);
    await vi.waitFor(() => expect(h.resultOf('flight')).toBeDefined());
    const clarification = h.resultOf('flight')!;
    expect(clarification).toContain('查机票前先确认：从哪个城市出发？可选：北京、上海。直接告诉我就行，屏幕上也能选。');
    expect(Buffer.byteLength(clarification, 'utf8')).toBeLessThanOrEqual(2048);
    expect(h.resultOf('cabin')).toBeUndefined();
    expect(h.ctx.brain.pipesOf(task.id).map((pipe) => pipe.toolCallId)).toEqual(['cabin']);
    h.delegate('answer', { message: '从北京走' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release(final('按北京出发、经济舱查的：最早 7 点一班'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(3));
    expectEachClosedOnce(h, ['flight', 'cabin', 'answer']);
    expect(h.resultOf('answer')).toContain('经济舱');
    expect(h.resultOf('cabin')).toBe(brainPlugin.PIPE_IGNORE_ACK);
  });

  it('backfill（实验档）· 单条调用也回填澄清句；结论改由口头回答那次调用承接', async () => {
    const h = await createHarness({ router: answerOrAppend(), userPrompt: true, interaction: { voicePromptMode: 'backfill' } });
    h.delegate('flight', { message: '帮我查明天的机票' });
    await askFlightQuestion(h);
    await vi.waitFor(() => expect(h.resultOf('flight')).toContain('从哪个城市出发'));
    h.delegate('answer', { message: '上海' });
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release(final('按上海出发查的：最早 7 点一班'));
    await vi.waitFor(() => expect(h.resultOf('answer')).toContain('7 点'));
    expectEachClosedOnce(h, ['flight', 'answer']);
  });

  it('超长问题与选项：包上口播指令后的回填仍 ≤2048B（多管道原子回填，不拆 delta）', async () => {
    const h = await createHarness({ router: answerOrAppend(), userPrompt: true, beforeSession: (ctx) => ctx.configCenter.set('o5-adapter', 'standaloneEnabled', false) });
    h.delegate('flight', { message: '帮我查明天的机票' });
    h.delegate('cabin', { message: '要经济舱' });
    await vi.waitFor(() => expect(h.ctx.brain.pipesOf(h.ctx.brain.list()[0]!.id)).toHaveLength(2));
    h.llm.release(askRound('问'.repeat(400), Array.from({ length: 8 }, (_, index) => `选项${index}${'长'.repeat(100)}`)));
    await vi.waitFor(() => expect(h.resultOf('flight')).toBeDefined());
    expect(Buffer.byteLength(h.resultOf('flight')!, 'utf8')).toBeLessThanOrEqual(2048);
    expect(h.outbound.some((event) => event.type === 'input.tool_result.delta')).toBe(false);
  });

  it('off：有两条调用也只弹卡', async () => {
    const h = await createHarness({ router: answerOrAppend(), userPrompt: true, interaction: { voicePromptMode: 'off' } });
    h.delegate('flight', { message: '帮我查明天的机票' });
    h.delegate('cabin', { message: '要经济舱' });
    await vi.waitFor(() => expect(h.ctx.brain.pipesOf(h.ctx.brain.list()[0]!.id)).toHaveLength(2));
    await askFlightQuestion(h);
    await tick();
    expect(h.results()).toHaveLength(0);
  });

  it('auto · 方言支持 standalone：走文本通道念问题；授权卡只提醒去屏幕上点；只念队首', async () => {
    const sent: string[] = [];
    const h = await createHarness({ router: 'fallback', userPrompt: true, beforeSession: withStandalone(sent) });
    // 同一会话两张卡排队：只念队首，队首关了再念下一张
    const first = h.ctx.userPrompt.ask({ taskId: 't1', sessionId: h.sessionId, question: '附件带哪些？', options: [], multiple: false, allowFreeText: true });
    void h.ctx.userPrompt.requestAuthorization({ taskId: 't1', sessionId: h.sessionId, toolName: 'shell', argsRaw: '{"cmd":"ls"}' });
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('【后台提问】附件带哪些？');
    expect(sent[0]).toContain('用户可以直接说出答案');
    h.ctx.userPrompt.respond(h.ctx.userPrompt.list(h.sessionId)[0]!.id, { freeText: '都带' });
    await first;
    await tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('【后台请求授权】执行 shell：ls');
    expect(sent[1]).toContain('在屏幕卡片上选择允许或拒绝');
    h.ctx.userPrompt.cancelForTask('t1');
  });

  it('auto · 同任务同工具连续授权：只念第一次；60 秒内新的授权卡照弹但不再重复念，换工具照念', async () => {
    const sent: string[] = [];
    const h = await createHarness({ router: 'fallback', userPrompt: true, beforeSession: withStandalone(sent) });
    const first = h.ctx.userPrompt.requestAuthorization({ taskId: 't1', sessionId: h.sessionId, toolName: 'shell', argsRaw: '{"cmd":"ls"}' });
    await tick();
    expect(sent).toHaveLength(1);
    h.ctx.userPrompt.respond(h.ctx.userPrompt.list(h.sessionId)[0]!.id, { decision: 'once' });
    await first;
    const second = h.ctx.userPrompt.requestAuthorization({ taskId: 't1', sessionId: h.sessionId, toolName: 'shell', argsRaw: '{"cmd":"pwd"}' });
    await tick();
    expect(sent).toHaveLength(1);
    expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(1); // 卡片照旧在
    h.ctx.userPrompt.respond(h.ctx.userPrompt.list(h.sessionId)[0]!.id, { decision: 'once' });
    await second;
    const other = h.ctx.userPrompt.requestAuthorization({ taskId: 't1', sessionId: h.sessionId, toolName: 'file_write', argsRaw: '{"path":"/tmp/a"}' });
    await tick();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toContain('【后台请求授权】');
    h.ctx.userPrompt.cancelForTask('t1');
    await other;
  });
});

describe('查进度口播', () => {
  it('10 秒内再问且进度没变：只说「和刚才一样」；进度变了照常说新的', async () => {
    const h = await createHarness({ router: 'fallback' });
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    h.call('delegate_task', 'q1', { task_id: task.id });
    h.call('delegate_task', 'q2', { task_id: task.id });
    expect(h.resultOf('q1')).toContain('还在办：刚开始处理');
    expect(h.resultOf('q2')).toContain(PROGRESS_REPEAT_NOTICE);
    await advance(h, toolRound('Searching'));
    h.call('delegate_task', 'q3', { task_id: task.id });
    // 进度变了（多了一步、而且那一步没成功）：照常说新的；不念轮次与英文工具名
    expect(h.resultOf('q3')).toContain('还在办：刚才有一步没成功');
    expect(h.resultOf('q3')).not.toMatch(/第\d+轮|no_such_tool/);
  });

  it('只节流进行中的任务：没有任务 / 办完 / 停止中时短时间内再问照样如实回答；进行中重复问只说中性的「和刚才说的一样」', async () => {
    const h = await createHarness({ router: 'fallback' });
    // 没有任务：两次都如实说
    h.call('delegate_task', 'none1', { task_id: 'task_nope' });
    h.call('delegate_task', 'none2', { task_id: 'task_nope' });
    expect(h.resultOf('none1')).toContain('现在没有在办的后台任务');
    expect(h.resultOf('none2')).toContain('现在没有在办的后台任务');
    // 进行中：第二次只说「和刚才一样」，不带「还在办」
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    h.call('delegate_task', 'live1', { task_id: task.id });
    h.call('delegate_task', 'live2', { task_id: task.id });
    expect(h.resultOf('live1')).toContain('还在办');
    expect(h.resultOf('live2')).toContain(PROGRESS_REPEAT_NOTICE);
    expect(h.resultOf('live2')).not.toContain('还在办');
    // 办完：两次都说结论（不再是「和刚才一样」）
    h.llm.release(final('Beijing sunny'));
    await vi.waitFor(() => expect(h.ctx.brain.observe(task.id)?.status).toBe('done'));
    h.call('delegate_task', 'done1', { task_id: task.id });
    h.call('delegate_task', 'done2', { task_id: task.id });
    expect(h.resultOf('done1')).toContain('已经办完了');
    expect(h.resultOf('done2')).toContain('已经办完了');
    // 停止中：两次都说「正在停止」
    h.ctx.brain.toolExecutor.register({
      definition: { type: 'function', function: { name: 'stuck_tool', description: 'never returns', parameters: { type: 'object', properties: {} } } },
      execute: () => new Promise(() => {}),
    });
    h.delegate('second', { message: 'Slow job' });
    const slow = h.ctx.brain.list().find((item) => item.request === 'Slow job')!;
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release({ content: '', toolCalls: [{ id: 'bg_stuck', name: 'stuck_tool', arguments: '{}' }] });
    await vi.waitFor(() => expect(h.ctx.brain.observe(slow.id)?.status).toBe('waiting_tool'));
    h.ctx.brain.cancel(slow.id, { reason: 'user_stop' });
    expect(h.ctx.brain.observe(slow.id)?.status).toBe('cancelling');
    h.call('delegate_task', 'stop1', { task_id: slow.id });
    h.call('delegate_task', 'stop2', { task_id: slow.id });
    expect(h.resultOf('stop1')).toContain('这个任务正在停止');
    expect(h.resultOf('stop2')).toContain('这个任务正在停止');
  });

  it('失败任务的进度句只说失败分类，不念 task.error 原文（英文 / 内部细节）', async () => {
    // 本用例借 maxRounds=1 制造 failed；撞顶强制收尾（新默认）会多跑一轮，这里关掉它回退「撞顶直接失败」旧语义
    const h = await createHarness({ router: 'fallback', maxRounds: 1, forceFinish: false });
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release(toolRound('Searching'));
    await vi.waitFor(() => expect(h.ctx.brain.observe(task.id)?.status).toBe('failed'));
    expect(h.ctx.brain.observe(task.id)?.error).toContain('exceeded max rounds');
    h.call('delegate_task', 'probe', { task_id: task.id });
    expect(h.resultOf('probe')).toContain(`没办成：${brainPlugin.failureSpokenNotice('max_rounds')}`);
    expect(h.resultOf('probe')).not.toContain('exceeded');
    // 纯函数：总超时 / 重启中断按停止原因说
    const failed = { request: 'x', status: 'failed', createdAt: 0 };
    expect(speakTaskProgress({ ...failed, cancelReason: 'timeout', failureKind: 'internal' })).toContain(brainPlugin.failureSpokenNotice('total_timeout'));
    expect(speakTaskProgress({ ...failed, cancelReason: 'restart' })).toContain('服务重启，任务中断');
    expect(speakTaskProgress({ ...failed })).toContain(brainPlugin.failureSpokenNotice('internal'));
  });

  it('「直接说就行」只给排在提问队首的问题；排在后面的（口头回答投不到它）说「请在屏幕上回答」', async () => {
    const h = await createHarness({ router: new RouterStub(() => JSON.stringify({ route: 'new' })), userPrompt: true });
    h.delegate('a', { message: '查明天北京的天气' });
    h.delegate('b', { message: '看看美元汇率' });
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(2));
    const taskA = h.ctx.brain.list().find((task) => task.request === '查明天北京的天气')!;
    const taskB = h.ctx.brain.list().find((task) => task.request === '看看美元汇率')!;
    await vi.waitFor(() => expect(h.llm.pending).toBe(2));
    // A 先问、B 后问：队首是 A 的问题
    h.llm.release(askRound('哪个城市？', ['北京', '上海']), h.llm.indexOf('查明天北京的天气'));
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(1));
    h.llm.release(askRound('哪种货币？', ['美元', '欧元']), h.llm.indexOf('看看美元汇率'));
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(2));
    h.call('delegate_task', 'qa', { task_id: taskA.id });
    h.call('delegate_task', 'qb', { task_id: taskB.id });
    expect(h.resultOf('qa')).toContain('哪个城市？直接说就行');
    expect(h.resultOf('qb')).toContain('哪种货币？请在屏幕上回答');
    expect(h.resultOf('qb')).not.toContain('直接说就行');
    for (const prompt of h.ctx.userPrompt.list(h.sessionId)) h.ctx.userPrompt.cancel(prompt.id);
  });

  it('授权卡的进度句只说工具的中文说法，不念英文工具名与参数；认不出的说「一个需要你确认的操作」', async () => {
    const h = await createHarness({ router: 'fallback', userPrompt: true });
    h.delegate('first', { message: '列一下目录' });
    const task = h.ctx.brain.list()[0]!;
    await vi.waitFor(() => expect(h.llm.pending).toBe(1));
    h.llm.release({ content: '', toolCalls: [{ id: 'c1', name: 'shell', arguments: '{"cmd":"rm -rf /tmp/x"}' }] });
    await vi.waitFor(() => expect(h.ctx.userPrompt.list(h.sessionId)).toHaveLength(1));
    h.call('delegate_task', 'probe', { task_id: task.id });
    expect(h.resultOf('probe')).toContain('还在等你在屏幕上确认是否允许执行命令');
    for (const hidden of ['rm -rf', 'shell', '/tmp']) expect(h.resultOf('probe')).not.toContain(hidden);
    const waiting = { request: 'x', status: 'waiting_tool', createdAt: 0 };
    expect(speakTaskProgress({ ...waiting, pendingAuthorization: 'deploy_service' })).toBe('屏幕上有一个需要你确认的操作，还在等你点。');
    expect(speakTaskProgress({ ...waiting, pendingAuthorization: 'run_agent:claude:Bash' })).toBe('还在等你在屏幕上确认子智能体的一个操作。');
    // 进度快照阶段 awaiting_auth（心跳 / 多任务合并句的阶段短语）同样不念英文工具名
    expect(describeStage({ round: 1, maxRounds: 100, phase: 'awaiting_auth', tool: 'deploy_service', elapsedMs: 0, ts: 0 })).toBe('在等你确认屏幕上的一个操作');
    expect(describeStage({ round: 1, maxRounds: 100, phase: 'awaiting_auth', tool: 'shell', elapsedMs: 0, ts: 0 })).toBe('在等你在屏幕上确认是否允许执行命令');
    h.ctx.userPrompt.cancelForTask(task.id);
  });

  it('after 增量形态：进度句 + 最近进展的有界摘要（≤2048B）', async () => {
    const h = await createHarness({ router: 'fallback' });
    h.delegate('first', { message: 'Check Beijing weather' });
    const task = h.ctx.brain.list()[0]!;
    await advance(h, toolRound('x'.repeat(3_000)));
    h.call('delegate_task', 'inc', { task_id: task.id, after: 0 });
    const text = h.resultOf('inc')!;
    expect(text).toContain('最近进展：');
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(2048);
  });

  it('task_id 留空、省略（{}）或空参数都算查询：按本会话在办任务回答，不报参数错误、不建任务', async () => {
    const h = await createHarness({ router: 'fallback' });
    h.delegate('first', { message: 'Check Beijing weather' });
    h.call('delegate_task', 'probe', { task_id: '' });
    expect(h.resultOf('probe')).toContain('还在办');
    h.call('delegate_task', 'empty', {});
    h.call('delegate_task', 'bare', '');
    for (const id of ['empty', 'bare']) {
      expect(h.resultOf(id)).not.toContain('参数错误');
      expect(h.resultOf(id)).toContain('进度和刚才说的一样'); // 同一任务刚问过：中性提示
    }
    expect(h.ctx.brain.list()).toHaveLength(1);
  });

  it('多个并行任务、task_id 是编的：一句话说本会话在办的几件事', async () => {
    const h = await createHarness({ router: new RouterStub(() => json({ route: 'new' })) });
    h.delegate('a', { message: '查明天北京的天气' });
    h.delegate('b', { message: '看看美元汇率' });
    await vi.waitFor(() => expect(h.ctx.brain.list()).toHaveLength(2));
    h.call('delegate_task', 'probe', { task_id: 'task_123' });
    expect(h.resultOf('probe')).toContain('两件事在办：查明天北京的天气');
    expect(h.resultOf('probe')).toContain('看看美元汇率');
  });

  it('文案纯函数：澄清句不叠「确认」前缀；进度句 ≤60 字', () => {
    const base = { kind: 'question' as const, id: 'p', taskId: 't', createdAt: 0, expiresAt: 1, multiple: false, allowFreeText: true };
    expect(clarificationSentence({ ...base, question: '从哪个城市出发？', options: [] })).toBe('先确认一下：从哪个城市出发？直接告诉我就行，屏幕上也能选。');
    expect(clarificationSentence({ ...base, question: '几个人', options: [{ value: 'a', label: '一个' }] })).toBe(
      '先确认一下：几个人？可选：一个。直接告诉我就行，屏幕上也能选。',
    );
    expect(clarificationSentence({ ...base, question: '订票前确认：几个人？', options: [] }).startsWith('订票前确认')).toBe(true);
    const line = speakTaskProgress({ request: 'x', status: 'running', createdAt: 0, pendingQuestion: '问'.repeat(200) });
    expect(Array.from(line).length).toBeLessThanOrEqual(60);
  });

  it('after 形态的「最近进展」每步说动作与结构化要点（≤60 字）：搜索词可念；推理 / 模型文本 / 结果原文 / 网址 / 路径 / 追加指令不念', () => {
    const message = (seq: number, kind: BrainTaskMessage['kind'], content: string, extra: Partial<BrainTaskMessage> = {}): BrainTaskMessage => ({
      seq,
      taskId: 't',
      role: kind === 'tool_result' ? 'tool' : kind === 'control' ? 'user' : 'assistant',
      kind,
      content,
      iteration: 1,
      ts: seq,
      ...extra,
    });
    const progress = (round: number, phase: BrainTaskProgress['phase'], extra: Partial<BrainTaskProgress> = {}): BrainTaskProgress => ({
      round,
      maxRounds: 100,
      phase,
      elapsedMs: 1_000,
      ts: 1,
      ...extra,
    });
    const text = speakProgressUpdates(
      '还在办：第1轮，正在联网搜索，已用5秒。',
      [
        message(1, 'thinking', '内部推理：先排除上海'),
        message(2, 'assistant', '我先查一下 **加粗** https://example.com'),
        message(3, 'tool_call', 'web_search {"query":"天气"}'),
        message(4, 'progress', '第 1/8 轮·正在执行 web_search', { progress: progress(1, 'tool', { tool: 'web_search' }) }),
        message(5, 'tool_result', '[web_search] {"results":[{"url":"https://weather.example.com/beijing"}]} Sunny 25C'),
        message(6, 'control', '【追加指令】改成上海'),
        message(7, 'progress', '第 2/8 轮·正在执行 mcp_fs_read', { progress: progress(2, 'tool', { tool: 'mcp_fs_read' }) }),
        message(8, 'tool_result', '[read_web] /Users/me/notes/file.md'),
      ],
      8,
    );
    const update = text.split('\n')[1]!;
    expect(update).toBe('最近进展：搜索有了结果，开始调用外部工具，刚看完一个网页。');
    expect(Array.from(update).length).toBeLessThanOrEqual(60);
    for (const hidden of ['内部推理', '我先查一下', '加粗', '"query"', '改成上海', 'https://', 'Sunny', '/Users/', 'results', 'mcp_fs_read', 'web_search']) {
      expect(text).not.toContain(hidden);
    }
    // 只给最近 3 步：更早的「开始搜「天气」」也在增量里（搜索词是可以念的白名单参数）
    expect(speakProgressUpdates('还在办', [message(3, 'tool_call', 'web_search {"query":"北京 明天 天气"}')], 3).split('\n')[1]).toBe(
      '最近进展：开始搜「北京 明天 天气」。',
    );
    // 没有可说的结构化进展：说「最近没有新进展」，不拿原文凑
    expect(speakProgressUpdates('还在办', [message(1, 'assistant', 'thinking about it')], 1)).toContain('最近没有新进展');
  });
});

describe('主动进度口播（proactiveProgress=standalone）', () => {
  // 节奏器单测、v4 / v3 整栈与句子内容见 proactive-progress.test.ts；这里只留与提问 / 停止口播交织的那条
  it('整栈：任务一进入 cancelling 就撤掉它的主动进度（用户已听到「停了」，不等 cancelled）；停止中查进度说「正在停止」', async () => {
    const sent: string[] = [];
    const h = await createHarness({
      router: 'fallback',
      interaction: { proactiveProgress: 'standalone', proactiveProgressFirstMs: 0 },
      beforeSession: withStandalone(sent),
    });
    h.delegate('first', { message: '帮我查一下明天北京的天气' });
    await advance(h, toolRound());
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatch(/^【后台进度】「查一下明天北京的天气」还在办：/u);
    const proactive = (h.duplex as unknown as { proactive?: ProactiveProgress }).proactive!;
    const task = h.ctx.brain.list()[0]!;
    const statusAtClear: Array<string | undefined> = [];
    const clearTask = proactive.clearTask.bind(proactive);
    vi.spyOn(proactive, 'clearTask').mockImplementation((taskId: string) => {
      statusAtClear.push(h.ctx.brain.observe(taskId)?.status);
      clearTask(taskId);
    });
    h.ctx.brain.cancel(task.id, { reason: 'user_stop' });
    expect(speakTaskProgress({ request: task.request, status: 'cancelling', createdAt: task.createdAt })).toBe('这个任务正在停止。');
    await vi.waitFor(() => expect(h.ctx.brain.observe(task.id)?.status).toBe('cancelled'));
    expect(statusAtClear[0]).toBe('cancelling');
    expect(proactive.tracked).toBe(0);
    expect(sent).toHaveLength(1);
  });
});
