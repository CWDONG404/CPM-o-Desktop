/**
 * appearance 配置面：
 * - 默认液态玻璃 + 海盐蓝；方案词表 / 暗色口径的导出（前端 palettes.ts 与桌面壳共用）；
 * - 枚举校验：设置页 / API 写非法值被拒；模块停用只强制标准界面、配色不受影响；
 * - 配置文件优先（写了哪个键就锁哪个键），文件里的非法值启动时剔除并告警、回落默认；
 * - 配置中心（DB）里的非法值注册前回落默认并告警；默认风格改 glass 后，从未改过的旧 standard 种子随新默认值，
 *   用户显式选过的保留；
 * - 透明度（0–100 整数，默认 50）：越界 / 非整数的数值夹紧取整并告警（库里就地改写、设置页 / API 写入后改写、配置文件按夹紧值生效且照常锁定），
 *   不是数值的按配置中心惯例处理（写入被拒 / 文件层剔除 / 库行删掉回落默认）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as appearancePlugin from '../src/plugins/appearance';
import {
  APPEARANCE_PALETTE_IDS,
  APPEARANCE_THEMES,
  APPEARANCE_TRANSPARENCY_MAX,
  APPEARANCE_TRANSPARENCY_MIN,
  DARK_PALETTE_IDS,
  DEFAULT_APPEARANCE_PALETTE,
  DEFAULT_APPEARANCE_THEME,
  DEFAULT_APPEARANCE_TRANSPARENCY,
  isAppearancePaletteId,
  isAppearanceTheme,
  isDarkPalette,
  normalizeTransparency,
} from '../src/plugins/appearance';
import * as coreIndex from '../src/index';
import { createConfigGateway } from '../src/services/configurable';

const contexts: Context[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

interface StoredRow {
  key: string;
  value: unknown;
  /** 1 = seedDefaults 落的种子（从未改过）；>1 = 设置页 / API 写过。 */
  version: number;
}

/** 起库 →（可选）预置旧版本留下的 appearance 行 → 装配置中心与 appearance 插件（模拟升级后的首次启动）。 */
async function boot(options: { file?: unknown; rows?: StoredRow[] } = {}): Promise<Context> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-appearance-'));
  tmpDirs.push(dir);
  const configFile = path.join(dir, 'config.json');
  if (options.file !== undefined) fs.writeFileSync(configFile, JSON.stringify(options.file));
  const ctx = new Context();
  contexts.push(ctx);
  ctx.configFile = configFile;
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  await ctx.start();
  const insert = ctx.sqlite.db.prepare(
    'INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, ?)',
  );
  for (const row of options.rows ?? []) insert.run('appearance', row.key, JSON.stringify(row.value), row.version, Date.now());
  ctx.plugin(configCenterPlugin);
  ctx.plugin(appearancePlugin);
  await tick();
  if (!ctx.appearance) throw new Error('appearance plugin failed to load');
  return ctx;
}

function dbRow(ctx: Context, key: string): { value: unknown; version: number } | undefined {
  const row = ctx.sqlite.db
    .prepare("SELECT value_json, version FROM configs WHERE namespace = 'appearance' AND key = ?")
    .get(key) as { value_json: string; version: number } | undefined;
  return row === undefined ? undefined : { value: JSON.parse(row.value_json), version: row.version };
}

const warnLines = (spy: { mock: { calls: unknown[][] } }): string[] => spy.mock.calls.map((call) => String(call[0]));

describe('appearance 导出口径', () => {
  it('默认液态玻璃 + 海盐蓝；9 套方案按设置页顺序，暗色只有 cyber / nebula', () => {
    expect(APPEARANCE_THEMES).toEqual(['standard', 'glass']);
    expect(DEFAULT_APPEARANCE_THEME).toBe('glass');
    expect(DEFAULT_APPEARANCE_PALETTE).toBe('ocean');
    expect(APPEARANCE_PALETTE_IDS).toEqual(['ocean', 'terracotta', 'mint', 'violet', 'rose', 'graphite', 'aurora', 'cyber', 'nebula']);
    expect(new Set(APPEARANCE_PALETTE_IDS).size).toBe(APPEARANCE_PALETTE_IDS.length);
    expect(DARK_PALETTE_IDS).toEqual(['cyber', 'nebula']);
    for (const id of DARK_PALETTE_IDS) expect(APPEARANCE_PALETTE_IDS).toContain(id);
  });

  it('isDarkPalette / isAppearancePaletteId / isAppearanceTheme：未知值与非字符串一律 false', () => {
    expect(APPEARANCE_PALETTE_IDS.filter((id) => isDarkPalette(id))).toEqual(['cyber', 'nebula']);
    for (const bad of ['sunset', 'Cyber', '', undefined, null, 1, {}]) {
      expect(isDarkPalette(bad)).toBe(false);
      expect(isAppearancePaletteId(bad)).toBe(false);
    }
    for (const id of APPEARANCE_PALETTE_IDS) expect(isAppearancePaletteId(id)).toBe(true);
    expect(isAppearanceTheme('glass')).toBe(true);
    expect(isAppearanceTheme('standard')).toBe(true);
    expect(isAppearanceTheme('neon')).toBe(false);
  });

  it('@cpmo/core 入口导出同一份词表（admin-server 从包入口 import）', () => {
    expect(coreIndex.APPEARANCE_PALETTE_IDS).toBe(APPEARANCE_PALETTE_IDS);
    expect(coreIndex.DARK_PALETTE_IDS).toBe(DARK_PALETTE_IDS);
    expect(coreIndex.isDarkPalette('nebula')).toBe(true);
    expect(coreIndex.DEFAULT_APPEARANCE_THEME).toBe('glass');
    expect(coreIndex.DEFAULT_APPEARANCE_PALETTE).toBe('ocean');
  });
});

