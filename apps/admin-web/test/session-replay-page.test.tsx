/**
 * 会话回放页（pages/SessionReplayPage.tsx）：假 /api/v1 服务端（mock fetch）→ 页面真实的取数函数（replayQueries）
 * 预取进缓存 → 静态渲染整页，核对：
 * - 接口数据：打字 / 语音话语（气泡不标来源）、思考折叠、系统提示、后台任务芯片与返回标记、右栏按任务分组；
 * - 「⋯」菜单里的推送项受推送目标（ext/session-push）控制；
 * - 页头只有「导出」与「⋯」：保留 / 归档 / 推送 / 删除在菜单里（菜单项本身见 replay-header-menu.test）；已保留 / 已归档在标题旁各一个小标签；
 *   进行中（本窗口连着）菜单里归档与删除不可用；
 * - 僵尸会话（库里 active、没人连着、很久没活动）显示「已中断」，时长按最后一次活动（不算到当前时刻）；
 * - 老会话回落：两个接口为空 → wire 台账 transcript.delta / delegation.message 重建，并标注来源；
 *   任务过程按任务判断要不要拿台账补（P2-4：一个任务有了重启补的进度，其余任务照样回落；接口完整的不拉台账）；
 * - 会话结束后才落终态 / 重启中断的任务：返回标记换「会话已结束，未口播」（P2-5）；
 * - 大会话分批渲染；任务过程渲染各类别（思考默认折叠、结论收尾）。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionDetailPayload, SessionTaskEventItem, SessionTranscriptItem, UtteranceItem, WireEventRecord } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    setInterval: () => 0,
    clearInterval: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '' },
  };
});

import SessionReplayPage from '../src/pages/SessionReplayPage';
import { replayFallbackNeeds, replayQueries, useSessionReplay, type SessionReplayData } from '../src/hooks/useSessionReplay';
import { fetchConfigNamespace, fetchTasks } from '../src/api/admin';
import { TaskProcess } from '../src/components/replay/TaskProcess';
import { REPLAY_RENDER_BATCH } from '../src/components/workspace/ActivityStream';
import { formatDurationShort } from '../src/api/sessions';
import { useLocaleStore } from '../src/i18n/locale';
import { useInteractionSessionStore } from '../src/store/interactionSession';
import { getMessages } from '../src/i18n/messages';
import type { TaskSummary } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';
import { mockApi, NOT_FOUND, pageAfter, pageSinceOrdinal, type MockApi } from './helpers/mockApi';

const zh = getMessages('zh-CN');
const ID = 'sess_1';
const T0 = Date.UTC(2026, 9, 1, 2, 0, 0);

function detail(overrides: Partial<SessionDetailPayload['session']> = {}): SessionDetailPayload {
  return {
    session: {
      sessionId: ID,
      inputMode: 'duplex',
      modelState: 'listen',
      toolCallCount: 1,
      firstReplyMs: 900,
      startedAt: T0,
      endedAt: T0 + 300_000,
      durationMs: 300_000,
      unitCount: 3,
      utteranceCount: 1,
      forkPath: 'root',
      status: 'closed',
      pinned: false,
      title: '订会议',
      titleSource: 'auto-user',
      groupId: 'default',
      archived: false,
      ...overrides,
    },
    events: [0, 1, 2].map((index) => ({ id: `unit-${index}`, ts: T0 + index * 1_000, stage: index === 1 ? 'speak' : 'listen', payload: `unit #${index}` })),
    toolCalls: [],
    messages: [],
  };
}

const tr = (id: number, role: SessionTranscriptItem['role'], source: SessionTranscriptItem['source'], text: string, at: number): SessionTranscriptItem => ({ id, seq: id, ts: T0 + at, role, source, text });
const TRANSCRIPT: SessionTranscriptItem[] = [
  tr(1, 'user', 'asr', '帮我订周三下午的会', 2_000),
  tr(2, 'think', 'think', '先查一下周三的日程有没有冲突', 3_000),
  tr(3, 'assistant', 'model', '好的，我让后台去查日程。', 4_000),
  tr(4, 'user', 'typed', '顺便抄送王老师', 20_000),
  tr(5, 'system', 'notice', '语音模型短暂断开，已自动重连', 30_000),
];
const ev = (id: number, seq: number, kind: string, content: string, at: number): SessionTaskEventItem =>
  ({ id, taskId: 'task_1', sessionId: ID, seq, role: kind === 'tool_result' ? 'tool' : 'assistant', kind, content, iteration: 1, ts: T0 + at }) as SessionTaskEventItem;
const TASK_EVENTS: SessionTaskEventItem[] = [
  ev(11, 1, 'thinking', '用户要周三下午，先拉日历', 6_000),
  ev(12, 2, 'tool_call', 'calendar_query {"day":"周三"}', 7_000),
  ev(13, 3, 'tool_result', '[calendar_query] 14:00–15:00 空闲', 8_000),
  ev(14, 4, 'answer', '周三 14:00 可以', 9_000),
];
const TASK: TaskSummary = { id: 'task_1', request: '查周三下午的日程并订会', mode: 'auto', status: 'done', rounds: 2, createdAt: T0 + 5_000, updatedAt: T0 + 10_000, sessionId: ID, result: '已订周三 14:00，抄送王老师', pendingSends: 0, openPipes: 0 };
const UTTERANCES: UtteranceItem[] = [{ id: 'utt-1', sessionId: ID, role: 'user', startedAt: T0 + 1_500, durationMs: 2_000, text: '帮我订周三下午的会', textSource: 'asr', unitFrom: 1, unitTo: 3, hasAudio: true, sampleRate: 16_000 }];

function wireRow(ordinal: number, eventType: string, payload: unknown, at: number): WireEventRecord {
  return { sessionId: 'interaction-1', generation: 1, ordinal, direction: 'down', eventType, eventJson: JSON.stringify(payload), sizeBytes: 10, createdAt: T0 + at };
}
const WIRE_UNITS: WireEventRecord[] = [0, 1, 2, 3].map((index) => wireRow(index + 1, 'unit.tick', { type: 'unit.tick', unitIndex: index, lane: index === 2 ? 'speak' : 'listen', ts: T0 + index * 1_000, ...(index === 3 ? { interrupted: true } : {}) }, index * 1_000));

interface Fixture {
  detail?: SessionDetailPayload;
  transcript?: SessionTranscriptItem[];
  taskEvents?: SessionTaskEventItem[];
  tasks?: TaskSummary[];
  /** GET /tasks?sessionId= 按会话翻库的结果（缺省同 tasks：内存列表里有的库里当然也有）。 */
  storedTasks?: TaskSummary[];
  wire?: WireEventRecord[] | null;
  pushEnabled?: boolean;
  utterances?: UtteranceItem[];
}

