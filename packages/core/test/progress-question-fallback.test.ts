/**
 * 进度提问兜底（progress-question.ts + interaction-bridge 接线）与前台查进度留痕：
 * - 纯逻辑：兜底范围（在办 / 120 s 内刚结束 / 别的会话与子任务不算）、规则判定（query + progress）、窗口状态机（开窗 / 撤窗 / 重判 / 回看）；
 * - 整栈（真实 bridge + brain，桩 LLM，桩录音转写与 wire 台账）：用户语音定稿「进度怎么样了」+ 活任务 + 4 s 内前台没调工具 →
 *   standalone 可用时送一条通知（真实进度）+ wire 备注 + 任务 control 行；窗口内前台调了 delegate_task → 不补报；
 *   v3 / 开关关 → 只留痕；没有任务 → 什么都不做；任务 60 s 前刚结束 → 补报「已经办完了…」；
 * - 查询形态 / 路由 query：各在任务上留一行 control + wire 备注 progress_query。
 * 测试里的进度提问只用当前规则已能识别的说法（「进度怎么样了」「好了没」「查到了吗」）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'cordis';
import type { O5ClientEvent } from '@cpmo/protocol';
import {
  PROGRESS_QUESTION_RECENT_END_MS,
  PROGRESS_QUESTION_WINDOW_MS,
  ProgressQuestionWatch,
  judgeProgressQuestion,
  progressQuestionScope,
  type ProgressQuestion,
  type ProgressQuestionTaskLike,
} from '../src/plugins/interaction-bridge/progress-question';
import type { RouterInput } from '../src/plugins/interaction-bridge/delegation-router';
import { cleanupHarnesses, createHarness, final } from './delegation-harness';

const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';

afterEach(async () => {
  vi.useRealTimers();
  await cleanupHarnesses();
});

// ─────────────────────────────────────────────────────────────
// 纯逻辑
// ─────────────────────────────────────────────────────────────

const task = (id: string, status: string, updatedAt: number, extra: Partial<ProgressQuestionTaskLike> = {}): ProgressQuestionTaskLike => ({
  id,
  request: '帮我查一下明天北京的天气',
  status,
  sessionId: 's1',
  createdAt: 1_000,
  updatedAt,
  ...extra,
});

const input = (message: string, tasks: RouterInput['tasks'] = []): RouterInput => ({ tasks, recent: [], message });

describe('progressQuestionScope：兜底范围', () => {
  const now = 1_000_000;

  it('有在办的顶层任务 → 只看在办（创建序）；子任务 / 别的会话不算', () => {
    const scope = progressQuestionScope(
      [
        task('b', 'running', now, { createdAt: 2_000 }),
        task('a', 'waiting_tool', now, { createdAt: 1_000 }),
        task('child', 'running', now, { parentTaskId: 'a' }),
        task('other', 'running', now, { sessionId: 's2' }),
        task('old', 'done', now - 1_000),
      ],
      's1',
      now,
    );
    expect(scope?.active.map((item) => item.id)).toEqual(['a', 'b']);
    expect(scope?.ended).toBeUndefined();
  });

  it('没有在办：最近一个顶层任务 120 s 内刚结束 → ended；更早结束 / 没有会话号 → undefined', () => {
    const recent = progressQuestionScope([task('x', 'done', now - 90_000), task('y', 'failed', now - 60_000)], 's1', now);
    expect(recent).toEqual({ active: [], ended: expect.objectContaining({ id: 'y' }) });
    expect(progressQuestionScope([task('x', 'done', now - PROGRESS_QUESTION_RECENT_END_MS - 1)], 's1', now)).toBeUndefined();
    expect(progressQuestionScope([task('x', 'running', now)], undefined, now)).toBeUndefined();
    expect(progressQuestionScope([], 's1', now)).toBeUndefined();
  });
});

describe('judgeProgressQuestion：规则引擎 query + progress', () => {
  const active = [{ id: 'task_1', request: '帮我查一下明天北京的天气', appends: [] }];

  it('有活任务时「进度怎么样了」「好了没」是进度提问；新需求 / 闲聊不是', () => {
    const scope = { active: [task('task_1', 'running', 0)] };
    expect(judgeProgressQuestion(input('进度怎么样了', active), scope, 5)).toMatchObject({ taskId: 'task_1', text: '进度怎么样了', askedAt: 5 });
    expect(judgeProgressQuestion(input('好了没', active), scope, 5)?.confidence).toBeGreaterThanOrEqual(0.6);
    expect(judgeProgressQuestion(input('顺便帮我订一张去上海的机票', active), scope, 5)).toBeUndefined();
    expect(judgeProgressQuestion(input('今天几号来着', active), scope, 5)).toBeUndefined();
  });

  it('没有在办任务：把刚结束的那个垫进去判（规则对「没有活任务」一律判 new）；没有范围不判', () => {
    const ended = task('task_done', 'done', 0);
    expect(judgeProgressQuestion(input('好了没'), { active: [], ended }, 5)).toMatchObject({ taskId: 'task_done' });
    expect(judgeProgressQuestion(input('好了没'), undefined, 5)).toBeUndefined();
  });
});

describe('ProgressQuestionWatch：窗口状态机', () => {
  const question = (text: string, askedAt = 0): ProgressQuestion => ({ text, taskId: 't', confidence: 0.92, reason: '查进度', askedAt });

  it('开窗 → 4 s 到期回调一次；窗口内前台调了 delegate_task → 撤窗不回调', () => {
    vi.useFakeTimers();
    const expired: ProgressQuestion[] = [];
    const watch = new ProgressQuestionWatch({ onExpire: (item) => expired.push(item) });
    vi.advanceTimersByTime(10_000); // 离构造时刻足够远，不落在回看窗里
    expect(watch.ask(question('进度怎么样了'))).toBe('armed');
    vi.advanceTimersByTime(PROGRESS_QUESTION_WINDOW_MS - 1);
    expect(expired).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(expired.map((item) => item.text)).toEqual(['进度怎么样了']);

    expect(watch.ask(question('好了没'))).toBe('armed');
    vi.advanceTimersByTime(2_000);
    expect(watch.frontendQueried()?.text).toBe('好了没');
    vi.advanceTimersByTime(10_000);
    expect(expired).toHaveLength(1);
  });

  it('窗口内又来一句：是进度提问就重开窗（从新句子算 4 s），不是就撤；clear 清计时器', () => {
    vi.useFakeTimers();
    const expired: string[] = [];
    const watch = new ProgressQuestionWatch({ onExpire: (item) => expired.push(item.text), lookbackMs: 0 });
    watch.ask(question('进度怎么样了'));
    vi.advanceTimersByTime(2_000);
    watch.ask(question('好了没'));
    vi.advanceTimersByTime(3_000);
    expect(expired).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect(expired).toEqual(['好了没']);

    watch.ask(question('进度怎么样了'));
    vi.advanceTimersByTime(1_000);
    expect(watch.ask(undefined)).toBe('cleared');
    watch.ask(question('好了没'));
    watch.clear();
    vi.advanceTimersByTime(10_000);
    expect(expired).toEqual(['好了没']);
    expect(watch.pending).toBeUndefined();
  });

  it('定稿前 3 s 内前台已调过 delegate_task（前台听音频比本机定稿快）→ 不开窗', () => {
    vi.useFakeTimers();
    const expired: string[] = [];
    const watch = new ProgressQuestionWatch({ onExpire: (item) => expired.push(item.text) });
    vi.advanceTimersByTime(10_000);
    watch.frontendQueried();
    vi.advanceTimersByTime(1_500);
    expect(watch.ask(question('进度怎么样了'))).toBe('queried');
    vi.advanceTimersByTime(10_000);
    expect(expired).toEqual([]);
    expect(watch.ask(question('好了没'))).toBe('armed');
  });

  it('到期回调抛错不反噬（旁路纪律）', () => {
    vi.useFakeTimers();
    const watch = new ProgressQuestionWatch({ onExpire: () => { throw new Error('boom'); }, lookbackMs: 0 });
    watch.ask(question('进度怎么样了'));
    expect(() => vi.advanceTimersByTime(PROGRESS_QUESTION_WINDOW_MS)).not.toThrow();
    expect(watch.pending).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────
// 整栈：真实 bridge + brain；桩录音转写（onUserTranscript）与 wire 台账
// ─────────────────────────────────────────────────────────────

type Standalone = Extract<O5ClientEvent, { type: 'input.standalone' }>;
const standalones = (events: readonly O5ClientEvent[]) => events.filter((event): event is Standalone => event.type === 'input.standalone');

interface TranscriptLike {
  sessionId: string;
  text: string;
  ts: number;
}

/**
 * 起会话：会话开始前桩上录音转写（拿到 onUserTranscript 订阅，say() 模拟用户语音定稿）与 wire 台账（收 bridge.* 备注）；
 * dialect=v4（默认）把方言切到 semantic-v4 并打开总开关（textChannelSupported=true）；v3 = 显式钉 semantic-v3，总开关开着也不支持。
 */
