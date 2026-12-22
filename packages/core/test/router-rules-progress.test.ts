/**
 * 委派路由规则引擎 · 查进度漏判（本机台账 10-14）：任务在跑时用户问「任务执行到哪一步了？」「AI论文和展示环境还在跑吗？」
 * 「任务完成的怎么样？任务完成了吗？你还在吗？」，规则判不出、判定模型又不可用 / 输出不合法时回落成「按追加处理」，
 * 问题被塞进后台任务的 mailbox，前台拿到【忽略】、用户听不到回答。
 * 这里守住三件事：这些说法（单任务 / 点名）有把握地判成 query；带新需求 / 接续指令 / 定时提醒的不当成查询；
 * 含进度词但剥不干净、又看不出新需求的，回落偏向只读的查进度（低把握，hybrid 下仍问模型）。
 */
import { describe, expect, it } from 'vitest';
import { RULE_CONFIDENT, judgeByRules } from '../src/plugins/interaction-bridge/router-rules';
import { decideRoute, fallbackRoute, type RouterInput, type RouterPrompt, type RouterTask } from '../src/plugins/interaction-bridge/delegation-router';

const WEATHER: RouterTask = { id: 'task_weather', request: '查一下北京明天的天气', appends: [], status: '第1轮，正在联网搜索' };
const FLIGHT: RouterTask = { id: 'task_flight', request: '帮我查一下明天去成都的机票', appends: [], status: '在等你回答' };
const PAPER: RouterTask = { id: 'task_paper', request: '写一篇关于AI的论文，并打开它用HTML展示，写完告诉我', appends: [], status: '第3轮，正在写文件' };
const CITY: RouterPrompt = { id: 'prompt_city', taskId: FLIGHT.id, question: '从哪个城市出发？', options: ['北京', '上海'] };

function judge(message: string, tasks: RouterTask[] = [WEATHER], extra: Partial<RouterInput> = {}) {
  return judgeByRules({ tasks, recent: [], ...extra, message });
}

/** 台账里的查进度说法（单个活任务时都该有把握地判 query）。 */
const PROGRESS_QUESTIONS = [
  '任务执行到哪一步了？',
  '任务执行的怎么样了？',
  '执行的怎么样了？这个任务。',
  '任务完成的怎么样了？',
  '那任务完成的怎么样了？',
  '任务进展的怎么样了？',
  '进度怎么样？',
  '任务进度怎么样了？',
  '能看到任务进度吗？',
  '之前的怎么样了呀？',
  '还有多久呀？',
  '大概需要多久呀？',
  '执行多久了？',
  '帮我看一下任务执行的怎么样了。',
  '查的怎么样了？进度怎么样？',
  '还在跑吗？',
  '后台还在弄吗',
  '任务完成的怎么样？任务完成了吗？你还在吗？',
];

/** 带着新需求 / 接续指令 / 新行为的句子：开头像催进度，但不是纯查询。 */
const NOT_PURE_QUERIES = [
  '执行的怎么样了你帮我约一下跟龚健下午三点有一个会议,帮我们两个发起一个会议',
  '怎么样了怎么这么久我已经授权了,你继续',
  '处理的怎么样了这么久的吗我没有看到授权链接。你用卡片再发我一条',
  '进度怎么样呢？定时提醒我呀，大概10秒钟给我一个进度的情况。',
];

