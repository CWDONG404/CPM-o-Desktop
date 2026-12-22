/**
 * 观测页（IA 1015 · 09）：
 * - 前后台交互页「立即压缩并切换」作用于当前会话：按钮包在确认框里，按钮本身不直接触发，确认（onConfirm）后才发；
 * - 记忆延续卡未开启时：文案给真实路径（设置 › 对话 › 会话切换与记忆），并给直达开关的入口——
 *   深链 ?ns=rotation&field=enabled 落到「对话」组、行内高亮（rotation 并在对话组，enabled 是常用档）；
 * - 监控页时延瓦片：四张同时没样本时合成一行（指标名都在、「窗口内暂无样本」只说一次）；有任一张有样本就逐张显示。
 */
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Button, Popconfirm } from 'antd';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

// store/settingsModal 在 DEV 下会往 window 挂调试口：载入前摆一个最小的 window
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= { matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), addEventListener: noop, removeEventListener: noop, setTimeout: (): number => 0, clearTimeout: noop };
});

import { NO_SAMPLES_TEXT, StatTileRow, allStatsEmpty, type StatTileItem } from '../src/components/metrics/StatTile';
import { ROTATION_STATUS_QUERY_KEY, ROTATION_SWITCH_QUERY, RotationDiagCard, RotationTriggerView } from '../src/components/rotation/RotationDiagCard';
import { buildSettingsSections, fieldPlacementOf, parseSettingsQuery, resolveSettingsTarget, SETTINGS_SECTIONS } from '../src/components/settings/settingsSections';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import type { MetricStats } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const words = zh.rotation.diag;

function render(node: ReactNode, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })): string {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('立即压缩并切换：先确认', () => {
  it('确认框包住按钮；按钮没有 onClick，确认后才调用', () => {
    const onConfirm = vi.fn();
    const element = RotationTriggerView({ words, cancelText: zh.common.cancel, pending: false, onConfirm }) as ReactElement<Record<string, unknown>>;
    expect(element.type).toBe(Popconfirm);
    expect(element.props.title).toBe(words.triggerConfirmTitle);
    expect(element.props.okText).toBe(words.triggerConfirmOk);
    const button = element.props.children as ReactElement<Record<string, unknown>>;
    expect(isValidElement(button) && button.type === Button).toBe(true);
    expect(button.props.onClick).toBeUndefined();
    expect(onConfirm).not.toHaveBeenCalled();
    (element.props.onConfirm as () => void)();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    // 发送中：确认框禁用、按钮转圈
    const pending = RotationTriggerView({ words, cancelText: zh.common.cancel, pending: true, onConfirm }) as ReactElement<Record<string, unknown>>;
    expect(pending.props.disabled).toBe(true);
    expect((pending.props.children as ReactElement<Record<string, unknown>>).props.loading).toBe(true);
  });

  it('确认文案说明作用于当前会话', () => {
    expect(words.triggerConfirmTitle).toContain('当前会话');
    expect(words.triggerConfirm).toContain('新连接');
  });
});

describe('记忆延续卡：未开启', () => {
  it('真实路径 + 「去打开」直达开关', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(ROTATION_STATUS_QUERY_KEY, { enabled: false, generation: 1, phase: 'idle', ratio: 0, tokensEst: 0, contextTokens: 0, elapsedSec: 0, strategy: 'text' });
    const html = render(<RotationDiagCard />, client);
    expect(html).toContain(words.disabled);
    expect(words.disabled).toContain([zh.settings.page.title, zh.settings.sections.conversation.label, zh.settings.namespaces.rotation].join(' › '));
    expect(words.disabled).not.toContain('会话与记忆里');
    expect(html).toContain('cpm-rotation-open-switch');
    expect(html).toContain(words.openSwitch);
  });

  it('直达深链落到「对话」组的 rotation.enabled 行（行内高亮）', () => {
    const registry = SETTINGS_SECTIONS.flatMap((def) => def.namespaces).map((namespace) => ({ namespace }));
    const sections = buildSettingsSections(registry, zh.settings);
    const target = resolveSettingsTarget(parseSettingsQuery(ROTATION_SWITCH_QUERY), sections);
    expect(target?.section.key).toBe('conversation');
    expect(target?.namespace).toBe('rotation');
    expect(target?.field).toBe('enabled');
    expect(fieldPlacementOf({ fields: [{ key: 'enabled', uiHint: { tier: 'common' } }] }, 'rotation', 'enabled')).toBe('pane');
  });
});

const EMPTY: MetricStats = { count: 0, p50: 0, p95: 0, p99: 0, max: 0, avg: 0 };
const SOME: MetricStats = { count: 3, p50: 120, p95: 300, p99: 400, max: 410, avg: 180 };
const TITLES = ['unit ACK 往返', '首响（回填 → 开口）', '一句话时延', '后台任务端到端'];
const items = (stats: MetricStats[]): StatTileItem[] => TITLES.map((title, index) => ({ title, stats: stats[index] ?? EMPTY }));
const count = (html: string, needle: string): number => html.split(needle).length - 1;

describe('监控页时延瓦片', () => {
  it('四张都没样本：合成一行，指标名都在，「窗口内暂无样本」只出现一次', () => {
    const all = items([EMPTY, EMPTY, EMPTY, EMPTY]);
    expect(allStatsEmpty(all)).toBe(true);
    const html = render(<StatTileRow items={all} />);
    expect(html).toContain('cpm-stat-tiles-empty');
    expect(count(html, NO_SAMPLES_TEXT)).toBe(1);
    for (const title of TITLES) expect(html).toContain(title);
    expect(html).not.toContain('P50');
  });

  it('有一张有样本：逐张显示（没样本的照旧单独说明）；空列表不算「全空」', () => {
    const mixed = items([SOME, EMPTY, EMPTY, EMPTY]);
    expect(allStatsEmpty(mixed)).toBe(false);
    const html = render(<StatTileRow items={mixed} />);
    expect(html).not.toContain('cpm-stat-tiles-empty');
    expect(html).toContain('P50');
    expect(count(html, NO_SAMPLES_TEXT)).toBe(3);
    expect(allStatsEmpty([])).toBe(false);
  });
});
