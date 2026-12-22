/**
 * 桌宠默认大小 100%（2026-12，用户要求「桌宠默认大小设置为 100%」；此前默认沿用原桌宠的 140）：
 * - 新库：按新默认种下 scale=100（v1），迁移不动它；
 * - 老库迁移 migratePetScaleDefault：从没改过的旧默认种子行（v1 且值 140）→ 100（v2，旧值补进配置历史、打一行日志）；
 * - 用户改过的不动：设置页 / 桌宠右键菜单写过的（version>1，哪怕值又是 140）、version=1 但值不是 140（插件装载前被脚本写入）；
 * - 配置文件写了 scale 的以文件为准，库里的种子行原样不动；
 * - 幂等：再跑不动；同一个库重启不动；用户之后改回 140（v3）、再重启保持 140。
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
import { DEFAULT_PET_SCALE, LEGACY_PET_SCALE_DEFAULT, migratePetScaleDefault, petConfigSpec } from '../src/plugins/pet';

const contexts: Context[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

interface SeedRow {
  key: string;
  value: unknown;
  version: number;
}

async function boot(options: { seedRows?: SeedRow[]; configFile?: string; dbPath?: string } = {}): Promise<Context> {
  const ctx = new Context();
  if (options.configFile !== undefined) ctx.configFile = options.configFile;
  ctx.plugin(SqliteService, { path: options.dbPath ?? MEMORY_DB });
  await ctx.start();
  for (const row of options.seedRows ?? []) {
    ctx.sqlite.db
      .prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('pet', row.key, JSON.stringify(row.value), row.version, Date.now());
  }
  ctx.plugin(configCenterPlugin);
  await tick();
  ctx.plugin(petPlugin);
  await tick();
  if (!ctx.pet) throw new Error('pet plugin failed to load');
  contexts.push(ctx);
  return ctx;
}

const scaleHistory = (ctx: Context) =>
  ctx.configCenter
    .history('pet')
    .filter((entry) => entry.key === 'scale')
    .map((entry) => [entry.version, entry.value]);

describe('pet / 默认大小 100% 的老库迁移', () => {
  it('常量口径：新默认 100、旧默认 140，spec 默认值与之一致', () => {
    expect(DEFAULT_PET_SCALE).toBe(100);
    expect(LEGACY_PET_SCALE_DEFAULT).toBe(140);
    expect(petConfigSpec.defaults.scale).toBe(DEFAULT_PET_SCALE);
  });

  it('新库：按新默认种下 scale=100（v1），迁移不动它', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const ctx = await boot();
    expect(ctx.pet.scale).toBe(100);
    expect(ctx.configCenter.dbVersion('pet', 'scale')).toBe(1);
    expect(scaleHistory(ctx)).toEqual([]);
    expect(info.mock.calls.some(([message]) => String(message).includes('pet.scale'))).toBe(false);
  });

  it('从没改过的旧默认种子行（v1 140）→ 100（v2），旧值补进历史、打一行日志', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const ctx = await boot({ seedRows: [{ key: 'scale', value: 140, version: 1 }] });
    expect(ctx.pet.scale).toBe(100);
    expect(ctx.configCenter.dbVersion('pet', 'scale')).toBe(2);
    expect(scaleHistory(ctx)).toEqual([
      [2, 100],
      [1, 140],
    ]);
    expect(info.mock.calls.some(([message]) => String(message).includes('pet.scale') && String(message).includes('1 → 2'))).toBe(true);
  });

  it('只动 scale：同库里其余从没改过的种子行（v1）原样不动', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const ctx = await boot({
      seedRows: [
        { key: 'scale', value: 140, version: 1 },
        { key: 'uiScale', value: 100, version: 1 },
        { key: 'enabled', value: true, version: 1 },
      ],
    });
    expect(ctx.pet.scale).toBe(100);
    expect(ctx.configCenter.dbVersion('pet', 'uiScale')).toBe(1);
    expect(ctx.configCenter.dbVersion('pet', 'enabled')).toBe(1);
  });

  it('用户改过的不动：设置页 / 右键菜单写过的 140（v3）保持 140；改成别的值（v2 200）保持；v1 但不是旧默认（70）也保持', async () => {
    const kept = await boot({ seedRows: [{ key: 'scale', value: 140, version: 3 }] });
    expect(kept.pet.scale).toBe(140);
    expect(kept.configCenter.dbVersion('pet', 'scale')).toBe(3);
    expect(scaleHistory(kept)).toEqual([]);

    const changed = await boot({ seedRows: [{ key: 'scale', value: 200, version: 2 }] });
    expect(changed.pet.scale).toBe(200);
    expect(changed.configCenter.dbVersion('pet', 'scale')).toBe(2);

    const scripted = await boot({ seedRows: [{ key: 'scale', value: 70, version: 1 }] });
    expect(scripted.pet.scale).toBe(70);
    expect(scripted.configCenter.dbVersion('pet', 'scale')).toBe(1);
    expect(scaleHistory(scripted)).toEqual([]);
  });

  it('配置文件写了 scale=140：以文件为准，库里的种子行原样不动', async () => {
    const file = path.join(tempDir('cpm-pet-scale-cfg-'), 'config.json');
    fs.writeFileSync(file, JSON.stringify({ pet: { scale: 140 } }));
    const ctx = await boot({ configFile: file, seedRows: [{ key: 'scale', value: 140, version: 1 }] });
    expect(ctx.pet.scale).toBe(140);
    expect(ctx.configCenter.getDb('pet', 'scale')).toBe(140);
    expect(ctx.configCenter.dbVersion('pet', 'scale')).toBe(1);
    expect(scaleHistory(ctx)).toEqual([]);
  });

  it('幂等：再跑不动；同一个库重启不动；用户之后改回 140、再重启保持 140', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const dbPath = path.join(tempDir('cpm-pet-scale-db-'), 'harness.db');
    const first = await boot({ dbPath, seedRows: [{ key: 'scale', value: 140, version: 1 }] });
    expect(first.configCenter.dbVersion('pet', 'scale')).toBe(2);
    expect(migratePetScaleDefault(first.configCenter, () => undefined)).toBe(false);
    expect(scaleHistory(first)).toHaveLength(2);
    await first.stop();
    contexts.splice(contexts.indexOf(first), 1);

    const second = await boot({ dbPath });
    expect(second.pet.scale).toBe(100);
    expect(second.configCenter.dbVersion('pet', 'scale')).toBe(2);
    expect(scaleHistory(second)).toHaveLength(2);
    second.configCenter.set('pet', 'scale', 140);
    await second.stop();
    contexts.splice(contexts.indexOf(second), 1);

    const third = await boot({ dbPath });
    expect(third.pet.scale).toBe(140);
    expect(third.configCenter.dbVersion('pet', 'scale')).toBe(3);
  });

  it('迁移出错吞掉、只打一行日志，不拦启动', () => {
    const lines: string[] = [];
    const broken = {
      hasFile: () => {
        throw new Error('boom');
      },
    } as unknown as Parameters<typeof migratePetScaleDefault>[0];
    expect(migratePetScaleDefault(broken, (line) => lines.push(line))).toBe(false);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('boom');
  });
});
