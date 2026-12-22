/**
 * 新版本提示的「别再烦我」状态（src/desktop/updateReminder.ts）：
 * - 「稍后」把**这一个版本**压 24 小时，落 localStorage（整页重载、切 Coding 前台再回来都还压着）；
 * - 到点自动解除；发了更新的版本照常提示；
 * - 「跳过此版本」是另一档，永久按版本号记，只记一个；
 * - 坏数据 / 缺字段 / 过期值当作没压过（不能把用户永久挡在提示之外）；
 * - localStorage 写不进（隐私模式）时退到进程内兜底：本次运行里不再弹。
 *
 * 本仓前端测试没有 DOM：载入前摆最小 window / localStorage 桩。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => {
  const map = new Map<string, string>();
  const state = { throwOnWrite: false, throwOnRead: false };
  const localStorage = {
    getItem: (key: string) => {
      if (state.throwOnRead) throw new Error('denied');
      return map.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (state.throwOnWrite) throw new Error('quota');
      map.set(key, value);
    },
    removeItem: (key: string) => void map.delete(key),
  };
  const g = globalThis as Record<string, unknown>;
  Object.defineProperty(g, 'localStorage', { value: localStorage, configurable: true, writable: true });
  g.window ??= { localStorage };
  (g.window as { localStorage?: unknown }).localStorage = localStorage;
  return { map, state };
});

const {
  SKIPPED_UPDATE_STORAGE_KEY,
  SNOOZED_UPDATE_STORAGE_KEY,
  SNOOZE_MS,
  isSnoozed,
  readSkippedVersion,
  readSnooze,
  resetSnoozeMemory,
  shouldNotify,
  skipVersion,
  snoozeVersion,
} = await import('../src/desktop/updateReminder');

const T0 = 1_766_000_000_000;

beforeEach(() => {
  store.map.clear();
  store.state.throwOnWrite = false;
  store.state.throwOnRead = false;
  resetSnoozeMemory();
});

describe('稍后 = 真的静默期', () => {
  it('点一次「稍后」，同一个版本在 24 小时内不再提示', () => {
    expect(isSnoozed('0.2.62', T0)).toBe(false);
    snoozeVersion('0.2.62', T0);
    expect(isSnoozed('0.2.62', T0 + 1)).toBe(true);
    expect(isSnoozed('0.2.62', T0 + SNOOZE_MS - 1)).toBe(true);
  });

  it('落在 localStorage 里：整页重载（模块状态清空）之后照样压着', () => {
    snoozeVersion('0.2.62', T0);
    const raw = store.map.get(SNOOZED_UPDATE_STORAGE_KEY);
    expect(raw).toBe(JSON.stringify({ version: '0.2.62', until: T0 + SNOOZE_MS }));
    resetSnoozeMemory(); // 相当于重新载入页面
    expect(isSnoozed('0.2.62', T0 + 60_000)).toBe(true);
  });

  it('到点自动解除', () => {
    snoozeVersion('0.2.62', T0);
    expect(isSnoozed('0.2.62', T0 + SNOOZE_MS)).toBe(false);
    expect(readSnooze(T0 + SNOOZE_MS)).toBeNull();
  });

  it('只压这一个版本：发了更新的版本照常提示', () => {
    snoozeVersion('0.2.62', T0);
    expect(isSnoozed('0.2.63', T0 + 1)).toBe(false);
  });

  it('后一次「稍后」覆盖前一次', () => {
    snoozeVersion('0.2.62', T0);
    snoozeVersion('0.2.63', T0 + 1_000);
    expect(isSnoozed('0.2.62', T0 + 2_000)).toBe(false);
    expect(isSnoozed('0.2.63', T0 + 2_000)).toBe(true);
  });
});

describe('坏数据不许把用户永久挡在提示之外', () => {
  it.each([
    ['不是 JSON', 'not json'],
    ['不是对象', '"0.2.62"'],
    ['缺 until', '{"version":"0.2.62"}'],
    ['until 不是数', '{"version":"0.2.62","until":"later"}'],
    ['until 不是有限数', '{"version":"0.2.62","until":null}'],
    ['version 是空串', '{"version":"","until":9999999999999}'],
  ])('%s → 当作没压过', (_name, raw) => {
    store.map.set(SNOOZED_UPDATE_STORAGE_KEY, raw);
    expect(readSnooze(T0)).toBeNull();
    expect(isSnoozed('0.2.62', T0)).toBe(false);
  });

  it('localStorage 读都读不了（隐私模式）→ 当作没压过，不抛', () => {
    store.state.throwOnRead = true;
    expect(() => readSnooze(T0)).not.toThrow();
    expect(isSnoozed('0.2.62', T0)).toBe(false);
  });
});

describe('localStorage 写不进时的兜底', () => {
  it('退到进程内：本次运行里不再弹，但不假装已落盘', () => {
    store.state.throwOnWrite = true;
    expect(() => snoozeVersion('0.2.62', T0)).not.toThrow();
    expect(store.map.has(SNOOZED_UPDATE_STORAGE_KEY)).toBe(false);
    expect(isSnoozed('0.2.62', T0 + 1)).toBe(true);
    resetSnoozeMemory(); // 重载后兜底就没了
    expect(isSnoozed('0.2.62', T0 + 1)).toBe(false);
  });
});

describe('shouldNotify：这次检查到底弹不弹', () => {
  const check = (version: string | null, hasUpdate = true) => ({
    hasUpdate,
    latest: version === null ? null : { version },
  });

  it('有新版、没跳过、没压着 → 弹', () => {
    expect(shouldNotify(check('0.2.62'), T0)).toBe(true);
  });

  it('没有新版 / latest 为空 → 不弹', () => {
    expect(shouldNotify(check('0.2.62', false), T0)).toBe(false);
    expect(shouldNotify(check(null), T0)).toBe(false);
  });

  it('被「稍后」压着 → 不弹；到点之后又弹', () => {
    snoozeVersion('0.2.62', T0);
    expect(shouldNotify(check('0.2.62'), T0 + 1)).toBe(false);
    expect(shouldNotify(check('0.2.62'), T0 + SNOOZE_MS)).toBe(true);
  });

  it('压着 0.2.62 不影响 0.2.63', () => {
    snoozeVersion('0.2.62', T0);
    expect(shouldNotify(check('0.2.63'), T0 + 1)).toBe(true);
  });

  it('被「跳过此版本」记着 → 永远不弹（静默期到了也不弹）', () => {
    skipVersion('0.2.62');
    expect(shouldNotify(check('0.2.62'), T0 + SNOOZE_MS * 10)).toBe(false);
  });
});

describe('跳过此版本是另一档', () => {
  it('永久按版本号记，只记一个；与静默期互不影响', () => {
    skipVersion('0.2.62');
    expect(store.map.get(SKIPPED_UPDATE_STORAGE_KEY)).toBe('0.2.62');
    expect(readSkippedVersion()).toBe('0.2.62');
    expect(isSnoozed('0.2.62', T0)).toBe(false); // 跳过不写静默期
    skipVersion('0.2.63');
    expect(readSkippedVersion()).toBe('0.2.63'); // 只记一个
  });

  it('读不了 localStorage 时回 null，不抛', () => {
    store.state.throwOnRead = true;
    expect(() => readSkippedVersion()).not.toThrow();
    expect(readSkippedVersion()).toBeNull();
  });
});
