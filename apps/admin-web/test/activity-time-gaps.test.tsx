/**
 * 隐式时间戳与时间分隔线：insertTimeGaps（<5 分钟不插、≥5 分钟插在后一条之前、首条不插、跨日 dayChanged、
 * 自定义阈值、原条目引用不变）；ActivityRow 无左列、右侧 <time dateTime title> 悬停才显（class cpm-row-time）、
 * 格式随语言；ActivityStream 把分隔线渲染成 role=separator，流首 lead 一行同形。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '' },
  };
});

import { TIME_GAP_MS, insertTimeGaps, type ActivityItem } from '../src/store/activity';
import { ActivityRow, formatRowTime } from '../src/components/workspace/ActivityParts';
import { ActivityStream } from '../src/components/workspace/ActivityStream';
import { TimeGapLine } from '../src/components/workspace/TimeGapLine';
import { formatClock } from '../src/api/sessions';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').activity;
const say = (id: number, ts: number): ActivityItem => ({ kind: 'utterance', id: `u-${id}`, ts, role: 'user', text: `话${id}` });
// 2020 年的某个下午：日期标签恒为 M-DD（不随今天漂）
const T0 = new Date(2020, 4, 6, 14, 0, 0).getTime();

function render(node: React.ReactElement): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('insertTimeGaps', () => {
  it('首条不插；<5 分钟不插；≥5 分钟插在后一条之前，id 带时刻', () => {
    expect(TIME_GAP_MS).toBe(5 * 60_000);
    const a = say(1, T0);
    const b = say(2, T0 + TIME_GAP_MS - 1);
    const c = say(3, T0 + TIME_GAP_MS - 1 + TIME_GAP_MS);
    const out = insertTimeGaps([a, b, c]);
    expect(out.map((entry) => entry.kind)).toEqual(['utterance', 'utterance', 'timegap', 'utterance']);
    expect(out[2]).toEqual({ kind: 'timegap', id: `tg-${c.ts}`, ts: c.ts, dayChanged: false });
    // 原条目引用不变（渲染层按引用做 memo）
    expect(out[0]).toBe(a);
    expect(out[3]).toBe(c);
    expect(insertTimeGaps([])).toEqual([]);
    expect(insertTimeGaps([a])).toEqual([a]);
  });

  it('跨日：dayChanged=true（按本机时区的日）；阈值可定制', () => {
    const night = new Date(2020, 4, 6, 23, 58).getTime();
    const morning = new Date(2020, 4, 7, 0, 4).getTime();
    const out = insertTimeGaps([say(1, night), say(2, morning)]);
    expect(out[1]).toMatchObject({ kind: 'timegap', dayChanged: true });
    const custom = insertTimeGaps([say(1, T0), say(2, T0 + 60_000)], { gapMs: 60_000 });
    expect(custom.map((entry) => entry.kind)).toEqual(['utterance', 'timegap', 'utterance']);
  });
});

describe('ActivityRow / TimeGapLine', () => {
  it('ActivityRow：无左侧时间列；右侧 <time dateTime title class=cpm-row-time>，内容在前', () => {
    const html = render(
      <ActivityRow ts={T0} id="x">
        <span>内容</span>
      </ActivityRow>,
    );
    expect(html).toContain('class="cpm-activity-row"');
    expect(html).toContain('data-activity-id="x"');
    expect(html).toContain('class="cpm-row-time"');
    expect(html).toContain(`dateTime="${new Date(T0).toISOString()}"`);
    expect(html).toContain(`title="${zh.time.at(formatRowTime(T0, 'zh-CN'))}"`);
    expect(html).toContain(`>${formatRowTime(T0, 'zh-CN')}</time>`);
    expect(html.indexOf('内容')).toBeLessThan(html.indexOf('<time'));
    // 左侧不再有等宽时间列
    expect(html.indexOf('width:58px')).toBeGreaterThan(html.indexOf('内容'));
  });

  it('时间格式随语言：英文界面用 en-US 标签', () => {
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    const html = render(
      <ActivityRow ts={T0}>
        <span>x</span>
      </ActivityRow>,
    );
    expect(html).toContain(getMessages('en').activity.time.at(formatRowTime(T0, 'en')));
    expect(formatRowTime(T0, 'en')).toBe(new Date(T0).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }));
  });

  it('TimeGapLine：role=separator，时刻小字；跨日前缀日期；lead 文案整行替换', () => {
    const plain = render(<TimeGapLine ts={T0} />);
    expect(plain).toContain('role="separator"');
    expect(plain).toContain(`aria-label="${formatClock(T0)}"`);
    expect(render(<TimeGapLine ts={T0} dayChanged />)).toContain(`5-06 ${formatClock(T0)}`);
    expect(render(<TimeGapLine ts={T0} label="上一会话 · 5-06 14:00–14:20" />)).toContain('>上一会话 · 5-06 14:00–14:20</time>');
  });
});

describe('ActivityStream', () => {
  const props = { delegationEvents: [], delegationMessages: {}, delegations: [], interrupts: [] };

  it('相邻条目隔 ≥5 分钟插一条居中时间线；首条前没有；打断不再在流内成行', () => {
    const html = render(
      <ActivityStream
        {...props}
        transcript={[
          { id: 1, role: 'user', text: '第一句', ts: T0, closed: true },
          { id: 2, role: 'assistant', text: '紧接着', ts: T0 + 10_000, closed: true },
          { id: 3, role: 'user', text: '十分钟后', ts: T0 + 600_000, closed: true },
        ]}
        interrupts={[{ unitIndex: 3, ts: T0 + 20_000 }]}
      />,
    );
    expect(html.match(/role="separator"/g)).toHaveLength(1);
    expect(html).toContain(`aria-label="${formatClock(T0 + 600_000)}"`);
    expect(html.indexOf('紧接着')).toBeLessThan(html.indexOf('role="separator"'));
    expect(html.indexOf('role="separator"')).toBeLessThan(html.indexOf('十分钟后'));
    expect(html).not.toContain('已打断');
    // 气泡：不再逐条写角色名，读屏用 aria-label；▶ 收进悬停元信息行（不标来源）
    expect(html).not.toContain(`>${zh.roles.user}<`);
    expect(html).toContain(`aria-label="${zh.roles.user}"`);
    expect(html).toContain(`aria-label="${zh.roles.assistant}"`);
    expect(html.match(/cpm-bubble-meta/g)?.length).toBe(3);
    expect(html.match(/class="cpm-row-time"/g)?.length).toBe(3);
  });

  it('lead：流首一行与时间线同形', () => {
    const html = render(<ActivityStream {...props} transcript={[{ id: 1, role: 'user', text: '第一句', ts: T0, closed: true }]} lead={zh.time.previousSession('5-06 14:00–14:20')} />);
    expect(html).toContain(`>${zh.time.previousSession('5-06 14:00–14:20')}</time>`);
    expect(html.indexOf('role="separator"')).toBeLessThan(html.indexOf('第一句'));
  });
});
