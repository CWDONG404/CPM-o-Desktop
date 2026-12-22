/**
 * 会话活动流合并排序纯函数单测：话语/语音段/委派芯片/返回标记/中间消息/打断
 * 按时间穿插，首见去重与同刻稳定序；语音段与转写条目按时间窗去重；
 * 打字光标态（open）透传；总条数护栏。
 */
import { describe, expect, it } from 'vitest';
import type { BrainTaskMessage, DelegationUpdateMessage } from '@cpmo/protocol';
import { ACTIVITY_FEED_MAX, buildActivityFeed, delegationTitleOf, type ActivityFeedUtterance } from '../src/store/activity';

const update = (
  delegationId: string,
  status: DelegationUpdateMessage['status'],
  ts: number,
  summary = '查天气',
): DelegationUpdateMessage => ({ type: 'delegation.update', delegationId, status, summary, ts });

const msg = (taskId: string, seq: number, ts: number, kind: BrainTaskMessage['kind'] = 'progress'): BrainTaskMessage => ({
  seq,
  taskId,
  role: 'assistant',
  kind,
  content: `第${seq}条`,
  iteration: 1,
  ts,
});

describe('buildActivityFeed', () => {
  it('按时间穿插：话语→芯片→中间消息→返回标记→打断，全序升序', () => {
    const feed = buildActivityFeed({
      transcript: [
        { id: 1, role: 'user', text: '帮我查天气', ts: 1_000 },
        { id: 2, role: 'assistant', text: '好，我让后台查。', ts: 2_000 },
      ],
      delegationEvents: [update('d1', 'queued', 2_500), update('d1', 'running', 3_000), update('d1', 'done', 6_000)],
      messagesByDelegation: { d1: [msg('d1', 1, 4_000), msg('d1', 2, 5_000, 'tool_result')] },
      interrupts: [{ unitIndex: 42, ts: 7_000 }],
    });
    expect(feed.map((item) => item.kind)).toEqual([
      'utterance',
      'utterance',
      'delegated',
      'backstage',
      'backstage',
      'returned',
      'interrupt',
    ]);
    expect(feed.map((item) => item.ts)).toEqual([1_000, 2_000, 2_500, 4_000, 5_000, 6_000, 7_000]);
  });

  it('会话结束后才落终态的委派（settledAfterEnd）：返回标记带 afterEnd（换「未口播」文案），会话内返回的不带', () => {
    const feed = buildActivityFeed({
      transcript: [],
      delegationEvents: [update('d1', 'running', 1_000), update('d1', 'done', 2_000), update('d2', 'running', 1_500), update('d2', 'done', 9_000)],
      settledAfterEnd: { d2: true },
      messagesByDelegation: {},
      interrupts: [],
    });
    const returned = feed.filter((item) => item.kind === 'returned');
    expect(returned.map((item) => item.delegationId)).toEqual(['d1', 'd2']);
    expect(returned[0]).not.toHaveProperty('afterEnd');
    expect(returned[1]).toMatchObject({ status: 'done', afterEnd: true });
  });

  it('芯片只在委派首见插一次（queued→running 不重复）；返回标记只在首入终态插一次', () => {
    const feed = buildActivityFeed({
      transcript: [],
      delegationEvents: [
        update('d1', 'queued', 1_000),
        update('d1', 'running', 2_000),
        update('d1', 'done', 3_000),
        update('d1', 'done', 4_000),
      ],
      messagesByDelegation: {},
      interrupts: [],
    });
    expect(feed.map((item) => item.kind)).toEqual(['delegated', 'returned']);
  });

  it('failed/cancelled 走 status 变体（UI 文案区分）；乱序事件入列也按 ts 归位', () => {
    const feed = buildActivityFeed({
      transcript: [],
      delegationEvents: [update('d2', 'cancelled', 5_000), update('d2', 'queued', 1_000)],
      messagesByDelegation: {},
      interrupts: [{ unitIndex: 7, ts: 3_000 }],
    });
    expect(feed.map((item) => item.kind)).toEqual(['delegated', 'interrupt', 'returned']);
    expect(feed[2]).toMatchObject({ kind: 'returned', status: 'cancelled' });
  });

  it('同 ts 稳定序：话语先于芯片先于中间消息（展平顺序保底，UI 不跳动）', () => {
    const feed = buildActivityFeed({
      transcript: [{ id: 1, role: 'assistant', text: '同刻话语', ts: 1_000 }],
      delegationEvents: [update('d1', 'queued', 1_000)],
      messagesByDelegation: { d1: [msg('d1', 1, 1_000)] },
      interrupts: [],
    });
    expect(feed.map((item) => item.kind)).toEqual(['utterance', 'delegated', 'backstage']);
  });

  it('空输入 → 空流（Empty 态判据）', () => {
    expect(
      buildActivityFeed({ transcript: [], delegationEvents: [], messagesByDelegation: {}, interrupts: [] }),
    ).toEqual([]);
  });

  it('未收口的转写条目透传 open（打字光标态）；closed 条目不带', () => {
    const feed = buildActivityFeed({
      transcript: [
        { id: 1, role: 'user', text: '你好', ts: 1_000, closed: true },
        { id: 2, role: 'assistant', text: '正在说…', ts: 2_000 },
      ],
      delegationEvents: [],
      messagesByDelegation: {},
      interrupts: [],
    });
    expect(feed[0]).not.toHaveProperty('open');
    expect(feed[1]).toMatchObject({ kind: 'utterance', open: true });
  });
});

