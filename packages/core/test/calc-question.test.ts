/**
 * 算式提问兜底（calc-question.ts + interaction-bridge 接线）：
 * - 纯逻辑：中文 / 阿拉伯数字解析、整句算式判定（截图里的两句要认，春节 / 陈述 / 百分比 / 三个数不认）、口播找数与答对判定、计算声称；
 * - 状态机（桩宿主 + 假时钟）：没调 → 算 → 等说完 → 答错 / 没答补报、答对只留痕；窗口内 / 定稿前调了 calculate 或 delegate_task 不管；
 *   用户接着说下一句作废；计算器没算出来只留痕；「算出来了」没着落留痕、每来一回只记一次；
 * - 整栈（真实 bridge + brain + calculate worker，桩录音转写与 wire 台账）：截图第一问（前台把 2512 听成 512、说「算出来了…一百六十万」）
 *   → v4 补报「【计算结果】3125×2512=7850000」+ 两条 wire 备注；v3 只留痕；前台自己调了 calculate 不补报。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'cordis';
import type { O5ClientEvent } from '@cpmo/protocol';
import {
  CALC_CLAIM_RECENT_MS,
  CALC_QUESTION_LOOKBACK_MS,
  CALC_QUESTION_QUIET_MS,
  CALC_QUESTION_SETTLE_CAP_MS,
  CALC_QUESTION_WINDOW_MS,
  CalcQuestionWatch,
  calcNoticeText,
  shownResult,
  spokeQuestionOperands,
  spokenNumberTokens,
  calculationCoversQuestion,
  calculationExpression,
  classifyAnswer,
  extractSpokenNumbers,
  findCalcClaim,
  numberMatchesResult,
  parseArabicNumber,
  parseArithmeticQuestion,
  parseChineseNumber,
  type CalcDelivery,
  type CalcQuestionHost,
} from '../src/plugins/interaction-bridge/calc-question';
import { cleanupHarnesses, createHarness } from './delegation-harness';

afterEach(async () => {
  vi.useRealTimers();
  await cleanupHarnesses();
});

// 同事截图里的原话（2026-10-15「cpm-harness 构造场景体验反馈 · 计算器调用」）
const Q1 = '帮我计算一下3125乘以2512是多少?';
const Q2 = '再帮我算一下0.185乘以512是多少?';
const Q3 = '来帮我看一下距离呃今年春节还有多少天。';
const A1 = '好，我算一下三千一百二十五乘五百一十二。算出来了，三千一百二十五乘五百一十二等于一百六十万。';
const A2 = '好，我算一下零点一八五乘五百一十二。零点一八五乘五百一十二等于九十四点七二。';

describe('数字解析', () => {
  it.each([
    ['三千一百二十五', '3125'],
    ['两千五百一十二', '2512'],
    ['一百六十万', '1600000'],
    ['七百八十五万', '7850000'],
    ['零点一八五', '0.185'],
    ['九十四点七二', '94.72'],
    ['十二', '12'],
    ['一百零八', '108'],
    ['一千零十', '1010'],
    ['两千五', '2500'],
    ['一百二', '120'],
    ['三万二', '32000'],
    ['一亿两千万', '120000000'],
    ['二零二六', '2026'],
    ['负三', '-3'],
  ])('中文 %s = %s', (text, value) => {
    expect(parseChineseNumber(text)).toBe(value);
  });

  it('不是数的中文串不认（「万一」「一点」「三五百」）；阿拉伯数字认千分位与万 / 亿后缀', () => {
    for (const text of ['万一', '一点', '三五百', '百', '点五']) expect(parseChineseNumber(text), text).toBeUndefined();
    expect(parseArabicNumber('3,125')).toBe('3125');
    expect(parseArabicNumber('1.5万')).toBe('15000');
    expect(parseArabicNumber('0.500')).toBe('0.5');
    expect(parseArabicNumber('-2')).toBe('-2');
    expect(parseArabicNumber('3,12')).toBeUndefined();
  });

  it('口播里找数：单个「一 / 两 / 十」（一下、两个、十分）不算；中阿混说都认', () => {
    expect(extractSpokenNumbers(A1)).toEqual(['3125', '512', '3125', '512', '1600000']);
    expect(extractSpokenNumbers('等一下，我给你两个结果：3125乘2512是785万，十分准确')).toEqual(['3125', '2512', '7850000']);
  });

  it('答对判定：数值相等；说的数带小数且位数少时按四舍五入比；整数不容差', () => {
    expect(numberMatchesResult('7850000', '7850000')).toBe(true);
    expect(numberMatchesResult('3.33', '3.333333333333')).toBe(true);
    expect(numberMatchesResult('3.34', '3.333333333333')).toBe(false);
    expect(numberMatchesResult('95', '94.72')).toBe(false);
    expect(numberMatchesResult('1600000', '7850000')).toBe(false);
  });
});

describe('算式提问判定', () => {
  it('截图前两问是算式提问，第三问（春节）不是', () => {
    expect(parseArithmeticQuestion(Q1)).toEqual({
      text: Q1,
      left: '3125',
      right: '2512',
      operator: '*',
      expression: '3125 * 2512',
      display: '3125×2512',
    });
    expect(parseArithmeticQuestion(Q2)).toMatchObject({ expression: '0.185 * 512', display: '0.185×512' });
    expect(parseArithmeticQuestion(Q3)).toBeUndefined();
  });

  it.each([
    ['三千一百二十五乘以两千五百一十二等于多少', '3125 * 2512'],
    ['你帮我算一下 3 加 5', '3 + 5'],
    ['那你算算三乘四', '3 * 4'],
    ['100除以8是多少', '100 / 8'],
    ['一百减去负三等于几', '100 - -3'],
    ['1.5万乘12是多少', '15000 * 12'],
    ['两千五乘以三是多少', '2500 * 3'],
    ['3125乘2512？', '3125 * 2512'],
    ['３１２５×２５１２＝？', '3125 * 2512'],
    ['帮我算一下呃12乘13', '12 * 13'],
    ['帮我算一下，3125乘以2512是多少？', '3125 * 2512'],
    ['请问3125乘2512等于多少', '3125 * 2512'],
    ['3加5等于几吧', '3 + 5'],
  ])('认：%s → %s', (text, expression) => {
    expect(parseArithmeticQuestion(text)?.expression).toBe(expression);
  });

  it.each([
    '3125乘2512', // 没有「算」、没有问法也没有问号：可能只是在陈述
    '这个房间是3乘4米',
    '帮我查一下3加1套餐多少钱',
    '100除8是多少', // 「除」单说有歧义
    '算一下百分之十五乘200',
    '2的10次方是多少',
    '1+2+3等于几',
    '今天天气不错',
  ])('不认：%s', (text) => {
    expect(parseArithmeticQuestion(text)).toBeUndefined();
  });

  it('前台答得怎么样：截图第一问答错（2512 听成 512）、第二问答对；只复述了题目算没答', () => {
    const q1 = parseArithmeticQuestion(Q1)!;
    expect(classifyAnswer(extractSpokenNumbers(A1), q1, '7850000')).toBe('wrong');
    expect(classifyAnswer(extractSpokenNumbers(A2), parseArithmeticQuestion(Q2)!, '94.72')).toBe('correct');
    expect(classifyAnswer(extractSpokenNumbers('好，我算一下三千一百二十五乘两千五百一十二'), q1, '7850000')).toBe('unanswered');
    expect(classifyAnswer(extractSpokenNumbers('等于七百八十五万'), q1, '7850000')).toBe('correct');
  });

  it('计算声称：「算出来了」「计算出了点问题」是说算过，「还在算」是说正在算，「我算一下」不算声称', () => {
    expect(findCalcClaim(A1)).toEqual({ kind: 'done', phrase: '算出来了' });
    expect(findCalcClaim('刚才计算出了点问题，我换个方式再算一次。')).toEqual({ kind: 'done', phrase: '计算出了点问题' });
    expect(findCalcClaim('还在算，稍等一下。')).toEqual({ kind: 'in_progress', phrase: '还在算' });
    expect(findCalcClaim('好，我算一下距离今年春节还有多少天。')).toBeUndefined();
  });

  it('前台 calculate 算的是不是这道题：两个数（按绝对值）都在、运算相同才算', () => {
    const q1 = parseArithmeticQuestion(Q1)!;
    expect(calculationExpression('{"expression":"3125*512"}')).toBe('3125*512');
    expect(calculationExpression('not json')).toBeUndefined();
    expect(calculationCoversQuestion('3125 * 2512', q1)).toBe(true);
    expect(calculationCoversQuestion('Decimal("3125.0")*2512', q1)).toBe(true);
    expect(calculationCoversQuestion('3125*512', q1)).toBe(false);
    expect(calculationCoversQuestion('3125+2512', q1)).toBe(false);
    expect(calculationCoversQuestion('100 - -3', parseArithmeticQuestion('一百减去负三等于几')!)).toBe(true);
  });

  it('单个汉字报出的答案（「三加五等于八」）算答对；单字不拿来判答错；有没有说出转写里的两个操作数', () => {
    const q = parseArithmeticQuestion('三加五等于几')!;
    const { numbers, singles } = spokenNumberTokens('三加五等于八。');
    expect(numbers).toEqual([]);
    expect(singles).toEqual(['3', '5', '8']);
    expect(classifyAnswer(numbers, q, '8', singles)).toBe('correct');
    expect(classifyAnswer([], q, '8', ['1'])).toBe('unanswered'); // 「算一下」的「一」不算答错
    expect(spokeQuestionOperands(extractSpokenNumbers(A1), parseArithmeticQuestion(Q1)!)).toBe(false);
    expect(spokeQuestionOperands(['3125', '2512', '7800000'], parseArithmeticQuestion(Q1)!)).toBe(true);
  });

  it('极小结果不显示成 0：display 为 0 而 value 不为 0 时用 value 的 6 位有效数字', () => {
    expect(shownResult({ value: '0.000000333333333333', display: '0' })).toBe('0.000000333333');
    expect(shownResult({ value: '7850000', display: '7850000' })).toBe('7850000');
    expect(shownResult({ value: '0.3333333333', display: '0.333333' })).toBe('0.333333');
    expect(shownResult({ value: '0', display: '0' })).toBe('0');
    expect(calcNoticeText(parseArithmeticQuestion(Q1)!, '7850000', 'confirm')).toBe('【计算核对】转写是3125×2512=7850000，和你刚才算的不同，请向用户确认。');
  });

  it('补报正文 ≤60 字', () => {
    const text = calcNoticeText(parseArithmeticQuestion(Q1)!, '7850000');
    expect(text).toBe('【计算结果】3125×2512=7850000，请按这个结果告诉用户。');
    expect(Array.from(text).length).toBeLessThanOrEqual(60);
  });
});

// ─────────────────────────────────────────────────────────────
// 状态机：桩宿主 + 假时钟
// ─────────────────────────────────────────────────────────────

interface FakeHost extends CalcQuestionHost {
  notes: Array<{ type: string; payload: Record<string, unknown>; summary: string }>;
  delivered: Array<{ text: string; dedupeKey: string }>;
  calculations: string[];
  state: { onSurface: boolean; speaking: boolean; activeWork: boolean; informedAt: number; delivery: Exclude<CalcDelivery, 'skipped'>; reply: string };
}

function fakeHost(): FakeHost {
  const host: FakeHost = {
    notes: [],
    delivered: [],
    calculations: [],
    state: {
      onSurface: true,
      speaking: false,
      activeWork: false,
      informedAt: 0,
      delivery: 'spoken',
      reply: JSON.stringify({ ok: true, result: { type: 'number', value: '7850000', display: '7850000', approximate: false } }),
    },
    calculateOnSurface: () => host.state.onSurface,
    calculate: async (expression) => {
      host.calculations.push(expression);
      return host.state.reply;
    },
    speaking: () => host.state.speaking,
    hasActiveWork: () => host.state.activeWork,
    lastInformedAt: () => host.state.informedAt,
    deliver: (text, dedupeKey) => {
      host.delivered.push({ text, dedupeKey });
      return host.state.delivery;
    },
    note: (type, payload, summary) => host.notes.push({ type, payload, summary }),
  };
  return host;
}

/** 假时钟（setTimeout + Date），拨过回看窗；微任务（计算器回填）照常跑。 */
function clock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(1_000_000);
}

