/**
 * 侧栏会话行（components/sidebar/SessionRow + layout/sidebarSessionRow）：
 * - 行上只留状态圆点 + 名称（+ 保留小旗标），原第二行 meta（起止时间 · 时长 · N 个任务 / 通道 · 后台任务数）不再渲染；
 * - 额外信息由 sessionRowDetails 给出（悬停 Tooltip 与右键菜单头部共用一份；按分组展示后日期挪进详情）；
 * - 右键 / 「⋯」动作由 sessionRowActions 构造：历史 = 打开 / 移动到分组 / 保留 / 归档 / 复制 ID / 删除；已归档 = 打开 / 取消归档 / 复制 ID / 删除；
 *   当前与跟随 = 打开对话页；行尾悬停小图标由 sessionRowQuickActions 构造；
 * - sessionRowMenuItems：头部详情分组 + 分隔线 + 动作（移动到分组带子菜单，删除前一条分隔线）。
 * 分组归集等纯函数与收起态见 sidebar-groups.test.tsx。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionListItem, SessionStateMessage } from '@cpmo/protocol';

// 本仓前端测试没有 DOM：store 的 dev 调试口与外观 store 载入时就碰 window——先摆一个最小的 window
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  // 侧栏折叠 / 分组折叠经 zustand persist（store/uiLayout）写 localStorage：node 环境摆一个内存版
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  Object.defineProperty(g, 'localStorage', { value: localStorage, configurable: true, writable: true });
  g.window ??= {
    localStorage,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '' },
  };
});

import { AppShell, sessionRowMenuItems } from '../src/layout/AppShell';
import { sessionRowActions, sessionRowDetails, sessionRowQuickActions, type SidebarRowInfo } from '../src/layout/sidebarSessionRow';
import { MOVE_TO_NEW_GROUP, sessionMoveTargets } from '../src/components/sidebar/sidebarGroups';
import { formatClock, sessionDayLabel, sessionDisplayName, sessionFallbackWhen } from '../src/api/sessions';
import { useInteractionSessionStore, type InteractionSessionState } from '../src/store/interactionSession';
import { useUiLayout } from '../src/store/uiLayout';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const START = Date.now() - 10 * 60_000;
/** 日期标签按当前界面语言取（beforeEach 才切到 zh-CN，不能在模块顶层算）。 */
const day = (): string => sessionDayLabel(START);

function listItem(sessionId: string, title: string, overrides: Partial<SessionListItem> = {}): SessionListItem {
  return {
    sessionId,
    inputMode: 'duplex',
    modelState: 'listen',
    toolCallCount: 0,
    firstReplyMs: 0,
    startedAt: START,
    endedAt: START + 5 * 60_000,
    durationMs: 5 * 60_000,
    unitCount: 300,
    utteranceCount: 4,
    forkPath: 'root',
    status: 'closed',
    pinned: false,
    title,
    titleSource: 'auto-user',
    groupId: 'default',
    archived: false,
    ...overrides,
  };
}

function history(item: SessionListItem, running = 0): SidebarRowInfo {
  return { kind: 'history', name: item.title ?? item.sessionId, session: item, running };
}

function renderShell(sessions: SessionListItem[]): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['sessions', 200, 'exclude'], sessions);
  client.setQueryData(['session-groups'], []);
  client.setQueryData(['tasks'], []);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat']}>
        <AppShell>
          <div />
        </AppShell>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 侧栏每一行（.cpm-side-row，行内是圆点 / 名称 / 旗标 / 小图标按钮，没有嵌套 div）去标签后的全部文字。 */
function rowTexts(html: string): string[] {
  return [...html.matchAll(/<div role="button"[^>]*class="cpm-side-row[^"]*"[^>]*>([\s\S]*?)<\/div>/g)].map((match) => (match[1] ?? '').replace(/<[^>]+>/g, ''));
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useInteractionSessionStore, { status: 'idle', session: null, followed: null, delegations: [] } as Partial<InteractionSessionState>);
  seedStore(useUiLayout, { sidebarCollapsed: false, sidebarCollapsedGroups: [] });
});