import { FAKE_PUSH_WORDS, useFakeSessionPush } from './helpers/fakeSessionPush';

let api: MockApi | undefined;

/** 假服务端 + 用页面真实的 query 定义把缓存预取好（含接口不够用时的台账回落），返回 QueryClient。 */
async function seedReplay(fixture: Fixture = {}): Promise<QueryClient> {
  const wire = fixture.wire === undefined ? WIRE_UNITS : fixture.wire;
  api = mockApi({
    [`/api/v1/sessions/${ID}`]: () => fixture.detail ?? detail(),
    [`/api/v1/sessions/${ID}/utterances`]: () => fixture.utterances ?? UTTERANCES,
    [`/api/v1/sessions/${ID}/transcript`]: (url) => pageAfter(fixture.transcript ?? TRANSCRIPT, url, ID),
    [`/api/v1/sessions/${ID}/task-events`]: (url) => pageAfter(fixture.taskEvents ?? TASK_EVENTS, url, ID),
    '/api/v1/wire/sessions/lookup': () => (wire === null ? NOT_FOUND : { sessionId: 'interaction-1', generations: 1, eventCount: wire.length, upCount: 0, downCount: wire.length, totalBytes: 1, firstAt: T0, lastAt: T0 + 3_000 }),
    '/api/v1/wire/events': (url) => pageSinceOrdinal(wire ?? [], url),
    '/api/v1/tasks': (url) => (url.searchParams.has('sessionId') ? (fixture.storedTasks ?? fixture.tasks ?? [TASK]) : (fixture.tasks ?? [TASK])),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await Promise.all([
    client.prefetchQuery(replayQueries.detail(ID)),
    client.prefetchQuery(replayQueries.utterances(ID)),
    client.prefetchQuery(replayQueries.history(ID)),
    client.prefetchQuery(replayQueries.wire(ID)),
    client.prefetchQuery({ queryKey: ['tasks'], queryFn: fetchTasks }),
    client.prefetchQuery(replayQueries.sessionTasks(ID)),
  ]);
  // 第二段：接口不够用时页面会去台账回落——同一份 query 定义预取
  const history = client.getQueryData(replayQueries.history(ID).queryKey);
  const wireBundle = client.getQueryData(replayQueries.wire(ID).queryKey);
  if (history !== undefined && wireBundle !== undefined && wireBundle !== null) {
    const needs = replayFallbackNeeds(history, wireBundle);
    if (needs.needConversation || needs.needTaskEvents) await client.prefetchQuery(replayQueries.fallback(ID, wireBundle.wireSessionId, needs.needConversation, needs.needTaskEvents));
  }
  return client;
}

async function renderPage(fixture: Fixture = {}): Promise<string> {
  const client = await seedReplay(fixture);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/sessions/${ID}`]}>
        <Routes>
          <Route path="/sessions/:id" element={<SessionReplayPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 回放 hook 交给页面的数据（探针组件在静态渲染里同步跑一遍 useSessionReplay）。 */
async function replayDataOf(fixture: Fixture = {}): Promise<SessionReplayData> {
  const client = await seedReplay(fixture);
  let captured: SessionReplayData | undefined;
  function Probe(): null {
    captured = useSessionReplay(ID).replay;
    return null;
  }
  renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>,
  );
  if (captured === undefined) throw new Error('useSessionReplay 探针没有渲染');
  return captured;
}

const countOf = (html: string, text: string): number => html.split(text).length - 1;
/** 页头「⋯」更多按钮的开标签（菜单结构挂在它的 data-menu-* 上）。 */
const moreButton = (html: string): string => html.match(/<button[^>]*cpm-replay-more[^>]*>/)?.[0] ?? '';

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});
afterEach(() => {
  api?.restore();
  api = undefined;
});

describe('回放页：接口数据完整渲染', () => {
  it('对话 + 思考 + 系统提示 + 任务芯片 + 右栏任务（取数走 transcript / task-events 接口）', async () => {
    const html = await renderPage();
    expect(api?.calls.some((call) => call.startsWith(`/api/v1/sessions/${ID}/transcript?`))).toBe(true);
    expect(api?.calls.some((call) => call.startsWith(`/api/v1/sessions/${ID}/task-events?`))).toBe(true);
    // 接口有数据：不碰台账回落的那几类
    expect(api?.calls.some((call) => call.includes('eventType=transcript.delta') || call.includes('eventType=delegation.message'))).toBe(false);
    expect(html).toContain(zh.replay.status.ended);
    expect(html).toContain('帮我订周三下午的会');
    expect(html).toContain('顺便抄送王老师');
    // 气泡不标来源（打字 / 语音转写徽标已去掉，只留 ▶）
    expect(html).not.toContain('>语音转写<');
    expect(html).not.toContain('>打字<');
    // 思考：收纳成折叠的思考组（组头一行预览）
    expect(html).toContain(`>${zh.activity.process.thinking}<`);
    expect(html).toContain('先查一下周三的日程有没有冲突');
    expect(html).toContain('语音模型短暂断开，已自动重连');
    // 任务：过程组（芯片 + 返回标记四合一，台账合成 / wire 委派事件）折叠成一行「已完成 · 结论」+ 右栏
    expect(html).toContain(`aria-label="${zh.activity.process.groupAria('查周三下午的日程并订会')}"`);
    expect(html).toContain(`>${zh.activity.process.done}<`);
    expect(html).not.toContain(zh.activity.process.afterEnd);
    expect(html).toContain(zh.replay.tasks.title);
    expect(html).toContain('已订周三 14:00，抄送王老师');
    // 时间轴：wire 全量（4 拍，含打断，「拍」带释义入口）；打断不再在对话流里成行
    expect(html).toMatch(new RegExp(`class="cpm-beat-term"[^>]*>${zh.replay.summary.units(4)}</span> · ${zh.replay.timeline.cellHint}`));
    expect(html).not.toContain(zh.replay.timeline.laneOnly);
    expect(html).not.toContain('已打断（');
    // 图例：think 泳道的真实含义
    expect(html).toContain(zh.replay.timeline.lanes.think);
    // 时长按 endedAt
    expect(html).toContain(formatDurationShort(300_000));
  });

  it('子任务折叠在父任务下：右栏只列顶层任务（标「子任务 k/N」），子任务不出芯片、不计入任务数', async () => {
    const child: TaskSummary = { id: 'task_sub', request: '查王老师周三的空闲时段', mode: 'subtask', parentTaskId: 'task_1', status: 'done', rounds: 1, createdAt: T0 + 7_500, updatedAt: T0 + 8_500, sessionId: ID, result: '王老师周三 14 点后有空', pendingSends: 0, openPipes: 0 };
    const childEvent = { ...TASK_EVENTS[1]!, id: 21, taskId: 'task_sub', seq: 1, content: 'calendar_query {"who":"王老师"}' } as SessionTaskEventItem;
    const html = await renderPage({ tasks: [TASK, child], taskEvents: [...TASK_EVENTS, childEvent] });
    expect(html).toContain(zh.replay.tasks.count(1));
    expect(html).toContain(zh.replay.summary.tasks(1));
    expect(html).toContain(zh.chat.subtasks.count(1, 1));
    expect(html).not.toContain(zh.activity.process.groupAria('查王老师周三的空闲时段'));
    expect(html).toContain(zh.activity.process.groupAria('查周三下午的日程并订会'));
  });

  it('推送项受推送目标控制：目标说能推才出现在「⋯」菜单里（页头外面没有推送按钮）', async () => {
    const restoreOff = useFakeSessionPush(false);
    const off = await renderPage();
    restoreOff();
    const restoreOn = useFakeSessionPush(true);
    const on = await renderPage();
    restoreOn();
    expect(moreButton(off)).toContain('data-menu-keys="pin archive delete"');
    expect(moreButton(on)).toContain('data-menu-keys="pin archive push delete"');
    expect(on).not.toContain(`>${FAKE_PUSH_WORDS.action}<`);
  });

  it('页头只留「导出」与「⋯」更多：保留 / 归档 / 删除都收进菜单，未保留未归档时标题旁没有小标签', async () => {
    const html = await renderPage();
    expect(html).toContain(`>${zh.replay.actions.export}<`);
    expect(html).toContain('anticon-download');
    const more = moreButton(html);
    expect(more).toContain(`aria-label="${zh.replay.actions.more}"`);
    expect(more).toContain('data-menu-keys="pin archive delete"');
    expect(more).toContain('data-menu-disabled=""');
    expect(more).not.toMatch(/\sdisabled(=""|\s|>)/);
    // 原先并排的保留 / 归档按钮不再出现在页头
    expect(html).not.toContain('cpm-replay-archive');
    expect(html).not.toContain(`>${zh.replay.actions.pin}<`);
    expect(html).not.toContain(`>${zh.replay.actions.archive}<`);
    expect(html).not.toContain('cpm-replay-archived-tag');
    expect(html).not.toContain('cpm-replay-pinned-tag');
  });

  it('有 trace id：标题正下方写出完整 32 位小字，不再截成前 8 位', async () => {
    const traceId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const html = await renderPage({ detail: detail({ traceId }) });
    expect(html).toContain('cpm-trace-id-line');
    expect(html).toContain(`>${traceId}<`);
    expect(html).toContain(`aria-label="${traceId}"`);
    expect(html).not.toContain(`${traceId.slice(0, 8)}…`);
  });

  it('没有 trace id：标题下方不出这一行', async () => {
    const html = await renderPage({ detail: detail() });
    expect(html).not.toContain('cpm-trace-id-line');
  });

  it('已归档 / 已保留：标题旁各一个小标签（状态不随按钮收进菜单而丢）', async () => {
    const html = await renderPage({ detail: detail({ archived: true, archivedAt: T0 + 400_000, pinned: true }) });
    expect(html.match(/cpm-replay-archived-tag/g)).toHaveLength(1);
    expect(html).toContain(`>${zh.replay.archivedTag}<`);
    expect(html.match(/cpm-replay-pinned-tag/g)).toHaveLength(1);
    expect(html).toContain(`>${zh.replay.actions.pinned}<`);
  });

  it('会话进行中（本窗口正连着）：「⋯」菜单里归档与删除不可用', async () => {
    seedStore(useInteractionSessionStore, { status: 'connected', session: { sessionId: ID } as never });
    try {
      const html = await renderPage({ detail: detail({ status: 'active', endedAt: undefined }) });
      expect(html).toContain(zh.replay.status.live);
      expect(moreButton(html)).toContain('data-menu-disabled="archive delete"');
    } finally {
      seedStore(useInteractionSessionStore, { status: 'idle', session: null });
    }
  });

  it('僵尸会话：库里 active、没人连着、很久没活动 → 已中断，时长按最后一次活动', async () => {
    const html = await renderPage({ detail: detail({ status: 'active', endedAt: undefined, durationMs: 9 * 3_600_000 }) });
    expect(html).toContain(zh.replay.status.interrupted);
    expect(html).not.toContain(zh.replay.status.live);
    expect(html).not.toContain(zh.replay.liveTag);
    // 最后一次活动 = 系统提示（T0+30s）——不是查询时刻快照的 9 小时
    expect(html).toContain(formatDurationShort(30_000));
    expect(html).not.toContain(formatDurationShort(9 * 3_600_000));
  });

  it('后端补收口（endReason=interrupted）同样显示已中断', async () => {
    const html = await renderPage({ detail: detail({ status: 'closed', endReason: 'interrupted', endedAt: T0 + 60_000 }) });
    expect(html).toContain(zh.replay.status.interrupted);
    expect(html).toContain(formatDurationShort(60_000));
  });
});

describe('回放页：老会话回落 wire 台账', () => {
  it('两个接口都是空：对话由 transcript.delta 重建、任务过程由 delegation.message 重建，并标注来源', async () => {
    const wire = [
      ...WIRE_UNITS,
      wireRow(10, 'transcript.delta', { type: 'transcript.delta', role: 'user', text: '老会话里用户说的话' }, 1_000),
      wireRow(11, 'transcript.delta', { type: 'transcript.delta', role: 'assistant', text: '老会话里助手的口播' }, 5_000),
      wireRow(12, 'delegation.update', { type: 'delegation.update', delegationId: 'task_old', status: 'running', summary: '老任务', ts: T0 + 6_000 }, 6_000),
      wireRow(13, 'delegation.message', { type: 'delegation.message', delegationId: 'task_old', seq: 1, role: 'tool', kind: 'tool_result', content: '[web_search] 老结果', iteration: 1, ts: T0 + 7_000 }, 7_000),
      wireRow(14, 'delegation.update', { type: 'delegation.update', delegationId: 'task_old', status: 'done', summary: '老任务', ts: T0 + 8_000 }, 8_000),
    ];
    const html = await renderPage({ transcript: [], taskEvents: [], tasks: [], wire });
    expect(api?.calls.some((call) => call.includes('eventType=transcript.delta'))).toBe(true);
    expect(api?.calls.some((call) => call.includes('eventType=delegation.message'))).toBe(true);
    expect(html).toContain('老会话里用户说的话');
    expect(html).toContain('老会话里助手的口播');
    expect(html).toContain(zh.replay.conversation.fromLedger);
    expect(html).toContain(zh.replay.tasks.fromLedger);
    expect(html).toContain(zh.activity.process.groupAria('老任务'));
    expect(html).toContain(zh.replay.tasks.events(1));
  });

  // 升级前的老会话：两个任务的过程都只在台账里；task_b 升级时还在跑，重启时被收口、库里只多了 brain 补的那条 failed 进度
  const delegationRow = (ordinal: number, delegationId: string, status: string, summary: string, at: number): WireEventRecord =>
    wireRow(ordinal, 'delegation.update', { type: 'delegation.update', delegationId, status, summary, ts: T0 + at }, at);
  const messageRow = (ordinal: number, delegationId: string, seq: number, kind: string, content: string, at: number): WireEventRecord =>
    wireRow(ordinal, 'delegation.message', { type: 'delegation.message', delegationId, seq, role: kind === 'tool_result' ? 'tool' : 'assistant', kind, content, iteration: 1, ts: T0 + at }, at);
  const RESTART_LINE = '第 1/8 轮 · 失败：服务重启，任务中断';
  const restartEvent = (id: number, taskId: string, seq: number, at: number): SessionTaskEventItem =>
    ({ id, taskId, sessionId: ID, seq, role: 'assistant', kind: 'progress', content: RESTART_LINE, progress: { round: 1, maxRounds: 8, phase: 'failed', note: '服务重启，任务中断', elapsedMs: 3_000, ts: T0 + at }, iteration: 1, ts: T0 + at }) as SessionTaskEventItem;
  const OLD_WIRE: WireEventRecord[] = [
    ...WIRE_UNITS,
    wireRow(10, 'transcript.delta', { type: 'transcript.delta', role: 'user', text: '帮我查周三和周四的日程' }, 1_000),
    delegationRow(20, 'task_a', 'running', '查周三日程', 5_000),
    messageRow(21, 'task_a', 1, 'tool_call', 'calendar_query {"day":"周三"}', 6_000),
    messageRow(22, 'task_a', 2, 'tool_result', '[calendar_query] 周三 14:00 空闲', 7_000),
    delegationRow(23, 'task_a', 'done', '周三 14:00 空闲', 8_000),
    delegationRow(30, 'task_b', 'running', '查周四日程', 9_000),
    messageRow(31, 'task_b', 1, 'thinking', '先拉周四的日历', 10_000),
    messageRow(32, 'task_b', 2, 'tool_call', 'calendar_query {"day":"周四"}', 11_000),
  ];
  // task_b 在任务台账里（重启收口：failed + restart，updated_at 是一天后那次启动的时刻）；task_a 已在 200 条回灌之外
  const TASK_B: TaskSummary = { id: 'task_b', request: '查周四日程', mode: 'auto', status: 'failed', cancelReason: 'restart', error: '服务重启，任务中断', rounds: 1, createdAt: T0 + 9_000, updatedAt: T0 + 86_400_000, sessionId: ID, pendingSends: 0, openPipes: 0 };

  it('任务已移出内存台账（GET /tasks 列表里没有）：按会话翻库拿到，状态 / 结论 / 子任务折叠照常', async () => {
    const child: TaskSummary = { ...TASK, id: 'task_1c', request: '拉周三日历', mode: 'subtask', parentTaskId: 'task_1', createdAt: T0 + 6_000, updatedAt: T0 + 8_000, result: '周三 14:00 空闲' };
    const replay = await replayDataOf({ tasks: [], storedTasks: [TASK, child] });
    expect(api?.calls.some((call) => call.startsWith('/api/v1/tasks?') && call.includes(`sessionId=${ID}`))).toBe(true);
    const top = replay.tasks.find((item) => item.id === 'task_1');
    expect(top).toMatchObject({ title: TASK.request, status: 'done', result: TASK.result, active: false });
    expect(top?.subtasks?.map((item) => item.id)).toEqual(['task_1c']);
    expect(replay.tasks.some((item) => item.id === 'task_1c')).toBe(false); // 子任务折叠在父任务下，不单独成行
  });

  it('P2-4：只有一个任务有了重启补的那条进度——其余任务照样从台账重建过程；被收口的任务台账 + 接口合起来（seq 撞号不丢不重）', async () => {
    const fixture: Fixture = { transcript: [], taskEvents: [restartEvent(1, 'task_b', 1, 12_000)], tasks: [TASK_B], wire: OLD_WIRE };
    const html = await renderPage(fixture);
    // 接口里有事件也照样拉了 delegation.message（task_a 接口为空、task_b 只有收口那一条）
    expect(api?.calls.some((call) => call.includes('eventType=delegation.message'))).toBe(true);
    expect(html).toContain(zh.replay.tasks.fromLedger);
    // task_a（不在任务台账里，右栏按事件数说明）：过程来自台账，两条
    expect(html).toContain(zh.replay.tasks.events(2));
    // 过程组组头：task_a 会话期间做完（台账有终态帧）照旧「已完成」；task_b 重启中断——补一条失败组、标「未口播」
    expect(html).toContain(`aria-label="${zh.activity.process.groupAria('查周三日程')}"`);
    expect(html).toContain(`aria-label="${zh.activity.process.groupAria('查周四日程')}"`);
    expect(html).toContain(`>${zh.activity.process.failed}<`);
    expect(countOf(html, zh.activity.process.afterEnd)).toBe(1);
    const replay = await replayDataOf(fixture);
    expect(replay.taskEventsFromLedger).toBe(true);
    expect(replay.eventsByTask.task_a?.map((item) => item.content)).toEqual(['calendar_query {"day":"周三"}', '[calendar_query] 周三 14:00 空闲']);
    // task_b：台账里的老过程（seq 1、2）+ 重启补的那条（同样 seq 1）都在，按时刻升序
    expect(replay.eventsByTask.task_b?.map((item) => [item.seq, item.kind, item.content])).toEqual([
      [1, 'thinking', '先拉周四的日历'],
      [2, 'tool_call', 'calendar_query {"day":"周四"}'],
      [1, 'progress', RESTART_LINE],
    ]);
    expect(replay.tasks.find((item) => item.id === 'task_b')?.events).toHaveLength(3);
  });

  it('P2-4：新会话接口过程完整 → 不拉 delegation.message；只有开头缺了的那个任务从台账补，其余照用接口', async () => {
    const wireWithTask = [...WIRE_UNITS, delegationRow(20, 'task_1', 'running', TASK.request, 5_000), delegationRow(21, 'task_1', 'done', '已订', 10_000)];
    await renderPage({ wire: wireWithTask });
    expect(api?.calls.some((call) => call.includes('eventType=delegation.message'))).toBe(false);

    // task_2 单任务超上限被裁掉了开头（接口从 seq 3 起）；task_1 完整（台账里多出来的一条不掺进来）
    const task2: TaskSummary = { ...TASK, id: 'task_2', request: '整理会议纪要', createdAt: T0 + 40_000, updatedAt: T0 + 60_000, result: '纪要已整理' };
    const task2Events = [3, 4].map((seq) => ({ ...TASK_EVENTS[0]!, id: 100 + seq, taskId: 'task_2', seq, kind: 'tool_result', content: `纪要第 ${seq} 段`, ts: T0 + 40_000 + seq * 1_000 }) as SessionTaskEventItem);
    const wire = [
      ...wireWithTask,
      messageRow(22, 'task_1', 5, 'control', '只在台账里的一条', 9_500),
      delegationRow(30, 'task_2', 'running', '整理会议纪要', 40_000),
      ...[1, 2, 3, 4].map((seq) => messageRow(30 + seq, 'task_2', seq, 'tool_result', `纪要第 ${seq} 段`, 40_000 + seq * 1_000)),
    ];
    const fixture: Fixture = { taskEvents: [...TASK_EVENTS, ...task2Events], tasks: [TASK, task2], wire };
    const replay = await replayDataOf(fixture);
    expect(api?.calls.some((call) => call.includes('eventType=delegation.message'))).toBe(true);
    expect(replay.eventsByTask.task_2?.map((item) => item.seq)).toEqual([1, 2, 3, 4]);
    expect(replay.eventsByTask.task_1?.map((item) => item.content)).toEqual(TASK_EVENTS.map((item) => item.content));
    expect(replay.taskEventsFromLedger).toBe(true);
  });

  it('P2-4：拉了台账但没补上任何东西（台账里只有接口已有的那条）→ 不出「过程来自台账」', async () => {
    // 新会话里一上来就失败的任务：最早一条就是终态进度，判成不完整去拉了台账，台账里也只有这一条
    const failedFast = { ...restartEvent(1, 'task_1', 1, 6_000), content: '第 0/8 轮 · 失败：模型端点不可用' } as SessionTaskEventItem;
    const wire = [...WIRE_UNITS, delegationRow(20, 'task_1', 'running', TASK.request, 5_000), messageRow(21, 'task_1', 1, 'progress', failedFast.content, 6_000)];
    const html = await renderPage({ taskEvents: [failedFast], wire });
    expect(api?.calls.some((call) => call.includes('eventType=delegation.message'))).toBe(true);
    expect(html).not.toContain(zh.replay.tasks.fromLedger);
  });

  it('台账也清理了：时间轴回落 units 表（只有泳道）；录音段还在就照样出语音段气泡，什么都没有才是空态', async () => {
    const html = await renderPage({ transcript: [], taskEvents: [], tasks: [], wire: null });
    expect(html).toContain(zh.replay.timeline.laneOnly);
    expect(html).toContain('帮我订周三下午的会');
    // 这段有 ASR 转写：气泡里只有文案（播放条 / 时长 / 来源收进悬停弹层，静态渲染里没有）
    expect(html).toContain('class="cpm-voice-text"');
    expect(html).not.toContain(zh.activity.playback.voiceAria(false));
    // 没有转写的录音段：播放条 + 「未转写」照旧常显
    const bare = await renderPage({ transcript: [], taskEvents: [], tasks: [], wire: null, utterances: [{ ...UTTERANCES[0]!, text: '', textSource: 'none' }] });
    expect(bare).toContain(zh.activity.playback.voiceAria(false));
    expect(bare).toContain(`>${zh.activity.voice.untranscribed}<`);
    const empty = await renderPage({ transcript: [], taskEvents: [], tasks: [], wire: null, utterances: [] });
    expect(empty).toContain(zh.replay.conversation.empty);
  });
});

describe('回放页：会话结束后才落终态的任务标「未口播」（P2-5）', () => {
  // 会话 T0 → T0+300s 结束
  const lateTask = (id: string, extra: Partial<TaskSummary>): TaskSummary => ({ ...TASK, id, request: `后台任务 ${id}`, createdAt: T0 + 20_000, ...extra });

  it('wire 有委派记录、终态没上过 wire（让后台做完，会话结束后才做完）→ 补返回标记并标「未口播」；会话期间做完的照旧「正在口播」', async () => {
    const wire = [...WIRE_UNITS, wireRow(20, 'delegation.update', { type: 'delegation.update', delegationId: 'task_late', status: 'running', summary: '后台任务 task_late', ts: T0 + 20_000 }, 20_000)];
    const lateEvents = [1, 2].map((seq) => ({ ...TASK_EVENTS[seq - 1]!, id: 200 + seq, taskId: 'task_late', seq }) as SessionTaskEventItem);
    const html = await renderPage({ taskEvents: [...TASK_EVENTS, ...lateEvents], tasks: [TASK, lateTask('task_late', { updatedAt: T0 + 400_000, result: '会话结束后才整理完' })], wire });
    expect(html).toContain(`aria-label="${zh.activity.process.groupAria('查周三下午的日程并订会')}"`);
    expect(html).toContain(`aria-label="${zh.activity.process.groupAria('后台任务 task_late')}"`);
    expect(countOf(html, zh.activity.process.afterEnd)).toBe(1);
  });

  it('wire 台账已清理：按任务台账合成的返回标记同样按落终态时刻判；重启中断的任务一律「未口播」（不看时刻）', async () => {
    const html = await renderPage({
      wire: null,
      tasks: [
        TASK,
        lateTask('task_late', { updatedAt: T0 + 360_000, result: '会话结束后才整理完' }),
        lateTask('task_restart', { status: 'failed', cancelReason: 'restart', error: '服务重启，任务中断', updatedAt: T0 + 200_000 }),
      ],
    });
    expect(html).toContain(`aria-label="${zh.activity.process.groupAria('后台任务 task_late')}"`);
    expect(html).toContain(`aria-label="${zh.activity.process.groupAria('后台任务 task_restart')}"`);
    expect(html).toContain(`>${zh.activity.process.failed}<`);
    expect(countOf(html, zh.activity.process.afterEnd)).toBe(2);
  });
});

describe('回放页：大会话与任务过程', () => {
  it('对话分批渲染：先出一批，其余给「再显示」', async () => {
    const many = Array.from({ length: 450 }, (_, index) => tr(index + 1, index % 2 === 0 ? 'user' : 'assistant', index % 2 === 0 ? 'asr' : 'model', `第${index + 1}句话`, index * 2_000));
    const html = await renderPage({ transcript: many, taskEvents: [], tasks: [], wire: null });
    expect(html).toContain('第1句话');
    expect(html).toContain(`第${REPLAY_RENDER_BATCH}句话`);
    expect(html).not.toContain(`第${REPLAY_RENDER_BATCH + 1}句话`);
    expect(html).toContain(zh.activity.showMore(REPLAY_RENDER_BATCH, 450 - REPLAY_RENDER_BATCH));
  });

  it('TaskProcess：被停下的任务收尾显示「已停止」+ 停止原因（不是「失败」），前台脱钩一并说明', () => {
    const client = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TaskProcess
            task={{
              id: 'task_stop',
              title: '查周三的日程',
              status: 'cancelled',
              active: false,
              createdAt: T0,
              endedAt: T0 + 5_000,
              error: '用户口头取消了任务',
              cancelReason: 'voice',
              frontDetached: true,
              events: [],
              artifacts: [],
            }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain(`>${zh.replay.tasks.status.cancelled}<`);
    expect(html).toContain(`${zh.chat.taskStop.reasons.voice} · ${zh.chat.taskStop.frontDetached}`);
    expect(html).toContain('用户口头取消了任务');
    expect(html).not.toContain(`>${zh.replay.tasks.error}<`);
  });

  it('TaskProcess：子任务组排在结论之前（「子任务 k/N」+ 每个子任务一行，默认收起）', () => {
    const client = new QueryClient();
    const sub = (id: string, title: string, status: string, active = false) => ({ id, title, status, active, createdAt: T0, events: [], artifacts: [], parentTaskId: 'task_1' });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TaskProcess
            task={{
              id: 'task_1',
              title: TASK.request,
              status: 'done',
              active: false,
              createdAt: TASK.createdAt,
              endedAt: TASK.updatedAt,
              result: TASK.result,
              events: [],
              artifacts: [],
              subtasks: [sub('s1', '查王老师的空闲', 'done'), sub('s2', '查会议室', 'running', true)],
            }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain(`>${zh.chat.subtasks.count(1, 2)}<`);
    expect(html).toContain('查王老师的空闲');
    expect(html).toContain('查会议室');
    expect(html).toContain(`>${zh.replay.tasks.status.running}<`);
    expect(html).not.toContain(zh.replay.tasks.processEmpty);
    expect(html.indexOf('查会议室')).toBeLessThan(html.indexOf(TASK.result!));
  });

  it('TaskProcess：各类别逐条成行，思考默认折叠；归属本任务的卡片 / 内容块按时刻穿插；结论收尾', () => {
    const client = new QueryClient();
    const card = { type: 'text', title: '日程空档', lines: ['周三 14:00–15:00'], emoji: null, tone: null };
    const block = { kind: 'markdown' as const, blockId: 'blk_9', title: '会议纪要草稿', subtitle: null, language: 'markdown' as const, body: '# 周三会议', lineCount: 1, charCount: 6, truncated: false };
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <TaskProcess
            task={{
              id: 'task_1',
              title: TASK.request,
              status: 'done',
              active: false,
              createdAt: TASK.createdAt,
              endedAt: TASK.updatedAt,
              result: TASK.result,
              events: TASK_EVENTS,
              artifacts: [
                { kind: 'card', key: 'c-1', ts: T0 + 8_500, card },
                { kind: 'contentBlock', key: 'b-blk_9', ts: T0 + 9_500, block },
              ],
            }}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    for (const kind of ['thinking', 'tool_call', 'tool_result', 'answer'] as const) expect(html).toContain(`>${zh.activity.taskKinds[kind]}<`);
    expect(html).toContain('calendar_query {&quot;day&quot;:&quot;周三&quot;}');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain(`>${zh.replay.tasks.card}<`);
    expect(html).toContain('日程空档');
    expect(html).toContain(`>${zh.replay.tasks.block}<`);
    expect(html).toContain('会议纪要草稿');
    // 穿插顺序：工具结果（8s）→ 卡片（8.5s）→ 回答（9s）→ 内容块（9.5s）→ 结论
    const order = ['[calendar_query] 14:00–15:00 空闲', '日程空档', '周三 14:00 可以', '会议纪要草稿', '已订周三 14:00，抄送王老师'].map((text) => html.indexOf(text));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
});

describe('回放页：前台委派动作标记', () => {
  const update = (status: string, summary: string, at: number) => ({ type: 'delegation.update', delegationId: 'task_1', status, summary, ts: T0 + at });
  const TITLE = '查周三下午的日程并订会';

  it('新台账：delegation.action 行在动作发生的时刻出标记（「顺便抄送王老师」之后），新建任务不另出', async () => {
    const wire = [
      ...WIRE_UNITS,
      wireRow(5, 'delegation.update', update('running', TITLE, 5_000), 5_000),
      wireRow(6, 'delegation.action', { type: 'delegation.action', toolCallId: 'tc_1', action: 'new', delegationId: 'task_1', title: TITLE, text: TITLE, ts: T0 + 5_000 }, 5_000),
      wireRow(7, 'delegation.update', update('running', '追加：顺便抄送王老师', 20_500), 20_500),
      wireRow(8, 'delegation.action', { type: 'delegation.action', toolCallId: 'tc_2', action: 'append', delegationId: 'task_1', title: TITLE, text: '顺便抄送王老师', ts: T0 + 20_500 }, 20_500),
    ];
    const html = await renderPage({ wire });
    expect(api?.calls.some((call) => call.includes('eventType=delegation.action'))).toBe(true);
    const label = zh.activity.actions.append(TITLE, '顺便抄送王老师');
    expect(countOf(html, 'class="cpm-action-chip"')).toBe(1);
    expect(html).toContain(label);
    expect(html.indexOf('顺便抄送王老师')).toBeLessThan(html.indexOf('cpm-action-chip'));
  });

  it('老台账（没有 delegation.action）：按「追加：」状态帧与任务过程里的查进度留痕重建', async () => {
    const wire = [...WIRE_UNITS, wireRow(5, 'delegation.update', update('running', TITLE, 5_000), 5_000), wireRow(6, 'delegation.update', update('running', '追加：顺便抄送王老师', 20_500), 20_500)];
    const taskEvents = [...TASK_EVENTS, ev(15, 5, 'control', '前台查进度（路由判定）：还在办：第2轮，正在查日历，已用15秒。——查进度 / 催促（规则判定，把握 0.92）', 21_000)];
    const data = await replayDataOf({ wire, taskEvents });
    expect(data.delegationActions.map((item) => item.action)).toEqual(['append', 'query']);
    const html = await renderPage({ wire, taskEvents });
    expect(countOf(html, 'class="cpm-action-chip"')).toBe(2);
    expect(html).toContain(zh.activity.actions.append(TITLE, '顺便抄送王老师'));
    expect(html).toContain(zh.activity.actions.query(TITLE));
    expect(html).toContain('还在办：第2轮，正在查日历，已用15秒。');
  });
});