describe('appearance 配置面', () => {
  it('全新库：默认 glass + ocean（浅色），注册进配置中心且种子落库', async () => {
    const ctx = await boot();
    expect(ctx.appearance.theme).toBe('glass');
    expect(ctx.appearance.palette).toBe('ocean');
    expect(ctx.appearance.dark).toBe(false);
    expect(ctx.configRegistry.list().some((spec) => spec.namespace === 'appearance')).toBe(true);
    expect(dbRow(ctx, 'theme')).toEqual({ value: 'glass', version: 1 });
    expect(dbRow(ctx, 'palette')).toEqual({ value: 'ocean', version: 1 });
    const fields = createConfigGateway(ctx.configRegistry, ctx.configCenter).describe('appearance')?.fields ?? [];
    const palette = fields.find((field) => field.key === 'palette');
    expect(palette?.kind).toBe('enum');
    expect(palette?.enumOptions).toEqual([...APPEARANCE_PALETTE_IDS]);
    expect(palette?.defaultValue).toBe('ocean');
    expect(fields.find((field) => field.key === 'theme')?.defaultValue).toBe('glass');
  });

  it('设置页写 standard / 配色生效（暗色方案 dark=true）；非法值被拒且不改原值', async () => {
    const ctx = await boot();
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    gateway.update('appearance', { theme: 'standard', palette: 'cyber' });
    expect(ctx.appearance.theme).toBe('standard');
    expect(ctx.appearance.palette).toBe('cyber');
    expect(ctx.appearance.dark).toBe(true);
    expect(() => gateway.update('appearance', { theme: 'neon' })).toThrow();
    expect(() => gateway.update('appearance', { palette: 'sunset' })).toThrow();
    expect(ctx.appearance.theme).toBe('standard');
    expect(ctx.appearance.palette).toBe('cyber');
  });

  it('enabled=false 时风格一律回落 standard，配色照常生效', async () => {
    const ctx = await boot();
    createConfigGateway(ctx.configRegistry, ctx.configCenter).update('appearance', { theme: 'glass', palette: 'nebula', enabled: false });
    expect(ctx.appearance.theme).toBe('standard');
    expect(ctx.appearance.palette).toBe('nebula');
    expect(ctx.appearance.dark).toBe(true);
  });

  it('配置文件写了 theme：优先于设置页且该键拒写；没写的 palette 仍可在设置页改', async () => {
    const ctx = await boot({ file: { appearance: { theme: 'standard' } } });
    expect(ctx.appearance.theme).toBe('standard');
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    expect(() => gateway.update('appearance', { theme: 'glass' })).toThrow(/配置文件/);
    expect(ctx.appearance.theme).toBe('standard');
    gateway.update('appearance', { palette: 'mint' });
    expect(ctx.appearance.palette).toBe('mint');
  });

  it('配置文件写了 palette：优先于设置页里已存的值，设置页改配色被拒并指向配置文件', async () => {
    const ctx = await boot({ file: { appearance: { palette: 'graphite' } }, rows: [{ key: 'palette', value: 'rose', version: 3 }] });
    expect(ctx.appearance.palette).toBe('graphite');
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    expect(() => gateway.update('appearance', { palette: 'aurora' })).toThrow(/appearance\.palette/);
    expect(ctx.appearance.palette).toBe('graphite');
    const palette = gateway.describe('appearance')?.fields.find((field) => field.key === 'palette');
    expect(palette?.source).toBe('file');
  });

  it('配置文件里的非法风格 / 配色：启动时剔除并告警，回落默认，不锁设置页', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = await boot({ file: { appearance: { theme: 'neon', palette: 'sunset' } } });
    expect(ctx.appearance.theme).toBe('glass');
    expect(ctx.appearance.palette).toBe('ocean');
    const dropped = ctx.configCenter.droppedFileKeys.map((item) => `${item.namespace}.${item.key}`);
    expect(dropped).toEqual(expect.arrayContaining(['appearance.theme', 'appearance.palette']));
    expect(warnLines(warn).some((line) => line.includes('[config-file] 忽略 appearance.palette'))).toBe(true);
    expect(warnLines(warn).some((line) => line.includes('[config-file] 忽略 appearance.theme'))).toBe(true);
    expect(ctx.configCenter.hasFile('appearance', 'palette')).toBe(false);
    createConfigGateway(ctx.configRegistry, ctx.configCenter).update('appearance', { palette: 'violet' });
    expect(ctx.appearance.palette).toBe('violet');
  });
});

