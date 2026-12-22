/**
 * 自包含守卫：coding 前台与管理界面（apps/admin-web）零耦合——src 下任何文件都不能从 admin-web 引代码，
 * 相对路径也不能跳出本应用（共享的只有 @cpmo/protocol 等工作区包）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const APP = path.resolve(__dirname, '..');
const SRC = path.join(APP, 'src');
const SPEC = /(?:from\s+|import\s*\(\s*|import\s+|require\(\s*)['"]([^'"]+)['"]/g;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(tsx?|css)$/.test(entry.name) ? [full] : [];
  });
}

describe('coding-web 自包含', () => {
  const files = sourceFiles(SRC);

  it('有源码可查', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it('不从 admin-web 引任何东西，相对路径不跳出 apps/coding-web', () => {
    const offenders: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(SPEC)) {
        const spec = match[1]!;
        const rel = path.relative(SRC, file);
        if (/admin-web/.test(spec)) offenders.push(`${rel}: ${spec}`);
        else if (spec.startsWith('.')) {
          const target = path.resolve(path.dirname(file), spec);
          if (!target.startsWith(APP + path.sep)) offenders.push(`${rel}: ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
