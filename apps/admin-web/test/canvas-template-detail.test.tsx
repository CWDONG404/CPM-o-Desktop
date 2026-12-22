/**
 * 画布页模板详情（pages/CanvasTemplateDetail）与复现口令（utils/canvasCommand）：
 * - 口令：show_canvas(template="tpl:<id>", title="<名>")，字符串按 JSON 转义（名字带引号也能原样粘贴）；
 * - 详情静态渲染：口令一行可复制（copyable）；主操作「直接运行」+「编辑」在外，删除不再是外露按钮（收进「⋯」更多）；
 *   有数据示例的默认折叠（JSON 正文不渲染），免数据画板只一行说明；tpl:<id> 不再单列在元信息行里。
 * 本仓前端测试没有 DOM：renderToStaticMarkup 静态渲染。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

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

import type { CanvasTemplateRecord } from '../src/store/canvases';
import { TemplateDetail } from '../src/pages/CanvasTemplateDetail';
import { useLocaleStore, type Locale } from '../src/i18n/locale';
import { TEMPLATE_REF_PREFIX, showCanvasCommand, templateRef } from '../src/utils/canvasCommand';
import { seedStore } from './helpers/ssrStore';

/** 文案跟界面语言走：默认按中文断言，英文那条单独播种。 */
const useLocale = (locale: Locale): void => seedStore(useLocaleStore, { preference: locale, locale });

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

function record(overrides: Partial<CanvasTemplateRecord> = {}): CanvasTemplateRecord {
  return {
    id: 'tpl_ab12',
    name: '周报柱状图',
    source: { kind: 'preset', preset: 'bar' },
    dataExample: { points: [{ label: '周一', value: 3 }] },
    usageCount: 4,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  } as CanvasTemplateRecord;
}

useLocale('zh-CN');

const noop = (): void => undefined;
const render = (item: CanvasTemplateRecord): string =>
  renderToStaticMarkup(<TemplateDetail record={item} onBack={noop} onRun={noop} onEdit={noop} onRemove={noop} />);

describe('showCanvasCommand', () => {
  it('template 填 tpl:<id>，title 必填', () => {
    expect(TEMPLATE_REF_PREFIX).toBe('tpl:');
    expect(templateRef('tpl_ab12')).toBe('tpl:tpl_ab12');
    expect(showCanvasCommand({ id: 'tpl_ab12', name: '周报柱状图' })).toBe('show_canvas(template="tpl:tpl_ab12", title="周报柱状图")');
  });

  it('名字里的引号与反斜杠按 JSON 转义', () => {
    expect(showCanvasCommand({ id: 'x', name: '他说"好"\\' })).toBe('show_canvas(template="tpl:x", title="他说\\"好\\"\\\\")');
  });
});

describe('TemplateDetail 静态渲染', () => {
  it('口令一行可复制；直接运行 / 编辑在外，删除收进更多', () => {
    const html = render(record());
    expect(html).toContain(esc(showCanvasCommand(record())));
    expect(html).toContain('ant-typography-copy');
    expect(html).toContain('直接运行');
    expect(html).toContain('编辑');
    expect(html).toContain('aria-label="更多"');
    // 删除只在打开更多菜单后才出现：静态渲染里没有外露的删除按钮
    expect(html).not.toContain('删除');
    expect(html).toContain('data 照数据示例的形状填');
  });

  it('有数据示例：默认折叠，JSON 正文不渲染', () => {
    const html = render(record());
    expect(html).toContain('数据示例（JSON）');
    expect(html).not.toContain('周一');
  });

  it('免数据画板：一行说明，不出折叠面板', () => {
    const html = render(record({ source: { kind: 'custom', code: { html: '<div>demo</div>' } }, dataExample: null } as Partial<CanvasTemplateRecord>));
    expect(html).toContain('数据示例：无');
    expect(html).not.toContain('数据示例（JSON）');
    expect(html).toContain('免数据，不用传 data');
  });

  it('英文界面：页面文案全英文，模板名与数据照用户的记录原样显示', () => {
    useLocale('en');
    try {
      const html = render(record());
      expect(html).toContain('>Back<');
      expect(html).toContain('>Run it<');
      expect(html).toContain('Sample data (JSON)');
      expect(html).toContain('Preset · Bar chart');
      // 用户自建模板（非 tpl_official_*）：名字与数据不翻译
      expect(html).toContain('周报柱状图');
    } finally {
      useLocale('zh-CN');
    }
  });
});
