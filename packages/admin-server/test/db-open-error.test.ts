/**
 * 库打不开时 startServer 的报错要说真实原因（写锁冲突 / 磁盘满 / 权限 / 只读文件系统 / 文件损坏…），
 * 不能一律「检查目录权限与磁盘空间」——这里用一个损坏的库文件验证。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { startServer } from '../src/index';

// 数据根隔离（core 在模块加载期读这些环境变量；startServer 内部才 import @cpmo/core）
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-dberr-'));
const ENV_KEYS = ['CPM_DATA_DIR', 'CPM_DB_FILE'] as const;
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CPM_DATA_DIR = path.join(ROOT, 'data');
process.env.CPM_DB_FILE = path.join(ROOT, 'data', 'harness.db');
fs.mkdirSync(process.env.CPM_DATA_DIR, { recursive: true });

afterAll(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe('startServer：库打不开时按真实原因报错', () => {
  it('库文件损坏 → 说「已损坏或不是 SQLite 库」并带上路径与原始错误', async () => {
    const corrupt = path.join(ROOT, 'corrupt.db');
    fs.writeFileSync(corrupt, 'definitely not a sqlite database, only text padding. '.repeat(200));
    const attempt = startServer({
      port: 0,
      host: '127.0.0.1',
      guard: false,
      appOptions: { dbPath: corrupt, workspacesRoot: path.join(ROOT, 'ws'), configFile: path.join(ROOT, 'no-such-config.json') },
    });
    const error = await attempt.then(
      () => undefined,
      (reason: unknown) => reason as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toContain('已损坏或不是 SQLite 库');
    expect(error?.message).toContain(corrupt);
    expect(error?.message).toContain('not a database');
    expect(error?.message).not.toContain('检查目录权限与磁盘空间');
  });
});
