/**
 * 后台任务预算默认值放宽（2026-10：maxRounds 8→100、timeoutMs 60s→10min、totalTimeoutMs 10min→2h、subtaskMaxRounds 6→20）
 * 的老库迁移 migrateBrainBudgetDefaults：
 * - 从没改过的旧默认种子（version=1 且值等于旧默认）→ 新默认（version 2，旧值补进配置历史、打一行日志）；
 * - 用户改过的（version>1，或 version=1 但值已不是旧默认）原样保留，历史不动；
 * - 配置文件写了的键以文件为准，库里的种子行不动；
 * - 新库直接按新默认种下（version 1，无历史）；
 * - 幂等：再跑 / 重启都不动；用户之后改回旧值也保持。
 * 全部用内存库或 os.tmpdir() 下的临时文件库，绝不碰 ~/.cpm-harness。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { BRAIN_MAX_ROUNDS, BRAIN_TIMEOUT_MS, BRAIN_TOTAL_TIMEOUT_MS } from '@cpmo/protocol';
import { BRAIN_SUBTASK_MAX_ROUNDS, MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmClient } from '../src/plugins/brain';
import {
  BRAIN_BUDGET_KEYS,
  FRESH_BRAIN_BUDGET_DEFAULTS,
  LEGACY_BRAIN_BUDGET_DEFAULTS,
  migrateBrainBudgetDefaults,
} from '../src/plugins/brain/config-migrations';

const contexts: Context[] = [];
const tmpDirs: string[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 不会被调用的假模型（本文件只测配置迁移，不跑任务）。 */
const idleLlm: LlmClient = { chat: async () => ({ content: '好的', toolCalls: [] }) };

interface SeedRow {
  key: string;
  value: unknown;
  version: number;
}

interface CreateOptions {
  dbPath?: string;
  /** 在 config-center 装载前直接写进 configs 表的行（模拟老库）。 */
  seedRows?: SeedRow[];
  configFile?: string;
}

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function createCtx(options: CreateOptions = {}): Promise<Context> {
  const ctx = new Context();
  if (options.configFile !== undefined) ctx.configFile = options.configFile;
  ctx.plugin(SqliteService, { path: options.dbPath ?? MEMORY_DB });
  ctx.plugin(AgentBusService);
  await ctx.start();
  for (const row of options.seedRows ?? []) {
    ctx.sqlite.db
      .prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('brain', row.key, JSON.stringify(row.value), row.version, Date.now());
  }
  ctx.plugin(configCenterPlugin);
  await tick();
  ctx.plugin(brainPlugin, { llm: idleLlm });
  await tick();
  if (!ctx.brain) throw new Error('brain plugin failed to load');
  contexts.push(ctx);
  return ctx;
}

