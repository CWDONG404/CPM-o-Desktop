/**
 * 就绪中心「一次只开一层」（ReadinessDrawer 的 useReadinessExclusive）：
 * - 抽屉打开时设置弹窗还开着（从弹窗里的入口进来，如「模型与端点」顶部清单 / 开发者组指引行）→ 先关弹窗；
 * - 抽屉开着时又打开了设置（Cmd+, / 行内深链经 SettingsDeepLink）→ 收起抽屉；
 * - 只对「刚打开」的那一下起作用：关掉任何一层都不会把另一层带开。
 * 本仓前端测试没有 DOM：react-dom/client 渲到一个最小假容器里（探针组件只跑 hook、渲染 null），act 同步冲刷 effect。
 */
import React, { act } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  const fakeDocument = { activeElement: null, body: null, addEventListener: noop, removeEventListener: noop };
  g.document ??= fakeDocument;
  g.window ??= {
    location: { protocol: 'http:', host: '127.0.0.1', hostname: '127.0.0.1', search: '' },
    document: g.document,
    addEventListener: noop,
    removeEventListener: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    // react-dom/client 提交阶段取当前焦点元素时要做 instanceof 判断
    HTMLIFrameElement: class {},
  };
  g.IS_REACT_ACT_ENVIRONMENT = true;
});

import { createRoot, type Root } from 'react-dom/client';
import { useReadinessExclusive } from '../src/components/readiness/ReadinessDrawer';
import { closeReadiness, openReadiness, useReadiness } from '../src/store/readiness';
import { closeSettings, openSettings, useSettingsModal } from '../src/store/settingsModal';

let drawerOpen: boolean | undefined;
function Probe(): null {
  drawerOpen = useReadinessExclusive();
  return null;
}

const container = {
  nodeType: 1,
  nodeName: 'DIV',
  tagName: 'DIV',
  ownerDocument: (globalThis as unknown as { document: object }).document,
  addEventListener: (): void => undefined,
  removeEventListener: (): void => undefined,
};

let root: Root;

beforeAll(() => {
  useReadiness.setState({ open: false });
  useSettingsModal.setState({ open: false, target: null });
  root = createRoot(container as unknown as Element);
  act(() => root.render(<Probe />));
});

afterAll(() => {
  act(() => root.unmount());
});

describe('一次只开一层', () => {
  it('设置弹窗开着时打开就绪中心 → 弹窗关掉、抽屉打开', () => {
    act(() => openSettings({ group: 'models' }));
    expect(useSettingsModal.getState().open).toBe(true);
    act(() => openReadiness());
    expect(useSettingsModal.getState().open).toBe(false);
    expect(useReadiness.getState().open).toBe(true);
    expect(drawerOpen).toBe(true);
  });

  it('就绪中心开着时打开设置（深链 / Cmd+,）→ 抽屉收起、弹窗打开并保留落点', () => {
    act(() => openSettings('?ns=brain&field=apiKey'));
    expect(useReadiness.getState().open).toBe(false);
    expect(useSettingsModal.getState().open).toBe(true);
    expect(useSettingsModal.getState().target).toMatchObject({ ns: 'brain', field: 'apiKey' });
    expect(drawerOpen).toBe(false);
  });

  it('同一次提交里两边一起打开：抽屉留下、设置弹窗关掉（不会两层都被关）', () => {
    act(() => closeSettings());
    act(() => {
      openSettings({ group: 'about' });
      openReadiness();
    });
    expect(useReadiness.getState().open).toBe(true);
    expect(useSettingsModal.getState().open).toBe(false);
    act(() => closeReadiness());
  });

  it('关掉任何一层都不会把另一层带开；各自单独开关互不影响', () => {
    act(() => closeSettings());
    expect(useReadiness.getState().open).toBe(false);
    act(() => openReadiness());
    expect(useSettingsModal.getState().open).toBe(false);
    act(() => closeReadiness());
    expect(useSettingsModal.getState().open).toBe(false);
    expect(useReadiness.getState().open).toBe(false);
  });
});