describe('侧栏会话行：只渲染状态 + 名称', () => {
  it('历史行不再出第二行 meta（时间 / 时长 / 任务数都收进详情）；行尾小图标不带字', () => {
    const html = renderShell([listItem('s-1', '整理周报', { toolCallCount: 3 }), listItem('s-2', '已保留的那条', { pinned: true, startedAt: START - 1000 })]);
    expect(rowTexts(html)).toEqual(['整理周报', '已保留的那条']);
    expect(html).toContain('cpm-side-row-name');
    expect(html).not.toContain('cpm-side-row-meta');
    expect(html).not.toContain(zh.common.duration.minutes(5));
    expect(html).not.toContain(zh.shell.sidebar.taskCount(3));
    // 行尾小图标：归档 + ⋯（aria-label 可点）
    expect(html).toContain(`aria-label="${zh.shell.sidebar.menu.archive}"`);
    expect(html).toContain(`aria-label="${zh.shell.sidebar.menu.more}"`);
  });

  it('保留的会话：行尾一个小旗标（不再单独成「已保留」组）', () => {
    const html = renderShell([listItem('s-1', '普通的'), listItem('s-2', '保留的', { pinned: true })]);
    expect(html.match(/cpm-side-row-flag/g)?.length).toBe(1);
    expect(html).not.toContain(`>${zh.shell.sidebar.pinnedGroup}<`);
  });

  it('当前会话行：只出名称，通道描述不在行上，也没有归档 / 删除小图标', () => {
    const live: SessionStateMessage = { type: 'session.state', active: true, muted: false, sessionId: 's-live', startedAt: START };
    seedStore(useInteractionSessionStore, { status: 'connected', session: live } as Partial<InteractionSessionState>);
    const html = renderShell([]);
    expect(rowTexts(html)).toEqual([zh.shell.session.sessionSince(formatClock(START))]);
    expect(html).not.toContain('cpm-side-row-meta');
    expect(html).not.toContain('cpm-side-row-actions');
  });
});

describe('sessionRowDetails', () => {
  it('历史：完整名称 / 日期 起止 · 时长 / 任务数 · 后台还在跑 N 个 / 已保留', () => {
    const item = listItem('s-1', '一个很长很长的会话名称', { toolCallCount: 3, pinned: true });
    expect(sessionRowDetails(history(item, 2), zh)).toEqual([
      '一个很长很长的会话名称',
      `${day()} ${formatClock(START)}–${formatClock(START + 5 * 60_000)} · ${zh.common.duration.minutes(5)}`,
      `${zh.shell.sidebar.taskCount(3)} · ${zh.shell.sidebar.stillRunningCount(2)}`,
      zh.shell.sidebar.pinnedGroup,
    ]);
  });

  it('历史：没有结束时间、没有任务、未保留 → 只有名称与时间两行', () => {
    const item = listItem('s-2', '刚开的', { endedAt: undefined, durationMs: 30_000 });
    expect(sessionRowDetails(history(item), zh)).toEqual(['刚开的', `${day()} ${formatClock(START)} · ${zh.common.duration.seconds(30)}`]);
  });

  it('已归档：末行「归档于 …」', () => {
    const archivedAt = START + 6 * 60_000;
    const item = listItem('s-3', '收起来的', { archived: true, archivedAt });
    expect(sessionRowDetails(history(item), zh).at(-1)).toBe(zh.shell.sidebar.archive.archivedOn(`${sessionDayLabel(archivedAt)} ${formatClock(archivedAt)}`));
  });

  it('当前会话：名称 / 通道 / 后台任务数（没有后台任务时不出）', () => {
    const base = { kind: 'current' as const, name: '14:05 起的会话', channels: '语音 · 工具调用' };
    expect(sessionRowDetails({ ...base, backgroundRunning: 2 }, zh)).toEqual(['14:05 起的会话', '语音 · 工具调用', zh.shell.sidebar.backgroundTasks(2)]);
    expect(sessionRowDetails({ ...base, backgroundRunning: 0 }, zh)).toEqual(['14:05 起的会话', '语音 · 工具调用']);
  });

  it('当前会话名称是会话标题时，详情补一行开始时间；名称本身就是「起的会话」时不重复', () => {
    const since = zh.shell.session.sessionSince(formatClock(START));
    expect(sessionRowDetails({ kind: 'current', name: '周三下午的产品评审会安排', startedAt: START, channels: '语音', backgroundRunning: 0 }, zh)).toEqual([
      '周三下午的产品评审会安排',
      since,
      '语音',
    ]);
    expect(sessionRowDetails({ kind: 'current', name: since, startedAt: START, channels: '语音', backgroundRunning: 0 }, zh)).toEqual([since, '语音']);
  });

  it('跟随（桌宠持有）：名称 / 会话标题 / 开始时间；都没有时回落通道描述', () => {
    const name = zh.shell.sidebar.heldByPet;
    expect(sessionRowDetails({ kind: 'followed', name, title: '查天气', startedAt: START, channels: '语音' }, zh)).toEqual([
      name,
      '查天气',
      zh.shell.session.sessionSince(formatClock(START)),
    ]);
    expect(sessionRowDetails({ kind: 'followed', name, title: '  ', channels: '语音' }, zh)).toEqual([name, '语音']);
  });
});

