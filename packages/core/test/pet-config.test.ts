/**
 * pet 配置面（桌宠，唯一契约 docs/desktop-pet.md §2）：
 * - 默认值逐项照契约表（显示桌宠 / 角色留空＝按清单默认 / 100 / 100 / 始终置顶 / 左键开始右键菜单 / 70 / 跟随鼠标 / 500 / 8 / 不减动效 / 不隐藏主面板 /
 *   跟随所有桌面 / 不开喊名字开始对话 / 语音对话模式），字段顺序 = 契约表顺序，common / advanced 分档照契约，种子落库；词表与 @cpmo/core 入口导出同一份；
 * - shellState()：壳要的四个值（键序 enabled, pinMode, startWithMainHidden, allWorkspaces），原样给出（enabled=false 不折算其余三项）；
 * - 设置页 / API 写入：枚举非法、数值越界 / 非整数、role 超长整体拒写且原值不动（不夹紧）；
 *   role 空串 = 清空（回到清单默认角色，合法）；未知角色 id 照收（运行时由桌宠页回落）；
 * - 配置文件写了 pet.pinMode：优先于设置页里已存的值，该键拒写并指向配置文件、describe 标 file；没写的键照常可改；
 *   老配置文件没有 pet 段 = 全部默认（桌宠开启）、设置页全部可写；
 * - 配置文件里的非法值：启动时剔除并告警、回落默认（不夹紧），不锁设置页；
 * - 配置中心（DB）里的非法值（手改库 / 日后收窄范围）：注册前删行回落默认并告警，合法值保留。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as petPlugin from '../src/plugins/pet';
import {
  DEFAULT_PET_ROLE,
  PET_MODES,
  PET_MOUSE_SCHEMES,
  PET_NAMESPACE,
  PET_PIN_MODES,
  PET_SCALE_MAX,
  PET_SCALE_MIN,
  PET_UI_SCALE_MAX,
  PET_UI_SCALE_MIN,
  PetSettings,
  isPetMode,
  isPetMouseScheme,
  isPetPinMode,
  petConfigSpec,
} from '../src/plugins/pet';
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

/** 起库 →（可选）预置 pet 行 → 装配置中心与 pet 插件；file 给了就写进临时目录的配置文件（不给 = 文件不存在）。 */
async function boot(options: { file?: unknown; rows?: StoredRow[] } = {}): Promise<{ ctx: Context; configFile: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-pet-'));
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
  for (const row of options.rows ?? []) insert.run('pet', row.key, JSON.stringify(row.value), row.version, Date.now());
  ctx.plugin(configCenterPlugin);
  ctx.plugin(petPlugin);
  await tick();
  if (!ctx.pet) throw new Error('pet plugin failed to load');
  return { ctx, configFile };
}

function dbRow(ctx: Context, key: string): { value: unknown; version: number } | undefined {
  const row = ctx.sqlite.db
    .prepare("SELECT value_json, version FROM configs WHERE namespace = 'pet' AND key = ?")
    .get(key) as { value_json: string; version: number } | undefined;
  return row === undefined ? undefined : { value: JSON.parse(row.value_json), version: row.version };
}

/** ctx.pet 的全部 getter（键 = 契约表的键）。 */
function snapshot(pet: PetSettings): Record<string, unknown> {
  return {
    enabled: pet.enabled,
    role: pet.role,
    scale: pet.scale,
    uiScale: pet.uiScale,
    pinMode: pet.pinMode,
    mouseScheme: pet.mouseScheme,
    animationStrength: pet.animationStrength,
    followMouse: pet.followMouse,
    followRange: pet.followRange,
    bubbleSeconds: pet.bubbleSeconds,
    reduceMotion: pet.reduceMotion,
    startWithMainHidden: pet.startWithMainHidden,
    allWorkspaces: pet.allWorkspaces,
    wakeToTalk: pet.wakeToTalk,
    mode: pet.mode,
  };
}

