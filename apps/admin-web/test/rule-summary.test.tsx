/**
 * 自动化页规则表「规则」列的人话摘要（utils/ruleSummary + pages/RuleTable）：
 * - 触发内容：关键词（加引号、keyword + keywords 合并去重）/ 人脸（personId → 名字，没指定或 * = 任何已注册的人，旧键 person 原样）/
 *   定时（jobId → 提示词开头，全部 / 未绑定 / 只记了 cron 的旧规则）/ 事件 topic；
 * - 动作内容：要说的话加引号，工具名、后台任务提示词原样，旧键兜读，空的写「未填写」；
 * - 表格：第一行摘要（触发 → 动作），规则 id 降为第二行小号灰字；人脸 / 定时的名字从缓存里的人脸库、定时任务列表查；
 *   待审核、未绑定定时任务的标签照旧。
 * 本仓前端测试没有 DOM：renderToStaticMarkup + MemoryRouter + QueryClientProvider（数据预先 setQueryData 进缓存）。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: 'test.local', search: '' },
  };
});

import { RuleTable } from '../src/pages/RuleTable';
import { PERSONS_QUERY_KEY } from '../src/pages/RulePerception';
import { getMessages } from '../src/i18n/messages';
import { useLocaleStore } from '../src/i18n/locale';
import { SCHEDULE_PROMPT_PREVIEW_CHARS, ruleActionSummary, ruleSummary, ruleTriggerSummary, schedulePromptPreviews } from '../src/utils/ruleSummary';
import type { Rule } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').automation.ruleSummary;
const en = getMessages('en').automation.ruleSummary;

function rule(partial: Partial<Rule> & Pick<Rule, 'id' | 'trigger' | 'action'>): Rule {
  return { source: 'user', priority: 3, cooldown_ms: 60_000, enabled: true, ...partial };
}

const trigger = (kind: Rule['trigger']['kind'], params: Record<string, unknown>): Rule['trigger'] => ({ kind, params });
const action = (kind: Rule['action']['kind'], payload: Record<string, unknown>): Rule['action'] => ({ kind, payload });

const JOB_PROMPT = '每个工作日早上汇总今天的日程和待办，挑出需要提前准备的事项';

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('ruleTriggerSummary', () => {
  it('关键词：加引号；keyword + keywords 合并去重；空的写「未填写」', () => {
    expect(ruleTriggerSummary(trigger('keyword', { keyword: '早上好' }), zh)).toBe('「早上好」');
    expect(ruleTriggerSummary(trigger('keyword', { keyword: '早安', keywords: ['早安', ' 早上好 ', ''] }), zh)).toBe('「早安」、「早上好」');
    expect(ruleTriggerSummary(trigger('keyword', {}), zh)).toBe('未填写');
    expect(ruleTriggerSummary(trigger('keyword', { keyword: 'hi', keywords: ['hello'] }), en)).toBe('“hi”, “hello”');
  });

  it('人脸：personId 查名字，查不到原样；没指定或 * = 任何已注册的人；旧键 person 是名字，原样', () => {
    const persons = new Map([['p_1', '林夏']]);
    expect(ruleTriggerSummary(trigger('face', { personId: 'p_1' }), zh, { persons })).toBe('林夏');
    expect(ruleTriggerSummary(trigger('face', { personId: 'p_9' }), zh, { persons })).toBe('p_9');
    expect(ruleTriggerSummary(trigger('face', { personIds: ['p_1', 'p_9'] }), zh, { persons })).toBe('林夏、p_9');
    expect(ruleTriggerSummary(trigger('face', {}), zh)).toBe('任何已注册的人');
    expect(ruleTriggerSummary(trigger('face', { personId: '*' }), zh)).toBe('任何已注册的人');
    expect(ruleTriggerSummary(trigger('face', { person: '王五' }), zh)).toBe('王五');
  });

  it('定时：jobId 查提示词开头（截断加省略号）；全部；未绑定；只记了 cron 的旧规则写出表达式', () => {
    const jobs = schedulePromptPreviews([{ id: 'job7', prompt: JOB_PROMPT }, { id: 'job8', prompt: '  周报  ' }]);
    expect(jobs.get('job7')).toBe(`${Array.from(JOB_PROMPT).slice(0, SCHEDULE_PROMPT_PREVIEW_CHARS).join('')}…`);
    expect(jobs.get('job8')).toBe('周报');
    // 截断处正好是标点：去掉再接省略号，不出「…，…」
    const punct = schedulePromptPreviews([{ id: 'j', prompt: `${'一'.repeat(SCHEDULE_PROMPT_PREVIEW_CHARS - 1)}，后面还有` }]);
    expect(punct.get('j')).toBe(`${'一'.repeat(SCHEDULE_PROMPT_PREVIEW_CHARS - 1)}…`);
    expect(ruleTriggerSummary(trigger('schedule', { jobId: 'job7' }), zh, { jobs })).toBe(jobs.get('job7'));
    expect(ruleTriggerSummary(trigger('schedule', { jobId: 'job_gone' }), zh, { jobs })).toBe('job_gone');
    expect(ruleTriggerSummary(trigger('schedule', {}), zh)).toBe('全部定时任务');
    expect(ruleTriggerSummary(trigger('schedule', { jobId: '*' }), zh)).toBe('全部定时任务');
    expect(ruleTriggerSummary(trigger('schedule', { expr: '0 8 * * *' }), zh)).toBe('cron 0 8 * * *');
    expect(ruleTriggerSummary(trigger('schedule', { cron: '0 9 * * 1' }), zh)).toBe('cron 0 9 * * 1');
    expect(ruleTriggerSummary(trigger('schedule', { foo: 'bar' }), zh)).toBe('未绑定定时任务');
  });

  it('事件：topic，旧键 event 兜读', () => {
    expect(ruleTriggerSummary(trigger('event', { topic: 'sub-agent.done' }), zh)).toBe('sub-agent.done');
    expect(ruleTriggerSummary(trigger('event', { event: 'legacy.topic' }), zh)).toBe('legacy.topic');
    expect(ruleTriggerSummary(trigger('event', {}), zh)).toBe('未填写');
  });
});

describe('ruleActionSummary', () => {
  it('要说的话加引号；工具名、后台任务提示词原样；旧键兜读；空白折叠；空的写「未填写」', () => {
    expect(ruleActionSummary(action('speak', { text: '早上好！' }), zh)).toBe('「早上好！」');
    expect(ruleActionSummary(action('speak', { text: '第一行\n  第二行' }), zh)).toBe('「第一行 第二行」');
    expect(ruleActionSummary(action('tool', { name: 'get_current_time' }), zh)).toBe('get_current_time');
    expect(ruleActionSummary(action('tool', { tool: 'legacy_tool' }), zh)).toBe('legacy_tool');
    expect(ruleActionSummary(action('delegate', { request: '整理三条要点' }), zh)).toBe('整理三条要点');
    expect(ruleActionSummary(action('delegate', { prompt: '旧键提示词' }), zh)).toBe('旧键提示词');
    expect(ruleActionSummary(action('speak', { text: '   ' }), zh)).toBe('未填写');
    expect(ruleActionSummary(action('speak', { text: 'Hi' }), en)).toBe('“Hi”');
  });

  it('ruleSummary 合起来；悬停全文两行带「触发 / 动作」', () => {
    const summary = ruleSummary(rule({ id: 'r', trigger: trigger('keyword', { keyword: '现在几点' }), action: action('tool', { name: 'get_current_time' }) }), zh);
    expect(summary).toEqual({ trigger: '「现在几点」', action: 'get_current_time' });
    expect(zh.tooltipTrigger(summary.trigger)).toBe('触发：「现在几点」');
    expect(zh.tooltipAction(summary.action)).toBe('动作：get_current_time');
  });
});

describe('RuleTable「规则」列', () => {
  function render(rules: Rule[], seed: (client: QueryClient) => void = () => undefined): string {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    seed(client);
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <RuleTable rules={rules} hitCounts={new Map()} onEdit={() => undefined} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }
  const textOf = (html: string): string => html.replace(/<[^>]+>/g, '');

  it('第一行摘要（触发 → 动作），第二行小号灰字 id；待审核标签照旧', () => {
    const html = render([
      rule({ id: 'rule_86c22bed', trigger: trigger('keyword', { keyword: '早上好' }), action: action('speak', { text: '早上好！今天的日程我已经帮你看过了' }) }),
      rule({ id: 'rule_cf5b6b93', source: 'brain', enabled: false, trigger: trigger('keyword', { keyword: '开会了' }), action: action('delegate', { request: '把议程整理成三条要点' }) }),
    ]);
    const text = textOf(html);
    expect(text).toContain('「早上好」→「早上好！今天的日程我已经帮你看过了」');
    expect(text).toContain('「开会了」→把议程整理成三条要点');
    expect(html).toContain('class="cpm-rule-id"');
    expect(html).toMatch(/<code class="cpm-rule-id"[^>]*>rule_86c22bed<\/code>/);
    expect(html).toContain('cpm-rule-summary');
    // 待审核置顶，标签还在
    expect(text.indexOf('开会了')).toBeLessThan(text.indexOf('早上好'));
    expect(text).toContain('待审核');
  });

  it('定时 / 人脸：从缓存里的定时任务、人脸库查名字；未绑定定时任务的提示照旧', () => {
    const html = render(
      [
        rule({ id: 'rule_sched', trigger: trigger('schedule', { jobId: 'job7' }), action: action('speak', { text: '今天的日程汇总好了' }) }),
        rule({ id: 'rule_face', trigger: trigger('face', { personId: 'p_1' }), action: action('tool', { name: 'greet' }) }),
        rule({ id: 'rule_legacy', trigger: trigger('schedule', { expr: '0 8 * * *' }), action: action('speak', { text: '早' }) }),
      ],
      (client) => {
        client.setQueryData(['cron'], [{ id: 'job7', expr: '0 9 * * 1-5', onceAt: null, intervalMs: null, startAt: null, prompt: JOB_PROMPT, enabled: true, lastRunAt: null }]);
        client.setQueryData(PERSONS_QUERY_KEY, [{ personId: 'p_1', name: '林夏' }]);
      },
    );
    const text = textOf(html);
    expect(text).toContain(`${Array.from(JOB_PROMPT).slice(0, SCHEDULE_PROMPT_PREVIEW_CHARS).join('')}…→「今天的日程汇总好了」`);
    expect(text).toContain('林夏→greet');
    expect(text).toContain('cron 0 8 * * *→「早」');
    expect(text).toContain('不会触发 · 请重新选择定时任务');
  });

  it('名字查不到（接口没回来）：退回原始 id，不报错', () => {
    const text = textOf(render([rule({ id: 'rule_sched', trigger: trigger('schedule', { jobId: 'job7' }), action: action('speak', { text: '到点了' }) })]));
    expect(text).toContain('job7→「到点了」');
  });

  it('跟着界面语言走', () => {
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    const text = textOf(render([rule({ id: 'rule_x', trigger: trigger('keyword', { keyword: 'good morning' }), action: action('speak', { text: 'Morning!' }) })]));
    expect(text).toContain('“good morning”→“Morning!”');
  });
});
