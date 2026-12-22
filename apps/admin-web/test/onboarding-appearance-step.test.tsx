/**
 * 引导向导 · 外观与配色步（components/onboarding/steps/AppearanceStep.tsx）：
 * - 视图：设置 › 外观的面板（两档 + 9 套配色；新用户默认 液态玻璃 + 海盐蓝）+ 说明 + 下一步 / 跳过这一步；
 *   出错时面板下方就地显示本语言原因 +「不影响继续」，按钮照常可点；在面板里再点选撤掉旧提示；六语无串味；
 * - 写入失败的来源：面板写入走 createAppearanceDeps（setTheme / setPalette 已 mock），失败交给 onError——
 *   AppearanceNotAppliedError / 接口报错按当前语言出原因；
 * - 容器：把 onError 接给 <AppearancePanel>（这里把面板换成桩、只看接线；真面板的渲染在 onboarding-reload 的页面级用例里）。
 * node 环境、无 DOM：交互走「展开自有纯组件 + 调 onClick」。
 */
import React, { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Alert, Button } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/theme/appearance', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/theme/appearance')>();
  return { ...actual, setTheme: vi.fn(async () => {}), setPalette: vi.fn(async () => {}) };
});
vi.mock('../src/api/admin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/admin')>();
  return { ...actual, updateConfigNamespace: vi.fn(async () => ({ namespace: 'appearance', version: 2 })) };
});
/** 容器用例：只把 <AppearancePanel> 换成桩（记下收到的 props），其余导出（视图 / 纯函数）照用真的。 */
const panelProps = vi.hoisted(() => [] as Array<{ onError?: (error: unknown) => void }>);
vi.mock('../src/components/settings/AppearancePanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/components/settings/AppearancePanel')>();
  return {
    ...actual,
    AppearancePanel: (props: { onError?: (error: unknown) => void }) => {
      panelProps.push(props);
      return <div data-testid="appearance-panel-stub" />;
    },
  };
});

import * as appearanceModule from '../src/theme/appearance';
import { AppearanceNotAppliedError } from '../src/theme/appearance';
import { DEFAULT_PALETTE_ID, PALETTES } from '../src/theme/palettes';
import {
  AppearancePanelView,
  buildAppearanceViewModel,
  choosePalette,
  chooseTheme,
  createAppearanceDeps,
  describeSaveError,
  type AppearanceActionContext,
  type AppearanceEffectInput,
} from '../src/components/settings/AppearancePanel';
import { AppearanceStep, AppearanceStepView, type AppearanceStepViewProps } from '../src/components/onboarding/steps/AppearanceStep';
import { onboardingSteps, stepIndexOf } from '../src/components/onboarding/steps';
import { getMessages } from '../src/i18n/messages';
import { LOCALES, useLocaleStore, type Locale } from '../src/i18n/locale';
import type { ConfigNamespaceDescriptor } from '../src/types/api';

const CJK = /[぀-ヿ一-鿿]/;
const IDS = PALETTES.map((palette) => palette.id);

beforeEach(() => {
  useLocaleStore.setState({ preference: 'zh-CN', locale: 'zh-CN' });
});
afterEach(() => {
  vi.clearAllMocks();
});

// ─── 造数据 ──────────────────────────────────────────────────────────────

/** 新用户：配置全是缺省值（液态玻璃 + 海盐蓝），首帧解析也是。 */
const FRESH: AppearanceEffectInput & { palette: string; dark: boolean } = {
  preference: 'glass',
  theme: 'glass',
  material: 'css',
  nativeMaterial: null,
  refraction: false,
  reducedTransparency: false,
  palette: 'ocean',
  dark: false,
};
const FRESH_DESCRIPTOR: ConfigNamespaceDescriptor = {
  namespace: 'appearance',
  label: '外观',
  version: 1,
  fields: [
    { key: 'enabled', kind: 'boolean', defaultValue: true, value: true, source: 'default', uiHint: { label: '应用外观设置', tier: 'advanced' } },
    { key: 'theme', kind: 'enum', defaultValue: 'glass', value: 'glass', source: 'default', uiHint: { label: '界面风格', tier: 'common' } },
    { key: 'palette', kind: 'enum', defaultValue: 'ocean', value: 'ocean', source: 'default', uiHint: { label: '配色', tier: 'common' } },
  ],
};

function stepText(locale: Locale) {
  const m = getMessages(locale);
  const step = onboardingSteps(m.onboarding)[stepIndexOf('appearance')]!;
  return { m, step };
}

function viewProps(locale: Locale = 'zh-CN', overrides: Partial<AppearanceStepViewProps> = {}): AppearanceStepViewProps {
  const { m, step } = stepText(locale);
  const view = buildAppearanceViewModel({ text: m.settings.appearance, resolved: FRESH, descriptor: FRESH_DESCRIPTOR, shellMaterial: undefined, palettes: PALETTES, defaultPaletteId: DEFAULT_PALETTE_ID });
  return {
    intro: step.intro,
    panel: <AppearancePanelView {...view} pending={null} onSelectTheme={vi.fn()} onSelectPalette={vi.fn()} />,
    continueHint: m.onboarding.appearance.continueHint,
    nextLabel: m.common.next,
    skipLabel: m.common.skipStep,
    onNext: vi.fn(),
    onSkip: vi.fn(),
    onDismissError: vi.fn(),
    onPanelInput: vi.fn(),
    ...overrides,
  };
}