describe('右键菜单 / 行尾小图标', () => {
  const words = zh.shell.sidebar.menu;

  it('历史（未保留）：打开 / 移动到分组 / 保留 / 归档 / 复制会话 ID / 删除（danger）', () => {
    expect(sessionRowActions(history(listItem('s-1', 'a')), zh)).toEqual([
      { key: 'open', label: words.open },
      { key: 'move', label: words.moveTo },
      { key: 'pin', label: zh.replay.actions.pin, hint: words.pinHint },
      { key: 'archive', label: words.archive, hint: words.archiveHint },
      { key: 'copyId', label: words.copySessionId },
      { key: 'delete', label: words.delete, danger: true },
    ]);
  });

  it('有最近回合 trace id 才多出「复制 Trace ID」（未归档与已归档都是）；空字符串不出', () => {
    const traced = listItem('s-1', 'a', { traceId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
    expect(sessionRowActions(history(traced), zh).map((item) => item.key)).toEqual(['open', 'move', 'pin', 'archive', 'copyId', 'copyTraceId', 'delete']);
    expect(sessionRowActions(history({ ...traced, archived: true }), zh).map((item) => item.key)).toEqual(['open', 'unarchive', 'copyId', 'copyTraceId', 'delete']);
    expect(sessionRowActions(history(listItem('s-2', 'b', { traceId: '' })), zh).map((item) => item.key)).not.toContain('copyTraceId');
  });

  it('历史（已保留）：保留换成「取消保留」', () => {
    const actions = sessionRowActions(history(listItem('s-1', 'a', { pinned: true })), zh);
    expect(actions.map((item) => item.key)).toEqual(['open', 'move', 'unpin', 'archive', 'copyId', 'delete']);
    expect(actions[2]?.label).toBe('取消保留');
  });

  it('保留 / 归档的说明（00-01）：保留 = 不被自动清理，归档 = 收起、可恢复、不影响自动清理；渲染成菜单项下的一行小字', () => {
    expect(words.pinHint).toBe('不会被自动清理（录音、通信记录、任务记录）');
    expect(words.archiveHint).toBe('从列表收起，随时可恢复，不影响自动清理');
    const items = sessionRowMenuItems(['名称'], sessionRowActions(history(listItem('s-1', 'a')), zh));
    const labelOf = (key: string): string => {
      const found = items.find((item) => item !== null && item.key === key);
      return found !== null && found !== undefined && 'label' in found ? renderToStaticMarkup(<>{found.label}</>) : '';
    };
    expect(labelOf('pin')).toContain(`<span class="cpm-side-menu-hint">${words.pinHint}</span>`);
    expect(labelOf('archive')).toContain(`<span class="cpm-side-menu-hint">${words.archiveHint}</span>`);
    // 其它项仍是纯文字（不带说明行）
    expect(labelOf('open')).toBe(words.open);
    expect(labelOf('copyId')).toBe(words.copySessionId);
  });

  it('已归档：打开 / 取消归档 / 复制会话 ID / 删除；没有移动与保留', () => {
    const actions = sessionRowActions(history(listItem('s-1', 'a', { archived: true, archivedAt: START })), zh);
    expect(actions.map((item) => item.key)).toEqual(['open', 'unarchive', 'copyId', 'delete']);
  });

  it('当前 / 跟随行：只有「打开对话页」，没有行尾小图标', () => {
    const expected = [{ key: 'openChat', label: words.openChat }];
    const current: SidebarRowInfo = { kind: 'current', name: 'x', channels: '语音', backgroundRunning: 1 };
    const followed: SidebarRowInfo = { kind: 'followed', name: 'x', channels: '语音' };
    expect(sessionRowActions(current, zh)).toEqual(expected);
    expect(sessionRowActions(followed, zh)).toEqual(expected);
    expect(sessionRowQuickActions(current, zh)).toEqual([]);
    expect(sessionRowQuickActions(followed, zh)).toEqual([]);
  });

  it('行尾小图标：历史 = 归档 + ⋯；已归档 = 取消归档 + 删除', () => {
    expect(sessionRowQuickActions(history(listItem('s-1', 'a')), zh).map((item) => item.key)).toEqual(['archive', 'more']);
    expect(sessionRowQuickActions(history(listItem('s-1', 'a', { archived: true })), zh).map((item) => item.key)).toEqual(['unarchive', 'delete']);
  });

  it('菜单项：头部详情分组 + 分隔线 + 动作（带图标），删除前一条分隔线', () => {
    const items = sessionRowMenuItems(['名称', '时间'], sessionRowActions(history(listItem('s-1', 'a')), zh));
    expect(items.map((item) => (item === null ? null : { key: item.key, type: 'type' in item ? item.type : undefined }))).toEqual([
      { key: 'details', type: 'group' },
      { key: 'details-divider', type: 'divider' },
      { key: 'open', type: undefined },
      { key: 'move', type: undefined },
      { key: 'pin', type: undefined },
      { key: 'archive', type: undefined },
      { key: 'copyId', type: undefined },
      { key: 'delete-divider', type: 'divider' },
      { key: 'delete', type: undefined },
    ]);
    const header = items[0];
    const markup = header !== null && header !== undefined && 'label' in header ? renderToStaticMarkup(<>{header.label}</>) : '';
    expect(markup).toContain('名称');
    expect(markup).toContain('时间');
    const remove = items.at(-1);
    expect(remove !== null && remove !== undefined && 'danger' in remove ? remove.danger : undefined).toBe(true);
  });

  it('移动到分组：子菜单 = 默认分组 + 用户分组（所在组禁用）+ 分隔线 + 新建分组…', () => {
    const groups = [{ id: 'g-1', name: '周报' }];
    const targets = sessionMoveTargets(groups, 'g-1', zh.shell.sidebar.groups);
    const items = sessionRowMenuItems(['名称'], sessionRowActions(history(listItem('s-1', 'a', { groupId: 'g-1' })), zh), targets);
    const move = items.find((item) => item !== null && item.key === 'move');
    const children = move !== null && move !== undefined && 'children' in move ? (move.children ?? []) : [];
    expect(children.map((item) => (item === null ? null : { key: item.key, disabled: 'disabled' in item ? item.disabled : undefined }))).toEqual([
      { key: 'move:default', disabled: false },
      { key: 'move:g-1', disabled: true },
      { key: 'move-new-divider', disabled: undefined },
      { key: MOVE_TO_NEW_GROUP, disabled: false },
    ]);
  });
});

describe('无标题会话的兜底名带日期（00-04）', () => {
  const now = new Date(2026, 9, 16, 18, 30).getTime();
  const at = (year: number, month: number, date: number): number => new Date(year, month - 1, date, 14, 5).getTime();

  it('当天只写时刻；非当天加 MM-DD；不在今年再加年份', () => {
    expect(sessionFallbackWhen(at(2026, 10, 16), now)).toBe(formatClock(at(2026, 10, 16)));
    expect(sessionFallbackWhen(at(2026, 10, 15), now)).toBe(`10-15 ${formatClock(at(2026, 10, 15))}`);
    expect(sessionFallbackWhen(at(2026, 3, 5), now)).toBe(`03-05 ${formatClock(at(2026, 3, 5))}`);
    expect(sessionFallbackWhen(at(2025, 12, 31), now)).toBe(`2025-12-31 ${formatClock(at(2025, 12, 31))}`);
  });

  it('sessionDisplayName：有标题用标题；没有标题（或全空白）按开始时间兜底', () => {
    expect(sessionDisplayName({ sessionId: 's', startedAt: at(2026, 10, 15), title: '整理周报' }, now)).toBe('整理周报');
    expect(sessionDisplayName({ sessionId: 's', startedAt: at(2026, 10, 15), title: '  ' }, now)).toBe('10-15 14:05 的会话');
    expect(sessionDisplayName({ sessionId: 's', startedAt: at(2026, 10, 16) }, now)).toBe('14:05 的会话');
  });
});