async function stop(ctx: Context): Promise<void> {
  const index = contexts.indexOf(ctx);
  if (index >= 0) contexts.splice(index, 1);
  await ctx.stop();
  await sleep(5);
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  await sleep(5);
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const historyOf = (ctx: Context, key: string) =>
  ctx.configCenter
    .history('brain')
    .filter((entry) => entry.key === key)
    .map((entry) => [entry.version, entry.value]);

const dbRow = (ctx: Context, key: string) => ({ value: ctx.configCenter.getDb('brain', key), version: ctx.configCenter.dbVersion('brain', key) });

/** 老库形态：四个预算键全是按旧默认种下的 version=1 行。 */
const LEGACY_SEED: SeedRow[] = BRAIN_BUDGET_KEYS.map((key) => ({ key, value: LEGACY_BRAIN_BUDGET_DEFAULTS[key], version: 1 }));

describe('brain / 任务预算默认值（新值本身）', () => {
  it('默认值 = 100 轮 / 单轮 10 分钟 / 整任务 2 小时 / 子任务 20 轮；旧默认 = 8 / 60s / 10 分钟 / 6', () => {
    expect(FRESH_BRAIN_BUDGET_DEFAULTS).toEqual({ maxRounds: 100, timeoutMs: 600_000, totalTimeoutMs: 7_200_000, subtaskMaxRounds: 20 });
    expect({ maxRounds: BRAIN_MAX_ROUNDS, timeoutMs: BRAIN_TIMEOUT_MS, totalTimeoutMs: BRAIN_TOTAL_TIMEOUT_MS, subtaskMaxRounds: BRAIN_SUBTASK_MAX_ROUNDS }).toEqual(
      FRESH_BRAIN_BUDGET_DEFAULTS,
    );
    expect(LEGACY_BRAIN_BUDGET_DEFAULTS).toEqual({ maxRounds: 8, timeoutMs: 60_000, totalTimeoutMs: 600_000, subtaskMaxRounds: 6 });
  });

  it('新库：按新默认种下（version 1）、无历史，brain.config 直接是新值', async () => {
    const ctx = await createCtx();
    for (const key of BRAIN_BUDGET_KEYS) {
      expect(dbRow(ctx, key)).toEqual({ value: FRESH_BRAIN_BUDGET_DEFAULTS[key], version: 1 });
      expect(historyOf(ctx, key)).toEqual([]);
    }
    expect(ctx.brain.config.maxRounds).toBe(100);
    expect(ctx.brain.config.timeoutMs).toBe(600_000);
    expect(ctx.brain.config.totalTimeoutMs).toBe(7_200_000);
    expect(ctx.brain.config.subtaskMaxRounds).toBe(20);
  });
});

describe('brain / 任务预算默认值的老库迁移', () => {
  it('从没改过的旧默认种子（v1）→ 新默认（v2），旧值补进历史、每键一行日志，brain.config 立即是新值', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const ctx = await createCtx({ seedRows: LEGACY_SEED });
    for (const key of BRAIN_BUDGET_KEYS) {
      expect(dbRow(ctx, key)).toEqual({ value: FRESH_BRAIN_BUDGET_DEFAULTS[key], version: 2 });
      expect(historyOf(ctx, key)).toEqual([
        [2, FRESH_BRAIN_BUDGET_DEFAULTS[key]],
        [1, LEGACY_BRAIN_BUDGET_DEFAULTS[key]],
      ]);
      expect(info.mock.calls.some(([message]) => String(message).includes(`brain.${key}`) && String(message).includes('1 → 2'))).toBe(true);
    }
    expect(ctx.brain.config.maxRounds).toBe(100);
    expect(ctx.brain.config.timeoutMs).toBe(600_000);
    expect(ctx.brain.config.totalTimeoutMs).toBe(7_200_000);
    expect(ctx.brain.config.subtaskMaxRounds).toBe(20);
  });

  it('生产库形态：用户自己把 maxRounds 改成 100（v2）、其余三项还是 v1 旧默认 → 只有那三项跟上，maxRounds 不动', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const ctx = await createCtx({
      seedRows: [
        { key: 'maxRounds', value: 100, version: 2 },
        { key: 'timeoutMs', value: 60_000, version: 1 },
        { key: 'totalTimeoutMs', value: 600_000, version: 1 },
        { key: 'subtaskMaxRounds', value: 6, version: 1 },
      ],
    });
    expect(dbRow(ctx, 'maxRounds')).toEqual({ value: 100, version: 2 });
    expect(historyOf(ctx, 'maxRounds')).toEqual([]); // 用户的行不补历史、不改版本
    expect(dbRow(ctx, 'timeoutMs')).toEqual({ value: 600_000, version: 2 });
    expect(dbRow(ctx, 'totalTimeoutMs')).toEqual({ value: 7_200_000, version: 2 });
    expect(dbRow(ctx, 'subtaskMaxRounds')).toEqual({ value: 20, version: 2 });
    expect(historyOf(ctx, 'timeoutMs')).toEqual([
      [2, 600_000],
      [1, 60_000],
    ]);
  });

  it('用户改过的一律不动：设置页改回旧值（v3）保持；v1 但值不是旧默认（装载前被脚本写入）也保持', async () => {
    const ctx = await createCtx({
      seedRows: [
        { key: 'timeoutMs', value: 60_000, version: 3 }, // 用户明确要 60s
        { key: 'totalTimeoutMs', value: 900_000, version: 2 },
        { key: 'maxRounds', value: 12, version: 1 }, // 不是旧默认 8：算用户的值
        { key: 'subtaskMaxRounds', value: 6, version: 1 }, // 对照：这项是旧默认种子 → 跟上
      ],
    });
    expect(dbRow(ctx, 'timeoutMs')).toEqual({ value: 60_000, version: 3 });
    expect(dbRow(ctx, 'totalTimeoutMs')).toEqual({ value: 900_000, version: 2 });
    expect(dbRow(ctx, 'maxRounds')).toEqual({ value: 12, version: 1 });
    expect(dbRow(ctx, 'subtaskMaxRounds')).toEqual({ value: 20, version: 2 });
    expect(ctx.brain.config.timeoutMs).toBe(60_000);
    expect(ctx.brain.config.totalTimeoutMs).toBe(900_000);
    expect(ctx.brain.config.maxRounds).toBe(12);
    expect(historyOf(ctx, 'timeoutMs')).toEqual([]);
    expect(historyOf(ctx, 'totalTimeoutMs')).toEqual([]);
    expect(historyOf(ctx, 'maxRounds')).toEqual([]);
  });

  it('配置文件写了 timeoutMs：以文件为准，库里的 v1 旧默认行原样不动；文件没写的键照常迁移', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const file = path.join(tempDir('cpm-brain-budget-cfg-'), 'config.json');
    fs.writeFileSync(file, JSON.stringify({ brain: { timeoutMs: 90_000 } }));
    const ctx = await createCtx({ configFile: file, seedRows: LEGACY_SEED });
    expect(ctx.brain.config.timeoutMs).toBe(90_000);
    expect(dbRow(ctx, 'timeoutMs')).toEqual({ value: 60_000, version: 1 });
    expect(historyOf(ctx, 'timeoutMs')).toEqual([]);
    expect(dbRow(ctx, 'totalTimeoutMs')).toEqual({ value: 7_200_000, version: 2 });
    expect(dbRow(ctx, 'maxRounds')).toEqual({ value: 100, version: 2 });
    expect(dbRow(ctx, 'subtaskMaxRounds')).toEqual({ value: 20, version: 2 });
  });

  it('幂等：再跑不动；同一个临时文件库重启不动；用户之后改回 60s（v3）再重启保持', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const dbPath = path.join(tempDir('cpm-brain-budget-db-'), 'harness.db');
    const first = await createCtx({ dbPath, seedRows: LEGACY_SEED });
    expect(dbRow(first, 'timeoutMs')).toEqual({ value: 600_000, version: 2 });
    expect(migrateBrainBudgetDefaults(first.configCenter, () => undefined)).toEqual([]);
    expect(historyOf(first, 'timeoutMs')).toHaveLength(2);
    await stop(first);

    const second = await createCtx({ dbPath });
    for (const key of BRAIN_BUDGET_KEYS) {
      expect(dbRow(second, key)).toEqual({ value: FRESH_BRAIN_BUDGET_DEFAULTS[key], version: 2 });
      expect(historyOf(second, key)).toHaveLength(2);
    }
    second.configCenter.set('brain', 'timeoutMs', 60_000); // 用户在设置页改回 60s（v3）
    await stop(second);

    const third = await createCtx({ dbPath });
    expect(dbRow(third, 'timeoutMs')).toEqual({ value: 60_000, version: 3 });
    expect(third.brain.config.timeoutMs).toBe(60_000);
    expect(historyOf(third, 'timeoutMs')).toHaveLength(3);
  });

  it('迁移函数本身：异常只打一行日志、不抛出', () => {
    const logs: string[] = [];
    const broken = {
      hasFile: () => false,
      dbVersion: () => 1,
      getDb: () => 60_000,
      migrateValue: () => {
        throw new Error('disk io');
      },
    } as unknown as Parameters<typeof migrateBrainBudgetDefaults>[0];
    expect(migrateBrainBudgetDefaults(broken, (message) => logs.push(message))).toEqual([]);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('disk io');
  });
});
