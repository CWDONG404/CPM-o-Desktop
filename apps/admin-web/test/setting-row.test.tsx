/**
 * 设置行 SettingRow（components/settings/compact/SettingRow.tsx）与右侧解释面板 SettingsHelpPanel：
 * - 行结构：名称在控件之前、控件右对齐容器；help 不在行内渲染（只在悬停 / 聚焦时发布到 store）；data-key / dense / status / meta 落到 DOM；
 * - onClick → role=button + tabindex=0 + 可点类名；
 * - helpEntryOf / helpTitleOf 纯函数；
 * - 解释面板三态：空 → 一句提示；fallback → 分组标题 + 描述；entry 优先并带 meta 列表，正文保留换行，没正文时给「此项没有更多说明」；
 *   fallback prop（二级弹窗右栏）替代 store 的分组兜底。
 * 本仓库前端测试不带 DOM 环境：静态渲染（renderToStaticMarkup），zustand 用 seedStore 播种初始状态。
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { Switch } from 'antd';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SettingRow, helpEntryOf, helpTitleOf } from '../src/components/settings/compact/SettingRow';
import { SettingsHelpPanel } from '../src/components/settings/modal/SettingsHelpPanel';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { useSettingsHelp } from '../src/store/settingsHelp';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').settings.help;

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useSettingsHelp, { entry: null, fallback: null });
});
afterEach(() => {
  seedStore(useSettingsHelp, { entry: null, fallback: null });
});

describe('SettingRow 静态渲染', () => {
  it('名称在控件之前；help 不在行内；data-key / dense / status / meta 落到 DOM；没有 onClick 不是 button', () => {
    const html = renderToStaticMarkup(<SettingRow data-key="enabled" label="启用" help="总开关说明" control={<Switch size="small" checked />} dense status="ok" meta={<span>✓ 已保存</span>} />);
    expect(html).toContain('data-key="enabled"');
    expect(html).toContain('cpm-row-dense');
    expect(html).toContain('data-status="ok"');
    const labelAt = html.indexOf('cpm-row-label');
    const controlAt = html.indexOf('cpm-row-ctl');
    expect(labelAt).toBeGreaterThan(-1);
    expect(labelAt).toBeLessThan(controlAt);
    expect(html.indexOf('>启用<')).toBeLessThan(html.indexOf('ant-switch'));
    expect(html).not.toContain('总开关说明');
    expect(html).toContain('✓ 已保存');
    expect(html).not.toContain('role="button"');
  });

  it('onClick → role=button + tabindex=0 + cpm-row-clickable；没有 meta 不渲染 meta 容器；className 追加在 cpm-row 之后', () => {
    const html = renderToStaticMarkup(<SettingRow className="my-row" label="链路拓扑" control={<span>›</span>} onClick={() => undefined} />);
    expect(html).toContain('role="button"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('class="cpm-row cpm-row-clickable my-row"');
    expect(html).not.toContain('cpm-row-meta');
    expect(html).not.toContain('cpm-row-status');
  });
});

describe('helpEntryOf / helpTitleOf', () => {
  it('没有 help / helpMeta → null（悬停不改面板）；有则 title 取 helpTitle，否则 label 的字符串形态', () => {
    expect(helpEntryOf({ label: 'x' })).toBeNull();
    expect(helpEntryOf({ label: 'x', help: '' })).toBeNull();
    expect(helpEntryOf({ label: 'x', helpMeta: [] })).toBeNull();
    expect(helpEntryOf({ label: '端点', help: '服务地址' })).toEqual({ title: '端点', text: '服务地址' });
    expect(helpEntryOf({ label: <b>端点</b>, helpTitle: '端点', helpMeta: [{ label: '键', value: 'a.b' }] })).toEqual({ title: '端点', meta: [{ label: '键', value: 'a.b' }] });
    expect(helpTitleOf(<b>x</b>, undefined)).toBe('');
    expect(helpTitleOf(3, undefined)).toBe('3');
    expect(helpTitleOf('a', 'b')).toBe('b');
  });
});

describe('SettingsHelpPanel 静态渲染', () => {
  it('空态：一句「把鼠标移到…」', () => {
    const html = renderToStaticMarkup(<SettingsHelpPanel />);
    expect(html).toContain('data-mode="idle"');
    expect(html).toContain(zh.hoverHint);
    expect(html).toContain(zh.title);
  });

  it('兜底：分组标题 + 描述；描述为空给「该模块没有整体说明」', () => {
    seedStore(useSettingsHelp, { entry: null, fallback: { title: '对话', text: '分组描述' } });
    const html = renderToStaticMarkup(<SettingsHelpPanel />);
    expect(html).toContain('data-mode="fallback"');
    expect(html).toContain('>对话<');
    expect(html).toContain('分组描述');
    seedStore(useSettingsHelp, { entry: null, fallback: { title: '关于' } });
    expect(renderToStaticMarkup(<SettingsHelpPanel />)).toContain(zh.noModuleDescription);
  });

  it('悬停条目优先：标题 + 正文（保留换行）+ meta 列表；没正文给「此项没有更多说明」', () => {
    seedStore(useSettingsHelp, { entry: { title: '端点', text: '第一行\n第二行', meta: [{ label: '键', value: 'demo.endpoint' }, { label: '档位', value: '常用' }] }, fallback: { title: '对话', text: '分组描述' } });
    const html = renderToStaticMarkup(<SettingsHelpPanel />);
    expect(html).toContain('data-mode="entry"');
    expect(html).toContain('>端点<');
    expect(html).toContain('第一行\n第二行');
    expect(html).not.toContain('分组描述');
    expect(html).toContain('<dt>键</dt><dd title="demo.endpoint">demo.endpoint</dd>');
    expect(html).toContain('<dt>档位</dt>');
    seedStore(useSettingsHelp, { entry: { title: '只有标题' }, fallback: null });
    expect(renderToStaticMarkup(<SettingsHelpPanel />)).toContain(zh.noFieldDescription);
  });

  it('fallback prop（二级弹窗右栏）：替代 store 的分组兜底；null = 没有兜底；悬停条目仍优先；className 追加在基础类之后', () => {
    seedStore(useSettingsHelp, { entry: null, fallback: { title: '对话', text: '分组描述' } });
    const own = renderToStaticMarkup(<SettingsHelpPanel className="cpm-cfg-advanced-side" fallback={{ title: '任务模型', text: '配置面说明' }} />);
    expect(own).toContain('class="cpm-settings-help cpm-cfg-advanced-side"');
    expect(own).toContain('data-mode="fallback"');
    expect(own).toContain('配置面说明');
    expect(own).not.toContain('分组描述');
    const none = renderToStaticMarkup(<SettingsHelpPanel fallback={null} />);
    expect(none).toContain('data-mode="idle"');
    expect(none).not.toContain('分组描述');
    seedStore(useSettingsHelp, { entry: { title: '端点', text: '服务地址' }, fallback: null });
    const hovered = renderToStaticMarkup(<SettingsHelpPanel fallback={{ title: '任务模型', text: '配置面说明' }} />);
    expect(hovered).toContain('data-mode="entry"');
    expect(hovered).toContain('服务地址');
    expect(hovered).not.toContain('配置面说明');
  });
});
