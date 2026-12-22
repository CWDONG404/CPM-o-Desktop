/**
 * 会话舱「画布」tab（components/canvas/CanvasDock，01-08）：
 * - 只放本会话的画布实例（别的会话的不出；会话身份没到 = 没有画布）；
 * - 收藏模板区删掉：模板名、改名 / 删除模板、tpl:id 说明都不再出现；底部留一行「管理」直达「画布」页（/canvases）；
 * - 文案走 chat.canvasDock：英文界面不再出现写死的中文。
 * 本仓前端测试没有 DOM：静态渲染读 store 初始状态，播种用 helpers/ssrStore.seedStore。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CanvasSpec, CanvasTemplateRecord } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= { matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), addEventListener: noop, removeEventListener: noop, location: { protocol: 'http:', host: '127.0.0.1', search: '' } };
});

import { CanvasDock } from '../src/components/canvas/CanvasDock';
import { useCanvases } from '../src/store/canvases';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const T0 = Date.UTC(2026, 9, 1, 2, 0, 0);
const chart = { categories: ['周一', '周二'], series: [{ name: '访问', values: [3, 5] }] };
const canvas = (canvasId: string, sessionId: string, title: string, at: number): CanvasSpec => ({
  canvasId,
  sessionId,
  title,
  template: { kind: 'preset', preset: 'bar' },
  data: chart,
  dataVersion: 1,
  interactive: false,
  state: 'active',
  createdAt: T0 + at,
  updatedAt: T0 + at,
});
const TEMPLATE: CanvasTemplateRecord = { id: 'tpl_user_1', name: '周报柱状图模板', source: { kind: 'preset', preset: 'bar' }, dataExample: chart, usageCount: 4, createdAt: T0, updatedAt: T0 };

function render(sessionId: string | undefined): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <CanvasDock {...(sessionId !== undefined ? { sessionId } : {})} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useCanvases, { canvases: [canvas('c1', 's1', '本会话第一张', 0), canvas('c2', 's1', '本会话第二张', 1_000), canvas('c9', 's2', '别的会话的画布', 2_000)], templates: [TEMPLATE] });
});
afterEach(() => seedStore(useCanvases, { canvases: [], templates: [] }));

describe('会话舱画布', () => {
  const zh = getMessages('zh-CN').chat.canvasDock;

  it('只放本会话的画布实例：最新一张内联预览，其余进列表；别的会话的不出', () => {
    const html = render('s1');
    expect(html).toContain('本会话第二张');
    expect(html).toContain('本会话第一张');
    expect(html).toContain(zh.more(1));
    expect(html).not.toContain('别的会话的画布');
    expect(html).toContain(`aria-label="${zh.expandAria}"`);
  });

  it('收藏模板区删掉（模板名 / 改名 / 删除 / tpl:id 都不出）；底部留「管理」直达画布页', () => {
    const html = render('s1');
    expect(html).not.toContain(TEMPLATE.name);
    expect(html).not.toContain('tpl:');
    expect(html).not.toContain('aria-label="改名"');
    expect(html).not.toContain('aria-label="删除模板"');
    expect(html).toMatch(new RegExp(`cpm-canvas-dock-library.*${zh.library}.*<a[^>]*href="/canvases"[^>]*>${zh.manage}</a>`));
  });

  it('本会话没有画布 / 会话身份没到：一句说明 + 照样留「管理」入口', () => {
    for (const sessionId of ['s3', undefined]) {
      const html = render(sessionId);
      expect(html).toContain(zh.empty);
      expect(html).not.toContain('本会话第一张');
      expect(html).toContain('href="/canvases"');
    }
  });

  it('英文界面：舱内自己的文案全走 chat.canvasDock，不再出现写死的中文', () => {
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    const en = getMessages('en').chat.canvasDock;
    const html = render('s1');
    for (const text of [en.more(1), en.library, en.manage]) expect(html).toContain(text);
    expect(html).toContain(`aria-label="${en.expandAria}"`);
    expect(html).toContain(`aria-label="${en.favoriteAria}"`);
    for (const literal of ['本次会话还有', '收藏模板（', '管理<', '放大画布', '收藏画布']) expect(html).not.toContain(literal);
  });
});
