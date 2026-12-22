/**
 * 开始页的桌宠开关（components/start/StartPetToggle.tsx；pages/StartPage.tsx 里「音频设备」按钮后面）：
 * - 纯函数：pet 配置 → 开关状态（on / off / hidden）；点一下要写的值（开着 → enabled=false；关着 → enabled=true，pinMode 还是 hidden 时连带改回
 *   always_on_top；暂时隐藏中 → pinMode=always_on_top）；要改的键被配置文件锁住时不给写入值、给锁定说明；悬停说明三态 + 锁定；
 * - 写入动作 togglePet：乐观目标态 → 写 → 重拉 → 撤；被锁 / 忙时不动；失败撤掉并报错；容器写入走 updateConfigNamespace('pet')（= 设置 › 桌宠同一路径）；
 * - 视图：两态一眼可辨（aria-pressed、醒着 / 睡着的猫、标准档开 = 主色描边 + 浅底、玻璃档开 = type=primary、关 = 默认按钮）、被锁时禁用；
 *   元素树上直接触发 onClick；
 * - 容器：只在桌面客户端（/app/info desktop=true）里出现；浏览器里不出；pet 配置没读到时不出；
 * - 文案：六语结构一致、非中文语言不串中文；
 * - 开始页把它放在「音频设备」按钮后面（同一个绝对定位的侧栏组里）。
 * 本仓库前端测试不带 DOM 环境：静态渲染 + 展开元素树调 onClick。
 */
import fs from 'node:fs';
import path from 'node:path';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Button } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/api/admin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/admin')>();
  return { ...actual, updateConfigNamespace: vi.fn(async () => ({ namespace: 'pet', version: 3 })) };
});

import * as adminApi from '../src/api/admin';
import { APP_INFO_QUERY_KEY, type AppInfo } from '../src/api/app';
import { createPetDeps } from '../src/components/settings/PetPanel';
import {
  StartPetToggle,
  StartPetToggleView,
  startPetState,
  startPetToggleAction,
  startPetTooltip,
  togglePet,
  type StartPetToggleViewProps,
} from '../src/components/start/StartPetToggle';
import { LOCALES, useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { useAppearanceStore } from '../src/theme/appearance';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').start.pet;
const CJK = /[぀-ヿ一-鿿]/;
const LOCK_FILE = '/Users/me/.cpm-harness/config.json';

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});
afterEach(() => {
  vi.clearAllMocks();
});

// ─── 造数据 ──────────────────────────────────────────────────────────────

function field(key: string, value: unknown, file?: string): ConfigFieldDescriptor {
  return {
    key,
    kind: key === 'pinMode' ? 'enum' : key === 'enabled' ? 'boolean' : 'number',
    defaultValue: value,
    value,
    source: file !== undefined ? 'file' : 'db',
    ...(file !== undefined ? { sourceFile: file } : {}),
    uiHint: { label: key === 'enabled' ? '显示桌宠' : key === 'pinMode' ? '窗口层级' : key, tier: 'common' },
    ...(key === 'pinMode' ? { enumOptions: ['always_on_top', 'desktop', 'hidden'] } : {}),
  };
}

function descriptor(values: { enabled?: boolean; pinMode?: string; scale?: number } = {}, files: string[] = []): ConfigNamespaceDescriptor {
  const all = { enabled: true, pinMode: 'always_on_top', scale: 100, ...values };
  const fields = Object.entries(all).map(([key, value]) => field(key, value, files.includes(key) ? LOCK_FILE : undefined));
  return { namespace: 'pet', label: '桌宠', version: 2, fields, ...(files.length > 0 ? { fileOverrides: true } : {}) };
}

