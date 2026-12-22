/**
 * 过程组渲染（components/workspace/ProcessGroupView.tsx，经 ActivityStream 接线）：
 * 运行中且在流尾自动展开（阶段 / 轮次 / 一行一步 / 打字光标）；对话已继续则只剩组头一行；
 * 终态折叠成一行（状态 · N 步 · 耗时 · 摘要 · 查看结论，aria-expanded=false）；失败红字原因；已停止；
 * 「未口播」标记；显式展开态持久化生效；回放页展开体换成页面给的任务过程；思考组；六语组头文案非空。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrainTaskMessage, BrainTaskProgress, DelegationUpdateMessage } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  // 展开态 store 经 zustand persist 写 window.localStorage：node 环境摆一个内存版
  const data = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '' },
  };
  (g.window as Record<string, unknown>).localStorage ??= localStorage;
});

import { ActivityStream } from '../src/components/workspace/ActivityStream';
import { formatDurationShort } from '../src/api/sessions';
import { useLocaleStore, LOCALES } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { useProcessGroupExpanded } from '../src/store/processGroupExpanded';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').activity;

function render(node: React.ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

const update = (status: DelegationUpdateMessage['status'], ts: number, summary = '查天气'): DelegationUpdateMessage => ({ type: 'delegation.update', delegationId: 'd1', status, summary, ts });
const msg = (seq: number, kind: string, content: string, ts: number, progress?: BrainTaskProgress): BrainTaskMessage =>
  ({ seq, taskId: 'd1', role: 'assistant', kind: kind as BrainTaskMessage['kind'], content, iteration: 1, ts, ...(progress !== undefined ? { progress } : {}) }) as BrainTaskMessage;
const PROGRESS: BrainTaskProgress = { round: 3, maxRounds: 8, phase: 'tool', tool: 'web_search', elapsedMs: 12_000, ts: 3_500, subtasks: { total: 2, done: 1 } };
const STEPS = [msg(1, 'tool_call', '[web_search] 北京 天气', 3_000), msg(2, 'progress', '第 3/8 轮', 3_500, PROGRESS)];

type Props = Parameters<typeof ActivityStream>[0];
function stream(overrides: Partial<Props> = {}): string {
  const props: Props = {
    transcript: [{ id: 1, role: 'assistant', text: '好，我让后台去查。', ts: 1_000, closed: true }],
    delegationEvents: [update('running', 2_000)],
    delegationMessages: { d1: STEPS },
    delegations: [update('running', 2_000)],
    interrupts: [],
    ...overrides,
  };
  return render(<ActivityStream {...props} />);
}

const headerOf = (html: string): string => html.slice(html.indexOf('cpm-process-group'), html.indexOf('</section>'));

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useProcessGroupExpanded, { expanded: {} });
});

describe('运行中', () => {
  it('在流尾：自动展开——组头写阶段 · 轮次 · 子任务 · 耗时，展开体一行一步 + 进行中尾行打字光标，页脚「查看轨迹」', () => {
    const html = stream();
    const header = headerOf(html);
    expect(header).toContain('aria-expanded="true"');
    expect(header).toContain(`${zh.phases.tool}${zh.progress.tool('web_search')}`);
    expect(header).toContain(zh.progress.round(3, 8));
    expect(header).toContain(zh.process.subtasks(1, 2));
    expect(header).toContain('cpm-process-dot-live');
    expect(header).toContain(`aria-label="${zh.process.groupAria('查天气')}"`);
    expect(html).toContain('cpm-process-body');
    expect(html).toContain(`>${zh.taskKinds.tool_call}</b>`);
    expect(html).toContain('[web_search] 北京 天气');
    expect(html).toContain(zh.process.processing);
    expect(html).toContain('cpm-typing-caret');
    expect(html).toContain(zh.process.viewTrace);
    expect(html).toContain('href="/tasks/d1?from=chat"');
    // 过程项不再各自成行：没有旧的类别徽标行 / 芯片 / 返回标记
    expect(html).not.toContain('cpm-task-kind');
  });

  it('对话已继续（不在流尾）：只剩组头一行实时摘要，展开体不渲染', () => {
    const html = stream({ transcript: [{ id: 1, role: 'assistant', text: '好，我让后台去查。', ts: 1_000, closed: true }, { id: 2, role: 'user', text: '顺便看看明天', ts: 5_000, closed: true }] });
    expect(headerOf(html)).toContain('aria-expanded="false"');
    expect(html).toContain(`${zh.phases.tool}${zh.progress.tool('web_search')}`);
    expect(html).not.toContain('cpm-process-body');
    expect(html.indexOf('cpm-process-group')).toBeLessThan(html.indexOf('顺便看看明天'));
  });

  it('排队中：组头「排队中」；没有结构化进度时组头落最后一步', () => {
    expect(stream({ delegationEvents: [update('queued', 2_000)], delegations: [update('queued', 2_000)], delegationMessages: {} })).toContain(zh.process.queued);
    const html = stream({ delegationMessages: { d1: [msg(1, 'subagent', '子 Agent 汇报：三个空档', 3_000)] } });
    expect(headerOf(html)).toContain(`${zh.taskKinds.subagent} · 子 Agent 汇报：三个空档`);
  });

  it('显式折叠过（持久化）：流尾的进行中组也只剩一行', () => {
    seedStore(useProcessGroupExpanded, { expanded: { 'g-d1': false } });
    const html = stream();
    expect(headerOf(html)).toContain('aria-expanded="false"');
    expect(html).not.toContain('cpm-process-body');
  });
});

describe('终态', () => {
  const done = { delegationEvents: [update('running', 2_000), update('done', 6_000, '北京今天晴，22℃，适合出门')], delegations: [update('done', 6_000, '北京今天晴，22℃，适合出门')] };

  it('已完成：折叠成一行「已完成 · N 步 · 耗时 · 结论摘要」+ 查看结论，aria-expanded=false，无展开体', () => {
    const html = stream(done);
    const header = headerOf(html);
    expect(header).toContain('aria-expanded="false"');
    expect(header).toContain(`>${zh.process.done}<`);
    expect(header).toContain(zh.process.steps(2));
    expect(header).toContain(formatDurationShort(4_000));
    expect(header).toContain('北京今天晴，22℃，适合出门');
    expect(header).toContain(`>${zh.result.viewDone}<`);
    expect(header).not.toContain('cpm-process-dot-live');
    expect(html).not.toContain('cpm-process-body');
    expect(html).not.toContain(zh.process.afterEndShort);
  });

  it('失败：红点 + 一行原因 + 查看失败原因；已停止：灰点「已停止」', () => {
    const failed = stream({ delegationEvents: [update('running', 2_000), update('failed', 6_000, '连不上日历服务：ECONNREFUSED')], delegations: [update('failed', 6_000, '连不上日历服务：ECONNREFUSED')] });
    expect(headerOf(failed)).toContain(`>${zh.process.failed}<`);
    expect(headerOf(failed)).toContain('ECONNREFUSED');
    expect(headerOf(failed)).toContain(`>${zh.result.viewFailed}<`);
    const cancelled = stream({ delegationEvents: [update('running', 2_000), update('cancelled', 6_000, '用户停止')], delegations: [update('cancelled', 6_000, '用户停止')] });
    expect(headerOf(cancelled)).toContain(`>${zh.process.cancelled}<`);
    expect(headerOf(cancelled)).toContain(`>${zh.result.viewCancelled}<`);
  });

  it('会话结束后才完成：组头带「未口播」短标，悬停全句', () => {
    const html = stream({ ...done, settledAfterEnd: { d1: true } });
    expect(headerOf(html)).toContain(zh.process.afterEndShort);
    expect(headerOf(html)).toContain(`title="${zh.process.afterEnd}"`);
  });

  it('显式展开过（持久化）：终态组展开——一行一步 + 结论折叠钮 + 查看轨迹', () => {
    seedStore(useProcessGroupExpanded, { expanded: { 'g-d1': true } });
    const html = stream(done);
    expect(headerOf(html)).toContain('aria-expanded="true"');
    expect(html).toContain('cpm-process-body');
    expect(html).toContain(`>${zh.taskKinds.tool_call}</b>`);
    expect(html).toContain(`>${zh.taskKinds.progress}</b>`);
    expect(html).toContain(zh.result.viewDone);
    expect(html).toContain(zh.process.viewTrace);
  });

  it('回放页：展开体换成页面给的任务过程，查看轨迹不带 from=chat', () => {
    seedStore(useProcessGroupExpanded, { expanded: { 'g-d1': true } });
    const html = stream({ ...done, delegationMessages: {}, replay: { utterances: [], renderTaskPanel: (id) => <div>PANEL-{id}</div> } });
    expect(html).toContain('PANEL-d1');
    expect(html).not.toContain('from=chat');
  });
});

describe('思考组与六语', () => {
  it('思考组：收口的折叠成「思考 · N 段 · 预览」；想→派并入委派组后不再单独成组', () => {
    const alone = stream({ delegationEvents: [], delegations: [], delegationMessages: {}, thinks: [{ id: 1, ts: 500, text: '用户要查天气，先确定城市' }, { id: 2, ts: 600, text: '北京' }] });
    expect(alone).toContain(`aria-label="${zh.process.thinkAria}"`);
    expect(alone).toContain(`>${zh.process.thinking}<`);
    expect(alone).toContain(zh.process.segments(2));
    // 组头预览取最后一段思考（最新的结论性内容），全文在展开体
    expect(alone).toContain(' · 北京<');
    expect(alone).not.toContain('用户要查天气，先确定城市');
    expect(alone).toContain('aria-expanded="false"');
    const merged = stream({ thinks: [{ id: 1, ts: 1_500, text: '先确定城市' }] });
    expect(merged.match(/class="cpm-process-group/g)).toHaveLength(1);
    expect(merged).toContain('cpm-think-fold');
    expect(merged).toContain('先确定城市');
  });

  it('六语：过程组 / 阶段 / 进度 / 时间文案都非空', () => {
    for (const locale of LOCALES) {
      const words = getMessages(locale).activity;
      for (const [key, value] of Object.entries(words.process)) {
        const text = typeof value === 'function' ? (value as (...args: never[]) => string)(...([2, 3] as never[])) : value;
        expect(text.trim(), `${locale}.process.${key}`).not.toBe('');
      }
      for (const phase of Object.keys(zh.phases) as Array<keyof typeof zh.phases>) expect(words.phases[phase].trim(), `${locale}.phases.${phase}`).not.toBe('');
      expect(words.progress.round(1, 2).trim()).not.toBe('');
      expect(words.progress.elapsed(3).trim()).not.toBe('');
      expect(words.time.previousSession('x').trim()).not.toBe('');
      expect(words.time.at('x').trim()).not.toBe('');
    }
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    const html = stream();
    expect(html).toContain(getMessages('en').activity.phases.tool);
  });
});