describe('buildActivityFeed · 用户语音段气泡', () => {
  const voice = (id: string, startedAt: number, overrides: Partial<ActivityFeedUtterance> = {}): ActivityFeedUtterance => ({
    id,
    role: 'user',
    startedAt,
    durationMs: 2_000,
    hasAudio: true,
    text: '',
    textSource: 'none',
    ...overrides,
  });

  it('无转写文字的用户段也出气泡（voice item：uttId/时长/hasAudio 透传，按 startedAt 归位）', () => {
    const feed = buildActivityFeed({
      transcript: [{ id: 1, role: 'assistant', text: '我在听。', ts: 30_000, closed: true }],
      delegationEvents: [],
      messagesByDelegation: {},
      interrupts: [],
      utterances: [voice('utt-1', 20_000)],
    });
    expect(feed.map((item) => item.kind)).toEqual(['voice', 'utterance']);
    expect(feed[0]).toMatchObject({ kind: 'voice', uttId: 'utt-1', ts: 20_000, durationMs: 2_000, hasAudio: true });
  });

  it('已被用户转写条目按时间窗认领的段不再单独出气泡（不重影）', () => {
    const feed = buildActivityFeed({
      // 转写条目 ts 落在段窗口内（起点差 500ms）→ 认领
      transcript: [{ id: 1, role: 'user', text: '帮我查天气', ts: 20_500, closed: true }],
      delegationEvents: [],
      messagesByDelegation: {},
      interrupts: [],
      utterances: [voice('utt-1', 20_000, { text: '帮我查天气', textSource: 'asr' })],
    });
    expect(feed.map((item) => item.kind)).toEqual(['utterance']);
  });

  it('助手段不出 voice item（助手侧由转写气泡承载）；窗口外的用户段照出', () => {
    const feed = buildActivityFeed({
      transcript: [{ id: 1, role: 'user', text: '第一句', ts: 10_000, closed: true }],
      delegationEvents: [],
      messagesByDelegation: {},
      interrupts: [],
      utterances: [
        voice('utt-assistant', 10_000, { role: 'assistant' }),
        // 与转写条目起点差 60s（超窗口）→ 未认领，单独出气泡
        voice('utt-2', 70_000),
      ],
    });
    expect(feed.map((item) => item.kind)).toEqual(['utterance', 'voice']);
    expect(feed[1]).toMatchObject({ kind: 'voice', uttId: 'utt-2' });
  });

  it('ASR 回填后的未认领段带文字与来源（气泡显示文字+播放条）', () => {
    const feed = buildActivityFeed({
      transcript: [],
      delegationEvents: [],
      messagesByDelegation: {},
      interrupts: [],
      utterances: [voice('utt-1', 1_000, { text: '回填的文字', textSource: 'asr' })],
    });
    expect(feed[0]).toMatchObject({ kind: 'voice', text: '回填的文字', textSource: 'asr' });
  });
});

describe('buildActivityFeed · 画布条目', () => {
  it('画布按创建时刻插入内联条目；同 canvasId 天然去重（id=cv-<canvasId>）', () => {
    const feed = buildActivityFeed({
      transcript: [{ id: 1, role: 'assistant', text: '给你画了张图', ts: 1_000, closed: true }],
      delegationEvents: [],
      messagesByDelegation: {},
      canvases: [
        { canvasId: 'cv_a', title: '季度销量', createdAt: 2_000 },
        { canvasId: 'cv_b', title: '选型', createdAt: 3_000 },
      ],
      interrupts: [],
    });
    expect(feed.map((item) => item.kind)).toEqual(['utterance', 'canvas', 'canvas']);
    expect(feed[1]).toMatchObject({ kind: 'canvas', id: 'cv-cv_a', canvasId: 'cv_a', title: '季度销量', ts: 2_000 });
  });
});

describe('buildActivityFeed · 护栏', () => {
  it(`总条数超过 ${ACTIVITY_FEED_MAX} 时只留尾部（贴底跟随的近期活动优先）`, () => {
    const transcript = Array.from({ length: ACTIVITY_FEED_MAX + 30 }, (_, index) => ({
      id: index + 1,
      role: (index % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: `第${index}句`,
      ts: 1_000 + index * 10_000,
      closed: true,
    }));
    const feed = buildActivityFeed({ transcript, delegationEvents: [], messagesByDelegation: {}, interrupts: [] });
    expect(feed.length).toBe(ACTIVITY_FEED_MAX);
    expect(feed.at(-1)).toMatchObject({ text: `第${ACTIVITY_FEED_MAX + 29}句` });
  });
});

describe('delegationTitleOf：委派标题 = 任务原话（与「已转入后台任务」芯片同一口径）', () => {
  it('取最早一条非终态帧的摘要；之后的追加帧、终态帧（摘要=结论）都不顶替', () => {
    const events = [
      update('d1', 'running', 1_000, '查北京天气'),
      update('d1', 'running', 2_000, '追加：顺便查上海'),
      update('d1', 'done', 3_000, '北京晴，上海多云'),
    ];
    expect(delegationTitleOf(events, 'd1')).toBe('查北京天气');
    const chip = buildActivityFeed({ transcript: [], delegationEvents: events, messagesByDelegation: {}, interrupts: [] }).find(
      (item) => item.kind === 'delegated',
    );
    expect(chip).toMatchObject({ summary: '查北京天气' });
  });

  it('按 ts 取最早的那条，不看数组顺序；只看这一个委派', () => {
    const events = [update('d2', 'running', 500, '别的任务'), update('d1', 'running', 2_000, '后到'), update('d1', 'queued', 1_000, '先到')];
    expect(delegationTitleOf(events, 'd1')).toBe('先到');
  });

  it('全历史里没有非终态帧 → undefined（任务卡退回最新态的摘要）', () => {
    expect(delegationTitleOf([update('d1', 'done', 1_000, '结论')], 'd1')).toBeUndefined();
    expect(delegationTitleOf([], 'd1')).toBeUndefined();
  });
});