async function setup(options: { dialect?: 'v4' | 'v3'; interaction?: Record<string, unknown> } = {}) {
  const transcripts = new Set<(event: TranscriptLike) => void>();
  const wire: Array<Record<string, unknown>> = [];
  const noop = () => {};
  const h = await createHarness({
    ...(options.interaction !== undefined ? { interaction: options.interaction } : {}),
    beforeSession: (ctx) => {
      ctx.provide('recording', {
        onUserTranscript: (handler: (event: TranscriptLike) => void) => {
          transcripts.add(handler);
          return () => transcripts.delete(handler);
        },
        feedUserAudio: noop,
        noteUnit: noop,
        endSession: noop,
        endAssistantTurn: noop,
        feedAssistantText: noop,
        feedAssistantAudio: noop,
        flushForHandoff: async () => {},
        drainTranscripts: async () => {},
      } as unknown as Context['recording']);
      ctx.provide('wireLedger', {
        record: (entry: { payload: Record<string, unknown> }) => wire.push(entry.payload),
        beginGeneration: noop,
        forgetSessions: noop,
      } as unknown as Context['wireLedger']);
      if ((options.dialect ?? 'v4') === 'v4') {
        ctx.configCenter.set('o5-adapter', 'dialect', 'semantic-v4');
        ctx.configCenter.set('o5-adapter', 'systemRefAudioPath', BUILTIN);
        ctx.configCenter.set('o5-adapter', 'ttsPromptAudioPath', BUILTIN);
      } else {
        // 缺省方言已改为 semantic-v5（支持 standalone）：v3 档必须显式钉住，否则测不到「方言不支持文本通道」
        ctx.configCenter.set('o5-adapter', 'dialect', 'semantic-v3');
      }
      ctx.configCenter.set('o5-adapter', 'standaloneEnabled', true);
    },
  });
  const say = (text: string) => {
    for (const handler of [...transcripts]) handler({ sessionId: h.sessionId, text, ts: Date.now() });
  };
  const notes = (type: string) => wire.filter((payload) => payload.type === `bridge.${type}`);
  const controls = (taskId: string) => (h.ctx.brain.messages(taskId, 0) ?? []).filter((m) => m.kind === 'control').map((m) => m.content);
  const startTask = async (id = 'tc_000001', message = '帮我查一下明天北京的天气') => {
    const before = h.llm.pending;
    h.delegate(id, { message });
    await vi.waitFor(() => expect(h.llm.pending).toBe(before + 1));
    return h.ctx.brain.list().find((item) => item.request.includes(message.replace(/^帮我/u, '')))!;
  };
  return { ...h, say, notes, controls, startTask };
}

