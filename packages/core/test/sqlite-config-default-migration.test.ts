/** v37 迁移：semantic-v5 配方默认值（只改未改过的种子行）+ 旧方言保存条目归一。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { SCHEMA_VERSION } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';

const tmpDirs: string[] = [];
const contexts: Context[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface SeedRow {
  key: string;
  value: string;
  version: number;
}

function makeV36Database(rows: SeedRow[], savedEndpoints?: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-v37-config-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'harness.db');
  const db = new Database(file);
  db.exec(`
    CREATE TABLE configs (
      namespace TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, key)
    );
    CREATE TABLE config_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      namespace TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      version INTEGER NOT NULL,
      changed_at INTEGER NOT NULL
    );
  `);
  const insert = db.prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, 1)');
  for (const row of rows) insert.run('o5-adapter', row.key, row.value, row.version);
  if (savedEndpoints !== undefined) insert.run('o5-adapter', 'savedEndpoints', JSON.stringify(savedEndpoints), 1);
  db.pragma('user_version = 36');
  db.close();
  return file;
}

async function migrate(file: string): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: file });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

describe('SQLite v37 o5-adapter 默认值迁移与旧方言条目归一', () => {
  it('未改过的 v1 种子行换成 semantic-v5 配方默认；用户改过的 v2 行保持不动', async () => {
    const seeded = await migrate(makeV36Database([
      { key: 'standaloneEnabled', value: 'false', version: 1 },
      { key: 'queryTaskProgressEnabled', value: 'false', version: 1 },
      { key: 'contentBlockEnabled', value: 'false', version: 1 },
      { key: 'timeEnabled', value: 'false', version: 1 },
      { key: 'memoryRetrieveEnabled', value: 'true', version: 1 },
      { key: 'cardEventEnabled', value: 'false', version: 1 },
    ]));
    expect(seeded.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    const valueOf = (key: string) =>
      JSON.parse(
        seeded.sqlite.db
          .prepare("SELECT value_json FROM configs WHERE namespace = 'o5-adapter' AND key = ?")
          .pluck()
          .get(key) as string,
      );
    expect(valueOf('standaloneEnabled')).toBe(true);
    expect(valueOf('queryTaskProgressEnabled')).toBe(true);
    expect(valueOf('contentBlockEnabled')).toBe(true);
    expect(valueOf('timeEnabled')).toBe(true);
    expect(valueOf('memoryRetrieveEnabled')).toBe(false);
    expect(valueOf('cardEventEnabled')).toBe(true);

    const explicit = await migrate(makeV36Database([
      { key: 'standaloneEnabled', value: 'false', version: 2 },
      { key: 'memoryRetrieveEnabled', value: 'true', version: 3 },
      { key: 'queryTaskProgressEnabled', value: 'true', version: 1 },
    ]));
    const kept = (key: string) =>
      JSON.parse(
        explicit.sqlite.db
          .prepare("SELECT value_json FROM configs WHERE namespace = 'o5-adapter' AND key = ?")
          .pluck()
          .get(key) as string,
      );
    expect(kept('standaloneEnabled')).toBe(false);
    expect(kept('memoryRetrieveEnabled')).toBe(true);
    expect(kept('queryTaskProgressEnabled')).toBe(true);
  });

  it('savedEndpoints 里的旧方言归一为 semantic-v5、去掉旧本机音频快照字段；其余字段不变，旧值进历史', async () => {
    const entries = [
      { id: 've_old3', label: '旧 v3', dialect: 'semantic-v3', backendWsUrl: 'wss://a', systemRefAudioPath: '/srv/ref.wav', createdAt: 1, updatedAt: 1 },
      { id: 've_old4', label: '旧 v4', dialect: 'semantic-v4', backendWsUrl: 'wss://b', ttsPromptAudioPath: 'builtin:ref.wav', createdAt: 1, updatedAt: 2 },
      { id: 've_v5', label: 'v5', dialect: 'semantic-v5', backendWsUrl: 'wss://c', createdAt: 1, updatedAt: 3 },
    ];
    const ctx = await migrate(makeV36Database([], entries));
    const row = ctx.sqlite.db
      .prepare("SELECT value_json, version FROM configs WHERE namespace = 'o5-adapter' AND key = 'savedEndpoints'")
      .get() as { value_json: string; version: number };
    expect(row.version).toBe(2);
    const parsed = JSON.parse(row.value_json) as Array<Record<string, unknown>>;
    expect(parsed.map((entry) => entry.dialect)).toEqual(['semantic-v5', 'semantic-v5', 'semantic-v5']);
    expect(parsed[0]).not.toHaveProperty('systemRefAudioPath');
    expect(parsed[1]).not.toHaveProperty('ttsPromptAudioPath');
    expect(parsed[2]).toMatchObject({ id: 've_v5', backendWsUrl: 'wss://c' });
    const history = ctx.sqlite.db
      .prepare("SELECT value_json, version FROM config_history WHERE namespace = 'o5-adapter' AND key = 'savedEndpoints'")
      .all() as Array<{ value_json: string; version: number }>;
    expect(history.map((item) => item.version)).toEqual([1, 2]);
    expect(JSON.parse(history[0]!.value_json)[0].dialect).toBe('semantic-v3');
  });
});