/** 在元素树里收集匹配的元素（AppearanceStepView 是纯组件，可直接调用展开）。 */
function collect(node: ReactNode, match: (element: ReactElement<Record<string, unknown>>) => boolean, out: Array<ReactElement<Record<string, unknown>>> = []): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) {
    for (const child of node) collect(child as ReactNode, match, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const element = node as ReactElement<Record<string, unknown>>;
  if (element.type === AppearanceStepView) return collect(AppearanceStepView(element.props as unknown as AppearanceStepViewProps), match, out);
  if (match(element)) out.push(element);
  collect(element.props.children as ReactNode, match, out);
  return out;
}
const buttonsOf = (props: AppearanceStepViewProps) => collect(AppearanceStepView(props), (element) => element.type === Button);
const count = (html: string, needle: string): number => html.split(needle).length - 1;
/** React 服务端渲染对文本的转义（英文说明里有双引号）。 */
const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

// ─── 视图 ────────────────────────────────────────────────────────────────

describe('外观步 · 视图', () => {
  it('新用户：说明 + 设置页同一块面板（液态玻璃 + 海盐蓝选中、9 套配色）+ 下一步 / 跳过这一步，没有错误提示', () => {
    const { m, step } = stepText('zh-CN');
    const html = renderToStaticMarkup(<AppearanceStepView {...viewProps()} />);
    expect(html).toContain(step.intro);
    expect(html).toContain('cpm-onboarding-appearance-step');
    expect(html).toContain('cpm-appearance');
    expect(html).toMatch(/aria-checked="true"[^>]*data-value="glass"/);
    expect(html).toMatch(/aria-checked="false"[^>]*data-value="standard"/);
    expect(html).toMatch(/aria-checked="true"[^>]*data-palette="ocean"/);
    for (const id of IDS) expect(html, id).toContain(`data-palette="${id}"`);
    expect(count(html, 'aria-checked="true"')).toBe(2);
    expect(html).toContain(m.common.next);
    expect(html).toContain(m.common.skipStep);
    expect(html).not.toContain('cpm-onboarding-appearance-error');
    expect(html).not.toContain('disabled=""');
  });

  it('保存失败：面板下方就地显示本语言原因 +「不影响继续」，两个按钮照常可点', () => {
    const { m } = stepText('zh-CN');
    const reason = describeSaveError(new AppearanceNotAppliedError('palette'), m.settings.appearance);
    expect(reason).toBe('外观保存失败：设置没有生效，可能被配置文件锁定');
    const html = renderToStaticMarkup(<AppearanceStepView {...viewProps('zh-CN', { error: reason })} />);
    expect(html).toContain('cpm-onboarding-appearance-error');
    expect(html).toContain(reason);
    expect(html).toContain(m.onboarding.appearance.continueHint);
    // 提示在面板之后、按钮之前
    expect(html.indexOf('cpm-palette-grid')).toBeLessThan(html.indexOf('cpm-onboarding-appearance-error'));
    expect(html.indexOf('cpm-onboarding-appearance-error')).toBeLessThan(html.indexOf(m.common.skipStep));
    const buttons = buttonsOf(viewProps('zh-CN', { error: reason }));
    expect(buttons).toHaveLength(2);
    for (const button of buttons) expect(button.props.disabled).toBeUndefined();
  });

  it('交互：下一步 / 跳过这一步 / 关掉错误提示各走各的回调', () => {
    const props = viewProps('zh-CN', { error: 'x' });
    const [next, skip] = buttonsOf(props);
    expect(next!.props.type).toBe('primary');
    (next!.props.onClick as () => void)();
    (skip!.props.onClick as () => void)();
    expect(props.onNext).toHaveBeenCalledTimes(1);
    expect(props.onSkip).toHaveBeenCalledTimes(1);
    const alert = collect(AppearanceStepView(props), (element) => element.type === Alert)[0]!;
    (alert.props.onClose as () => void)();
    expect(props.onDismissError).toHaveBeenCalledTimes(1);
  });

  it('在面板里点选 / 回车 / 空格（捕获阶段）→ onPanelInput 撤掉旧提示；别的键不算', () => {
    const props = viewProps('zh-CN', { error: 'x' });
    const wrapper = collect(AppearanceStepView(props), (element) => element.props.className === 'cpm-onboarding-appearance-panel')[0]!;
    (wrapper.props.onClickCapture as () => void)();
    (wrapper.props.onKeyDownCapture as (event: unknown) => void)({ key: 'Enter' });
    (wrapper.props.onKeyDownCapture as (event: unknown) => void)({ key: ' ' });
    (wrapper.props.onKeyDownCapture as (event: unknown) => void)({ key: 'Tab' });
    expect(props.onPanelInput).toHaveBeenCalledTimes(3);
  });

  it('六语：说明写明「设置 › 外观」且提到标准档；英文整块（含错误提示）没有中文串味，日文用日文', () => {
    for (const locale of LOCALES) {
      const { m, step } = stepText(locale);
      expect(step.intro, locale).toContain(m.settings.sections.appearance.label);
      expect(step.intro, locale).toContain(m.settings.appearance.standardTitle);
      expect(m.onboarding.appearance.continueHint, locale).toContain(m.settings.sections.appearance.label);
    }
    const { m: en } = stepText('en');
    const english = renderToStaticMarkup(<AppearanceStepView {...viewProps('en', { error: describeSaveError(new AppearanceNotAppliedError('theme'), en.settings.appearance) })} />);
    expect(english).not.toMatch(CJK);
    expect(english).toContain('Next');
    expect(english).toContain('Skip this step');
    expect(english).toContain('Settings › Appearance');
    const { m: ja } = stepText('ja');
    const japanese = renderToStaticMarkup(<AppearanceStepView {...viewProps('ja', { error: describeSaveError(new AppearanceNotAppliedError('palette'), ja.settings.appearance) })} />);
    expect(japanese).toContain('次へ');
    expect(japanese).toContain(ja.settings.appearance.notApplied);
    expect(japanese).not.toContain('外观保存失败');
  });
});

// ─── 写入失败的来源（面板的写入走 createAppearanceDeps；setTheme / setPalette 已 mock） ──────────────

const CONTEXT: AppearanceActionContext = { enabled: true, selectedTheme: 'glass', selectedPalette: 'ocean', styleLocked: false, paletteLocked: false, busy: false };

function recordingDeps() {
  const pending: string[] = [];
  const errors: unknown[] = [];
  const deps = createAppearanceDeps({
    onPending: (choice) => void pending.push(choice === null ? 'null' : `${choice.kind}=${choice.value}`),
    onError: (error) => void errors.push(error),
  });
  return { deps, pending, errors };
}

describe('外观步 · 写入失败的来源', () => {
  it('选配色 / 切风格：走 theme/appearance 的 setPalette / setTheme（成功即整页重载，这里已 mock）', async () => {
    const { deps, pending, errors } = recordingDeps();
    await choosePalette(CONTEXT, deps, 'cyber');
    await chooseTheme(CONTEXT, deps, 'standard');
    expect(appearanceModule.setPalette).toHaveBeenCalledWith('cyber');
    expect(appearanceModule.setTheme).toHaveBeenCalledWith('standard');
    expect(pending).toEqual(['palette=cyber', 'theme=standard']);
    expect(errors).toEqual([]);
  });

  it('AppearanceNotAppliedError：撤掉待刷新、交给 onError；原因按当前语言出（引导里就地显示，不弹 toast）', async () => {
    vi.mocked(appearanceModule.setPalette).mockRejectedValueOnce(new AppearanceNotAppliedError('palette'));
    const { deps, pending, errors } = recordingDeps();
    await choosePalette(CONTEXT, deps, 'mint');
    expect(pending).toEqual(['palette=mint', 'null']);
    expect(errors).toHaveLength(1);
    expect(describeSaveError(errors[0], getMessages('zh-CN').settings.appearance)).toBe('外观保存失败：设置没有生效，可能被配置文件锁定');
    expect(describeSaveError(errors[0], getMessages('en').settings.appearance)).not.toMatch(CJK);
    const ko = getMessages('ko').settings.appearance;
    expect(describeSaveError(errors[0], ko)).toBe(ko.saveFailed(ko.notApplied));
  });

  it('接口报错（如配置文件拒写的 400）：原文照出', async () => {
    vi.mocked(appearanceModule.setTheme).mockRejectedValueOnce(new Error('「界面风格」由配置文件提供'));
    const { deps, errors } = recordingDeps();
    await chooseTheme(CONTEXT, deps, 'standard');
    expect(describeSaveError(errors[0], getMessages('zh-CN').settings.appearance)).toBe('外观保存失败：「界面风格」由配置文件提供');
  });
});

// ─── 容器（服务端渲染：hooks 取缺省，不发请求） ────────────────────────────────

describe('外观步 · 容器', () => {
  it('嵌设置页同一个 <AppearancePanel> 并把 onError 接进来；说明 / 按钮文案取当前语言，没出错时不出提示', () => {
    // 服务端渲染时 zustand 取 store 的初始快照（getServerSnapshot = 初始状态）：语言按初始值出，这里就按它比
    const locale = useLocaleStore.getInitialState().locale;
    const { m, step } = stepText(locale);
    panelProps.length = 0;
    const html = renderToStaticMarkup(<AppearanceStep step={step} onNext={() => {}} onSkip={() => {}} />);
    expect(panelProps).toHaveLength(1);
    expect(typeof panelProps[0]!.onError).toBe('function');
    expect(html).toContain('data-testid="appearance-panel-stub"');
    expect(html).toContain(esc(step.intro));
    expect(html).toContain(`<span>${esc(m.common.next)}</span>`);
    expect(html).toContain(`<span>${esc(m.common.skipStep)}</span>`);
    expect(html).not.toContain('cpm-onboarding-appearance-error');
  });
});
