/**
 * 刷新回灌纯函数层单测：喂假 wire events 验证时间轴/转写/委派重建的正确性与护栏。
 */
import { describe, expect, it } from 'vitest';
import type { SessionListItem, WireEventRecord, WireSessionSummary } from '@cpmo/protocol';
import {
  HYDRATE_MAX_TRANSCRIPT,
  HYDRATE_MAX_UNITS,
  extractCoreSessionId,
  extractSessionTitle,
  shouldDiscardIdleView,
  pickLatestInteractionSession,
  rebuildDelegations,
  rebuildTranscript,
  rebuildUnits,
} from '../src/store/hydrate';
import type { DelegationTrace, TaskSummary } from '../src/types/api';

let ordinal = 0;

/** 假 wire 行（down 方向；ordinal 自增）。 */
function wireEvent(payload: Record<string, unknown>, overrides: Partial<WireEventRecord> = {}): WireEventRecord {
  ordinal += 1;
  return {
    sessionId: 'interaction-1700000000000-1',
    generation: 1,
    ordinal,
    direction: 'down',
    eventType: String(payload.type ?? ''),
    eventJson: JSON.stringify(payload),
    sizeBytes: 0,
    createdAt: 1_700_000_000_000 + ordinal,
    ...overrides,
  };
}

const session = (sessionId: string, lastAt: number): WireSessionSummary => ({
  sessionId,
  generations: 1,
  eventCount: 10,
  upCount: 5,
  downCount: 5,
  totalBytes: 100,
  firstAt: lastAt - 60_000,
  lastAt,
});

describe('pickLatestInteractionSession', () => {
  it('挑列表（新→旧）里第一个 interaction 前缀会话；混入 o5 会话跳过', () => {
    const picked = pickLatestInteractionSession([
      session('o5-session-abc', 3_000),
      session('interaction-1-1', 2_000),
      session('interaction-0-1', 1_000),
    ]);
    expect(picked?.sessionId).toBe('interaction-1-1');
  });

  it('没有交互会话 → undefined（不回灌）', () => {
    expect(pickLatestInteractionSession([session('o5-session-abc', 1_000)])).toBeUndefined();
  });
});

describe('rebuildUnits', () => {
  it('unit.tick 重建时间轴：lane/打断标记保留，脏行与异类事件跳过', () => {
    const units = rebuildUnits([
      wireEvent({ type: 'unit.tick', unitIndex: 1, lane: 'listen', ts: 1_000 }),
      wireEvent({ type: 'unit.tick', unitIndex: 2, lane: 'speak', ts: 2_000, interrupted: true }),
      wireEvent({ type: 'transcript.delta', role: 'assistant', text: '混入' }),
      wireEvent({ type: 'unit.tick', unitIndex: 'bad', lane: 'listen', ts: 3_000 }), // 形状不合法
      { ...wireEvent({ type: 'unit.tick' }), eventJson: '{broken' }, // 脏 JSON
    ]);
    expect(units).toEqual([
      { type: 'unit.tick', unitIndex: 1, lane: 'listen', ts: 1_000 },
      { type: 'unit.tick', unitIndex: 2, lane: 'speak', ts: 2_000, interrupted: true },
    ]);
  });

  it('护栏：超过上限只留尾部最近 300 个', () => {
    const events = Array.from({ length: HYDRATE_MAX_UNITS + 50 }, (_, index) =>
      wireEvent({ type: 'unit.tick', unitIndex: index, lane: 'listen', ts: index }),
    );
    const units = rebuildUnits(events);
    expect(units.length).toBe(HYDRATE_MAX_UNITS);
    expect(units[0]?.unitIndex).toBe(50); // 掐头留尾
    expect(units.at(-1)?.unitIndex).toBe(HYDRATE_MAX_UNITS + 49);
  });
});

