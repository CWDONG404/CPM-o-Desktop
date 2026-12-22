/**
 * 桌面入口的外观通知（契约 v2 起：sidecar → 壳，stdout 行首 `[cpm-harness:appearance] {"theme":…,"appearance":…}`）：
 * - ready 行之前先打一次当前生效值（契约 v3：外观行 → pet 行 → ready 行；pet 行本身见 desktop-pet.test.ts）；
 * - 之后只有风格或配色明暗变化才再打（去重：同值不打、换成同样明暗的另一套配色不打、非 appearance 的配置变更不打、
 *   同一轮多次变更只读一次）；
 * - 读值时机推迟到同一轮订阅者都跑完（appearance 插件自己的缓存失效晚于我们也不会读到旧值）；
 * - 接真的 core 配置中心 + appearance 插件：设置页改 theme / palette / enabled 能推出正确的外观行（明暗 = core 的 isDarkPalette）。
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { APPEARANCE_PALETTE_IDS, createConfigGateway, isDarkPalette, MEMORY_DB, SqliteService } from '@cpmo/core';
import {
  APPEARANCE_PREFIX,
  AppearanceAnnouncer,
  announceReady,
  appearanceSourceFromContext,
  formatAppearanceLine,
  normalizeShellColorScheme,
  normalizeShellTheme,
  PetAnnouncer,
  petSourceFromContext,
  READY_PREFIX,
  type AppearanceSource,
} from '../src/desktop';

const line = (theme: string, appearance: string): string => `[cpm-harness:appearance] {"theme":"${theme}","appearance":"${appearance}"}\n`;
/** pet 插件缺席时的 pet 行（契约 v3；本文件只关心它夹在外观行与 ready 行之间）。 */
const PET_ABSENT_LINE = '[cpm-harness:pet] {"enabled":false,"pinMode":"hidden","startWithMainHidden":false,"allWorkspaces":false}\n';

