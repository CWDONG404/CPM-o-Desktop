/**
 * 桌面入口的桌宠行（契约 v3 = v2 + pet 行：sidecar → 壳，唯一契约 docs/desktop-pet.md §3）：
 *   [cpm-harness:pet] {"enabled":true,"pinMode":"always_on_top","startWithMainHidden":false,"allWorkspaces":true}
 * - 格式逐字：单行 JSON、键序固定 enabled, pinMode, startWithMainHidden, allWorkspaces，只带这四个键；
 * - 规范化：三个开关只认 true，层级不在词表里一律 hidden；
 *   插件缺席 = {"enabled":false,"pinMode":"hidden","startWithMainHidden":false,"allWorkspaces":false}；
 * - 握手顺序：外观行 → pet 行 → ready 行；
 * - 之后只有四个值任一变化才再打（去重：同值不打、非 pet 的配置变更不打、同一轮多次变更只读一次）；
 *   读值推迟到同一轮订阅者都跑完；读值抛错按缺席口径打并报 onError；stop 之后不再打；
 * - 接真的 core 配置中心 + appearance + pet 插件：默认开启 / 始终置顶 / 不隐藏主面板 / 跟随所有桌面；
 *   设置页改 enabled / pinMode / startWithMainHidden / allWorkspaces 推出对应 pet 行，只改角色 / 大小等壳不关心的键、改外观都不打 pet 行。
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createConfigGateway, MEMORY_DB, PET_PIN_MODES, SqliteService } from '@cpmo/core';
import {
  AppearanceAnnouncer,
  announceReady,
  appearanceSourceFromContext,
  formatPetLine,
  normalizeShellPetState,
  PET_NAMESPACE,
  PET_PREFIX,
  PetAnnouncer,
  petSourceFromContext,
  READY_PREFIX,
  SHELL_PET_ABSENT,
  SHELL_PET_PIN_MODES,
  type PetSource,
  type ShellPetState,
} from '../src/desktop';

const petLine = (enabled: boolean, pinMode: string, startWithMainHidden: boolean, allWorkspaces: boolean): string =>
  `[cpm-harness:pet] {"enabled":${enabled},"pinMode":"${pinMode}","startWithMainHidden":${startWithMainHidden},"allWorkspaces":${allWorkspaces}}\n`;
const ABSENT_LINE = '[cpm-harness:pet] {"enabled":false,"pinMode":"hidden","startWithMainHidden":false,"allWorkspaces":false}\n';
const DEFAULT_STATE: ShellPetState = { enabled: true, pinMode: 'always_on_top', startWithMainHidden: false, allWorkspaces: true };

/** 可控的桌宠来源：state 由测试改（可设成抛错）；notify(ns) 模拟配置中心广播。 */
function fakeSource(initial: unknown): PetSource & { set(v: unknown): void; notify(ns: string): void; listeners: number; reads: number } {
  let value = initial;
  let reads = 0;
  const listeners: Array<(ns: string) => void> = [];
  return {
    state: () => {
      reads += 1;
      if (value instanceof Error) throw value;
      return value;
    },
    subscribe: (listener) => {
      listeners.push(listener);
      return () => {
        const i = listeners.indexOf(listener);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    set: (v) => {
      value = v;
    },
    notify: (ns) => {
      for (const l of [...listeners]) l(ns);
    },
    get listeners() {
      return listeners.length;
    },
    get reads() {
      return reads;
    },
  };
}

/** 手动推进的 defer：flush() 时才执行排队的读值。 */
function manualDefer(): { defer: (fn: () => void) => void; flush: () => void; size: () => number } {
  const queue: Array<() => void> = [];
  return {
    defer: (fn) => {
      queue.push(fn);
    },
    flush: () => {
      for (const fn of queue.splice(0)) fn();
    },
    size: () => queue.length,
  };
}

describe('pet 行格式（契约 v3）', () => {
  it('逐字同契约样例：单行 JSON，键序固定 enabled, pinMode, startWithMainHidden, allWorkspaces，只带这四个键', () => {
    expect(PET_PREFIX).toBe('[cpm-harness:pet]');
    expect(PET_NAMESPACE).toBe('pet');
    expect(formatPetLine(DEFAULT_STATE)).toBe(
      '[cpm-harness:pet] {"enabled":true,"pinMode":"always_on_top","startWithMainHidden":false,"allWorkspaces":true}\n',
    );
    expect(formatPetLine({ enabled: false, pinMode: 'desktop', startWithMainHidden: true, allWorkspaces: false })).toBe(
      '[cpm-harness:pet] {"enabled":false,"pinMode":"desktop","startWithMainHidden":true,"allWorkspaces":false}\n',
    );
    // 入参键序打乱、夹带多余字段：输出照样是固定键序的四个键
    const shuffled = { allWorkspaces: true, startWithMainHidden: true, extra: 'x', pinMode: 'hidden', enabled: true } as unknown as ShellPetState;
    const text = formatPetLine(shuffled);
    expect(text).toBe('[cpm-harness:pet] {"enabled":true,"pinMode":"hidden","startWithMainHidden":true,"allWorkspaces":true}\n');
    expect(text.endsWith('\n')).toBe(true);
    expect(text.slice(0, -1)).not.toContain('\n');
    const json = JSON.parse(text.slice(PET_PREFIX.length).trim()) as Record<string, unknown>;
    expect(Object.keys(json)).toEqual(['enabled', 'pinMode', 'startWithMainHidden', 'allWorkspaces']);
  });

  it('层级词表与 core pet 插件逐项一致；规范化：开关只认 true、层级不在词表一律 hidden、不是对象 = 缺席口径', () => {
    expect(SHELL_PET_PIN_MODES).toEqual(['always_on_top', 'desktop', 'hidden']);
    expect([...SHELL_PET_PIN_MODES]).toEqual([...PET_PIN_MODES]);
    expect(SHELL_PET_ABSENT).toEqual({ enabled: false, pinMode: 'hidden', startWithMainHidden: false, allWorkspaces: false });
    expect(Object.isFrozen(SHELL_PET_ABSENT)).toBe(true);
    for (const raw of [undefined, null, 'always_on_top', 1, true]) expect(normalizeShellPetState(raw)).toEqual(SHELL_PET_ABSENT);
    for (const pinMode of SHELL_PET_PIN_MODES) {
      expect(normalizeShellPetState({ enabled: true, pinMode, startWithMainHidden: true, allWorkspaces: true })).toEqual({
        enabled: true,
        pinMode,
        startWithMainHidden: true,
        allWorkspaces: true,
      });
    }
    expect(normalizeShellPetState({ ...DEFAULT_STATE, allWorkspaces: false })).toEqual({ ...DEFAULT_STATE, allWorkspaces: false });
    expect(normalizeShellPetState({ enabled: 'true', pinMode: 'floating', startWithMainHidden: 1, allWorkspaces: 'yes' })).toEqual({
      enabled: false,
      pinMode: 'hidden',
      startWithMainHidden: false,
      allWorkspaces: false,
    });
    // 缺键一律按 false / hidden（allWorkspaces 也只认 true：core 的 shellState() 总是带着它）
    expect(normalizeShellPetState({ enabled: true })).toEqual({ enabled: true, pinMode: 'hidden', startWithMainHidden: false, allWorkspaces: false });
    // 规范化结果是新对象：改它不会动到缺席常量
    const absent = normalizeShellPetState(undefined);
    absent.enabled = true;
    expect(SHELL_PET_ABSENT.enabled).toBe(false);
  });
});

describe('PetAnnouncer', () => {
  it('announceReady（契约 v3）：外观行 → pet 行 → ready 行，各订阅一次', () => {
    const lines: string[] = [];
    const appearanceListeners: string[] = [];
    const appearance = new AppearanceAnnouncer(
      { theme: () => 'glass', dark: () => false, subscribe: () => (appearanceListeners.push('appearance'), () => undefined) },
      { write: (l) => lines.push(l) },
    );
    const source = fakeSource(DEFAULT_STATE);
    const pet = new PetAnnouncer(source, { write: (l) => lines.push(l), defer: (fn) => fn() });
    announceReady('http://127.0.0.1:46330/', { appearance, pet }, (l) => lines.push(l));
    expect(lines).toEqual([
      '[cpm-harness:appearance] {"theme":"glass","appearance":"light"}\n',
      '[cpm-harness:pet] {"enabled":true,"pinMode":"always_on_top","startWithMainHidden":false,"allWorkspaces":true}\n',
      `${READY_PREFIX} http://127.0.0.1:46330/\n`,
    ]);
    expect(source.listeners).toBe(1);
    expect(appearanceListeners).toEqual(['appearance']);
  });

  it('只在四个值任一变化时再打；同值、非 pet 的配置变更都不打；非法值按规范化口径打', () => {
    const lines: string[] = [];
    const source = fakeSource(DEFAULT_STATE);
    const announcer = new PetAnnouncer(source, { write: (l) => lines.push(l), defer: (fn) => fn() });
    announcer.start();
    expect(lines).toEqual([petLine(true, 'always_on_top', false, true)]);

    source.notify('pet'); // 值没变（如只改了角色 / 大小）
    source.set({ ...DEFAULT_STATE, pinMode: 'desktop' });
    source.notify('appearance'); // 别的 namespace
    source.notify('o5-adapter');
    expect(lines).toHaveLength(1);

    source.notify('pet');
    expect(lines.at(-1)).toBe(petLine(true, 'desktop', false, true));
    source.notify('pet');
    expect(lines).toHaveLength(2);

    source.set({ enabled: false, pinMode: 'desktop', startWithMainHidden: false, allWorkspaces: true }); // 关桌宠
    source.notify('pet');
    expect(lines.at(-1)).toBe(petLine(false, 'desktop', false, true));

    source.set({ enabled: false, pinMode: 'desktop', startWithMainHidden: true, allWorkspaces: true }); // 只改启动时隐藏主面板
    source.notify('pet');
    expect(lines.at(-1)).toBe(petLine(false, 'desktop', true, true));

    source.set({ enabled: false, pinMode: 'desktop', startWithMainHidden: true, allWorkspaces: false }); // 只改跟随所有桌面
    source.notify('pet');
    expect(lines.at(-1)).toBe(petLine(false, 'desktop', true, false));

    source.set({ enabled: true, pinMode: 'floating', startWithMainHidden: true, allWorkspaces: 'yes' }); // 非法层级 → hidden、非布尔 → false
    source.notify('pet');
    expect(lines.at(-1)).toBe(petLine(true, 'hidden', true, false));
    source.set({ enabled: true, pinMode: 'hidden', startWithMainHidden: true, allWorkspaces: false }); // 规范化后同值：不打
    source.notify('pet');
    expect(lines).toHaveLength(6);
    // announce(true) 强制再打一次（start 用的就是它）
    expect(announcer.announce(true)).toBe(true);
    expect(lines).toHaveLength(7);
    expect(announcer.announce()).toBe(false);
  });

  it('读值推迟到同一轮订阅者跑完：插件缓存晚于我们失效也不会读到旧值；同一轮多次变更只读一次', () => {
    const lines: string[] = [];
    // 模拟 pet 插件：带缓存，自己的订阅在我们之后注册（最坏情况）
    let stored: ShellPetState = DEFAULT_STATE;
    let cache: ShellPetState | undefined;
    const listeners: Array<(ns: string) => void> = [];
    let reads = 0;
    const source: PetSource = {
      state: () => {
        reads += 1;
        return (cache ??= stored);
      },
      subscribe: (l) => {
        listeners.push(l);
        return () => undefined;
      },
    };
    const d = manualDefer();
    const announcer = new PetAnnouncer(source, { write: (l) => lines.push(l), defer: d.defer });
    announcer.start();
    listeners.push((ns) => {
      if (ns === 'pet') cache = undefined; // 插件失效缓存（排在我们后面）
    });
    expect([lines.length, reads]).toEqual([1, 1]);

    stored = { enabled: true, pinMode: 'hidden', startWithMainHidden: false, allWorkspaces: true };
    for (const l of listeners) l('pet'); // PUT 一次写两个键 → 两次广播
    for (const l of listeners) l('pet');
    expect(d.size()).toBe(1);
    expect(lines).toHaveLength(1); // 还没读
    d.flush();
    expect(reads).toBe(2);
    expect(lines).toEqual([petLine(true, 'always_on_top', false, true), petLine(true, 'hidden', false, true)]);
  });

  it('读值抛错：按缺席口径打（不显示桌宠）并报 onError，恢复后照常；stop 之后不再打、退订', () => {
    const lines: string[] = [];
    const errors: unknown[] = [];
    const source = fakeSource(DEFAULT_STATE);
    const announcer = new PetAnnouncer(source, { write: (l) => lines.push(l), defer: (fn) => fn(), onError: (e) => errors.push(e) });
    announcer.start();
    source.set(new Error('配置面解析失败'));
    source.notify('pet');
    expect(lines.at(-1)).toBe(ABSENT_LINE);
    expect(errors).toHaveLength(1);
    source.notify('pet'); // 仍抛错：同值不重复打，但照样报
    expect(lines).toHaveLength(2);
    expect(errors).toHaveLength(2);
    source.set(DEFAULT_STATE);
    source.notify('pet');
    expect(lines.at(-1)).toBe(petLine(true, 'always_on_top', false, true));
    announcer.stop();
    expect(source.listeners).toBe(0);
    source.set({ ...DEFAULT_STATE, pinMode: 'desktop' });
    source.notify('pet');
    expect(lines).toHaveLength(3);
    // start 抛错也不炸：首行按缺席口径
    const failing = fakeSource(new Error('boom'));
    const firstLines: string[] = [];
    new PetAnnouncer(failing, { write: (l) => firstLines.push(l) }).start();
    expect(firstLines).toEqual([ABSENT_LINE]);
  });

  it('ctx 里没有 pet / configCenter（插件缺席）：打一次缺席行，不订阅；有就按结构调 ctx.pet.shellState()（this 绑在插件上）', () => {
    const lines: string[] = [];
    const announcer = new PetAnnouncer(petSourceFromContext({}), { write: (l) => lines.push(l) });
    announcer.start();
    announcer.stop();
    expect(lines).toEqual([ABSENT_LINE]);
    expect(petSourceFromContext(undefined).state()).toBeUndefined();
    expect(petSourceFromContext({ pet: {} }).state()).toBeUndefined();
    expect(petSourceFromContext({ pet: { shellState: 'nope' } }).state()).toBeUndefined();
    const plugin = {
      current: { enabled: true, pinMode: 'desktop', startWithMainHidden: true, allWorkspaces: false },
      shellState(this: { current: unknown }) {
        return this.current;
      },
    };
    expect(petSourceFromContext({ pet: plugin }).state()).toEqual({ enabled: true, pinMode: 'desktop', startWithMainHidden: true, allWorkspaces: false });
    // 订阅走 ctx.configCenter.subscribe
    const subscribed: Array<(ns: string) => void> = [];
    const unsubscribe = petSourceFromContext({ configCenter: { subscribe: (l: (ns: string) => void) => (subscribed.push(l), () => undefined) } }).subscribe(
      () => undefined,
    );
    expect(subscribed).toHaveLength(1);
    expect(typeof unsubscribe).toBe('function');
  });
});

describe('接真的 core 配置中心 + appearance + pet 插件', () => {
  const contexts: Array<{ stop(): Promise<void> }> = [];
  const dirs: string[] = [];
  afterEach(async () => {
    for (const ctx of contexts.splice(0)) await ctx.stop();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('握手：外观行 → pet 行（默认开启 / 始终置顶 / 不隐藏主面板 / 跟随所有桌面）→ ready 行；之后只有壳关心的四个值变化才再打', async () => {
    // cordis 与插件不在 @cpmo/core 的导出里：从 core 包所在位置解析（dist 已随 pnpm -F @cpmo/core build 生成）
    const coreEntry = createRequire(import.meta.url).resolve('@cpmo/core');
    const requireCore = createRequire(coreEntry);
    const { Context } = requireCore('cordis') as { Context: new () => any };
    const coreDist = path.dirname(coreEntry);
    const configCenterPlugin = requireCore(path.join(coreDist, 'plugins', 'config-center'));
    const appearancePlugin = requireCore(path.join(coreDist, 'plugins', 'appearance'));
    const petPlugin = requireCore(path.join(coreDist, 'plugins', 'pet'));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-desktop-pet-'));
    dirs.push(dir);
    const ctx = new Context();
    contexts.push(ctx);
    ctx.configFile = path.join(dir, 'no-such-config.json');
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(configCenterPlugin);
    ctx.plugin(appearancePlugin);
    ctx.plugin(petPlugin);
    await ctx.start();

    const lines: string[] = [];
    const appearance = new AppearanceAnnouncer(appearanceSourceFromContext(ctx), { write: (l) => lines.push(l) });
    const pet = new PetAnnouncer(petSourceFromContext(ctx), { write: (l) => lines.push(l) });
    announceReady('http://127.0.0.1:1/', { appearance, pet }, (l) => lines.push(l));
    expect(lines).toEqual([
      '[cpm-harness:appearance] {"theme":"glass","appearance":"light"}\n',
      '[cpm-harness:pet] {"enabled":true,"pinMode":"always_on_top","startWithMainHidden":false,"allWorkspaces":true}\n',
      '[cpm-harness:ready] http://127.0.0.1:1/\n',
    ]);
    const petLines = (): string[] => lines.filter((l) => l.startsWith(PET_PREFIX));

    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

    gateway.update('pet', { enabled: true }); // 默认已开：同值不打
    await tick();
    expect(petLines()).toHaveLength(1);

    gateway.update('pet', { pinMode: 'desktop' }); // 普通层级
    await tick();
    expect(lines.at(-1)).toBe(petLine(true, 'desktop', false, true));

    gateway.update('pet', { pinMode: 'desktop' }); // 同值
    gateway.update('pet', { role: 'tororo', scale: 200, followMouse: false }); // 壳不关心的键
    await tick();
    expect(petLines()).toHaveLength(2);

    gateway.update('appearance', { theme: 'standard' }); // 外观改动只带出外观行
    await tick();
    expect(lines.at(-1)).toBe('[cpm-harness:appearance] {"theme":"standard","appearance":"light"}\n');
    expect(petLines()).toHaveLength(2);

    gateway.update('pet', { allWorkspaces: false }); // 只待在当前桌面
    await tick();
    expect(lines.at(-1)).toBe(petLine(true, 'desktop', false, false));

    gateway.update('pet', { enabled: false }); // 关桌宠：其余三项原样
    await tick();
    expect(lines.at(-1)).toBe(petLine(false, 'desktop', false, false));

    gateway.update('pet', { enabled: true, startWithMainHidden: true }); // 一次写两个键 → 只打一行
    await tick();
    expect(lines.at(-1)).toBe(petLine(true, 'desktop', true, false));

    gateway.update('pet', { pinMode: 'hidden' }); // 暂时隐藏
    await tick();
    expect(lines.at(-1)).toBe(petLine(true, 'hidden', true, false));
    expect(petLines()).toEqual([
      petLine(true, 'always_on_top', false, true),
      petLine(true, 'desktop', false, true),
      petLine(true, 'desktop', false, false),
      petLine(false, 'desktop', false, false),
      petLine(true, 'desktop', true, false),
      petLine(true, 'hidden', true, false),
    ]);
    // 写入被拒（非法层级 / 非布尔开关）：不广播，也就不打
    expect(() => gateway.update('pet', { pinMode: 'floating' })).toThrow();
    expect(() => gateway.update('pet', { allWorkspaces: 'yes' })).toThrow();
    await tick();
    expect(petLines()).toHaveLength(6);
    appearance.stop();
    pet.stop();
  });
});