describe('rebuildTranscript', () => {
  it('同角色连续增量合并为同一条，角色切换开新条（与实时流语义一致）', () => {
    const entries = rebuildTranscript([
      wireEvent({ type: 'transcript.delta', role: 'assistant', text: '今天' }),
      wireEvent({ type: 'transcript.delta', role: 'assistant', text: '天气不错。' }),
      wireEvent({ type: 'transcript.delta', role: 'user', text: '明天呢？' }),
      wireEvent({ type: 'transcript.delta', role: 'assistant', text: '明天有雨。' }),
    ]);
    expect(entries.map((entry) => [entry.role, entry.text])).toEqual([
      ['assistant', '今天天气不错。'],
      ['user', '明天呢？'],
      ['assistant', '明天有雨。'],
    ]);
    // id 单调（列表 key 用）
    expect(entries.map((entry) => entry.id)).toEqual([1, 2, 3]);
  });

  it('护栏：合并后超过 100 条只留尾部', () => {
    const events: WireEventRecord[] = [];
    for (let index = 0; index < HYDRATE_MAX_TRANSCRIPT + 20; index += 1) {
      const role = index % 2 === 0 ? 'assistant' : 'user';
      events.push(wireEvent({ type: 'transcript.delta', role, text: `第${index}句` }));
    }
    const entries = rebuildTranscript(events);
    expect(entries.length).toBe(HYDRATE_MAX_TRANSCRIPT);
    expect(entries.at(-1)?.text).toBe(`第${HYDRATE_MAX_TRANSCRIPT + 19}句`);
  });

  it('带 utterances 时按录音段区间切 spoken turn（同角色相邻 turn 分成两个气泡）', () => {
    const base = 1_700_000_000_000;
    const events = [
      wireEvent({ type: 'transcript.delta', role: 'assistant', text: '第一个 turn，' }, { createdAt: base + 1_000 }),
      wireEvent({ type: 'transcript.delta', role: 'assistant', text: '还在说。' }, { createdAt: base + 2_000 }),
      // 与上一条只隔 1s（静默切分切不开），但落在第二个录音段区间 → 切
      wireEvent({ type: 'transcript.delta', role: 'assistant', text: '第二个 turn。' }, { createdAt: base + 3_000 }),
    ];
    const entries = rebuildTranscript(events, [
      { id: 'a1', role: 'assistant', startedAt: base + 900, durationMs: 1_200, hasAudio: true },
      { id: 'a2', role: 'assistant', startedAt: base + 2_900, durationMs: 1_000, hasAudio: true },
    ]);
    expect(entries.map((entry) => entry.text)).toEqual(['第一个 turn，还在说。', '第二个 turn。']);
    // 回灌条目恒为已收口（气泡不出打字光标）
    expect(entries.every((entry) => entry.closed)).toBe(true);
  });
});

describe('extractCoreSessionId', () => {
  it('取最后一条携带 sessionId 的 session.state（core 会话）', () => {
    const found = extractCoreSessionId([
      wireEvent({ type: 'session.state', active: true, muted: false }),
      wireEvent({ type: 'session.state', active: true, muted: false, sessionId: 'core-abc' }),
    ]);
    expect(found).toBe('core-abc');
  });

  it('会话未建立（session.state 无 sessionId）→ undefined', () => {
    expect(extractCoreSessionId([wireEvent({ type: 'session.state', active: true, muted: false })])).toBeUndefined();
  });
});

describe('extractSessionTitle', () => {
  it('取最后一条非空标题（自动起名后随 session.state 下发）；空白标题跳过', () => {
    const events = [
      wireEvent({ type: 'session.state', active: true, muted: false, sessionId: 'core-1' }),
      wireEvent({ type: 'session.state', active: true, muted: false, sessionId: 'core-1', title: '查明天天气' }),
      wireEvent({ type: 'session.state', active: false, muted: false, sessionId: 'core-1', title: '  ' }),
    ];
    expect(extractSessionTitle(events)).toBe('查明天天气');
  });

  it('会话没起名 / 脏行 → undefined（头部退回「上一会话（已结束）」）', () => {
    expect(extractSessionTitle([wireEvent({ type: 'session.state', active: true, muted: false, sessionId: 'core-1' })])).toBeUndefined();
    expect(extractSessionTitle([wireEvent({ type: 'session.state' }, { eventJson: '{oops' })])).toBeUndefined();
  });
});

