import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ENV_HARNESS_VERSION, ENV_HARNESS_VERSION_LEGACY, HARNESS_NAME, resolveHarnessVersion, versionFromManifest } from '../src/plugins/eval-bridge/harness-info';

const tmpDirs: string[] = [];
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-harness-info-'));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('harness-info：hello.version 的来源与解析', () => {
  it('MANIFEST 里的制品文件名只取出语义化版本，不把平台 / 扩展名吞进预发布段', () => {
    expect(versionFromManifest('cpm-harness-0.2.21-eval.1-linux-x64.tar.gz\nsha256 e6238dbe\n')).toBe('0.2.21-eval.1');
    expect(versionFromManifest('artifact=cpm-harness-0.2.24-darwin-arm64.zip')).toBe('0.2.24');
  });

  it('MANIFEST 显式 version 行优先于文件名记号', () => {
    expect(versionFromManifest('artifact: cpm-harness-0.2.21-eval.1-linux-x64.tar.gz\nversion: 0.2.21-eval.1\n')).toBe('0.2.21-eval.1');
    expect(versionFromManifest('VERSION=v0.3.0-rc.2')).toBe('0.3.0-rc.2');
    expect(versionFromManifest('no version here')).toBeUndefined();
  });

  it('取值顺序：环境变量 > 制品 MANIFEST > 向上找到的根 package.json > 0.0.0', () => {
    const root = tmpDir();
    const deep = path.join(root, 'app', 'packages', 'core', 'dist', 'plugins', 'eval-bridge');
    fs.mkdirSync(deep, { recursive: true });
    expect(resolveHarnessVersion(deep, {})).toBe('0.0.0');
    fs.writeFileSync(path.join(root, 'app', 'package.json'), JSON.stringify({ name: 'cpm-harness', version: '0.1.0' }));
    expect(resolveHarnessVersion(deep, {})).toBe('0.1.0');
    fs.writeFileSync(path.join(root, 'MANIFEST'), 'cpm-harness-0.2.21-eval.1-linux-x64.tar.gz\n');
    // MANIFEST 在更上层：仍先碰到 package.json（更近）——制品根 MANIFEST 要放在 app 同级或之上时由打包脚本保证顺序
    expect(resolveHarnessVersion(deep, {})).toBe('0.1.0');
    fs.writeFileSync(path.join(root, 'app', 'MANIFEST'), 'version: 0.2.21-eval.1\n');
    expect(resolveHarnessVersion(deep, {})).toBe('0.2.21-eval.1');
    expect(resolveHarnessVersion(deep, { CPMO_VERSION: ' 9.9.9 ' })).toBe('9.9.9');
  });

  it('更名后：hello.name 仍是与评测平台约定的协议值 cpm-harness', () => {
    expect(HARNESS_NAME).toBe('cpm-harness');
  });

  it('版本环境变量：新名 CPMO_VERSION 优先 / 旧名 CPM_HARNESS_VERSION 回落 / 都没有走后续来源', () => {
    expect(ENV_HARNESS_VERSION).toBe('CPMO_VERSION');
    expect(ENV_HARNESS_VERSION_LEGACY).toBe('CPM_HARNESS_VERSION');
    const dir = tmpDir();
    expect(resolveHarnessVersion(dir, { CPMO_VERSION: '2.0.0', CPM_HARNESS_VERSION: '1.0.0' })).toBe('2.0.0');
    expect(resolveHarnessVersion(dir, { CPM_HARNESS_VERSION: '1.0.0' })).toBe('1.0.0');
    expect(resolveHarnessVersion(dir, {})).toBe('0.0.0');
  });

  it('向上找根 package.json：更名后的 cpmo-desktop 与更名前的 cpm-harness 都认', () => {
    for (const name of ['cpmo-desktop', 'cpm-harness']) {
      const root = tmpDir();
      const deep = path.join(root, 'packages', 'core', 'dist', 'plugins', 'eval-bridge');
      fs.mkdirSync(deep, { recursive: true });
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, version: '0.2.51' }));
      expect(resolveHarnessVersion(deep, {}), name).toBe('0.2.51');
    }
    // 不相干的 package.json 不当根（继续向上找）
    const other = tmpDir();
    const deeper = path.join(other, 'pkg');
    fs.mkdirSync(deeper, { recursive: true });
    fs.writeFileSync(path.join(deeper, 'package.json'), JSON.stringify({ name: 'some-dep', version: '3.3.3' }));
    expect(resolveHarnessVersion(deeper, {})).toBe('0.0.0');
  });
});
