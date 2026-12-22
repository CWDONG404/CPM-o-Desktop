import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initGitRepo } from '../src/plugins/coding-agent/workspace-git';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      fs.chmodSync(path.join(dir, 'locked.txt'), 0o644);
    } catch {
      // 没有这个文件
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('initGitRepo 失败时还原', () => {
  it.skipIf(process.getuid?.() === 0)('git add 失败（有读不了的文件）：删掉本次建的 .git 和 .gitignore，目录恢复原样', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-gitinit-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    fs.writeFileSync(path.join(dir, 'locked.txt'), 'x');
    fs.chmodSync(path.join(dir, 'locked.txt'), 0o000);
    const result = await initGitRepo(dir);
    expect(result.ok).toBe(false);
    expect(fs.existsSync(path.join(dir, '.git'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.gitignore'))).toBe(false);
    expect(fs.readdirSync(dir).sort()).toEqual(['a.txt', 'locked.txt']);
  });
});