describe('规则引擎 · 查进度说法', () => {
  it('单个活任务：台账里的查进度说法都判 query、rule=progress、把握度 ≥ RULE_CONFIDENT', () => {
    for (const tasks of [[WEATHER], [PAPER]]) {
      for (const message of PROGRESS_QUESTIONS) {
        const verdict = judge(message, tasks);
        expect(verdict, message).toMatchObject({ decision: { route: 'query', taskId: tasks[0]!.id }, rule: 'progress' });
        expect(verdict.confidence, message).toBeGreaterThanOrEqual(RULE_CONFIDENT);
      }
    }
  });

  it('多个任务没点名：仍判 query（挑最新的），但把握度压到门槛以下（照 scaled 的口径）', () => {
    for (const message of ['任务执行到哪一步了？', '还在跑吗？', '任务完成的怎么样？任务完成了吗？你还在吗？']) {
      const verdict = judge(message, [WEATHER, FLIGHT]);
      expect(verdict, message).toMatchObject({ decision: { route: 'query', taskId: FLIGHT.id }, rule: 'progress' });
      expect(verdict.confidence, message).toBeLessThan(RULE_CONFIDENT);
    }
  });

  it('点名任务：「AI论文和展示环境还在跑吗」「刚才说的论文弄好了吗」挑中论文任务（多任务时它不是最新的也认）', () => {
    for (const message of ['AI论文和展示环境还在跑吗？', '刚才说的论文弄好了吗？']) {
      expect(judge(message, [PAPER]), message).toMatchObject({ decision: { route: 'query', taskId: PAPER.id }, rule: 'progress' });
      expect(judge(message, [PAPER]).confidence, message).toBeGreaterThanOrEqual(RULE_CONFIDENT);
      const named = judge(message, [PAPER, WEATHER]);
      expect(named, message).toMatchObject({ decision: { route: 'query', taskId: PAPER.id }, rule: 'progress' });
      expect(named.confidence, message).toBeGreaterThanOrEqual(RULE_CONFIDENT);
    }
    // 只截到台账前半句的任务原文也认
    const truncated: RouterTask = { ...PAPER, request: '写一篇关于AI的论文，并打开它用HTML展示' };
    expect(judge('AI论文和展示环境还在跑吗？', [truncated]).decision).toEqual({ route: 'query', taskId: PAPER.id });
  });

  it('「多久」家族：出行类任务下不带「还」的「大概要多久」多半问行程时长——按追问、低把握（不判 progress）；带「还」的照旧查进度', () => {
    const train: RouterTask = { id: 'task_train', request: '查一下明天北京到上海的高铁票', appends: [] };
    const route: RouterTask = { id: 'task_route', request: '帮我查一下从望京到国贸怎么走', appends: [] };
    const lottery: RouterTask = { id: 'task_lottery', request: '帮我做一个抽奖页面，写好用浏览器打开', appends: [] };
    for (const [message, tasks] of [
      ['坐高铁大概要多久', [train]],
      ['大概要多久', [train]],
      ['大概需要多久呀？', [FLIGHT]],
      ['估计多久', [route]],
      ['大概需要多久呀？', [lottery, train]], // 任一活任务是出行类就让给追问
    ] as const) {
      const verdict = judge(message, [...tasks]);
      expect(verdict.rule, message).not.toBe('progress');
      expect(verdict.confidence, message).toBeLessThanOrEqual(0.65);
      expect(verdict.decision, message).toEqual({ route: 'append', taskId: tasks.at(-1)!.id });
    }
    expect(judge('坐高铁大概要多久', [train]).rule).toBe('followup');
    // 后台在等回答时也不当成回答（它是个问题）
    expect(judge('大概要多久', [FLIGHT], { prompt: CITY }).decision.route).not.toBe('answer');
    // 非出行任务（写页面、写论文）下照旧是有把握的查进度
    for (const tasks of [[lottery], [PAPER]]) {
      expect(judge('大概需要多久呀？', tasks)).toMatchObject({ decision: { route: 'query', taskId: tasks[0]!.id }, confidence: 0.92, rule: 'progress' });
    }
    // 明确指进度的说法在出行类任务下保持原判定（改前即 query 0.92）
    for (const message of ['还要多久', '还得多久', '还需要多久', '大概还要多久', '多久能好', '执行多久了']) {
      expect(judge(message, [train]), message).toMatchObject({ decision: { route: 'query', taskId: train.id }, confidence: 0.92, rule: 'progress' });
    }
  });

  it('带新需求 / 接续指令 / 定时提醒的不是查询：既不判 progress，也不落进低把握 query', () => {
    for (const tasks of [[WEATHER], [PAPER], [WEATHER, PAPER]]) {
      for (const message of NOT_PURE_QUERIES) {
        const verdict = judge(message, tasks);
        expect(verdict.decision.route, message).not.toBe('query');
        expect(['progress', 'progress-loose'], message).not.toContain(verdict.rule);
      }
    }
    // 「你继续」是接续指令：按追加交给任务（不是查询）
    expect(judge('怎么样了怎么这么久我已经授权了,你继续', [PAPER]).decision).toEqual({ route: 'append', taskId: PAPER.id });
    // 后台在等回答时同样不当查询
    for (const message of NOT_PURE_QUERIES) {
      expect(judge(message, [WEATHER, FLIGHT], { prompt: CITY }).decision.route, message).not.toBe('query');
    }
  });

  it('查天气任务下改条件 / 追问照旧追加：「上海怎么样」「那明天呢」', () => {
    expect(judge('上海怎么样').decision).toEqual({ route: 'append', taskId: WEATHER.id });
    expect(judge('那明天呢')).toMatchObject({ decision: { route: 'append', taskId: WEATHER.id }, rule: 'append-marker' });
    // 带了改条件 / 新需求标记 / 请求动作的催问也不是纯查进度
    expect(judge('改成上海，查到了吗').rule).toBe('append-marker');
    expect(['progress', 'progress-loose']).not.toContain(judge('另外北京的查到了吗').rule);
    expect(['progress', 'progress-loose']).not.toContain(judge('查一下上海天气，好了吗').rule);
  });

  it('既有类别照旧：待答提问的选项 / 短答、取消类短句不被查进度抢走', () => {
    expect(judge('从北京走', [FLIGHT], { prompt: CITY })).toMatchObject({ decision: { route: 'answer', promptId: CITY.id }, rule: 'answer-option' });
    expect(judge('上海吧', [WEATHER, FLIGHT], { prompt: { ...CITY, options: [] } })).toMatchObject({ decision: { route: 'answer' }, rule: 'answer-short' });
    const yesNo: RouterPrompt = { id: 'prompt_hotel', taskId: FLIGHT.id, question: '要不要顺便订酒店？', options: [] };
    expect(judge('不用了', [FLIGHT], { prompt: yesNo }).rule).toBe('answer-yes-no');
    expect(judge('算了不用查了')).toMatchObject({ decision: { route: 'cancel', taskId: WEATHER.id }, rule: 'cancel' });
    expect(judge('别查了', [PAPER])).toMatchObject({ decision: { route: 'cancel', taskId: PAPER.id }, rule: 'cancel' });
    // 后台在等回答时问进度：照旧回进度话（多任务靠猜目标，把握度低）
    expect(judge('任务执行到哪一步了？', [WEATHER, FLIGHT], { prompt: CITY }).decision).toEqual({ route: 'query', taskId: FLIGHT.id });
  });
});