/** 换成假时钟（只假 setTimeout / Date；setImmediate 照真，tick 照常），并把时钟拨过委派调用的回看窗。 */
function fakeClock(skipMs = 5_000): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(Date.now() + skipMs);
}

describe('进度提问兜底 · 整栈', () => {
  it('v4：用户定稿「进度怎么样了」+ 活任务 + 4 s 内前台没调工具 → 一条通知（真实进度）+ wire 备注 + 任务 control 行；紧跟的查询回「和刚才一样」', async () => {
    const h = await setup();
    const task = await h.startTask();
    fakeClock();
    h.say('进度怎么样了');
    vi.advanceTimersByTime(PROGRESS_QUESTION_WINDOW_MS - 1);
    expect(standalones(h.outbound)).toEqual([]);
    vi.advanceTimersByTime(1);
    const sent = standalones(h.outbound);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: 'input.standalone', origin: 'notice' });
    expect(sent[0]!.text).toMatch(/^【后台进度】还在办：.+，已用9秒。$/u); // 拨过回看窗 5 s + 窗口 4 s：真实用时
    expect(Array.from(sent[0]!.text).length).toBeLessThanOrEqual(60);
    expect(h.notes('progress_question_unqueried')).toEqual([
      expect.objectContaining({ text: '进度怎么样了', taskIds: [task.id], spoken: true, outcome: 'spoken', line: expect.stringMatching(/^还在办/u) }),
    ]);
    expect(h.controls(task.id).filter((line) => line.startsWith('进度兜底'))).toEqual([
      expect.stringMatching(/^进度兜底补报：还在办：/u),
    ]);
    // 补报已经递给前台：紧跟着的前台查询按节流口径回「和刚才说的一样」
    h.delegate('tc_after', {});
    await vi.waitFor(() => expect(h.resultOf('tc_after')).toBeDefined());
    expect(h.resultOf('tc_after')).toContain('进度和刚才说的一样');
  });

  it('同上，但 +2 s 时前台调了 delegate_task（查询形态）→ 不补报，只有查询形态那一行留痕', async () => {
    const h = await setup();
    const task = await h.startTask();
    fakeClock();
    h.say('进度怎么样了');
    vi.advanceTimersByTime(2_000);
    h.delegate('tc_query', {});
    vi.advanceTimersByTime(PROGRESS_QUESTION_WINDOW_MS * 2);
    await vi.waitFor(() => expect(h.resultOf('tc_query')).toBeDefined());
    expect(standalones(h.outbound)).toEqual([]);
    expect(h.notes('progress_question_unqueried')).toEqual([]);
    expect(h.controls(task.id).filter((line) => line.includes('前台'))).toEqual([expect.stringMatching(/^前台查进度（查询形态）：还在办/u)]);
  });

  it('方言不支持 standalone（v3，总开关开着）→ 只留痕不送', async () => {
    const h = await setup({ dialect: 'v3' });
    const task = await h.startTask();
    fakeClock();
    h.say('好了没');
    vi.advanceTimersByTime(PROGRESS_QUESTION_WINDOW_MS);
    expect(standalones(h.outbound)).toEqual([]);
    expect(h.notes('progress_question_unqueried')).toEqual([expect.objectContaining({ spoken: false, outcome: 'unsupported', taskIds: [task.id] })]);
    expect(h.controls(task.id)).toContainEqual(expect.stringMatching(/^进度兜底（语音通道不支持，仅记录）：还在办/u));
  });

  it('开关 noticeOnUnqueriedProgress=false（v4）→ 只留痕不送', async () => {
    const h = await setup({ interaction: { noticeOnUnqueriedProgress: false } });
    const task = await h.startTask();
    fakeClock();
    h.say('进度怎么样了');
    vi.advanceTimersByTime(PROGRESS_QUESTION_WINDOW_MS);
    expect(standalones(h.outbound)).toEqual([]);
    expect(h.notes('progress_question_unqueried')).toEqual([expect.objectContaining({ spoken: false, outcome: 'disabled' })]);
    expect(h.controls(task.id)).toContainEqual(expect.stringMatching(/^进度兜底（补报开关已关，仅记录）：/u));
  });

  it('没有任务 → 什么都不做；不是进度提问 / 键入文字 → 不开窗', async () => {
    const h = await setup();
    fakeClock();
    h.say('进度怎么样了');
    vi.advanceTimersByTime(PROGRESS_QUESTION_WINDOW_MS * 2);
    expect(standalones(h.outbound)).toEqual([]);
    expect(h.notes('progress_question_unqueried')).toEqual([]);
    vi.useRealTimers();

    await h.startTask();
    fakeClock();
    h.say('今天天气不错啊');
    h.duplex.handleClientMessage({ type: 'text.input', text: '进度怎么样了' });
    vi.advanceTimersByTime(PROGRESS_QUESTION_WINDOW_MS * 2);
    expect(h.notes('progress_question_unqueried')).toEqual([]);
    expect(standalones(h.outbound).filter((event) => event.origin === 'notice')).toEqual([]);
  });

  it('任务 60 s 前刚结束 → 补报「已经办完了：…」；结束超过 120 s → 不管', async () => {
    const h = await setup();
    const task = await h.startTask();
    h.llm.release(final('明天北京晴，最高 26 度。'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(1));
    fakeClock(60_000);
    h.say('好了没');
    vi.advanceTimersByTime(PROGRESS_QUESTION_WINDOW_MS);
    expect(standalones(h.outbound).map((event) => event.text)).toEqual(['【后台进度】已经办完了：明天北京晴，最高 26 度。']);
    expect(h.controls(task.id)).toContainEqual('进度兜底补报：已经办完了：明天北京晴，最高 26 度。');

    vi.setSystemTime(Date.now() + PROGRESS_QUESTION_RECENT_END_MS);
    h.say('好了没');
    vi.advanceTimersByTime(PROGRESS_QUESTION_WINDOW_MS * 2);
    expect(standalones(h.outbound)).toHaveLength(1);
    expect(h.notes('progress_question_unqueried')).toHaveLength(1);
  });

  it('提问前 1 s 任务结论刚回填给前台（模型正在念）→ 不补报，只留痕 outcome=answered', async () => {
    const h = await setup();
    const task = await h.startTask();
    fakeClock(); // 委派调用已在回看窗之外，只有回填是刚到的
    h.llm.release(final('明天北京晴，最高 26 度。'));
    await vi.waitFor(() => expect(h.results()).toHaveLength(1));
    vi.advanceTimersByTime(1_000);
    h.say('好了没');
    vi.advanceTimersByTime(PROGRESS_QUESTION_WINDOW_MS);
    expect(standalones(h.outbound)).toEqual([]);
    expect(h.notes('progress_question_unqueried')).toEqual([expect.objectContaining({ outcome: 'answered', spoken: false })]);
    expect(h.controls(task.id)).toContainEqual('进度兜底（前台刚收到回填，不再重复）：已经办完了：明天北京晴，最高 26 度。');
  });

  it('同样的进度 10 s 内刚经查询回填给过前台 → 不再递（不说「和刚才一样」），只留痕', async () => {
    const h = await setup();
    const task = await h.startTask();
    h.delegate('tc_query', {});
    await vi.waitFor(() => expect(h.resultOf('tc_query')).toBeDefined());
    fakeClock(5_000);
    h.say('进度怎么样了');
    vi.advanceTimersByTime(PROGRESS_QUESTION_WINDOW_MS);
    expect(standalones(h.outbound)).toEqual([]);
    expect(h.notes('progress_question_unqueried')).toEqual([expect.objectContaining({ outcome: 'repeated', spoken: false })]);
    expect(h.controls(task.id)).toContainEqual(expect.stringMatching(/^进度兜底（同内容刚递给过前台，不再重复）：还在办/u));
  });
});

