/**
 * 设置主弹窗（components/settings/modal + store/settingsModal + pages/SettingsDeepLink）：
 * - store：open / close / target（关闭清 field、保留分组；selectSection 换组；consumeExtra 摘一次性参数；关闭顺带关二级弹窗）；
 * - SettingsNav 静态渲染：9 项带图标、选中项 aria-current=page、版本号小字；
 * - 深链：?page=bus 不开弹窗（走路由 /diagnostics/bus，?node= 原样带过去）、?ns= / ?g= 开弹窗并回到上一页；
 * - 弹窗里的站内链接：去别的页面先关弹窗、/settings 深链保持打开；Cmd / Ctrl + , 快捷键判定；
 * - 图标表覆盖全部分组与观测页；弹窗尺寸常量（三栏 1200）；
 * - 六语：9 组标签 / 描述与弹窗文案非空，非中文语言不串中文。
 * 本仓库前端测试不带 DOM 环境：静态渲染（renderToStaticMarkup），zustand 用 seedStore 播种初始状态。
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// store 的 dev 调试口与模型卡依赖链上的 store 载入时会碰 window：载入前摆一个最小的 window
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout: (): number => 0,
    clearTimeout: noop,
    location: { protocol: 'http:', host: 'test.local', search: '' },
  };
});

import { SettingsNav } from '../src/components/settings/modal/SettingsNav';
import { SETTINGS_MODAL_WIDTH, closesSettingsModal, isSettingsShortcut } from '../src/components/settings/modal/SettingsModal';
import { DIAG_PAGE_ICONS, SETTINGS_SECTION_ICONS } from '../src/components/settings/modal/settingsIcons';
import { DIAG_PAGE_KEYS, SETTINGS_SECTION_KEYS, buildSettingsSections } from '../src/components/settings/settingsSections';
import { LOCALES, useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { zhCN } from '../src/i18n/messages/zh-CN';
import { settingsDeepLinkAction } from '../src/pages/SettingsDeepLink';
import { useAdvancedSettings } from '../src/store/advancedSettings';
import { isRememberable, useLastLocation } from '../src/store/lastLocation';
import { useSettingsModal } from '../src/store/settingsModal';
import { seedStore } from './helpers/ssrStore';

const CJK = /[一-鿿]/;

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  useSettingsModal.setState({ open: false, target: null });
  useAdvancedSettings.getState().close();
});

describe('store/settingsModal', () => {
  it('openSettings：字符串 / 对象 / 不带参数三种；关闭清掉 field 保留分组；再打开回到上次的分组；serial 每次打开自增', () => {
    const store = useSettingsModal.getState();
    const before = store.serial;
    store.openSettings('?ns=brain&field=maxRounds');
    expect(useSettingsModal.getState()).toMatchObject({ open: true, target: { ns: 'brain', field: 'maxRounds' }, serial: before + 1 });
    store.closeSettings();
    expect(useSettingsModal.getState()).toMatchObject({ open: false, target: { ns: 'brain' } });
    expect(useSettingsModal.getState().target).not.toHaveProperty('field');
    store.openSettings();
    expect(useSettingsModal.getState()).toMatchObject({ open: true, target: { ns: 'brain' }, serial: before + 2 });
    store.openSettings({ group: 'about', extra: { update: '1' } });
    expect(useSettingsModal.getState().target).toEqual({ group: 'about', extra: { update: '1' } });
    store.consumeExtra('update');
    expect(useSettingsModal.getState().target).toEqual({ group: 'about' });
    store.selectSection('data');
    expect(useSettingsModal.getState().target).toEqual({ group: 'data' });
    store.clearField();
    expect(useSettingsModal.getState().target).toEqual({ group: 'data' });
  });

  it('关闭主弹窗顺带关掉二级「高级设置」弹窗', () => {
    useAdvancedSettings.getState().open('brain', { focusField: 'maxRounds' });
    useSettingsModal.getState().openSettings('g=permission');
    expect(useAdvancedSettings.getState().target?.namespace).toBe('brain');
    useSettingsModal.getState().closeSettings();
    expect(useAdvancedSettings.getState().target).toBeNull();
    expect(useSettingsModal.getState().open).toBe(false);
  });
});

describe('store/lastLocation', () => {
  it('记住非 /settings 的路径（含 search）；/settings 深链本身不记', () => {
    useLastLocation.setState({ path: null });
    useLastLocation.getState().remember('/settings', '?ns=brain');
    expect(useLastLocation.getState().path).toBeNull();
    useLastLocation.getState().remember('/tasks', '?status=running');
    expect(useLastLocation.getState().path).toBe('/tasks?status=running');
    useLastLocation.getState().remember('/settings');
    expect(useLastLocation.getState().path).toBe('/tasks?status=running');
    expect(isRememberable('/diagnostics/bus')).toBe(true);
    expect(isRememberable('/settings')).toBe(false);
    // 引导是全屏覆盖层：引导收尾跳 /settings?g=setup 时不能回到引导里
    expect(isRememberable('/onboarding')).toBe(false);
    useLastLocation.getState().remember('/onboarding', '?step=finish');
    expect(useLastLocation.getState().path).toBe('/tasks?status=running');
  });
});

describe('SettingsDeepLink.settingsDeepLinkAction', () => {
  it('?page=bus → 路由 /diagnostics/bus，不开弹窗；?page=topology&node=x 带参数；?g=api 也是路由', () => {
    expect(settingsDeepLinkAction('?page=bus', '/tasks')).toEqual({ kind: 'route', to: '/diagnostics/bus' });
    expect(settingsDeepLinkAction('?page=topology&node=brain', null)).toEqual({ kind: 'route', to: '/diagnostics/topology?node=brain' });
    expect(settingsDeepLinkAction('?g=api', '/')).toEqual({ kind: 'route', to: '/diagnostics/api-docs' });
  });
  it('?ns= / ?g= / 空 → 开弹窗（带解析后的 query）并回到上一页；没有上一页回首页', () => {
    expect(settingsDeepLinkAction('?ns=brain&field=maxRounds', '/tasks')).toEqual({ kind: 'modal', query: { ns: 'brain', field: 'maxRounds' }, to: '/tasks' });
    expect(settingsDeepLinkAction('?ns=o5-adapter&field=backendWsUrl', '/chat')).toEqual({ kind: 'modal', query: { ns: 'o5-adapter', field: 'backendWsUrl' }, to: '/chat' });
    expect(settingsDeepLinkAction('?group=about&update=1', null)).toEqual({ kind: 'modal', query: { group: 'about', extra: { update: '1' } }, to: '/' });
    expect(settingsDeepLinkAction('', null)).toEqual({ kind: 'modal', query: {}, to: '/' });
  });
});

describe('SettingsModal 纯函数', () => {
  it('closesSettingsModal：站内别的页面关弹窗；/settings 深链、外链、锚点、API 直链不关', () => {
    expect(closesSettingsModal('/capabilities?tab=agents')).toBe(true);
    expect(closesSettingsModal('/diagnostics/bus')).toBe(true);
    expect(closesSettingsModal('/onboarding?restart=1')).toBe(true);
    expect(closesSettingsModal('/settings?ns=executor')).toBe(false);
    expect(closesSettingsModal('/settings')).toBe(false);
    expect(closesSettingsModal('https://example.com')).toBe(false);
    expect(closesSettingsModal('#tool-shell')).toBe(false);
    expect(closesSettingsModal('/api/v1/config/export')).toBe(false);
    expect(closesSettingsModal(null)).toBe(false);
  });
  it('isSettingsShortcut：Cmd / Ctrl + ,；带 Alt / Shift 或别的键不算', () => {
    const key = (overrides: Partial<Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>>) => ({ key: ',', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...overrides });
    expect(isSettingsShortcut(key({ metaKey: true }))).toBe(true);
    expect(isSettingsShortcut(key({ ctrlKey: true }))).toBe(true);
    expect(isSettingsShortcut(key({}))).toBe(false);
    expect(isSettingsShortcut(key({ metaKey: true, shiftKey: true }))).toBe(false);
    expect(isSettingsShortcut(key({ metaKey: true, altKey: true }))).toBe(false);
    expect(isSettingsShortcut(key({ metaKey: true, key: '.' }))).toBe(false);
  });
});

describe('SettingsNav 静态渲染', () => {
  const sections = buildSettingsSections([], zhCN.settings);
  it('9 项各带图标与标签，选中项 aria-current=page 且挂 .cpm-settings-nav-on，其余 .cpm-settings-nav-item；底部版本号', () => {
    const html = renderToStaticMarkup(<SettingsNav sections={sections} activeKey="permission" onSelect={() => undefined} version="0.2.11" />);
    for (const key of SETTINGS_SECTION_KEYS) expect(html).toContain(`data-section="${key}"`);
    expect(html).not.toContain('data-section="tasks"');
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toMatch(/data-section="permission" class="cpm-settings-modal-nav-item cpm-settings-nav-on"/);
    expect(html.match(/class="cpm-settings-modal-nav-item cpm-settings-nav-item"/g)).toHaveLength(SETTINGS_SECTION_KEYS.length - 1);
    expect(html.match(/<span class="cpm-settings-modal-nav-icon" aria-hidden="true">/g)).toHaveLength(SETTINGS_SECTION_KEYS.length);
    for (const label of ['模型与端点', '对话', '系统提示词', '权限与安全', '数据与隐私', '外观', '桌宠', '开发者', '关于与更新']) expect(html).toContain(label);
    expect(html).not.toContain('任务与工具');
    // 外观在桌宠之前
    expect(html.indexOf('data-section="appearance"')).toBeLessThan(html.indexOf('data-section="pet"'));
    expect(html).toContain('v0.2.11');
    expect(html).toContain('aria-label="设置分组"');
  });
  it('没有版本号时不出底部小字；英文下标签换语言', () => {
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    const html = renderToStaticMarkup(<SettingsNav sections={buildSettingsSections([], getMessages('en').settings)} activeKey="models" onSelect={() => undefined} />);
    expect(html).not.toContain('cpm-settings-modal-nav-foot');
    expect(html).toContain('Models &amp; endpoints');
    expect(html).toContain('aria-label="Settings groups"');
  });
});

describe('图标表 / 弹窗尺寸', () => {
  it('每个分组与每个观测页都有图标；桌宠组有自己的图标', () => {
    expect(Object.keys(SETTINGS_SECTION_ICONS).sort()).toEqual([...SETTINGS_SECTION_KEYS].sort());
    expect(Object.keys(DIAG_PAGE_ICONS).sort()).toEqual([...DIAG_PAGE_KEYS].sort());
    for (const key of SETTINGS_SECTION_KEYS) expect(renderToStaticMarkup(<>{SETTINGS_SECTION_ICONS[key]}</>)).toContain('anticon');
    for (const page of DIAG_PAGE_KEYS) expect(renderToStaticMarkup(<>{DIAG_PAGE_ICONS[page]}</>)).toContain('anticon');
    expect(renderToStaticMarkup(<>{SETTINGS_SECTION_ICONS.pet}</>)).toContain('anticon-smile');
  });
  it('三栏弹窗 1200 宽', () => {
    expect(SETTINGS_MODAL_WIDTH).toBe(1200);
  });
});

describe('六语文案', () => {
  for (const locale of LOCALES) {
    it(`${locale}：11 组标签与描述、弹窗文案非空；函数文案带参数`, () => {
      const t = getMessages(locale).settings;
      for (const key of SETTINGS_SECTION_KEYS) {
        expect(t.sections[key].label.trim() !== '', `${locale}.${key}.label`).toBe(true);
        expect(t.sections[key].description.trim() !== '', `${locale}.${key}.description`).toBe(true);
      }
      expect(Object.keys(t.sections).sort()).toEqual([...SETTINGS_SECTION_KEYS].sort());
      expect(t.modal.version('0.2.11')).toContain('0.2.11');
      expect(t.modal.diagnostics.readinessGuide('RC')).toContain('RC');
      expect(t.modal.diagnostics.openReadiness('RC')).toContain('RC');
      for (const text of [t.modal.diagnostics.buildTitle, t.modal.diagnostics.buildIntro, t.modal.data.memoryGuide, t.modal.data.goMemory]) expect(text.trim() !== '', locale).toBe(true);
      for (const text of [t.modal.appearance.style, t.modal.appearance.language, t.modal.appearance.pet, t.modal.diagnostics.observeTitle, t.modal.diagnostics.developerTitle, t.modal.about.rerunGuide]) expect(text.trim() !== '', locale).toBe(true);
      if (locale !== 'zh-CN' && locale !== 'ja') expect(JSON.stringify({ sections: t.sections, modal: t.modal }), locale).not.toMatch(CJK);
    });
  }
});