/** 契约 §2 的表（键序即表序）。 */
const CONTRACT_DEFAULTS = {
  enabled: true,
  // 留空 = 未配置：实际角色由角色清单 index.json 里标 default:true 的那条决定
  role: '',
  scale: 100,
  uiScale: 100,
  pinMode: 'always_on_top',
  mouseScheme: 'left_start_right_menu',
  animationStrength: 70,
  followMouse: true,
  followRange: 500,
  bubbleSeconds: 8,
  reduceMotion: false,
  startWithMainHidden: false,
  allWorkspaces: true,
  // 喊名字开始对话（契约 §11）：默认关——开着时桌宠待机也一直占着麦克风
  wakeToTalk: false,
  // 桌宠模式（契约 §12）：默认语音对话；cua = 只操作电脑
  mode: 'duplex',
};
const COMMON_KEYS = ['enabled', 'role', 'scale', 'pinMode', 'startWithMainHidden', 'allWorkspaces', 'wakeToTalk', 'mode'];

const warnLines = (spy: { mock: { calls: unknown[][] } }): string[] => spy.mock.calls.map((call) => String(call[0]));

describe('pet 导出口径', () => {
  it('词表 / 取值范围 / 默认角色照契约；@cpmo/core 入口导出同一份', () => {
    expect(PET_NAMESPACE).toBe('pet');
    expect(PET_PIN_MODES).toEqual(['always_on_top', 'desktop', 'hidden']);
    expect(PET_MOUSE_SCHEMES).toEqual(['left_start_right_menu', 'left_start_right_stop', 'left_toggle_right_menu']);
    expect(PET_MODES).toEqual(['duplex', 'cua']);
    expect(DEFAULT_PET_ROLE).toBe('');
    // 留空 = 未配置：照模板落盘的空串不该遮住设置页里选的角色
    expect(petConfigSpec.blankMeansUnset).toEqual(['role']);
    expect([PET_SCALE_MIN, PET_SCALE_MAX, PET_UI_SCALE_MIN, PET_UI_SCALE_MAX]).toEqual([50, 300, 70, 160]);
    expect(petConfigSpec.defaults).toEqual(CONTRACT_DEFAULTS);
    expect(coreIndex.petConfigSpec).toBe(petConfigSpec);
    expect(coreIndex.PetSettings).toBe(PetSettings);
    expect(coreIndex.PET_NAMESPACE).toBe('pet');
    expect(coreIndex.PET_PIN_MODES).toBe(PET_PIN_MODES);
    expect(coreIndex.PET_MOUSE_SCHEMES).toBe(PET_MOUSE_SCHEMES);
    expect(coreIndex.DEFAULT_PET_ROLE).toBe('');
    expect([coreIndex.PET_SCALE_MIN, coreIndex.PET_SCALE_MAX, coreIndex.PET_UI_SCALE_MIN, coreIndex.PET_UI_SCALE_MAX]).toEqual([50, 300, 70, 160]);
  });

  it('isPetPinMode / isPetMouseScheme / isPetMode：只认词表里的值（大小写敏感），非字符串一律 false', () => {
    for (const mode of PET_PIN_MODES) expect(isPetPinMode(mode)).toBe(true);
    for (const scheme of PET_MOUSE_SCHEMES) expect(isPetMouseScheme(scheme)).toBe(true);
    for (const mode of PET_MODES) expect(isPetMode(mode)).toBe(true);
    for (const bad of ['floating', 'ALWAYS_ON_TOP', 'CUA', '', undefined, null, 1, {}]) {
      expect(isPetPinMode(bad)).toBe(false);
      expect(isPetMouseScheme(bad)).toBe(false);
      expect(isPetMode(bad)).toBe(false);
    }
  });
});

