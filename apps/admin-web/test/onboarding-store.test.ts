/**
 * 引导完成开关：localStorage 键可预置（演示台首帧前写 '1'）、URL ?onboarding=skip 预置、首启自动进引导的判定。
 * 测试跑在 node 环境：用一个内存 localStorage 顶替 window。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

function installFakeWindow(search = ''): Map<string, string> {
  const store = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
  };
  (globalThis as unknown as { window: unknown }).window = { localStorage, location: { search } };
  return store;
}

describe('onboarding store', () => {
  let store: Map<string, string>;
  beforeEach(() => {
    store = installFakeWindow();
    // 每个用例重新加载模块，让 store 的初始值重新读 localStorage
    return import('../src/store/onboarding').then((mod) => mod.useOnboardingState.getState().reset());
  });
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('markDone 写 cpm-onboarding.done；reset 清掉；readOnboardingDone 认非空值', async () => {
    const mod = await import('../src/store/onboarding');
    expect(mod.readOnboardingDone()).toBe(false);
    mod.useOnboardingState.getState().markDone();
    expect(store.get(mod.ONBOARDING_DONE_KEY)).toBeTruthy();
    expect(mod.readOnboardingDone()).toBe(true);
    expect(mod.useOnboardingState.getState().done).toBe(true);
    mod.useOnboardingState.getState().reset();
    expect(store.has(mod.ONBOARDING_DONE_KEY)).toBe(false);
    expect(mod.useOnboardingState.getState().done).toBe(false);
  });

  it('预置：外部直接写 "1" 即视为完成（演示台 / 截图脚本用）', async () => {
    const mod = await import('../src/store/onboarding');
    store.set(mod.ONBOARDING_DONE_KEY, '1');
    expect(mod.readOnboardingDone()).toBe(true);
  });

  it('URL ?onboarding=skip 标记完成；其它值不处理', async () => {
    const mod = await import('../src/store/onboarding');
    expect(mod.applyOnboardingUrlPreset('?foo=1')).toBe(false);
    expect(mod.useOnboardingState.getState().done).toBe(false);
    expect(mod.applyOnboardingUrlPreset('?onboarding=skip&g=setup')).toBe(true);
    expect(mod.useOnboardingState.getState().done).toBe(true);
    expect(mod.readOnboardingDone()).toBe(true);
  });

  it('首启自动进引导：只在「没完成 + 体检已到 + 必需项缺失」时', async () => {
    const { shouldAutoStartOnboarding } = await import('../src/store/onboarding');
    expect(shouldAutoStartOnboarding({ done: false, precheckLoaded: true, requiredMissing: true })).toBe(true);
    expect(shouldAutoStartOnboarding({ done: true, precheckLoaded: true, requiredMissing: true })).toBe(false);
    expect(shouldAutoStartOnboarding({ done: false, precheckLoaded: false, requiredMissing: true })).toBe(false);
    // 用配置文件配好的机器：必需项不缺，不进引导
    expect(shouldAutoStartOnboarding({ done: false, precheckLoaded: true, requiredMissing: false })).toBe(false);
  });
});