async function expire(): Promise<void> {
  await vi.advanceTimersByTimeAsync(CALC_QUESTION_WINDOW_MS);
}

describe('CalcQuestionWatch：窗口状态机', () => {
  it('没调 → 到期用计算器算 → 前台没说数 → 补报（unanswered / spoken）', async () => {
    clock();
    const host = fakeHost();
    const watch = new CalcQuestionWatch(host);
    watch.userFinal(Q1);
    expect(watch.pendingQuestion?.expression).toBe('3125 * 2512');
    await vi.advanceTimersByTimeAsync(CALC_QUESTION_WINDOW_MS - 1);
    expect(host.calculations).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(host.calculations).toEqual(['3125 * 2512']);
    expect(host.delivered).toEqual([{ text: '【计算结果】3125×2512=7850000，请按这个结果告诉用户。', dedupeKey: 'calc-question:3125 * 2512' }]);
    expect(host.notes).toEqual([
      {
        type: 'calc_question',
        payload: expect.objectContaining({ text: Q1, expression: '3125 * 2512', result: '7850000', outcome: 'unanswered', delivery: 'spoken' }),
        summary: '用户问算式，前台没调 calculate、也没给结果——系统补报：3125×2512=7850000',
      },
    ]);
    expect(watch.pendingQuestion).toBeUndefined();
  });

  it('前台说错了数（截图第一问）→ 补报 wrong；说对了（截图第二问）→ 只留痕 correct，不补报', async () => {
    clock();
    const host = fakeHost();
    const watch = new CalcQuestionWatch(host);
    watch.userFinal(Q1);
    watch.assistantText(A1);
    watch.assistantTurnEnded();
    await expire();
    expect(host.delivered).toHaveLength(1);
    expect(host.notes.find((note) => note.type === 'calc_question')?.payload).toMatchObject({ outcome: 'wrong', delivery: 'spoken' });

    const host2 = fakeHost();
    host2.state.reply = JSON.stringify({ ok: true, result: { type: 'number', value: '94.72', display: '94.72', approximate: false } });
    const watch2 = new CalcQuestionWatch(host2);
    watch2.userFinal(Q2);
    watch2.assistantText(A2);
    watch2.assistantTurnEnded();
    await expire();
    expect(host2.delivered).toEqual([]);
    expect(host2.notes).toEqual([
      expect.objectContaining({
        type: 'calc_question',
        payload: expect.objectContaining({ outcome: 'correct', delivery: 'skipped', result: '94.72' }),
        summary: '用户问算式，前台没调 calculate——口算结果与计算器一致：0.185×512=94.72',
      }),
    ]);
  });

  it('前台用单字答对（「三加五等于八」）→ 不补报；两个数都说对了只是算错 → 直接给结果（不是核对）', async () => {
    clock();
    const host = fakeHost();
    host.state.reply = JSON.stringify({ ok: true, result: { type: 'number', value: '8', display: '8', approximate: false } });
    const watch = new CalcQuestionWatch(host);
    watch.userFinal('三加五等于几');
    watch.assistantText('三加五等于八。');
    watch.assistantTurnEnded();
    await expire();
    expect(host.delivered).toEqual([]);
    expect(host.notes.map((note) => note.payload.outcome)).toEqual(['correct']);

    const host2 = fakeHost();
    const watch2 = new CalcQuestionWatch(host2);
    watch2.userFinal(Q1);
    watch2.assistantText('三千一百二十五乘两千五百一十二等于七百八十万。');
    watch2.assistantTurnEnded();
    await expire();
    expect(host2.delivered.map((item) => item.text)).toEqual(['【计算结果】3125×2512=7850000，请按这个结果告诉用户。']);
    expect(host2.notes[0]?.payload).toMatchObject({ outcome: 'wrong', notice: 'result' });
  });

  it('前台抢在本机定稿前就答对了（定稿前 3 s 内说的也算）→ 只留痕 correct；更早说的不算', async () => {
    clock();
    const host = fakeHost();
    host.state.reply = JSON.stringify({ ok: true, result: { type: 'number', value: '12', display: '12', approximate: false } });
    const watch = new CalcQuestionWatch(host);
    watch.assistantText('三乘四等于十二。');
    watch.assistantTurnEnded();
    vi.advanceTimersByTime(1_000);
    watch.userFinal('那你算算三乘四');
    await expire();
    expect(host.notes.map((note) => note.payload.outcome)).toEqual(['correct']);
    expect(host.delivered).toEqual([]);

    watch.assistantText('三乘四等于十二。');
    watch.assistantTurnEnded();
    vi.advanceTimersByTime(CALC_QUESTION_LOOKBACK_MS + 1);
    watch.userFinal('那你算算三乘四');
    await expire();
    expect(host.notes.map((note) => note.payload.outcome)).toEqual(['correct', 'unanswered']);
  });

  it('前台还在说：等它说完（安静 1.5 s）再判；一直说到封顶也判', async () => {
    clock();
    const host = fakeHost();
    const watch = new CalcQuestionWatch(host);
    watch.userFinal(Q1);
    await vi.advanceTimersByTimeAsync(CALC_QUESTION_WINDOW_MS - 500);
    host.state.speaking = true;
    watch.assistantText('好，我算一下');
    await vi.advanceTimersByTimeAsync(500);
    expect(host.calculations).toHaveLength(1);
    expect(host.notes).toEqual([]);
    watch.assistantText('，等于七百八十五万。');
    host.state.speaking = false;
    watch.assistantTurnEnded();
    await vi.advanceTimersByTimeAsync(CALC_QUESTION_QUIET_MS - 600);
    expect(host.notes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(host.notes.map((note) => note.payload.outcome)).toEqual(['correct']);
    expect(host.delivered).toEqual([]);

    const capped = fakeHost();
    capped.state.speaking = true;
    const watch2 = new CalcQuestionWatch(capped);
    watch2.userFinal(Q1);
    await vi.advanceTimersByTimeAsync(CALC_QUESTION_SETTLE_CAP_MS - 1_000);
    expect(capped.notes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(capped.notes.map((note) => note.payload.outcome)).toEqual(['unanswered']);
  });

  it('窗口内前台调了 calculate / delegate_task → 撤窗；定稿前 3 s 内调过 → 不开窗；别的工具不算', async () => {
    clock();
    const host = fakeHost();
    const watch = new CalcQuestionWatch(host);
    watch.userFinal(Q1);
    await vi.advanceTimersByTimeAsync(2_000);
    watch.toolCalled('web_search');
    expect(watch.pendingQuestion).toBeDefined();
    watch.toolCalled('calculate');
    expect(watch.pendingQuestion).toBeUndefined();
    await vi.advanceTimersByTimeAsync(CALC_QUESTION_SETTLE_CAP_MS);
    expect(host.calculations).toEqual([]);

    await vi.advanceTimersByTimeAsync(10_000);
    watch.toolCalled('delegate_task');
    await vi.advanceTimersByTimeAsync(CALC_QUESTION_LOOKBACK_MS - 500);
    watch.userFinal(Q1);
    expect(watch.pendingQuestion).toBeUndefined();
    await vi.advanceTimersByTimeAsync(CALC_QUESTION_SETTLE_CAP_MS);
    expect(host.notes).toEqual([]);
  });

  it('calculate 不在前台工具面（gpt-live / 开关关）→ 不管；不是算式 → 不开窗', async () => {
    clock();
    const host = fakeHost();
    host.state.onSurface = false;
    const watch = new CalcQuestionWatch(host);
    watch.userFinal(Q1);
    expect(watch.pendingQuestion).toBeUndefined();
    host.state.onSurface = true;
    watch.userFinal(Q3);
    expect(watch.pendingQuestion).toBeUndefined();
    await vi.advanceTimersByTimeAsync(CALC_QUESTION_SETTLE_CAP_MS);
    expect(host.calculations).toEqual([]);
  });

  it('用户接着说下一句：窗口内的直接撤；已过窗口的记 superseded、不再补报', async () => {
    clock();
    const host = fakeHost();
    host.state.speaking = true;
    const watch = new CalcQuestionWatch(host);
    watch.userFinal(Q1);
    await vi.advanceTimersByTimeAsync(1_000);
    watch.userFinal('算了不用了');
    await expire();
    expect(host.calculations).toEqual([]);

    watch.userFinal(Q1);
    await expire();
    expect(host.calculations).toHaveLength(1);
    watch.userFinal('算了不用了');
    expect(host.notes).toEqual([
      expect.objectContaining({
        type: 'calc_question',
        payload: expect.objectContaining({ outcome: 'superseded', delivery: 'skipped' }),
        summary: '用户问算式，前台没调 calculate——用户已接着说下一句，不再补报：3125×2512=7850000',
      }),
    ]);
    await vi.advanceTimersByTimeAsync(CALC_QUESTION_SETTLE_CAP_MS);
    expect(host.delivered).toEqual([]);
  });

  it('计算器没算出来（除零 / 运行环境不可用）→ 只留痕 failed；通道不支持 → delivery=unsupported', async () => {
    clock();
    const host = fakeHost();
    host.state.reply = JSON.stringify({ ok: false, error: { code: 'internal_error', message: 'The calculator runtime could not be started (Python is unavailable).' } });
    const watch = new CalcQuestionWatch(host);
    watch.userFinal(Q1);
    await expire();
    expect(host.notes).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({ outcome: 'failed', errorCode: 'internal_error', delivery: 'skipped' }),
        summary: '用户问算式，前台没调 calculate——计算器也没算出来（internal_error）：3125×2512',
      }),
    ]);
    expect(host.delivered).toEqual([]);

    const v3 = fakeHost();
    v3.state.delivery = 'unsupported';
    const watch2 = new CalcQuestionWatch(v3);
    watch2.userFinal(Q1);
    await expire();
    expect(v3.notes[0]?.summary).toBe('用户问算式，前台没调 calculate、也没给结果——当前语音通道不支持补报，仅记录：3125×2512=7850000');
  });

  it('说做了没做：「算出来了」本轮没调过工具 → 留痕一次；调过 / 刚收到回填 → 不算；「还在算」有在办的事 → 不算', () => {
    clock();
    const host = fakeHost();
    const watch = new CalcQuestionWatch(host);
    watch.userFinal('距离今年春节还有多少天');
    watch.assistantText('刚才计算出了点问题，我换个方式再算一次。');
    watch.assistantTurnEnded();
    watch.assistantText('算出来了');
    watch.assistantTurnEnded();
    expect(host.notes).toEqual([
      {
        type: 'calc_claim_unbacked',
        payload: { kind: 'done', phrase: '计算出了点问题', spoken: '刚才计算出了点问题，我换个方式再算一次。' },
        summary: '前台说「计算出了点问题」，但这一轮没调 calculate / delegate_task（说做了没做）',
      },
    ]);

    vi.advanceTimersByTime(CALC_CLAIM_RECENT_MS + 1);
    watch.userFinal('办好了吗');
    watch.assistantText('还在算，稍等一下。');
    watch.assistantTurnEnded();
    expect(host.notes.map((note) => note.payload.kind)).toEqual(['done', 'in_progress']);

    host.state.activeWork = true;
    watch.userFinal('好了吗');
    watch.assistantText('还在算。');
    watch.assistantTurnEnded();
    expect(host.notes).toHaveLength(2);

    watch.userFinal(Q1);
    watch.toolCalled('calculate');
    watch.assistantText('算出来了，等于七百八十五万。');
    watch.assistantTurnEnded();
    expect(host.notes).toHaveLength(2);

    vi.advanceTimersByTime(CALC_CLAIM_RECENT_MS + 1);
    host.state.informedAt = Date.now();
    watch.userFinal('嗯');
    watch.assistantText('算出来了，月供四千二。');
    watch.assistantTurnEnded();
    expect(host.notes).toHaveLength(2);
  });

  it('前台调了 calculate 但算的不是这两个数（2512 听成 512）→ 照旧盯着，说错了补报；定稿前调的也一样', async () => {
    clock();
    const host = fakeHost();
    const watch = new CalcQuestionWatch(host);
    watch.userFinal(Q1);
    watch.toolCalled('calculate', JSON.stringify({ expression: '3125*512' }));
    expect(watch.pendingQuestion?.expression).toBe('3125 * 2512');
    watch.assistantText(A1);
    watch.assistantTurnEnded();
    await expire();
    expect(host.delivered).toHaveLength(1);
    expect(host.notes).toEqual([
      expect.objectContaining({
        type: 'calc_question',
        payload: expect.objectContaining({ outcome: 'wrong', delivery: 'spoken', mismatchedCall: '3125*512', notice: 'confirm' }),
        summary: '用户问算式，前台调了 calculate 但算的是「3125*512」、说的数不对——系统补报：3125×2512=7850000',
      }),
    ]);

    // 定稿前 1 s 前台已经调了 calculate（算的是别的数）：照样开窗；算的就是这道题 → 不开窗
    vi.advanceTimersByTime(CALC_CLAIM_RECENT_MS);
    watch.toolCalled('calculate', JSON.stringify({ expression: '3125*512' }));
    vi.advanceTimersByTime(1_000);
    watch.userFinal(Q1);
    expect(watch.pendingQuestion).toBeDefined();
    watch.toolCalled('calculate', JSON.stringify({ expression: '3125 * 2512' }));
    expect(watch.pendingQuestion).toBeUndefined();
    watch.toolCalled('calculate', JSON.stringify({ expression: '3125 * 2512' }));
    vi.advanceTimersByTime(1_000);
    watch.userFinal(Q1);
    expect(watch.pendingQuestion).toBeUndefined();
  });

  it('clear 清计时器；宿主抛错不反噬', async () => {
    clock();
    const host = fakeHost();
    const watch = new CalcQuestionWatch(host);
    watch.userFinal(Q1);
    watch.clear();
    await vi.advanceTimersByTimeAsync(CALC_QUESTION_SETTLE_CAP_MS);
    expect(host.calculations).toEqual([]);

    const broken = fakeHost();
    broken.note = () => {
      throw new Error('boom');
    };
    broken.deliver = () => {
      throw new Error('boom');
    };
    const watch2 = new CalcQuestionWatch(broken);
    watch2.userFinal(Q1);
    await expect(expire()).resolves.toBeUndefined();
    watch2.assistantText('算出来了');
    expect(() => watch2.assistantTurnEnded()).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────
// 整栈：真实 bridge + brain + calculate worker；桩录音转写（onUserTranscript）与 wire 台账
// ─────────────────────────────────────────────────────────────

const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
type Standalone = Extract<O5ClientEvent, { type: 'input.standalone' }>;
const standalones = (events: readonly O5ClientEvent[]) => events.filter((event): event is Standalone => event.type === 'input.standalone');

interface TranscriptLike {
  sessionId: string;
  text: string;
  ts: number;
}

/** 起会话（同 progress-question-fallback 的整栈夹具）：v4 = semantic-v4 + 总开关（textChannelSupported），v3 = 显式钉 semantic-v3。 */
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
  const speak = (text: string) => {
    h.ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text });
    h.ctx.o5.handleServerEvent({ type: 'response.spoken.end', reason: 'turn_eos' });
  };
  const notes = (type: string) => wire.filter((payload) => payload.type === `bridge.${type}`);
  return { ...h, say, speak, notes };
}