describe('pet 配置面', () => {
  it('全新库：默认值逐项照契约，shellState = 开启 / 始终置顶 / 不隐藏主面板 / 跟随所有桌面；字段顺序 = 契约表，分档照契约，种子落库', async () => {
    const { ctx } = await boot();
    expect(snapshot(ctx.pet)).toEqual(CONTRACT_DEFAULTS);
    const shell = ctx.pet.shellState();
    expect(shell).toEqual({ enabled: true, pinMode: 'always_on_top', startWithMainHidden: false, allWorkspaces: true });
    expect(Object.keys(shell)).toEqual(['enabled', 'pinMode', 'startWithMainHidden', 'allWorkspaces']);
    expect(ctx.configRegistry.list().some((spec) => spec.namespace === 'pet')).toBe(true);

    const descriptor = createConfigGateway(ctx.configRegistry, ctx.configCenter).describe('pet');
    expect(descriptor?.label).toBe('桌宠');
    expect(descriptor?.fileOverrides).toBeUndefined();
    const fields = descriptor?.fields ?? [];
    expect(fields.map((field) => field.key)).toEqual(Object.keys(CONTRACT_DEFAULTS));
    for (const field of fields) {
      expect(field.defaultValue, field.key).toEqual(CONTRACT_DEFAULTS[field.key as keyof typeof CONTRACT_DEFAULTS]);
      expect(field.source, field.key).toBe('db');
      expect(field.uiHint.tier, field.key).toBe(COMMON_KEYS.includes(field.key) ? 'common' : 'advanced');
      // 面向用户的中文文案（设置页 / 配置参考直接展示）
      expect(field.uiHint.label, field.key).toMatch(/[一-龥]/);
      expect(field.uiHint.help ?? '', field.key).toMatch(/[一-龥]/);
      expect(dbRow(ctx, field.key), field.key).toEqual({ value: CONTRACT_DEFAULTS[field.key as keyof typeof CONTRACT_DEFAULTS], version: 1 });
    }
    const kinds = Object.fromEntries(fields.map((field) => [field.key, field.kind]));
    expect(kinds).toEqual({
      enabled: 'boolean',
      role: 'string',
      scale: 'number',
      uiScale: 'number',
      pinMode: 'enum',
      mouseScheme: 'enum',
      animationStrength: 'number',
      followMouse: 'boolean',
      followRange: 'number',
      bubbleSeconds: 'number',
      reduceMotion: 'boolean',
      startWithMainHidden: 'boolean',
      allWorkspaces: 'boolean',
      wakeToTalk: 'boolean',
      mode: 'enum',
    });
    expect(fields.find((field) => field.key === 'pinMode')?.enumOptions).toEqual([...PET_PIN_MODES]);
    expect(fields.find((field) => field.key === 'mode')?.enumOptions).toEqual([...PET_MODES]);
    expect(fields.find((field) => field.key === 'mouseScheme')?.enumOptions).toEqual([...PET_MOUSE_SCHEMES]);
  });

  it('设置页写入即热生效，shellState 跟着变；enabled=false 时其余三项原样给出（不折算）', async () => {
    const { ctx } = await boot();
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    gateway.update('pet', { pinMode: 'desktop', startWithMainHidden: true, scale: 200, role: 'tororo' });
    expect(ctx.pet.shellState()).toEqual({ enabled: true, pinMode: 'desktop', startWithMainHidden: true, allWorkspaces: true });
    expect([ctx.pet.scale, ctx.pet.role]).toEqual([200, 'tororo']);

    gateway.update('pet', { enabled: false });
    expect(ctx.pet.shellState()).toEqual({ enabled: false, pinMode: 'desktop', startWithMainHidden: true, allWorkspaces: true });

    gateway.update('pet', { enabled: true, pinMode: 'hidden' });
    expect(ctx.pet.shellState()).toEqual({ enabled: true, pinMode: 'hidden', startWithMainHidden: true, allWorkspaces: true });

    // 只改「跟随所有桌面」：shellState 跟着变，其余三项不动
    gateway.update('pet', { allWorkspaces: false });
    expect(ctx.pet.allWorkspaces).toBe(false);
    expect(ctx.pet.shellState()).toEqual({ enabled: true, pinMode: 'hidden', startWithMainHidden: true, allWorkspaces: false });
    expect(dbRow(ctx, 'allWorkspaces')?.value).toBe(false);

    gateway.update('pet', {
      uiScale: 160,
      mouseScheme: 'left_toggle_right_menu',
      animationStrength: 0,
      followMouse: false,
      followRange: 3000,
      bubbleSeconds: 60,
      reduceMotion: true,
      wakeToTalk: true,
      mode: 'cua',
    });
    expect(snapshot(ctx.pet)).toEqual({
      enabled: true,
      role: 'tororo',
      scale: 200,
      uiScale: 160,
      pinMode: 'hidden',
      mouseScheme: 'left_toggle_right_menu',
      animationStrength: 0,
      followMouse: false,
      followRange: 3000,
      bubbleSeconds: 60,
      reduceMotion: true,
      startWithMainHidden: true,
      allWorkspaces: false,
      wakeToTalk: true,
      mode: 'cua',
    });
    // 喊名字开始对话 / 桌宠模式只由桌宠页读：壳的四个值不带它们
    expect(Object.keys(ctx.pet.shellState())).not.toContain('wakeToTalk');
    expect(Object.keys(ctx.pet.shellState())).not.toContain('mode');
  });

  it('非法值整体拒写、原值不动（不夹紧）；边界值与未知角色 id 照收', async () => {
    const { ctx } = await boot();
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    const bad: Array<Record<string, unknown>> = [
      { pinMode: 'floating' },
      { pinMode: 'ALWAYS_ON_TOP' },
      { mouseScheme: 'right_start_left_menu' },
      { mode: 'computer' },
      { scale: 49 },
      { scale: 301 },
      { scale: 140.5 },
      { scale: '140' },
      { uiScale: 69 },
      { uiScale: 161 },
      { animationStrength: -1 },
      { animationStrength: 101 },
      { followRange: 99 },
      { followRange: 3001 },
      { bubbleSeconds: 1 },
      { bubbleSeconds: 61 },
      { role: 'r'.repeat(65) },
      { role: 7 },
      { enabled: 'yes' },
      { startWithMainHidden: 1 },
      { allWorkspaces: 'yes' },
      { allWorkspaces: null },
      // 一个坏值连累同一次写入的其余键：整体拒写
      { scale: 100, pinMode: 'floating' },
    ];
    for (const values of bad) expect(() => gateway.update('pet', values), JSON.stringify(values)).toThrow(/config validation failed/);
    expect(snapshot(ctx.pet)).toEqual(CONTRACT_DEFAULTS);
    expect(dbRow(ctx, 'scale')).toEqual({ value: 100, version: 1 });

    gateway.update('pet', { scale: PET_SCALE_MIN, uiScale: PET_UI_SCALE_MAX, role: 'r'.repeat(64) });
    expect([ctx.pet.scale, ctx.pet.uiScale, ctx.pet.role]).toEqual([50, 160, 'r'.repeat(64)]);
    gateway.update('pet', { scale: PET_SCALE_MAX, uiScale: PET_UI_SCALE_MIN, followRange: 100, bubbleSeconds: 2, role: 'no-such-role' });
    expect([ctx.pet.scale, ctx.pet.uiScale, ctx.pet.followRange, ctx.pet.bubbleSeconds, ctx.pet.role]).toEqual([300, 70, 100, 2, 'no-such-role']);
    // 空串 = 清空（回到「按清单默认角色」），合法
    gateway.update('pet', { role: '' });
    expect(ctx.pet.role).toBe('');
  });
});