describe('规则引擎 · 含进度词但剥不干净的回落', () => {
  it('看不出新需求：低把握 query（rule=progress-loose，0.6–0.7，hybrid 下仍交给模型）', () => {
    const single = judge('好了没啊大哥');
    expect(single).toMatchObject({ decision: { route: 'query', taskId: WEATHER.id }, rule: 'progress-loose' });
    expect(single.confidence).toBeGreaterThanOrEqual(0.6);
    expect(single.confidence).toBeLessThan(RULE_CONFIDENT);
    // 多任务没点名：挑最新的，把握度再低一点
    const latest = judge('好了没啊大哥', [WEATHER, FLIGHT]);
    expect(latest).toMatchObject({ decision: { route: 'query', taskId: FLIGHT.id }, rule: 'progress-loose' });
    expect(latest.confidence).toBeLessThanOrEqual(single.confidence);
  });

  it('路由层：有把握的直接按规则回进度（不发请求）；判定模型输出不合法 / 失败 / 不可用时回落只读的查进度，而带接续指令的回落追加', async () => {
    let calls = 0;
    const garbage = async () => {
      calls += 1;
      return '我觉得应该追加';
    };
    const single = (message: string): RouterInput => ({ tasks: [PAPER], recent: [], message });
    await expect(decideRoute(single('任务执行到哪一步了？'), garbage, 'hybrid')).resolves.toMatchObject({ via: 'rule', decision: { route: 'query' } });
    expect(calls).toBe(0);
    await expect(decideRoute(single('好了没啊大哥'), garbage, 'hybrid')).resolves.toMatchObject({
      via: 'fallback',
      decision: { route: 'query', taskId: PAPER.id },
      rules: { rule: 'progress-loose' },
    });
    expect(calls).toBe(1);
    await expect(decideRoute(single('好了没啊大哥'), async () => { throw new Error('boom'); }, 'hybrid')).resolves.toMatchObject({ via: 'fallback', decision: { route: 'query' } });
    await expect(decideRoute(single('好了没啊大哥'), undefined, 'hybrid')).resolves.toMatchObject({ via: 'fallback', decision: { route: 'query' } });
    expect(fallbackRoute(single('怎么样了怎么这么久我已经授权了,你继续'), '超时').decision).toEqual({ route: 'append', taskId: PAPER.id });
  });
});