describe('前台查进度留痕（每问一行）', () => {
  it('查询形态：被说到的任务上一行「前台查进度（查询形态）：…」+ wire 备注 progress_query(via=query_form)', async () => {
    const h = await setup();
    const task = await h.startTask();
    h.delegate('tc_query', { task_id: task.id });
    await vi.waitFor(() => expect(h.resultOf('tc_query')).toBeDefined());
    expect(h.controls(task.id)).toEqual([expect.stringMatching(/^前台查进度（查询形态）：还在办：/u)]);
    expect(h.notes('progress_query')).toEqual([
      expect.objectContaining({ toolCallId: 'tc_query', via: 'query_form', taskIds: [task.id], text: expect.stringMatching(/还在办/u) }),
    ]);
  });

  it('查询形态、会话级（两件事在办、不带 task_id）：合并句挂到两个任务上各一行', async () => {
    const h = await setup();
    const weather = await h.startTask();
    const stock = await h.startTask('tc_000002', '另外帮我查一下茅台的股价');
    expect(stock).toBeDefined();
    h.delegate('tc_query', {});
    await vi.waitFor(() => expect(h.resultOf('tc_query')).toBeDefined());
    for (const id of [weather.id, stock.id]) {
      expect(h.controls(id).filter((line) => line.startsWith('前台查进度'))).toEqual([expect.stringMatching(/^前台查进度（查询形态）：两件事在办：/u)]);
    }
    expect(h.notes('progress_query')).toEqual([expect.objectContaining({ via: 'query_form', taskIds: [weather.id, stock.id] })]);
  });

  it('路由判成 query：路由留痕与进度句合成一行「前台查进度（路由判定）：<进度句>——<理由>（规则判定…）」+ wire 备注 via=router', async () => {
    const h = await setup();
    const task = await h.startTask();
    h.delegate('tc_route', { message: '查到了吗' });
    await vi.waitFor(() => expect(h.resultOf('tc_route')).toBeDefined());
    const lines = h.controls(task.id);
    expect(lines).toEqual([expect.stringMatching(/^前台查进度（路由判定）：还在办：.*——查进度 \/ 催促（规则判定，把握 0\.92）$/u)]);
    expect(lines.some((line) => line.startsWith('路由：'))).toBe(false);
    expect(h.notes('progress_query')).toEqual([
      expect.objectContaining({ toolCallId: 'tc_route', via: 'router', taskIds: [task.id], text: expect.stringMatching(/还在办/u) }),
    ]);
    expect(h.notes('route')).toEqual([expect.objectContaining({ toolCallId: 'tc_route', route: 'query' })]);
  });
});