describe('shouldDiscardIdleView：切回对话页时要不要先清掉留着的空闲视图', () => {
  const item = (sessionId: string, startedAt: number): SessionListItem =>
    ({ sessionId, startedAt, title: '', pinned: false, status: 'closed' }) as SessionListItem;

  it('最近一个会话不是视图里那个（别的窗口 / 客户端后来又开过）→ 清（按 startedAt 取最近，不看列表顺序）', () => {
    expect(shouldDiscardIdleView('core-A', [item('core-A', 1_000), item('core-B', 2_000)])).toBe(true);
  });

  it('最近的就是视图里那个 → 不清（照常显示、照常回灌）', () => {
    expect(shouldDiscardIdleView('core-A', [item('core-old', 500), item('core-A', 1_000)])).toBe(false);
  });

  it('视图里没有会话 / 会话列表还没取到 / 列表为空 → 不清（不知道就按老样子）', () => {
    expect(shouldDiscardIdleView(undefined, [item('core-B', 2_000)])).toBe(false);
    expect(shouldDiscardIdleView('core-A', undefined)).toBe(false);
    expect(shouldDiscardIdleView('core-A', [])).toBe(false);
  });
});

describe('rebuildDelegations', () => {
  const trace = (delegationId: string, sessionId: string, startedAt: number, status?: string): DelegationTrace => ({
    delegationId,
    sessionId,
    startedAt,
    segments: [],
    ...(status !== undefined ? { status } : {}),
  });
  const task = (id: string, request: string, status: TaskSummary['status']): TaskSummary => ({
    id,
    request,
    mode: 'default',
    status,
    rounds: 1,
    createdAt: 1_000,
  });

  it('按 core sessionId 过滤，tasks 补 request 文案与最终状态，新→旧排序', () => {
    const delegations = rebuildDelegations(
      [trace('d1', 'core-abc', 1_000), trace('d2', 'core-abc', 2_000), trace('d3', 'core-other', 3_000)],
      [task('d1', '查天气', 'done'), task('d2', '订闹钟', 'running')],
      'core-abc',
    );
    expect(delegations.map((item) => item.delegationId)).toEqual(['d2', 'd1']);
    expect(delegations[0]).toMatchObject({ status: 'running', summary: '订闹钟' });
    expect(delegations[1]).toMatchObject({ status: 'done', summary: '查天气' });
  });

  it('状态词表映射（与 store/taskStop toDelegationStatus 同口径）：pending→queued / cancelled、destroyed→cancelled / waiting_tool→running / cancelling→cancelling', () => {
    const delegations = rebuildDelegations(
      [trace('d1', 's', 1_000), trace('d2', 's', 2_000), trace('d3', 's', 3_000), trace('d4', 's', 4_000), trace('d5', 's', 5_000)],
      [
        task('d1', 'a', 'pending'),
        task('d2', 'b', 'cancelled'),
        task('d3', 'c', 'destroyed'),
        task('d4', 'd', 'waiting_tool'),
        task('d5', 'e', 'cancelling'),
      ],
      's',
    );
    // 新→旧：d5 cancelling、d4 waiting_tool 不再落成「失败」，destroyed 记已停止
    expect(delegations.map((item) => item.status)).toEqual(['cancelling', 'running', 'cancelled', 'cancelled', 'queued']);
  });

  it('waiting_tool（工具轮执行中）回灌成进行中，不是失败（否则会话结束后不再对齐、任务卡错判失败）', () => {
    const delegations = rebuildDelegations([trace('d1', 's', 1_000)], [task('d1', 'a', 'waiting_tool')], 's');
    expect(delegations.map((item) => item.status)).toEqual(['running']);
  });

  it('core sessionId 未知（会话未建立）→ 不回灌委派（宁缺毋滥）', () => {
    expect(rebuildDelegations([trace('d1', 'core-abc', 1_000)], [task('d1', 'x', 'done')], undefined)).toEqual([]);
  });
});