function collect(node: ReactNode, match: (element: ReactElement<Record<string, unknown>>) => boolean, out: Array<ReactElement<Record<string, unknown>>> = []): Array<ReactElement<Record<string, unknown>>> {
  if (Array.isArray(node)) {
    for (const child of node) collect(child as ReactNode, match, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const element = node as ReactElement<Record<string, unknown>>;
  if (match(element)) out.push(element);
  collect(element.props.children as ReactNode, match, out);
  return out;
}

function viewProps(overrides: Partial<StartPetToggleViewProps> = {}): StartPetToggleViewProps {
  return { text: zh, state: 'on', glass: false, onToggle: vi.fn(), ...overrides };
}
const buttonOf = (props: StartPetToggleViewProps) => collect(StartPetToggleView(props), (element) => element.type === Button)[0]!;

// ─── 纯函数 ──────────────────────────────────────────────────────────────

describe('startPetState / startPetToggleAction', () => {
  it('配置 → 状态：显示中 = on；enabled=false = off（不论 pinMode）；已开启但 pinMode=hidden = hidden；未加载 = undefined', () => {
    expect(startPetState(descriptor())).toBe('on');
    expect(startPetState(descriptor({ pinMode: 'desktop' }))).toBe('on');
    expect(startPetState(descriptor({ enabled: false }))).toBe('off');
    expect(startPetState(descriptor({ enabled: false, pinMode: 'hidden' }))).toBe('off');
    expect(startPetState(descriptor({ pinMode: 'hidden' }))).toBe('hidden');
    expect(startPetState(undefined)).toBeUndefined();
  });

  it('开着 → 写 enabled=false（目标 off）；关着 → enabled=true（目标 on）', () => {
    expect(startPetToggleAction(descriptor())).toEqual({ target: 'off', patch: { enabled: false } });
    expect(startPetToggleAction(descriptor({ enabled: false }))).toEqual({ target: 'on', patch: { enabled: true } });
  });

  it('暂时隐藏中 → pinMode=always_on_top；关着且 pinMode 还是 hidden → 两个一起写（= 设置页「显示桌宠」口径）', () => {
    expect(startPetToggleAction(descriptor({ pinMode: 'hidden' }))).toEqual({ target: 'on', patch: { pinMode: 'always_on_top' } });
    expect(startPetToggleAction(descriptor({ enabled: false, pinMode: 'hidden' }))).toEqual({ target: 'on', patch: { enabled: true, pinMode: 'always_on_top' } });
  });

  it('要改的键被配置文件锁住：不给写入值、给锁定说明（点名文件）；没锁要改的键时照常', () => {
    const locked = startPetToggleAction(descriptor({}, ['enabled']));
    expect(locked?.patch).toBeUndefined();
    expect(locked?.lock).toContain(LOCK_FILE);
    expect(locked?.target).toBe('off');
    // 隐藏中只改 pinMode：锁的是 enabled 不影响
    expect(startPetToggleAction(descriptor({ pinMode: 'hidden' }, ['enabled']))).toEqual({ target: 'on', patch: { pinMode: 'always_on_top' } });
    expect(startPetToggleAction(descriptor({ pinMode: 'hidden' }, ['pinMode']))?.patch).toBeUndefined();
    expect(startPetToggleAction(undefined)).toBeUndefined();
  });

  it('悬停说明：可点时说状态与点了会怎样；被锁时状态 + 换行 + 锁定说明', () => {
    expect(startPetTooltip('on', zh)).toBe('桌宠：已开启，点击关闭');
    expect(startPetTooltip('off', zh)).toBe('桌宠：已关闭，点击开启');
    expect(startPetTooltip('hidden', zh)).toBe('桌宠：暂时隐藏中，点击显示');
    expect(startPetTooltip('on', zh, '由配置文件提供')).toBe('桌宠：已开启\n由配置文件提供');
  });
});

describe('togglePet（写入动作）', () => {
  it('时序：乐观目标态 → 写 → 重拉 → 撤', async () => {
    const calls: string[] = [];
    const deps = {
      save: vi.fn(async (values: Record<string, unknown>) => void calls.push(`save ${JSON.stringify(values)}`)),
      refresh: vi.fn(async () => void calls.push('refresh')),
      onPending: vi.fn((target: string | null) => void calls.push(`pending ${String(target)}`)),
      onError: vi.fn(),
    };
    await togglePet({ action: startPetToggleAction(descriptor()), busy: false }, deps);
    expect(calls).toEqual(['pending off', 'save {"enabled":false}', 'refresh', 'pending null']);
    expect(deps.onError).not.toHaveBeenCalled();
  });

  it('被锁（没有写入值）/ 已在写 / 未加载：不动', async () => {
    const deps = { save: vi.fn(async () => undefined), refresh: vi.fn(async () => undefined), onPending: vi.fn(), onError: vi.fn() };
    await togglePet({ action: startPetToggleAction(descriptor({}, ['enabled'])), busy: false }, deps);
    await togglePet({ action: startPetToggleAction(descriptor()), busy: true }, deps);
    await togglePet({ action: undefined, busy: false }, deps);
    expect(deps.save).not.toHaveBeenCalled();
    expect(deps.onPending).not.toHaveBeenCalled();
  });

  it('写入失败：撤掉乐观态并报错，不重拉', async () => {
    const failure = new Error('HTTP 400');
    const deps = { save: vi.fn(async () => Promise.reject(failure)), refresh: vi.fn(async () => undefined), onPending: vi.fn(), onError: vi.fn() };
    await togglePet({ action: startPetToggleAction(descriptor({ enabled: false })), busy: false }, deps);
    expect(deps.onPending.mock.calls).toEqual([['on'], [null]]);
    expect(deps.onError).toHaveBeenCalledWith(failure);
    expect(deps.refresh).not.toHaveBeenCalled();
  });

  it('重拉失败不报错，照样撤掉乐观态', async () => {
    const deps = { save: vi.fn(async () => undefined), refresh: vi.fn(async () => Promise.reject(new Error('offline'))), onPending: vi.fn(), onError: vi.fn() };
    await togglePet({ action: startPetToggleAction(descriptor()), busy: false }, deps);
    expect(deps.onPending.mock.calls).toEqual([['off'], [null]]);
    expect(deps.onError).not.toHaveBeenCalled();
  });

  it('容器写入路径 = 设置 › 桌宠同一条：updateConfigNamespace("pet", 要改的键)', async () => {
    const refresh = vi.fn(async () => undefined);
    await togglePet({ action: startPetToggleAction(descriptor()), busy: false }, { ...createPetDeps(refresh), onPending: vi.fn(), onError: vi.fn() });
    expect(adminApi.updateConfigNamespace).toHaveBeenCalledWith('pet', { enabled: false });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

// ─── 视图 ────────────────────────────────────────────────────────────────

describe('StartPetToggleView', () => {
  it('开 / 关两态：aria-pressed、data-state、醒着 / 睡着的猫（两种图形不同）、可访问名与悬停说明', () => {
    const on = renderToStaticMarkup(StartPetToggleView(viewProps({ state: 'on' })));
    const off = renderToStaticMarkup(StartPetToggleView(viewProps({ state: 'off' })));
    expect(on).toContain('aria-pressed="true"');
    expect(off).toContain('aria-pressed="false"');
    expect(on).toContain('data-state="on"');
    expect(off).toContain('data-state="off"');
    expect(on).toContain(`aria-label="${zh.label}"`);
    // 醒着 = 两个实心圆眼睛；睡着 = 两段弧线
    expect(on).toContain('<circle');
    expect(off).not.toContain('<circle');
    expect(off).toContain('q1.5 1.5 3 0');
    // 大号圆形，与「音频设备」按钮同款
    expect(on).toContain('ant-btn-circle');
    expect(on).toContain('ant-btn-lg');
  });

  it('标准档开 = 主色描边 + 浅强调色底；玻璃档开 = type=primary；关 = 默认按钮；暂时隐藏按「关」的样子', () => {
    const standardOn = buttonOf(viewProps({ state: 'on', glass: false })).props;
    expect(standardOn).toMatchObject({ color: 'primary', variant: 'outlined' });
    expect(standardOn.style).toBeDefined();
    const glassOn = buttonOf(viewProps({ state: 'on', glass: true })).props;
    expect(glassOn.type).toBe('primary');
    expect(glassOn.style).toBeUndefined();
    for (const state of ['off', 'hidden'] as const) {
      for (const glass of [false, true]) {
        const props = buttonOf(viewProps({ state, glass })).props;
        expect(props.type).toBe('default');
        expect(props.style).toBeUndefined();
        expect(props['aria-pressed']).toBe(false);
      }
    }
  });

  it('点击调 onToggle；被配置文件锁住时按钮禁用、外观回到默认', () => {
    const onToggle = vi.fn();
    const button = buttonOf(viewProps({ onToggle }));
    (button.props.onClick as () => void)();
    expect(onToggle).toHaveBeenCalledTimes(1);
    const locked = buttonOf(viewProps({ lock: '由配置文件提供' })).props;
    expect(locked.disabled).toBe(true);
    expect(locked.type).toBe('default');
    expect(locked['aria-pressed']).toBe(true);
  });
});

// ─── 容器：仅桌面客户端 ─────────────────────────────────────────────────────

function appInfo(desktop: boolean): AppInfo {
  return {
    product: 'CPM-o Desktop',
    version: '0.2.55',
    commit: 'abc',
    builtAt: '2026-12-01',
    channel: desktop ? 'darwin-arm64' : 'source',
    desktop,
    platform: 'darwin',
    arch: 'arm64',
    node: 'v22',
    home: '/Users/me/.cpm-harness',
    dataDir: '/Users/me/.cpm-harness/data',
    configFile: LOCK_FILE,
    configFileExists: false,
    logFile: null,
    appPath: null,
    updateBase: 'https://example.invalid',
    canAutoInstall: false,
  };
}

function renderContainer(options: { desktop: boolean; pet?: ConfigNamespaceDescriptor; glass?: boolean }): string {
  seedStore(useAppearanceStore, { resolved: { ...useAppearanceStore.getState().resolved, theme: options.glass === true ? 'glass' : 'standard' } } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  client.setQueryData(APP_INFO_QUERY_KEY, appInfo(options.desktop));
  if (options.pet !== undefined) client.setQueryData(['config', 'pet'], options.pet);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <StartPetToggle />
    </QueryClientProvider>,
  );
}

describe('StartPetToggle（容器）', () => {
  it('桌面客户端里：按 pet 配置出开关（开 / 关）', () => {
    const on = renderContainer({ desktop: true, pet: descriptor() });
    expect(on).toContain('cpm-start-pet-toggle');
    expect(on).toContain('aria-pressed="true"');
    const off = renderContainer({ desktop: true, pet: descriptor({ enabled: false }) });
    expect(off).toContain('aria-pressed="false"');
  });

  it('浏览器里（desktop=false）不出，哪怕 pet 配置在', () => {
    expect(renderContainer({ desktop: false, pet: descriptor() })).toBe('');
  });

  it('桌面客户端但 pet 配置还没读到（或旧服务端没有 pet 面）：不出', () => {
    expect(renderContainer({ desktop: true })).toBe('');
  });

  it('玻璃档开着：type=primary', () => {
    expect(renderContainer({ desktop: true, pet: descriptor(), glass: true })).toContain('ant-btn-primary');
  });
});

// ─── 文案与接线 ──────────────────────────────────────────────────────────

describe('文案（六语）与开始页接线', () => {
  it('六语都有完整的开关文案，非中文语言不串中文', () => {
    for (const locale of LOCALES) {
      const text = getMessages(locale).start.pet;
      for (const value of [text.label, ...Object.values(text.tooltip), ...Object.values(text.state), text.toggleFailed('x')]) {
        expect(value.trim(), locale).not.toBe('');
        // 日文本来就有汉字 / 假名；其余非中文语言不该出现中日文字符
        if (locale !== 'zh-CN' && locale !== 'ja') expect(CJK.test(value), `${locale}: ${value}`).toBe(false);
      }
      expect(Object.keys(text.tooltip).sort()).toEqual(['hidden', 'off', 'on']);
      expect(Object.keys(text.state).sort()).toEqual(['hidden', 'off', 'on']);
      expect(text.toggleFailed('boom')).toContain('boom');
    }
  });

  it('开始页把桌宠开关放在「音频设备」按钮后面（同一个侧栏组）', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../src/pages/StartPage.tsx'), 'utf8');
    const audio = source.indexOf('<AudioDeviceButton variant="start" />');
    const pet = source.indexOf('<StartPetToggle />');
    expect(audio).toBeGreaterThan(0);
    expect(pet).toBeGreaterThan(audio);
    expect(source.slice(audio, pet)).not.toContain('</span>');
  });
});
