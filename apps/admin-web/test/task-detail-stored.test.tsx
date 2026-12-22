/**
 * 任务详情页（pages/TaskDetailPage.tsx）的子任务面板 / 所属父任务：任务已移出内存台账（终态淘汰 / 重启回灌之外）时，
 * GET /tasks 列表里既没有它也没有它的子任务（父子整棵一起移出）——子任务改走 GET /tasks/:id/subtasks、父任务改走 GET /tasks/:id；
 * 还在列表里的照旧用列表、不多发请求。假 /api/v1 服务端 + 页面同一份 query 定义预取 → 静态渲染。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    setInterval: () => 0,
    clearInterval: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '', hash: '' },
  };
});

import TaskDetailPage from '../src/pages/TaskDetailPage';
import { fetchTasks } from '../src/api/admin';
import { storedTaskQueries } from '../src/hooks/useSessions';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import type { TaskSummary } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';
import { mockApi, type MockApi } from './helpers/mockApi';

const zh = getMessages('zh-CN');
const T0 = Date.UTC(2026, 9, 1, 2, 0, 0);
const task = (id: string, extra: Partial<TaskSummary> = {}): TaskSummary => ({
  id,
  request: `请求 ${id}`,
  mode: 'default',
  status: 'done',
  rounds: 2,
  createdAt: T0,
  updatedAt: T0 + 5_000,
  sessionId: 'sess_old',
  pendingSends: 0,
  openPipes: 0,
  ...extra,
});
const PARENT = task('task_parent', { request: '查资料写报告', result: '报告写好了' });
const CHILD_A = task('task_child_a', { request: '查资料甲', mode: 'subtask', parentTaskId: 'task_parent', createdAt: T0 + 1_000 });
const CHILD_B = task('task_child_b', { request: '查资料乙', mode: 'subtask', parentTaskId: 'task_parent', createdAt: T0 + 2_000 });
const STORED = [PARENT, CHILD_A, CHILD_B];

let api: MockApi | undefined;

/** listed = GET /tasks（内存台账）里有的任务；库里（翻页 / 单任务回落）恒有 STORED。 */
async function renderDetail(id: string, listed: TaskSummary[]): Promise<string> {
  api = mockApi({
    '/api/v1/tasks': (url) => {
      const parent = url.searchParams.get('parentTaskId');
      return parent !== null ? STORED.filter((item) => item.parentTaskId === parent) : listed;
    },
    // 子任务面板改走专属端点 GET /tasks/:id/subtasks（库为准 + 内存实时视图覆盖）
    ...Object.fromEntries(STORED.map((item) => [`/api/v1/tasks/${item.id}/subtasks`, () => STORED.filter((child) => child.parentTaskId === item.id)])),
    ...Object.fromEntries(STORED.map((item) => [`/api/v1/tasks/${item.id}`, () => item])),
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const target = STORED.find((item) => item.id === id)!;
  await Promise.all([client.prefetchQuery(storedTaskQueries.task(id)), client.prefetchQuery({ queryKey: ['tasks'], queryFn: fetchTasks })]);
  // 第二段：页面按「本任务 / 父任务在不在列表里」决定查不查库——同一份 query 定义预取
  const inList = (taskId: string): boolean => listed.some((item) => item.id === taskId);
  if (!inList(id)) await client.prefetchQuery(storedTaskQueries.children(id));
  if (target.parentTaskId !== undefined && !inList(target.parentTaskId)) await client.prefetchQuery(storedTaskQueries.task(target.parentTaskId));
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/tasks/${id}`]}>
        <Routes>
          <Route path="/tasks/:id" element={<TaskDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});
afterEach(() => {
  api?.restore();
  api = undefined;
});

describe('任务详情：已移出内存台账的父子任务从库查', () => {
  it('父任务不在列表里：子任务面板走 GET /tasks/:id/subtasks，两个子任务按发起先后列出', async () => {
    const html = await renderDetail('task_parent', []);
    expect(api?.calls).toContain('/api/v1/tasks/task_parent/subtasks');
    expect(html).toContain(zh.chat.subtasks.hint);
    expect(html).toContain(zh.chat.subtasks.count(2, 2));
    expect(html.indexOf('查资料甲')).toBeGreaterThan(-1);
    expect(html.indexOf('查资料甲')).toBeLessThan(html.indexOf('查资料乙'));
  });

  it('子任务不在列表里：所属父任务走 GET /tasks/:id，显示父任务标题、不再标「不在当前台账里」', async () => {
    const html = await renderDetail('task_child_a', []);
    expect(api?.calls).toContain('/api/v1/tasks/task_parent');
    expect(html).toContain('查资料写报告');
    expect(html).not.toContain(zh.chat.subtasks.parentMissing);
  });

  it('追加输入框：占位例句与按钮文字走文案库（中性例句、不带人名）；已结束的任务换成「无法追加」占位', async () => {
    const done = await renderDetail('task_parent', STORED);
    expect(done).toContain(`placeholder="${zh.chat.taskCard.appendClosed}"`);
    expect(done).toContain(zh.chat.taskCard.appendSubmit);
    expect(done).not.toContain('抄送');

    const running = { ...CHILD_B, status: 'running' as const, openPipes: 1 };
    api?.restore();
    api = mockApi({ '/api/v1/tasks': () => [running], [`/api/v1/tasks/${running.id}`]: () => running, [`/api/v1/tasks/${running.id}/subtasks`]: () => [] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await Promise.all([client.prefetchQuery(storedTaskQueries.task(running.id)), client.prefetchQuery({ queryKey: ['tasks'], queryFn: fetchTasks })]);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`/tasks/${running.id}`]}>
          <Routes>
            <Route path="/tasks/:id" element={<TaskDetailPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain(`placeholder="${zh.chat.taskCard.appendPlaceholder}"`);
    expect(html).not.toContain('抄送');
  });

  it('还在列表里：照旧用列表，不查库', async () => {
    const html = await renderDetail('task_parent', STORED);
    expect(api?.calls.some((call) => call.includes('/subtasks'))).toBe(false);
    expect(html).toContain('查资料乙');
  });
});