describe('appearance 旧库整理（注册前）', () => {
  it('配置中心里的非法取值：删行回落默认并各告警一行，配置面照常解析', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = await boot({
      rows: [
        { key: 'palette', value: 'sunset', version: 4 },
        { key: 'theme', value: 'neon', version: 2 },
      ],
    });
    expect(ctx.appearance.palette).toBe('ocean');
    expect(ctx.appearance.theme).toBe('glass');
    expect(dbRow(ctx, 'palette')).toEqual({ value: 'ocean', version: 1 });
    expect(dbRow(ctx, 'theme')).toEqual({ value: 'glass', version: 1 });
    const lines = warnLines(warn).filter((line) => line.startsWith('[appearance]'));
    expect(lines).toHaveLength(2);
    expect(lines.find((line) => line.includes('appearance.palette="sunset"'))).toContain('已回落默认 ocean');
    expect(lines.find((line) => line.includes('appearance.theme="neon"'))).toContain('已回落默认 glass');
  });

  it('默认风格改 glass：从未改过的旧 standard 种子随新默认值；配色种子不动', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = await boot({ rows: [{ key: 'theme', value: 'standard', version: 1 }, { key: 'palette', value: 'terracotta', version: 1 }] });
    expect(ctx.appearance.theme).toBe('glass');
    expect(dbRow(ctx, 'theme')).toEqual({ value: 'glass', version: 1 });
    expect(ctx.appearance.palette).toBe('terracotta');
    expect(warnLines(warn).filter((line) => line.startsWith('[appearance]'))).toHaveLength(1);
  });

  it('用户在设置页显式选过 standard（version>1）：保留，不告警', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = await boot({ rows: [{ key: 'theme', value: 'standard', version: 2 }] });
    expect(ctx.appearance.theme).toBe('standard');
    expect(dbRow(ctx, 'theme')).toEqual({ value: 'standard', version: 2 });
    expect(warnLines(warn).filter((line) => line.startsWith('[appearance]'))).toEqual([]);
  });

  it('配置文件写了 standard、库里是旧种子：文件优先照常生效（整理只动库行）', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = await boot({ file: { appearance: { theme: 'standard' } }, rows: [{ key: 'theme', value: 'standard', version: 1 }] });
    expect(ctx.appearance.theme).toBe('standard');
    expect(ctx.configCenter.hasFile('appearance', 'theme')).toBe(true);
  });
});