describe('算式提问兜底 · 整栈', () => {
  it('v4：截图第一问，前台没调 calculate、说「算出来了…一百六十万」→ 补报真实结果 + 两条 wire 备注', async () => {
    const h = await setup();
    expect(h.init.system.tools.map((tool) => tool.function.name)).toContain('calculate');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.now() + 5_000);
    h.say(Q1);
    h.speak(A1);
    expect(h.notes('calc_claim_unbacked')).toEqual([
      expect.objectContaining({ kind: 'done', phrase: '算出来了' }),
    ]);
    vi.advanceTimersByTime(CALC_QUESTION_WINDOW_MS);
    await vi.waitFor(() => expect(standalones(h.outbound)).toHaveLength(1));
    // 前台说的是 3125 和 512，转写是 3125 和 2512：说不准谁听错了，请前台向用户核对
    expect(standalones(h.outbound)[0]).toMatchObject({
      type: 'input.standalone',
      origin: 'notice',
      text: '【计算核对】转写是3125×2512=7850000，和你刚才算的不同，请向用户确认。',
    });
    expect(h.notes('calc_question')).toEqual([
      expect.objectContaining({ text: Q1, expression: '3125 * 2512', result: '7850000', outcome: 'wrong', delivery: 'spoken', notice: 'confirm' }),
    ]);
  });

  it('v3：同一场景只留痕（delivery=unsupported），不发 standalone', async () => {
    const h = await setup({ dialect: 'v3' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.now() + 5_000);
    h.say(Q1);
    h.speak(A1);
    vi.advanceTimersByTime(CALC_QUESTION_WINDOW_MS);
    await vi.waitFor(() => expect(h.notes('calc_question')).toHaveLength(1));
    expect(h.notes('calc_question')[0]).toMatchObject({ outcome: 'wrong', delivery: 'unsupported' });
    expect(standalones(h.outbound)).toEqual([]);
  });

  it('开关 noticeOnUncalculatedArithmetic=false → 只留痕（delivery=disabled）', async () => {
    const h = await setup({ interaction: { noticeOnUncalculatedArithmetic: false } });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.now() + 5_000);
    h.say(Q1);
    vi.advanceTimersByTime(CALC_QUESTION_WINDOW_MS);
    await vi.waitFor(() => expect(h.notes('calc_question')).toHaveLength(1));
    expect(h.notes('calc_question')[0]).toMatchObject({ outcome: 'unanswered', delivery: 'disabled' });
    expect(standalones(h.outbound)).toEqual([]);
  });

  it('v4：前台调了 calculate 却算成 3125*512（真算出 1600000）并照念 → 仍补报正确结果', async () => {
    const h = await setup();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.now() + 5_000);
    h.say(Q1);
    h.call('calculate', 'tc_misheard', { expression: '3125*512' });
    await vi.waitFor(() => expect(h.resultOf('tc_misheard')).toBeDefined());
    expect(JSON.parse(h.resultOf('tc_misheard')!)).toMatchObject({ ok: true, result: { value: '1600000' } });
    h.speak('算出来了，三千一百二十五乘五百一十二等于一百六十万。');
    vi.advanceTimersByTime(CALC_QUESTION_WINDOW_MS);
    await vi.waitFor(() => expect(standalones(h.outbound)).toHaveLength(1));
    expect(standalones(h.outbound)[0]!.text).toBe('【计算核对】转写是3125×2512=7850000，和你刚才算的不同，请向用户确认。');
    expect(h.notes('calc_question')).toEqual([expect.objectContaining({ outcome: 'wrong', mismatchedCall: '3125*512', notice: 'confirm' })]);
    // 这一轮调过工具：「算出来了」有着落，不记声称
    expect(h.notes('calc_claim_unbacked')).toEqual([]);
  });

  it('用户打断正在说「算出来了」的前台：被打断的那一轮照样判声称（残留口播不会再有 turn_eos）', async () => {
    const h = await setup();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.now() + 30_000);
    h.say('距离今年春节还有多少天');
    h.ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '算出来了，距离春节还有' });
    expect(h.notes('calc_claim_unbacked')).toEqual([]);
    h.duplex.handleClientMessage({ type: 'control', action: 'interrupt' });
    expect(h.notes('calc_claim_unbacked')).toEqual([expect.objectContaining({ kind: 'done', phrase: '算出来了' })]);
  });

  it('前台自己调了 calculate：照常回填真实结果，不补报、不记声称', async () => {
    const h = await setup();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.now() + 5_000);
    h.say(Q1);
    h.call('calculate', 'tc_calc', { expression: '3125 * 2512' });
    await vi.waitFor(() => expect(h.resultOf('tc_calc')).toBeDefined());
    expect(JSON.parse(h.resultOf('tc_calc')!)).toMatchObject({ ok: true, result: { value: '7850000' } });
    h.speak('算出来了，三千一百二十五乘两千五百一十二等于七百八十五万。');
    vi.advanceTimersByTime(CALC_QUESTION_SETTLE_CAP_MS);
    expect(h.notes('calc_question')).toEqual([]);
    expect(h.notes('calc_claim_unbacked')).toEqual([]);
    expect(standalones(h.outbound)).toEqual([]);
  });
});
