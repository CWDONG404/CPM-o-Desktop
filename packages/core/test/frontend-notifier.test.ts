/**
 * 前台通知器（interaction-bridge/frontend-notifier.ts）与后台通知文案（background-notices.ts）单测：
 * - 通道不可用（总开关关 / 方言不支持）→ 丢弃、不排队、不发；
 * - 模型在说 / 未就绪 → 排队，说完再发；队列上限 3，超出丢最旧；
 * - 同 dedupeKey 60 s 内只发一次（排队中的同 key 也算）；
 * - 文本 ≤60 字，超长截断加「…」；用户刚出声 1.5 s 内不插话；
 * - clearAll / dispose 作废待发；send 抛错不反噬；
 * - noticeForTaskEnd / computeSessionStartRecap 口径。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StandaloneOrigin } from '@cpmo/protocol';
import { FrontendNotifier, NOTICE_MAX_CHARS, fitNotice, type NoticeDropReason } from '../src/plugins/interaction-bridge/frontend-notifier';
import { computeSessionStartRecap, noticeForTaskEnd } from '../src/plugins/interaction-bridge/background-notices';

interface Probe {
  sent: Array<{ text: string; origin: StandaloneOrigin }>;
  dropped: Array<{ text: string; reason: NoticeDropReason }>;
  enabled: boolean;
  canSpeak: boolean;
  lastUserVoiceAt: number;
  notifier: FrontendNotifier;
}

function build(options: { enabled?: boolean; canSpeak?: boolean; throwOnSend?: boolean } = {}): Probe {
  const probe: Probe = {
    sent: [],
    dropped: [],
    enabled: options.enabled ?? true,
    canSpeak: options.canSpeak ?? true,
    lastUserVoiceAt: 0,
    notifier: undefined as unknown as FrontendNotifier,
  };
  probe.notifier = new FrontendNotifier({
    send: (text, origin) => {
      if (options.throwOnSend) throw new Error('ws closed');
      probe.sent.push({ text, origin });
    },
    enabled: () => probe.enabled,
    canSpeak: () => probe.canSpeak,
    lastUserVoiceAt: () => probe.lastUserVoiceAt,
    onDropped: (text, _origin, reason) => probe.dropped.push({ text, reason }),
  });
  return probe;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('FrontendNotifier', () => {
  it('通道可用且可说：立即发（origin 透传，缺省 notice）', () => {
    const p = build();
    expect(p.notifier.notify('「查天气」已完成：明天晴')).toBe(true);
    expect(p.sent).toEqual([{ text: '「查天气」已完成：明天晴', origin: 'notice' }]);
  });

  it('通道不可用（总开关关 / v3 方言）：丢弃且不排队——之后通道可用也不会补发', () => {
    const p = build({ enabled: false });
    expect(p.notifier.notify('x')).toBe(false);
    expect(p.dropped).toEqual([{ text: 'x', reason: 'disabled' }]);
    p.enabled = true;
    vi.advanceTimersByTime(5_000);
    expect(p.sent).toHaveLength(0);
    expect(p.notifier.pending).toBe(0);
  });

  it('模型在说：排队，说完再按序发；队列上限 3，超出丢最旧并记 queue_full', () => {
    const p = build({ canSpeak: false });
    for (const n of [1, 2, 3, 4]) expect(p.notifier.notify(`n${n}`)).toBe(true);
    expect(p.notifier.pending).toBe(3);
    expect(p.dropped).toEqual([{ text: 'n1', reason: 'queue_full' }]);
    expect(p.sent).toHaveLength(0);
    p.canSpeak = true;
    vi.advanceTimersByTime(1_000);
    expect(p.sent.map((item) => item.text)).toEqual(['n2', 'n3', 'n4']);
    expect(p.notifier.pending).toBe(0);
  });

  it('同 dedupeKey 60 s 内只发一次（排队中的同 key 也算），过了窗口再发', () => {
    const p = build();
    expect(p.notifier.notify('张三来了', 'notice', { dedupeKey: 'rule:a' })).toBe(true);
    expect(p.notifier.notify('张三来了', 'notice', { dedupeKey: 'rule:a' })).toBe(false);
    expect(p.dropped.at(-1)).toEqual({ text: '张三来了', reason: 'deduped' });
    vi.advanceTimersByTime(59_000);
    expect(p.notifier.notify('张三又来了', 'notice', { dedupeKey: 'rule:a' })).toBe(false);
    vi.advanceTimersByTime(1_001);
    expect(p.notifier.notify('张三又来了', 'notice', { dedupeKey: 'rule:a' })).toBe(true);
    expect(p.sent.map((item) => item.text)).toEqual(['张三来了', '张三又来了']);
    // 排队中的同 key
    p.canSpeak = false;
    expect(p.notifier.notify('q', 'notice', { dedupeKey: 'rule:b' })).toBe(true);
    expect(p.notifier.notify('q2', 'notice', { dedupeKey: 'rule:b' })).toBe(false);
  });

  it('文本按码点截到 60 字加「…」；空白压成单空格；空文本不发', () => {
    const p = build();
    const long = '一'.repeat(100);
    p.notifier.notify(long);
    expect(Array.from(p.sent[0]!.text)).toHaveLength(NOTICE_MAX_CHARS);
    expect(p.sent[0]!.text.endsWith('…')).toBe(true);
    expect(fitNotice('  a \n b  ')).toBe('a b');
    expect(fitNotice('😀'.repeat(61))).toBe(`${'😀'.repeat(59)}…`);
    expect(p.notifier.notify('   ')).toBe(false);
  });

  it('用户刚出声 1.5 s 内不插话，静默后再发', () => {
    const p = build();
    p.lastUserVoiceAt = Date.now();
    p.notifier.notify('x');
    expect(p.sent).toHaveLength(0);
    vi.advanceTimersByTime(1_499);
    expect(p.sent).toHaveLength(0);
    vi.advanceTimersByTime(2);
    expect(p.sent).toHaveLength(1);
  });

  it('排队期间通道没了（切到不支持的方言 / 开关被关）：清空不等；clearAll 作废待发并记 cleared', () => {
    const p = build({ canSpeak: false });
    p.notifier.notify('a');
    p.enabled = false;
    vi.advanceTimersByTime(1_000);
    expect(p.notifier.pending).toBe(0);
    expect(p.dropped).toEqual([{ text: 'a', reason: 'cleared' }]);
    p.enabled = true;
    p.notifier.notify('b');
    p.notifier.clearAll();
    expect(p.dropped.at(-1)).toEqual({ text: 'b', reason: 'cleared' });
    p.canSpeak = true;
    vi.advanceTimersByTime(2_000);
    expect(p.sent).toHaveLength(0);
  });

  it('send 抛错不反噬：本条丢掉，后续照发', () => {
    const p = build({ throwOnSend: true });
    expect(() => p.notifier.notify('a')).not.toThrow();
    expect(p.sent).toHaveLength(0);
  });
});

describe('background-notices 文案', () => {
  const task = (over: Partial<Parameters<typeof noticeForTaskEnd>[0]> = {}) => ({
    id: 'task_1',
    request: '帮我查一下明天北京的天气，顺便看看后天',
    status: 'done',
    updatedAt: 0,
    ...over,
  });

  it('noticeForTaskEnd：done 带结论首句（去 Markdown）、failed 只说没做成；都 ≤60 字', () => {
    const done = noticeForTaskEnd(task({ result: '**明天北京晴**，最高 26 度。\n\n- 后天多云' }), 'done');
    expect(done).toBe('【后台通知】「查一下明天北京的天气」已完成：明天北京晴，最高 26 度。后天多云。');
    expect(Array.from(done).length).toBeLessThanOrEqual(NOTICE_MAX_CHARS);
    const failed = noticeForTaskEnd(task({ status: 'failed', error: '任务模型未配置' }), 'failed');
    expect(failed).toBe('【后台通知】「查一下明天北京的天气」没做成：任务模型未配置');
    const long = noticeForTaskEnd(task({ result: '结论'.repeat(80) }), 'done');
    expect(Array.from(long)).toHaveLength(NOTICE_MAX_CHARS);
    expect(long.endsWith('…')).toBe(true);
  });

  it('noticeForTaskEnd：定时任务到点发起的任务带「定时任务」字样（done / failed），同样 ≤60 字', () => {
    const origin = { kind: 'cron', jobId: 'cron_ab12cd34' } as const;
    const done = noticeForTaskEnd(task({ origin, result: '明天北京晴，最高 26 度。' }), 'done');
    expect(done).toBe('【后台通知】定时任务「查一下明天北京的天气」已完成：明天北京晴，最高 26 度。');
    const failed = noticeForTaskEnd(task({ origin, status: 'failed', error: '任务模型未配置' }), 'failed');
    expect(failed).toBe('【后台通知】定时任务「查一下明天北京的天气」没做成：任务模型未配置');
    const long = noticeForTaskEnd(task({ origin, result: '结论'.repeat(80) }), 'done');
    expect(Array.from(long)).toHaveLength(NOTICE_MAX_CHARS);
    expect(long.startsWith('【后台通知】定时任务「')).toBe(true);
  });

  it('computeSessionStartRecap：只报已结束会话、水位之后才完成的顶层任务；数量 + 首个题目；本会话 / 子任务 / 取消的不算', () => {
    const sessions = [{ id: 'A', endedAt: 1_000 }, { id: 'B', endedAt: 2_000 }];
    const tasks = [
      { id: 't1', request: '查天气', status: 'done', sessionId: 'B', updatedAt: 2_500 },
      { id: 't2', request: '订会议室', status: 'failed', sessionId: 'A', updatedAt: 2_600 },
      { id: 't3', request: '会话里就做完的', status: 'done', sessionId: 'B', updatedAt: 1_900 },
      { id: 't4', request: '子任务', status: 'done', sessionId: 'B', parentTaskId: 't1', updatedAt: 2_700 },
      { id: 't5', request: '取消的', status: 'cancelled', sessionId: 'B', updatedAt: 2_800 },
      { id: 't6', request: '本会话的', status: 'done', sessionId: 'C', updatedAt: 2_900 },
      { id: 't7', request: 'cron 发起无会话', status: 'done', updatedAt: 3_000 },
    ];
    expect(computeSessionStartRecap(tasks, sessions, 'C')).toBe('【后台通知】上次让后台做的 1 件事已完成，1 件没做成：查天气');
    expect(computeSessionStartRecap(tasks.filter((t) => t.id !== 't1'), sessions, 'C')).toBe('【后台通知】上次让后台做的 1 件事没做成：订会议室');
    expect(computeSessionStartRecap(tasks, [], 'C')).toBeUndefined();
    expect(computeSessionStartRecap([], sessions, 'C')).toBeUndefined();
    // 下一个会话（B 之后又结束了 C）：水位越过 t1/t2，不再重复回顾
    expect(computeSessionStartRecap(tasks, [...sessions, { id: 'C', endedAt: 3_100 }], 'D')).toBeUndefined();
  });
});
