/** v22 配置默认值迁移：只关闭未被用户改过的 card_event 种子值。 */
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

function makeV21Database(version: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-v21-config-'));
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
    INSERT INTO configs (namespace, key, value_json, version, updated_at)
    VALUES ('o5-adapter', 'cardEventEnabled', 'true', ${version}, 1);
    PRAGMA user_version = 21;
  `);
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

describe('SQLite v22 card_event 默认值迁移', () => {
  it('v1 种子 true 改为 false，显式写过的 v2 true 保持不变', async () => {
    const seeded = await migrate(makeV21Database(1));
    expect(seeded.sqlite.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(
      seeded.sqlite.db
        .prepare("SELECT value_json FROM configs WHERE namespace = 'o5-adapter' AND key = 'cardEventEnabled'")
        .pluck()
        .get(),
    ).toBe('false');

    const explicit = await migrate(makeV21Database(2));
    expect(
      explicit.sqlite.db
        .prepare("SELECT value_json FROM configs WHERE namespace = 'o5-adapter' AND key = 'cardEventEnabled'")
        .pluck()
        .get(),
    ).toBe('true');
  });
});
