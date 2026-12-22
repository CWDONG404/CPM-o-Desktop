/**
 * 前台委派动作标记的渲染（components/workspace/DelegationActionChip.tsx，经 ActivityStream 接线）：
 * - 用户反馈里的场景：问亚运会 → 前台委派成奥运会 → 用户纠正「我说的是亚运会」→ 纠正之后流里出一行
 *   「已补充到任务「2024年巴黎奥运会…」：我说的是亚运会」，落在纠正那句之后（不收进过程组、不在组锚点处）；
 * - 新建任务不另出芯片（过程组组头即标记），过程组照常一组；
 * - 相邻的同任务查进度合成一条「×2」，进度句取最新；没去查进度的提醒带补报的进度句；
 * - 胶囊样式沿用老「已转入后台任务」芯片（圆角 999、细边、浅底、12px），role=note + aria-label + title 全文；
 * - 英文界面整句英文；回放页同样出标记。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DelegationActionMessage, DelegationUpdateMessage } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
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
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { useProcessGroupExpanded } from '../src/store/processGroupExpanded';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').activity.actions;
const en = getMessages('en').activity.actions;
const T0 = 1_791_000_000_000;
const TITLE = '2024年巴黎奥运会中国队金牌、银牌、铜牌数量';
const SHORT = '2024年巴黎奥运会中国队金牌、银…';

function render(node: React.ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

const update = (status: DelegationUpdateMessage['status'], ts: number, summary = TITLE): DelegationUpdateMessage => ({ type: 'delegation.update', delegationId: 'd1', status, summary, ts });
const act = (fields: Partial<DelegationActionMessage> & Pick<DelegationActionMessage, 'action' | 'ts'>): DelegationActionMessage => ({ type: 'delegation.action', delegationId: 'd1', title: TITLE, ...fields });

type Props = Parameters<typeof ActivityStream>[0];
function stream(overrides: Partial<Props> = {}): string {
  const props: Props = {
    transcript: [
      { id: 1, role: 'user', text: '帮我查一下今年亚运会，这个中国队获了多少金，多少铜多少银。', ts: T0, closed: true },
      { id: 2, role: 'assistant', text: '好，我查一下今年奥运会中国队的奖牌数。', ts: T0 + 7_000, closed: true },
      { id: 3, role: 'user', text: '我说的是亚运会。', ts: T0 + 21_000, closed: true },
    ],
    delegationEvents: [update('running', T0 + 8_000), update('running', T0 + 23_000, '追加：我说的是亚运会')],
    delegationMessages: {},
    delegationActions: [
      act({ toolCallId: 'tc_1', action: 'new', text: TITLE, ts: T0 + 8_000 }),
      act({ toolCallId: 'tc_2', action: 'append', text: '我说的是亚运会', ts: T0 + 23_000 }),
    ],
    delegations: [update('running', T0 + 23_000, '追加：我说的是亚运会')],
    interrupts: [],
    ...overrides,
  };
  return render(<ActivityStream {...props} />);
}

const chips = (html: string): string[] => [...html.matchAll(/<div role="note"[^>]*class="cpm-action-chip"[^>]*>[\s\S]*?<\/div>/g)].map((match) => match[0]);

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useProcessGroupExpanded, { expanded: {} });
});

describe('对话页', () => {
  it('纠正之后出「已补充到任务「…」：我说的是亚运会」，落在纠正那句之后；新建任务不另出芯片、过程组照常一组', () => {
    const html = stream();
    const found = chips(html);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('data-action="append"');
    const label = zh.append(SHORT, '我说的是亚运会');
    expect(label).toBe('已补充到任务「2024年巴黎奥运会中国队金牌、银…」：我说的是亚运会');
    expect(found[0]).toContain(label);
    // 悬停 / 读屏是全文：任务名不截短
    const whole = zh.append(TITLE, '我说的是亚运会');
    expect(found[0]).toContain(`aria-label="${zh.aria(whole)}"`);
    expect(found[0]).toContain(`title="${whole}"`);
    // 位置：纠正那句之后（流内顺序），且在过程组之外
    expect(html.indexOf('我说的是亚运会。')).toBeLessThan(html.indexOf('cpm-action-chip'));
    expect(html.indexOf('cpm-process-group')).toBeLessThan(html.indexOf('我说的是亚运会。'));
    expect(html.match(/class="cpm-process-group/g)).toHaveLength(1);
    // 胶囊样式（沿用老「已转入后台任务」芯片）
    expect(found[0]).toMatch(/border-radius:999px/);
    expect(found[0]).toMatch(/font-size:12px/);
  });

  it('相邻的同任务查进度合成一条「×2」，进度句取最新；没去查进度的提醒带补报的进度句', () => {
    const html = stream({
      transcript: [{ id: 1, role: 'user', text: '进度怎么样？', ts: T0, closed: true }],
      delegationEvents: [update('running', T0 - 60_000)],
      delegations: [update('running', T0 - 60_000)],
      delegationActions: [
        act({ toolCallId: 'q1', action: 'query', count: 1, reply: '还在办：第1轮，已用20秒。', ts: T0 + 1_000 }),
        act({ toolCallId: 'q2', action: 'query', count: 1, reply: '还在办：第2轮，正在联网搜索，已用35秒。', ts: T0 + 2_000 }),
        act({ action: 'unqueried', detail: 'reported', count: 1, text: '好了没', reply: '还在办：第3轮，已用50秒。', ts: T0 + 9_000 }),
      ],
    });
    const found = chips(html);
    expect(found).toHaveLength(2);
    expect(found[0]).toContain(zh.query(SHORT));
    expect(found[0]).toContain('还在办：第2轮，正在联网搜索，已用35秒。');
    expect(found[0]).not.toContain('还在办：第1轮');
    expect(found[0]).toContain(`>${zh.repeat(2)}<`);
    expect(found[1]).toContain('data-action="unqueried"');
    expect(found[1]).toContain(zh.unqueriedReported);
    expect(found[1]).toContain('还在办：第3轮，已用50秒。');
  });

  it('取消 / 取消全部 / 没有转入后台各一行；英文界面整句英文', () => {
    const actions = [
      act({ toolCallId: 'c1', action: 'cancel', count: 1, ts: T0 + 30_000 }),
      act({ toolCallId: 'c2', action: 'cancel', detail: 'all', count: 3, ts: T0 + 31_000 }),
      act({ toolCallId: 'r1', action: 'rejected', detail: 'backend_off', ts: T0 + 32_000 }),
    ];
    const zhHtml = stream({ delegationActions: actions });
    expect(chips(zhHtml).map((chip) => /data-action="(\w+)"/.exec(chip)?.[1])).toEqual(['cancel', 'cancel', 'rejected']);
    expect(zhHtml).toContain(zh.cancel(SHORT));
    expect(zhHtml).toContain(zh.cancelAll(3));
    expect(zhHtml).toContain(zh.rejected.backendOff);
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    const enHtml = stream({ delegationActions: actions });
    expect(enHtml).toContain(en.cancel(SHORT));
    expect(enHtml).toContain('Cancelled all tasks (3)');
    expect(enHtml).toContain('Not handed to the background: this session has no background');
  });
});

describe('回放页', () => {
  it('回放形态同样出标记（全量、不截尾）', () => {
    const html = stream({ replay: { utterances: [], renderTaskPanel: (id) => <div>PANEL-{id}</div> } });
    expect(chips(html)).toHaveLength(1);
    expect(html).toContain(zh.append(SHORT, '我说的是亚运会'));
  });
});