describe('pet 配置文件层（配置文件 > 设置页 > 默认）', () => {
  it('配置文件写了 pet.pinMode：优先于设置页里已存的值，该键拒写并指向配置文件，describe 标 file；没写的键照常可改', async () => {
    const { ctx, configFile } = await boot({
      file: { pet: { pinMode: 'desktop' } },
      rows: [{ key: 'pinMode', value: 'hidden', version: 3 }],
    });
    expect(ctx.pet.pinMode).toBe('desktop');
    expect(ctx.pet.shellState()).toEqual({ enabled: true, pinMode: 'desktop', startWithMainHidden: false, allWorkspaces: true });
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    expect(() => gateway.update('pet', { pinMode: 'always_on_top' })).toThrow(/配置文件/);
    expect(() => gateway.update('pet', { pinMode: 'always_on_top' })).toThrow(/pet\.pinMode/);
    // 同一次写入夹带文件提供的键：整体拒写，其余键也不落库
    expect(() => gateway.update('pet', { scale: 70, pinMode: 'hidden' })).toThrow(/pet\.pinMode/);
    expect(ctx.pet.scale).toBe(100);
    expect(ctx.pet.pinMode).toBe('desktop');

    const descriptor = gateway.describe('pet');
    expect(descriptor?.fileOverrides).toBe(true);
    const pinMode = descriptor?.fields.find((field) => field.key === 'pinMode');
    expect(pinMode?.source).toBe('file');
    expect(pinMode?.sourceFile).toBe(configFile);
    expect(pinMode?.value).toBe('desktop');
    expect(descriptor?.fields.filter((field) => field.source === 'file').map((field) => field.key)).toEqual(['pinMode']);

    gateway.update('pet', { scale: 70, startWithMainHidden: true });
    expect([ctx.pet.scale, ctx.pet.startWithMainHidden]).toEqual([70, true]);
    expect(ctx.pet.shellState()).toEqual({ enabled: true, pinMode: 'desktop', startWithMainHidden: true, allWorkspaces: true });
  });

  it('老配置文件没有 pet 段：全部默认（桌宠开启），设置页全部可写', async () => {
    const { ctx } = await boot({ file: { appearance: { theme: 'standard' }, 'o5-adapter': { dialect: 'semantic-v3' } } });
    expect(snapshot(ctx.pet)).toEqual(CONTRACT_DEFAULTS);
    expect(ctx.pet.shellState()).toEqual({ enabled: true, pinMode: 'always_on_top', startWithMainHidden: false, allWorkspaces: true });
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    const descriptor = gateway.describe('pet');
    expect(descriptor?.fileOverrides).toBeUndefined();
    expect(descriptor?.fields.every((field) => field.source === 'db')).toBe(true);
    gateway.update('pet', { pinMode: 'hidden' });
    expect(ctx.pet.pinMode).toBe('hidden');
  });

  it('配置文件里的非法值：启动时剔除并告警、回落默认（不夹紧），不锁设置页；同文件里的合法键照常生效并锁定', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ctx } = await boot({
      file: {
        pet: {
          pinMode: 'floating',
          scale: 999,
          uiScale: 99.5,
          // 空串属 blankMeansUnset：静默当成「文件没提供」，不告警也不进 droppedFileKeys
          role: '',
          mouseScheme: 'right_start_left_menu',
          bubbleSeconds: 61,
          startWithMainHidden: true,
        },
      },
    });
    // 越界不夹到边界（999 不变 300）：一律回落默认
    expect(snapshot(ctx.pet)).toEqual({ ...CONTRACT_DEFAULTS, startWithMainHidden: true });
    const dropped = ctx.configCenter.droppedFileKeys.map((item) => `${item.namespace}.${item.key}`);
    expect(dropped).toEqual(expect.arrayContaining(['pet.pinMode', 'pet.scale', 'pet.uiScale', 'pet.mouseScheme', 'pet.bubbleSeconds']));
    expect(dropped).not.toContain('pet.startWithMainHidden');
    // 留空的 role 是正常形态（模板把它抹成 ""），静默剔除：不告警、不进清单
    expect(dropped).not.toContain('pet.role');
    expect(warnLines(warn).some((line) => line.includes('[config-file] 忽略 pet.role'))).toBe(false);
    for (const key of ['pinMode', 'scale', 'uiScale', 'mouseScheme', 'bubbleSeconds']) {
      expect(warnLines(warn).some((line) => line.includes(`[config-file] 忽略 pet.${key}`)), key).toBe(true);
      expect(ctx.configCenter.hasFile('pet', key), key).toBe(false);
    }
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    gateway.update('pet', { scale: 200, pinMode: 'desktop' });
    expect([ctx.pet.scale, ctx.pet.pinMode]).toEqual([200, 'desktop']);
    expect(() => gateway.update('pet', { startWithMainHidden: false })).toThrow(/pet\.startWithMainHidden/);
    expect(ctx.pet.shellState()).toEqual({ enabled: true, pinMode: 'desktop', startWithMainHidden: true, allWorkspaces: true });
  });

  it('配置文件写了 pet.allWorkspaces=false：优先于设置页，shellState 跟着给 false，该键拒写', async () => {
    const { ctx } = await boot({ file: { pet: { allWorkspaces: false } }, rows: [{ key: 'allWorkspaces', value: true, version: 2 }] });
    expect(ctx.pet.allWorkspaces).toBe(false);
    expect(ctx.pet.shellState()).toEqual({ enabled: true, pinMode: 'always_on_top', startWithMainHidden: false, allWorkspaces: false });
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    expect(() => gateway.update('pet', { allWorkspaces: true })).toThrow(/pet\.allWorkspaces/);
    expect(gateway.describe('pet')?.fields.find((field) => field.key === 'allWorkspaces')?.source).toBe('file');
  });
});

