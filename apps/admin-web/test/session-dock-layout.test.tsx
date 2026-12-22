/**
 * 会话舱（components/session/SessionDock.tsx）常驻条布局：
 * - 底部控制条只放电平条 + 六个会话按钮 +「回到会话」：展开浮窗 / 折叠成小圆点两颗窗口按钮挪到顶部条右上角——
 *   以前它们挤在同一行，舱宽 316px 放不下：电平条被压成约 2px、「回到会话 ›」溢出舱外约 24px（2026-12-01 写手册截图时发现）；
 * - 电平条外包一层 flex:none（不让挤），「回到会话」放不下时自己省略、绝不溢出；文案都走 shell.dock；
 * - 浮窗 / 弹卡脱离文档流挂在常驻条外侧：舱在视口下半往上开（弹卡箭头朝下），在上半往下开（弹卡箭头朝上）——
 *   以前浮窗在流里把常驻条推出屏幕下沿，弹卡在舱拖到顶上时顶出屏幕上沿。
 * 本仓前端测试没有 DOM：静态渲染读 store 初始状态，播种用 helpers/ssrStore.seedStore。
 */
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UserPrompt } from '@cpmo/protocol';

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
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener: noop,
    removeEventListener: noop,
    setInterval: () => 1,
    clearInterval: noop,
    setTimeout: () => 1,
    clearTimeout: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  };
});

import { SessionDock } from '../src/components/session/SessionDock';
import { PromptCard } from '../src/components/prompts/PromptCard';
import { useInteractionSessionStore } from '../src/store/interactionSession';
import { usePrompts } from '../src/store/prompts';
import { useUiLayout } from '../src/store/uiLayout';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { LOCALES } from '../src/i18n/locale';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');

const question: UserPrompt = {
  kind: 'question',
  id: 'prompt_q',
  taskId: 'task_1',
  sessionId: 'sess_1',
  createdAt: Date.now(),
  expiresAt: Date.now() + 100_000,
  question: '周三下午评审会定在哪个时段？',
  options: [{ value: 'a', label: '15:30–16:30' }],
  multiple: false,
  allowFreeText: true,
};

function renderDock(): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/tasks']}>
        <SessionDock />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 取 class 为 name 的元素起始处到下一个同级块之前的那段标记（足够判断「谁在里面」）。 */
function section(html: string, className: string, until: string): string {
  const start = html.indexOf(`class="${className}"`);
  expect(start, className).toBeGreaterThanOrEqual(0);
  const end = html.indexOf(until, start);
  return html.slice(start, end < 0 ? undefined : end);
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useInteractionSessionStore, {
    status: 'connected',
    session: { type: 'session.state', active: true, muted: false, sessionId: 'sess_1', startedAt: Date.now() - 60_000, title: '周三下午的产品评审会安排' },
  });
  seedStore(usePrompts, { queue: [] });
  seedStore(useUiLayout, { dockPos: null });
});

describe('会话舱常驻条：窗口按钮在顶部条，底部控制条不再挤', () => {
  it('展开浮窗 / 折叠成小圆点在顶部条右上角；底部控制条只剩电平条、会话按钮与「回到会话」', () => {
    const html = renderDock();
    const titlebar = section(html, 'cpm-dock-titlebar', 'cpm-dock-controls');
    expect(titlebar).toContain(`title="${zh.shell.dock.dragHandle}"`);
    expect(titlebar).toContain('cpm-dock-window-buttons');
    expect(titlebar).toContain(`aria-label="${zh.shell.dock.panelOpenAria}"`);
    expect(titlebar).toContain(`aria-label="${zh.shell.dock.minimizeAria}"`);

    const controls = html.slice(html.indexOf('class="cpm-dock-controls"'));
    expect(controls).not.toContain(zh.shell.dock.panelOpenAria);
    expect(controls).not.toContain(zh.shell.dock.minimizeAria);
    // 电平条外包 flex:none：不再被会话按钮挤成一条线
    expect(controls).toMatch(/<span style="display:inline-flex;flex:none"><div style="width:36px"><div role="meter" class="cpm-vu has-rest-marks"/);
    // 「回到会话」：文案走 shell.dock，靠右、放不下时省略（不溢出舱外）
    const link = controls.slice(controls.indexOf('<a'));
    expect(link).toContain(`aria-label="${zh.shell.dock.backToSessionAria}"`);
    expect(link).toContain(`>${zh.shell.dock.backToSession}</a>`);
    for (const rule of ['margin-inline-start:auto', 'min-width:0', 'overflow:hidden', 'text-overflow:ellipsis', 'white-space:nowrap']) expect(link, rule).toContain(rule);
  });

  it('文案不再硬编码在组件里：常驻条不出现旧的中文字面量', () => {
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    const html = renderDock();
    const en = getMessages('en').shell.dock;
    for (const text of ['回到会话', '折叠会话舱', '展开会话浮窗', '拖动移位']) expect(html, text).not.toContain(text);
    expect(html).toContain(en.backToSession);
    expect(html).toContain(en.minimizeAria);
  });

  it('「回到会话」各语种都够短（和电平条、六个圆形按钮同一行）', () => {
    for (const locale of LOCALES) {
      const label = getMessages(locale).shell.dock.backToSession;
      expect(label.endsWith(' ›'), locale).toBe(true);
      expect([...label].length, `${locale}: ${label}`).toBeLessThanOrEqual(9);
    }
  });
});

describe('会话舱弹卡往有空间的一侧开', () => {
  it('舱在默认位（右下角，视口下半）：弹卡挂在条上方，箭头朝下', () => {
    seedStore(usePrompts, { queue: [question] });
    const html = renderDock();
    expect(html).toContain('class="cpm-dock-above"');
    expect(html).not.toContain('class="cpm-dock-below"');
    expect(html).toContain('data-side="bottom"');
  });

  it('舱拖到视口上半：弹卡挂在条下方，箭头朝上', () => {
    seedStore(useUiLayout, { dockPos: { x: 900, y: 60 } });
    seedStore(usePrompts, { queue: [question] });
    const html = renderDock();
    expect(html).toContain('class="cpm-dock-below"');
    expect(html).not.toContain('class="cpm-dock-above"');
    expect(html).toContain('data-side="top"');
  });

  it('没有弹卡、浮窗收着：常驻条外侧不挂任何东西', () => {
    const html = renderDock();
    expect(html).not.toContain('cpm-dock-above');
    expect(html).not.toContain('cpm-dock-below');
  });
});

describe('PromptCard 浮卡箭头', () => {
  it('缺省箭头在底边；arrowSide=top 时在顶边（描边换到左上两条）', () => {
    const bottom = renderToStaticMarkup(<PromptCard prompt={question} index={1} total={1} floating />);
    expect(bottom).toMatch(/data-side="bottom" style="[^"]*bottom:-7px/);
    const top = renderToStaticMarkup(<PromptCard prompt={question} index={1} total={1} floating arrowSide="top" />);
    expect(top).toMatch(/data-side="top" style="[^"]*top:-7px[^"]*border-left:1px solid/);
    expect(renderToStaticMarkup(<PromptCard prompt={question} index={1} total={1} />)).not.toContain('cpm-prompt-arrow');
  });
});
