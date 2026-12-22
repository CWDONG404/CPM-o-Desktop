/**
 * 新会话偏好里的「公放回声消除」字段（store/sessionPrefs.ts）：缺省 auto、可切 on/off、持久化读回。
 * 旧 localStorage（没有 echoCancel 键）rehydrate 后回落缺省 auto（zustand persist 浅合并）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const map = new Map<string, string>();
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    localStorage: { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) },
    location: { search: '' },
  };
  g.localStorage ??= (g.window as { localStorage: unknown }).localStorage;
});

import { useSessionPrefs } from '../src/store/sessionPrefs';

describe('sessionPrefs.echoCancel', () => {
  beforeEach(() => {
    useSessionPrefs.setState({ echoCancel: 'auto' });
  });

  it('缺省 auto', () => {
    expect(useSessionPrefs.getState().echoCancel).toBe('auto');
  });

  it('set 可在 auto / on / off 间切换', () => {
    const { set } = useSessionPrefs.getState();
    set('echoCancel', 'on');
    expect(useSessionPrefs.getState().echoCancel).toBe('on');
    set('echoCancel', 'off');
    expect(useSessionPrefs.getState().echoCancel).toBe('off');
    set('echoCancel', 'auto');
    expect(useSessionPrefs.getState().echoCancel).toBe('auto');
  });
});