describe('appearance.transparency（透明度）', () => {
  it('口径：0–100、默认 50；规范化 = 有限数值夹紧取整，其余回 undefined；包入口同一份', () => {
    expect([APPEARANCE_TRANSPARENCY_MIN, DEFAULT_APPEARANCE_TRANSPARENCY, APPEARANCE_TRANSPARENCY_MAX]).toEqual([0, 50, 100]);
    expect([0, 50, 100, 37.4, 37.5, 150, -5, -0.4, 99.6].map((value) => normalizeTransparency(value))).toEqual([0, 50, 100, 37, 38, 100, 0, 0, 100]);
    for (const bad of ['50', '', null, undefined, NaN, Infinity, -Infinity, {}, [50], true]) expect(normalizeTransparency(bad)).toBeUndefined();
    expect(coreIndex.normalizeTransparency).toBe(normalizeTransparency);
    expect(coreIndex.DEFAULT_APPEARANCE_TRANSPARENCY).toBe(50);
    expect(coreIndex.APPEARANCE_TRANSPARENCY_MIN).toBe(0);
    expect(coreIndex.APPEARANCE_TRANSPARENCY_MAX).toBe(100);
  });

  it('全新库：默认 50，数值字段（参考文档 / 通用表单按 number 渲染），种子落库；设置页写整数即生效', async () => {
    const ctx = await boot();
    expect(ctx.appearance.transparency).toBe(50);
    expect(dbRow(ctx, 'transparency')).toEqual({ value: 50, version: 1 });
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    const field = gateway.describe('appearance')?.fields.find((item) => item.key === 'transparency');
    expect(field?.kind).toBe('number');
    expect(field?.defaultValue).toBe(50);
    expect(field?.uiHint.label).toBe('透明度');
    expect(field?.uiHint.tier).toBe('common');
    expect(field?.uiHint.help).toMatch(/0–100/);
    gateway.update('appearance', { transparency: 80 });
    expect(ctx.appearance.transparency).toBe(80);
    gateway.update('appearance', { transparency: 0 });
    expect(ctx.appearance.transparency).toBe(0);
    // 透明度不影响风格 / 配色
    expect(ctx.appearance.theme).toBe('glass');
    expect(ctx.appearance.palette).toBe('ocean');
  });

  it('设置页 / API 写越界或非整数：落库后就地夹紧取整并告警一行；不是数值的整体拒写、原值不动', async () => {
    const ctx = await boot();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    gateway.update('appearance', { transparency: 150 });
    expect(ctx.appearance.transparency).toBe(100);
    expect(dbRow(ctx, 'transparency')?.value).toBe(100);
    gateway.update('appearance', { transparency: -12 });
    expect(dbRow(ctx, 'transparency')?.value).toBe(0);
    gateway.update('appearance', { transparency: 62.6, palette: 'mint' });
    expect(dbRow(ctx, 'transparency')?.value).toBe(63);
    expect(ctx.appearance.palette).toBe('mint');
    const lines = warnLines(warn).filter((line) => line.startsWith('[appearance]'));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('appearance.transparency=150');
    expect(lines[0]).toContain('已改为 100');
    expect(lines[2]).toContain('已改为 63');
    for (const bad of ['80', null, Infinity, { value: 80 }]) expect(() => gateway.update('appearance', { transparency: bad })).toThrow();
    expect(ctx.appearance.transparency).toBe(63);
  });

  it('配置文件写了透明度：优先于设置页且拒写；越界值按夹紧后的值生效、照常锁定并告警一行', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = await boot({ file: { appearance: { transparency: 150 } }, rows: [{ key: 'transparency', value: 20, version: 3 }] });
    expect(ctx.appearance.transparency).toBe(100);
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    const field = gateway.describe('appearance')?.fields.find((item) => item.key === 'transparency');
    expect(field?.source).toBe('file');
    expect(() => gateway.update('appearance', { transparency: 30 })).toThrow(/appearance\.transparency/);
    expect(ctx.appearance.transparency).toBe(100);
    const lines = warnLines(warn).filter((line) => line.includes('appearance.transparency'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('配置文件里的 appearance.transparency=150');
    expect(lines[0]).toContain('按 100 生效');
    // 没写透明度的键照常可改
    gateway.update('appearance', { palette: 'rose' });
    expect(ctx.appearance.palette).toBe('rose');
  });

  it('配置文件里不是数值的透明度：按配置中心惯例剔除并告警，回落设置页 / 默认值，不锁设置页', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ctx = await boot({ file: { appearance: { transparency: 'high' } } });
    expect(ctx.appearance.transparency).toBe(50);
    expect(ctx.configCenter.droppedFileKeys.map((item) => `${item.namespace}.${item.key}`)).toContain('appearance.transparency');
    expect(warnLines(warn).some((line) => line.includes('[config-file] 忽略 appearance.transparency'))).toBe(true);
    expect(ctx.configCenter.hasFile('appearance', 'transparency')).toBe(false);
    createConfigGateway(ctx.configRegistry, ctx.configCenter).update('appearance', { transparency: 70 });
    expect(ctx.appearance.transparency).toBe(70);
  });

  it('配置中心（DB）里的存量值：越界 / 非整数就地改写并告警；不是数值的删行回落默认并告警', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const clamped = await boot({ rows: [{ key: 'transparency', value: 250, version: 3 }] });
    expect(clamped.appearance.transparency).toBe(100);
    expect(dbRow(clamped, 'transparency')?.value).toBe(100);
    const rounded = await boot({ rows: [{ key: 'transparency', value: 42.6, version: 2 }] });
    expect(dbRow(rounded, 'transparency')?.value).toBe(43);
    const bad = await boot({ rows: [{ key: 'transparency', value: 'high', version: 4 }] });
    expect(bad.appearance.transparency).toBe(50);
    expect(dbRow(bad, 'transparency')).toEqual({ value: 50, version: 1 });
    const kept = await boot({ rows: [{ key: 'transparency', value: 35, version: 2 }] });
    expect(dbRow(kept, 'transparency')).toEqual({ value: 35, version: 2 });
    const lines = warnLines(warn).filter((line) => line.startsWith('[appearance]'));
    expect(lines).toHaveLength(3);
    expect(lines.find((line) => line.includes('=250'))).toContain('已改为 100');
    expect(lines.find((line) => line.includes('=42.6'))).toContain('已改为 43');
    expect(lines.find((line) => line.includes('="high"'))).toContain('已回落默认 50');
  });
});