/** 可控的外观来源：theme / dark 由测试改；notify(ns) 模拟配置中心广播。 */
function fakeSource(
  initial: unknown,
  initialDark: unknown = false,
): AppearanceSource & { set(v: unknown): void; setDark(v: unknown): void; notify(ns: string): void; listeners: number } {
  let value = initial;
  let dark = initialDark;
  const listeners: Array<(ns: string) => void> = [];
  return {
    theme: () => value,
    dark: () => dark,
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
    setDark: (v) => {
      dark = v;
    },
    notify: (ns) => {
      for (const l of [...listeners]) l(ns);
    },
    get listeners() {
      return listeners.length;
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

describe('外观行格式（v2）', () => {
  it('单行 JSON，键序固定（v1 的 theme 在前、v2 的 appearance 在后）', () => {
    expect(formatAppearanceLine({ theme: 'glass', appearance: 'dark' })).toBe('[cpm-harness:appearance] {"theme":"glass","appearance":"dark"}\n');
    expect(formatAppearanceLine({ theme: 'standard', appearance: 'light' })).toBe(
      '[cpm-harness:appearance] {"theme":"standard","appearance":"light"}\n',
    );
    expect(APPEARANCE_PREFIX).toBe('[cpm-harness:appearance]');
    // v1 的壳只读 theme、忽略多出来的字段：行本身仍是合法的单行 JSON
    const json = formatAppearanceLine({ theme: 'glass', appearance: 'dark' }).slice(APPEARANCE_PREFIX.length).trim();
    expect(JSON.parse(json)).toEqual({ theme: 'glass', appearance: 'dark' });
  });

  it('风格只认 glass，其余一律 standard；明暗只认 true，其余一律 light', () => {
    expect(normalizeShellTheme('glass')).toBe('glass');
    for (const v of ['standard', undefined, null, 'neon', 1, { theme: 'glass' }]) expect(normalizeShellTheme(v)).toBe('standard');
    expect(normalizeShellColorScheme(true)).toBe('dark');
    for (const v of [false, undefined, null, 'dark', 1, 'cyber', {}]) expect(normalizeShellColorScheme(v)).toBe('light');
  });
});

describe('AppearanceAnnouncer', () => {
  it('announceReady：外观行在 pet 行与 ready 行之前（契约 v3）', () => {
    const lines: string[] = [];
    const source = fakeSource('glass', true);
    const announcer = new AppearanceAnnouncer(source, { write: (l) => lines.push(l), defer: (fn) => fn() });
    const pet = new PetAnnouncer(petSourceFromContext({}), { write: (l) => lines.push(l) });
    announceReady('http://127.0.0.1:46330/', { appearance: announcer, pet }, (l) => lines.push(l));
    expect(lines).toEqual([line('glass', 'dark'), PET_ABSENT_LINE, `${READY_PREFIX} http://127.0.0.1:46330/\n`]);
    expect(source.listeners).toBe(1);
  });

  it('只在风格变化时再打；非 appearance 的变更、同值变更都不打', () => {
    const lines: string[] = [];
    const source = fakeSource('standard');
    const announcer = new AppearanceAnnouncer(source, { write: (l) => lines.push(l), defer: (fn) => fn() });
    announcer.start();
    expect(lines).toEqual([line('standard', 'light')]);

    source.notify('appearance'); // 值没变
    source.set('glass');
    source.notify('o5-adapter'); // 别的 namespace
    expect(lines).toHaveLength(1);

    source.notify('appearance');
    expect(lines.at(-1)).toBe(line('glass', 'light'));
    source.notify('appearance');
    source.notify('appearance');
    expect(lines).toHaveLength(2);

    source.set('neon'); // 非法值当 standard
    source.notify('appearance');
    expect(lines.at(-1)).toBe(line('standard', 'light'));
    expect(lines).toHaveLength(3);
  });

  it('配色明暗变化也再打（风格不变）；明暗没变（换成同样明暗的另一套配色）不打', () => {
    const lines: string[] = [];
    const source = fakeSource('glass', false);
    const announcer = new AppearanceAnnouncer(source, { write: (l) => lines.push(l), defer: (fn) => fn() });
    announcer.start();
    expect(lines).toEqual([line('glass', 'light')]);

    source.setDark(true); // ocean → cyber
    source.notify('appearance');
    expect(lines.at(-1)).toBe(line('glass', 'dark'));

    source.setDark(true); // cyber → nebula：还是暗色
    source.notify('appearance');
    expect(lines).toHaveLength(2);

    source.set('standard'); // 只换风格
    source.notify('appearance');
    expect(lines.at(-1)).toBe(line('standard', 'dark'));

    source.set('glass'); // 同一轮里风格和明暗一起变 → 一行
    source.setDark(false);
    source.notify('appearance');
    expect(lines.at(-1)).toBe(line('glass', 'light'));
    expect(lines).toHaveLength(4);

    source.setDark('dark'); // 不是 true 的都当浅色（与 v1 一致）
    source.notify('appearance');
    expect(lines).toHaveLength(4);
  });

  it('读值推迟到同一轮订阅者跑完：插件缓存晚于我们失效也不会读到旧值；同一轮多次变更只读一次', () => {
    const lines: string[] = [];
    // 模拟 appearance 插件：带缓存，自己的订阅在我们之后注册（最坏情况）
    let stored = 'standard';
    let cache: string | undefined;
    const listeners: Array<(ns: string) => void> = [];
    const source: AppearanceSource = {
      theme: () => (cache ??= stored),
      dark: () => false,
      subscribe: (l) => {
        listeners.push(l);
        return () => undefined;
      },
    };
    const d = manualDefer();
    const announcer = new AppearanceAnnouncer(source, { write: (l) => lines.push(l), defer: d.defer });
    announcer.start();
    listeners.push((ns) => {
      if (ns === 'appearance') cache = undefined; // 插件失效缓存（排在我们后面）
    });
    expect(lines).toHaveLength(1);

    stored = 'glass';
    for (const l of listeners) l('appearance'); // PUT 一次写两个键 → 两次广播
    for (const l of listeners) l('appearance');
    expect(d.size()).toBe(1);
    expect(lines).toHaveLength(1); // 还没读
    d.flush();
    expect(lines).toEqual([line('standard', 'light'), line('glass', 'light')]);
  });

  it('读值抛错：风格按 standard / 明暗按 light，互不连累，且报给 onError；stop 之后不再打', () => {
    const lines: string[] = [];
    const errors: unknown[] = [];
    const source = fakeSource('glass', true);
    const announcer = new AppearanceAnnouncer(
      {
        theme: () => {
          const v = source.theme();
          if (v === 'boom') throw new Error('坏了');
          return v;
        },
        dark: () => {
          const v = source.dark();
          if (v === 'boom') throw new Error('也坏了');
          return v;
        },
        subscribe: source.subscribe,
      },
      { write: (l) => lines.push(l), defer: (fn) => fn(), onError: (e) => errors.push(e) },
    );
    announcer.start();
    expect(lines).toEqual([line('glass', 'dark')]);
    source.set('boom');
    source.notify('appearance');
    expect(lines.at(-1)).toBe(line('standard', 'dark')); // 明暗照常读到
    expect(errors).toHaveLength(1);
    source.set('glass');
    source.setDark('boom');
    source.notify('appearance');
    expect(lines.at(-1)).toBe(line('glass', 'light')); // 风格照常读到
    expect(errors).toHaveLength(2);
    announcer.stop();
    expect(source.listeners).toBe(0);
    source.setDark(true);
    source.notify('appearance');
    expect(lines).toHaveLength(3);
  });

  it('ctx 里没有 appearance / configCenter：打一次 standard / light，不订阅', () => {
    const lines: string[] = [];
    const announcer = new AppearanceAnnouncer(appearanceSourceFromContext({}), { write: (l) => lines.push(l) });
    announcer.start();
    announcer.stop();
    expect(lines).toEqual([line('standard', 'light')]);
    expect(appearanceSourceFromContext(undefined).theme()).toBeUndefined();
    expect(appearanceSourceFromContext(undefined).dark()).toBeUndefined();
    // 按结构取 ctx.appearance.theme / dark
    const source = appearanceSourceFromContext({ appearance: { theme: 'glass', dark: true } });
    expect([source.theme(), source.dark()]).toEqual(['glass', true]);
  });
});

describe('接真的 core 配置中心 + appearance 插件', () => {
  const contexts: Array<{ stop(): Promise<void> }> = [];
  const dirs: string[] = [];
  afterEach(async () => {
    for (const ctx of contexts.splice(0)) await ctx.stop();
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('设置页改 theme / palette / enabled → 推出对应外观行（setImmediate 之后），同值 / 同明暗不重复', async () => {
    // cordis 与两个插件不在 @cpmo/core 的导出里：从 core 包所在位置解析（dist 已随 pnpm -r build 生成）
    const coreEntry = createRequire(import.meta.url).resolve('@cpmo/core');
    const requireCore = createRequire(coreEntry);
    const { Context } = requireCore('cordis') as { Context: new () => any };
    const coreDist = path.dirname(coreEntry);
    const configCenterPlugin = requireCore(path.join(coreDist, 'plugins', 'config-center'));
    const appearancePlugin = requireCore(path.join(coreDist, 'plugins', 'appearance'));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-desktop-appearance-'));
    dirs.push(dir);
    const ctx = new Context();
    contexts.push(ctx);
    ctx.configFile = path.join(dir, 'no-such-config.json');
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(configCenterPlugin);
    ctx.plugin(appearancePlugin);
    await ctx.start();

    const lines: string[] = [];
    const announcer = new AppearanceAnnouncer(appearanceSourceFromContext(ctx), { write: (l) => lines.push(l) });
    // pet 行另收（这里没装 pet 插件 = 缺席口径；外观改动不应带出 pet 行）
    const petLines: string[] = [];
    const pet = new PetAnnouncer(petSourceFromContext(ctx), { write: (l) => petLines.push(l) });
    announceReady('http://127.0.0.1:1/', { appearance: announcer, pet }, (l) => lines.push(l));
    // 默认：液态玻璃 + 海盐蓝（浅色）
    expect(lines).toEqual([line('glass', 'light'), '[cpm-harness:ready] http://127.0.0.1:1/\n']);
    expect(petLines).toEqual([PET_ABSENT_LINE]);
    expect([ctx.appearance.theme, ctx.appearance.palette, ctx.appearance.dark]).toEqual(['glass', 'ocean', false]);

    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

    gateway.update('appearance', { theme: 'standard' }); // 关掉液态玻璃
    await tick();
    expect(lines.at(-1)).toBe(line('standard', 'light'));

    gateway.update('appearance', { theme: 'standard' }); // 同值
    await tick();
    expect(lines).toHaveLength(3);

    gateway.update('appearance', { palette: 'cyber' }); // 暗色配色：标准档也报 dark（壳只在玻璃档改窗口外观）
    await tick();
    expect(lines.at(-1)).toBe(line('standard', 'dark'));

    gateway.update('appearance', { palette: 'nebula' }); // 换成另一套暗色：明暗没变，不打
    await tick();
    expect(lines).toHaveLength(4);

    gateway.update('appearance', { theme: 'glass' });
    await tick();
    expect(lines.at(-1)).toBe(line('glass', 'dark'));

    gateway.update('appearance', { enabled: false }); // 停用 → 风格回落 standard，配色照常（仍是暗色）
    await tick();
    expect(lines.at(-1)).toBe(line('standard', 'dark'));

    gateway.update('appearance', { enabled: true, palette: 'ocean' }); // 一次写两个键 → 只打一行
    await tick();
    expect(lines.slice(4)).toEqual([line('glass', 'dark'), line('standard', 'dark'), line('glass', 'light')]);

    // 九套配色逐一过：外观行的明暗与 core 的 isDarkPalette 同口径（前端 palettes.ts 也对齐它）
    for (const id of APPEARANCE_PALETTE_IDS) {
      gateway.update('appearance', { palette: id });
      await tick();
      expect(lines.at(-1), id).toBe(line('glass', isDarkPalette(id) ? 'dark' : 'light'));
    }
    expect(petLines).toEqual([PET_ABSENT_LINE]);
    announcer.stop();
    pet.stop();
  });
});