describe('pet 配置中心（DB）旧值整理（注册前）', () => {
  it('非法取值删行回落默认并各告警一行；合法值（含设置页写过的）保留；配置面照常解析', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ctx } = await boot({
      rows: [
        { key: 'scale', value: 999, version: 3 },
        { key: 'pinMode', value: 'floating', version: 2 },
        // 空串现在是合法值（= 未配置，按清单默认角色），这一行应当原样保留
        { key: 'role', value: '', version: 2 },
        { key: 'bubbleSeconds', value: 12.5, version: 2 },
        { key: 'uiScale', value: 120, version: 2 },
        { key: 'startWithMainHidden', value: true, version: 4 },
        { key: 'allWorkspaces', value: 'yes', version: 2 },
      ],
    });
    expect(snapshot(ctx.pet)).toEqual({ ...CONTRACT_DEFAULTS, uiScale: 120, startWithMainHidden: true });
    expect(dbRow(ctx, 'scale')).toEqual({ value: 100, version: 1 });
    expect(dbRow(ctx, 'pinMode')).toEqual({ value: 'always_on_top', version: 1 });
    expect(dbRow(ctx, 'role')).toEqual({ value: '', version: 2 });
    expect(dbRow(ctx, 'bubbleSeconds')).toEqual({ value: 8, version: 1 });
    expect(dbRow(ctx, 'uiScale')).toEqual({ value: 120, version: 2 });
    expect(dbRow(ctx, 'startWithMainHidden')).toEqual({ value: true, version: 4 });
    expect(dbRow(ctx, 'allWorkspaces')).toEqual({ value: true, version: 1 });
    const lines = warnLines(warn).filter((line) => line.startsWith('[pet]'));
    expect(lines).toHaveLength(4);
    expect(lines.find((line) => line.includes('pet.scale=999'))).toContain('已回落默认 100');
    expect(lines.find((line) => line.includes('pet.pinMode="floating"'))).toContain('已回落默认 "always_on_top"');
    expect(lines.find((line) => line.includes('pet.bubbleSeconds=12.5'))).toContain('已回落默认 8');
    expect(lines.find((line) => line.includes('pet.allWorkspaces="yes"'))).toContain('已回落默认 true');
    expect(ctx.pet.shellState()).toEqual({ enabled: true, pinMode: 'always_on_top', startWithMainHidden: true, allWorkspaces: true });
  });

  it('库里全是合法值：一行不动、不告警', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ctx } = await boot({ rows: [{ key: 'pinMode', value: 'desktop', version: 2 }, { key: 'role', value: 'mao', version: 5 }] });
    expect([ctx.pet.pinMode, ctx.pet.role]).toEqual(['desktop', 'mao']);
    expect(dbRow(ctx, 'role')).toEqual({ value: 'mao', version: 5 });
    expect(warnLines(warn).filter((line) => line.startsWith('[pet]'))).toEqual([]);
  });
});

