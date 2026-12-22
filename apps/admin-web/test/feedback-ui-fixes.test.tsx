/**
 * 2026-12-18 内测反馈的界面修复：
 * - 引导页右上角语言切换器点不到（overlay 标题栏拖动条压住向导根层）→ 向导根从 titlebar 让出区下沿开始；
 * - 对话页页头标题过长时压到右侧徽章上 → 标题容器与文本裁切（overflow hidden + ellipsis）；
 * - 联网搜索列表卡片里长网址把正文挤成竖排 → 行改 flex，右侧留白限宽 45%；
 * - 桌宠授权卡/结束二选一卡随流式气泡增长上下跳 → 卡片排在气泡之后（紧贴底部操作行）。
 */
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  Object.defineProperty(g, 'localStorage', { value: localStorage, configurable: true, writable: true });
  g.window ??= {
    location: { protocol: 'http:', host: '127.0.0.1:46173', hostname: '127.0.0.1', search: '' },
    localStorage,
    addEventListener: noop,
    removeEventListener: noop,
    setInterval: () => 1,
    clearInterval: noop,
    setTimeout: () => 1,
    clearTimeout: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  };
});

import { CardRenderer } from '../src/components/workspace/CardRenderer';
import { OnboardingShell } from '../src/components/onboarding/OnboardingShell';
import { SessionTitle } from '../src/components/SessionTitle';
import { useInteractionSessionStore, type InteractionSessionState } from '../src/store/interactionSession';
import { useLocaleStore } from '../src/i18n/locale';
import { seedStore } from './helpers/ssrStore';

const withQuery = (node: React.ReactElement): string => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useInteractionSessionStore, { status: 'idle', session: null, hydrated: null, followed: null, transcript: [], units: [], delegations: [], delegationEvents: [], awaitingHydrate: false } as Partial<InteractionSessionState>);
});

describe('引导页标题栏让出区', () => {
  it('向导根从 titlebar 让出区下沿开始（不被 z-index 2000 的拖动条压住），侧栏高度同步扣除', () => {
    const html = withQuery(
      <OnboardingShell
        steps={[{ key: 'welcome', kind: 'welcome', optional: true, title: '开始', brief: '', intro: '' }]}
        current={0}
        states={[undefined]}
        onSelect={() => undefined}
        onLater={() => undefined}
      >
        <div>content</div>
      </OnboardingShell>,
    );
    expect(html).toContain('top:var(--cpm-titlebar-inset, 0px)');
    expect(html).not.toContain('inset:0');
    expect(html).toContain('height:calc(100vh - var(--cpm-titlebar-inset, 0px))');
  });
});

describe('对话页页头标题裁切', () => {
  it('标题文本强制省略号裁切、编辑按钮不压缩', () => {
    const html = withQuery(<SessionTitle sessionId="s1" title="你好呀，今天有什么可以帮你的吗，这是一条很长很长的标题" />);
    expect(html).toContain('overflow:hidden');
    expect(html).toContain('text-overflow:ellipsis');
    expect(html).toContain('white-space:nowrap');
    expect(html).toContain('flex:none');
  });
});

describe('搜索列表卡片行布局', () => {
  it('长网址限宽 45%，正文列 flex:1 1 0%（不再被挤成竖排）', () => {
    const url = 'https://weather.com/zh-TW/cn/sichuan/city/chengdu/hourlyhour/hourly-weather-forecast/very/long/path';
    const html = renderToStaticMarkup(
      <CardRenderer
        card={{
          type: 'list',
          title: '天气预报',
          rows: [
            { title: '成都市，四川省，中華人民共和國每小時天氣預報', subtitle: '成都市 23:00 · 46%', trailing: url, selected: null },
          ],
        }}
      />,
    );
    expect(html).toContain('max-width:45%');
    expect(html).toContain('flex:1 1 0%');
    expect(html).toContain('flex:0 0 18px');
  });
});

describe('桌宠卡片固定位置', () => {
  it('授权 / 结束二选一卡排在流式气泡之后（气泡增长只向上推，卡片位置不动）', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../src/pet/PetApp.tsx'), 'utf8');
    const overlay = source.slice(source.indexOf('<div className="pet-overlay"'), source.indexOf('</div>\n      <div', source.indexOf('<div className="pet-overlay"')));
    const assistantBubble = overlay.indexOf('bubble={assistantBubble}');
    const promptCard = overlay.indexOf('<PromptMiniCard');
    const endChoice = overlay.indexOf('<EndChoiceCard');
    const actions = overlay.indexOf('<div className="pet-actions">');
    expect(assistantBubble).toBeGreaterThan(-1);
    expect(promptCard).toBeGreaterThan(assistantBubble);
    expect(endChoice).toBeGreaterThan(assistantBubble);
    expect(promptCard).toBeLessThan(actions);
    expect(endChoice).toBeLessThan(actions);
  });
});
