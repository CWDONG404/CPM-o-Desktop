/**
 * 子任务实时态列表（SubtaskList；任务详情页「子任务」面板）的静态渲染（纯 Node，renderToStaticMarkup）：
 * - 并发 fan-out 多个子任务各自成行、各带实时进度（第几步 · 工具 · 已耗时）；
 * - 进行中 / 排队 可「停止这个子任务」（stopAria 按钮）；终态不出停止钮；cancelling 出禁用「正在停止…」；
 * - 计数纯函数 settled / running。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

// 组件依赖链（store）载入时会碰 window：载入前摆一个最小 window（vi.hoisted 先于 import）
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout: () => 0,
    clearTimeout: noop,
    location: { protocol: 'http:', host: 'test.local', search: '' },
  };
});

import { SubtaskList, runningSubtaskCount, settledSubtaskCount } from '../src/components/workspace/SubtaskList';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import type { TaskStatus, TaskSummary } from '../src/types/api';

function render(node: React.ReactElement): string {
  return renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>);
}

const messages = getMessages(useLocaleStore.getState().locale);
const chat = messages.chat;
const activity = messages.activity;

function sub(id: string, status: TaskStatus, extra: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id,
    request: `子目标 ${id}`,
    mode: 'subtask',
    parentTaskId: 'task_p',
    status,
    rounds: 2,
    createdAt: 1_000,
    updatedAt: 2_000,
    pendingSends: 0,
    openPipes: 0,
    ...extra,
  };
}

const noop = (): void => undefined;

describe('SubtaskList 实时态渲染', () => {
  it('并发 fan-out：运行中行带实时进度（第几步 · 工具 · 已耗时）与「停止这个子任务」按钮', () => {
    const task = sub('task_a', 'running', { lastProgress: { round: 2, maxRounds: 8, phase: 'tool', tool: 'web_search', elapsedMs: 12_000 } });
    const html = render(<SubtaskList subtasks={[task]} onOpen={noop} onStop={noop} />);
    expect(html).toContain('子目标 task_a');
    expect(html).toContain(activity.progress.round(2, 8)); // 第几步（随语言）
    expect(html).toContain('web_search');
    expect(html).toContain('推理中'); // 状态文案（与任务页 STATUS_TEXT 同款固定中文）
    // 停止这个子任务：按钮 aria-label 带 goal
    expect(html).toContain(`aria-label="${chat.subtasks.stopAria('子目标 task_a')}"`);
  });

  it('排队中也能停（pending 属进行中）', () => {
    const html = render(<SubtaskList subtasks={[sub('task_q', 'pending', { rounds: 0 })]} onOpen={noop} onStop={noop} />);
    expect(html).toContain('排队中');
    expect(html).toContain(`aria-label="${chat.subtasks.stopAria('子目标 task_q')}"`);
  });

  it('已完成：出结论摘要、不再出停止钮', () => {
    const html = render(<SubtaskList subtasks={[sub('task_d', 'done', { result: '查到答案是 42' })]} onOpen={noop} onStop={noop} />);
    expect(html).toContain('已完成');
    expect(html).toContain('查到答案是 42');
    expect(html).not.toContain(chat.subtasks.stopAria('子目标 task_d'));
  });

  it('失败：出错误原因、不出停止钮', () => {
    const html = render(<SubtaskList subtasks={[sub('task_f', 'failed', { error: '模型服务出错' })]} onOpen={noop} onStop={noop} />);
    expect(html).toContain('失败');
    expect(html).toContain('模型服务出错');
    expect(html).not.toContain(chat.subtasks.stopAria('子目标 task_f'));
  });

  it('正在停止：出禁用态「正在停止…」，不出可点停止钮', () => {
    const html = render(<SubtaskList subtasks={[sub('task_c', 'cancelling')]} onOpen={noop} onStop={noop} />);
    expect(html).toContain(chat.taskStop.cancelling);
    expect(html).toContain('disabled');
    expect(html).not.toContain(chat.subtasks.stopAria('子目标 task_c'));
  });

  it('并发多个子任务各自成行（N 行各带 goal）', () => {
    const tasks = [sub('task_a', 'running'), sub('task_b', 'running'), sub('task_c', 'pending', { rounds: 0 })];
    const html = render(<SubtaskList subtasks={tasks} onOpen={noop} onStop={noop} />);
    for (const id of ['task_a', 'task_b', 'task_c']) expect(html).toContain(`子目标 ${id}`);
  });
});

describe('子任务计数纯函数', () => {
  const tasks = [sub('a', 'running'), sub('b', 'waiting_tool'), sub('c', 'pending'), sub('d', 'done'), sub('e', 'failed'), sub('f', 'cancelling')];
  it('running：pending/running/waiting_tool/paused 算在跑（不含 cancelling）', () => {
    expect(runningSubtaskCount(tasks)).toBe(3); // a,b,c
  });
  it('settled：done/failed/cancelled/destroyed 算终态（不含 cancelling）', () => {
    expect(settledSubtaskCount(tasks)).toBe(2); // d,e
  });
});
