/**
 * schedule 规则 ⇄ 定时任务：
 * - utils/ruleParams 的 scheduleRuleBinding / SCHEDULE_RULE_ALL_JOBS 与 @cpmo/protocol 逐条一致（前端镜像实现防漂移——
 *   admin-web 不对 protocol 做运行时依赖）；口径：'*' 或空参数 = 全部、带 jobId = 定向、只有 {expr}（旧版表单）= 未绑定不触发；
 * - 定时任务表（pages/TaskTables.tsx「任务 › 定时」）：有 lastTaskId 的行「上次触发」后带「看结果」，没有的不带；
 *   hint 写执行语义；空表文案。
 * （规则表的未绑定提示与编辑抽屉在 rules-page.test.tsx / rule-params.test.ts；触发方式文案见 cron-schedule.test.ts。）
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as protocol from '@cpmo/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CronTable } from '../src/pages/TaskTables';
import { SCHEDULE_RULE_ALL_JOBS, scheduleRuleBinding } from '../src/utils/ruleParams';
import type { CronJobView } from '../src/types/api';

/** 服务端渲染时 React 对 useLayoutEffect（路由 / antd 内部）打的固定告警不算问题；其余 console.error（如 key 告警）一律记下来断言为空。 */
let consoleErrors: string[] = [];
beforeEach(() => {
  consoleErrors = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    const text = args.map(String).join(' ');
    if (!text.includes('useLayoutEffect does nothing on the server')) consoleErrors.push(text);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(consoleErrors).toEqual([]);
});

const job = (id: string, over: Partial<CronJobView> = {}): CronJobView => ({
  id,
  expr: '0 8 * * *',
  onceAt: null,
  intervalMs: null,
  startAt: null,
  prompt: `提示词 ${id}`,
  enabled: true,
  lastRunAt: null,
  createdAt: 1,
  ...over,
});

/** 覆盖 protocol 口径各分支的参数形状（含旧版规则页写的 {expr}、模型自拟的 {cron}、脏值）。 */
const PARAMS: Array<Record<string, unknown>> = [
  {},
  { jobId: '*' },
  { jobId: '' },
  { jobId: null },
  { jobId: 'cron_1' },
  { jobIds: ['cron_1', 'cron_2'] },
  { jobId: 'cron_1', jobIds: ['cron_2', '*'] },
  { jobIds: [] },
  { jobIds: ['', 3] },
  { jobId: 42 },
  { expr: '0 8 * * *' },
  { cron: '0 8 * * *' },
  { expr: '' },
  { expr: null, jobIds: [] },
  { jobId: 'cron_1', expr: '0 8 * * *' },
];

describe('scheduleRuleBinding：utils/ruleParams 与 @cpmo/protocol 逐条一致', () => {
  it('通配值相同', () => {
    expect(SCHEDULE_RULE_ALL_JOBS).toBe(protocol.SCHEDULE_RULE_ALL_JOBS);
  });

  it.each(PARAMS.map((params) => [JSON.stringify(params), params] as const))('%s', (_label, params) => {
    expect(scheduleRuleBinding(params)).toEqual(protocol.scheduleRuleBinding(params));
  });

  it('口径：* 或空参数 = 全部；带 jobId = 定向；只有 {expr}（旧版规则页）= 未绑定', () => {
    expect(scheduleRuleBinding({})).toEqual({ kind: 'all' });
    expect(scheduleRuleBinding({ jobId: '*' })).toEqual({ kind: 'all' });
    expect(scheduleRuleBinding({ jobId: 'cron_1' })).toEqual({ kind: 'jobs', jobIds: ['cron_1'] });
    expect(scheduleRuleBinding({ expr: '0 8 * * *' })).toEqual({ kind: 'unbound' });
  });
});

describe('CronTable（任务 › 定时）', () => {
  const render = (jobs: CronJobView[]): string => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(['cron'], jobs);
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <CronTable />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  };

  it('有 lastTaskId 的行「上次触发」后带「看结果」，还没发起过的不带；hint 写执行语义', () => {
    const html = render([
      job('cron_ran', { lastRunAt: Date.UTC(2026, 9, 16, 0, 0, 0), lastTaskId: 'task_9f8e' }),
      job('cron_new', { prompt: '还没跑过的' }),
    ]);
    expect(html).toContain('到点由任务模型在后台执行提示词，结果进「任务」；暂停立即生效');
    expect(html.match(/>看结果</g)?.length).toBe(1);
    expect(html).toContain('title="查看定时任务 cron_ran 最近一次发起的后台任务 task_9f8e"');
    expect(html).toContain('还没跑过');
  });

  it('空表文案：引导新建或在对话里让后台定一个', () => {
    expect(render([])).toContain('还没有定时任务——点右上「新建定时任务」，或在对话里让后台帮你定一个');
  });
});