describe('老库兼容：0.2.8–0.2.23 临时默认关闭留下的 pet.enabled 种子行', () => {
  it('从未改过的 false 种子（version=1）→ 升级后首次启动清掉并按新默认补种为 true，告警一行', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ctx } = await boot({ rows: [{ key: 'enabled', value: false, version: 1 }] });
    expect(ctx.pet.enabled).toBe(true);
    expect(ctx.pet.shellState().enabled).toBe(true);
    expect(dbRow(ctx, 'enabled')).toEqual({ value: true, version: 1 });
    const line = warnLines(warn).find((text) => text.includes('pet.enabled=false'));
    expect(line).toContain('[config] 已忽略并清理旧配置');
    expect(line).toContain('桌宠恢复默认开启');
  });

  it('用户自己关掉的（version>1）原样保留；用户显式打开的也不动', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const off = await boot({ rows: [{ key: 'enabled', value: false, version: 2 }] });
    expect(off.ctx.pet.enabled).toBe(false);
    expect(dbRow(off.ctx, 'enabled')).toEqual({ value: false, version: 2 });
    const on = await boot({ rows: [{ key: 'enabled', value: true, version: 1 }] });
    expect(on.ctx.pet.enabled).toBe(true);
    expect(dbRow(on.ctx, 'enabled')).toEqual({ value: true, version: 1 });
    expect(warnLines(warn).some((text) => text.includes('pet.enabled'))).toBe(false);
  });

  it('配置文件写了 pet.enabled=false：文件层优先照常关闭；库里的旧种子行清掉后不再补种（文件提供的键不落库），设置页该键拒写', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { ctx } = await boot({ file: { pet: { enabled: false } }, rows: [{ key: 'enabled', value: false, version: 1 }] });
    expect(ctx.pet.enabled).toBe(false);
    expect(ctx.pet.shellState().enabled).toBe(false);
    expect(dbRow(ctx, 'enabled')).toBeUndefined();
    const gateway = createConfigGateway(ctx.configRegistry, ctx.configCenter);
    expect(() => gateway.update('pet', { enabled: true })).toThrow(/pet\.enabled/);
  });
});
