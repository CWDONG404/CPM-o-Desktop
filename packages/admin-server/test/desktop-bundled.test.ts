import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyBundledRuntime,
  bundledRuntimePaths,
  bundledWebDist,
  enclosingAppBundle,
  scrubForeignBundleEnv,
  seedBundledModels,
  withBundledBin,
} from '../src/desktop-bundled';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-desktop-bundled-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeExecutable(file: string, body = '#!/bin/sh\nexit 0\n'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
}

/** 按 build.sh 的布局造一个假 payload（只放本模块关心的文件）。 */
function fakePayload(parts: { python?: boolean; bin?: boolean; binPython?: boolean } = {}): string {
  const resources = path.join(tmp, 'Resources', 'app');
  fs.mkdirSync(resources, { recursive: true });
  const p = bundledRuntimePaths(resources);
  if (parts.python ?? true) writeExecutable(p.python);
  if (parts.bin ?? true) {
    fs.mkdirSync(p.binDir, { recursive: true });
    writeExecutable(path.join(p.binDir, 'npx'));
    if (parts.binPython ?? true) writeExecutable(path.join(p.binDir, 'python3'));
  }
  return resources;
}

describe('withBundledBin', () => {
  it('默认追加到末尾并去重', () => {
    expect(withBundledBin('/a:/rt/bin:/usr/bin', '/rt/bin')).toBe('/a:/usr/bin:/rt/bin');
    expect(withBundledBin('', '/rt/bin')).toBe('/rt/bin');
    expect(withBundledBin(undefined, '/rt/bin')).toBe('/rt/bin');
  });

  it('给了 beforeDir 时插到它第一次出现的位置前面；没有这一项就退回末尾', () => {
    expect(withBundledBin('/opt/homebrew/bin:/usr/bin:/bin:/usr/bin', '/rt/bin', '/usr/bin')).toBe(
      '/opt/homebrew/bin:/rt/bin:/usr/bin:/bin:/usr/bin',
    );
    expect(withBundledBin('/a:/b', '/rt/bin', '/usr/bin')).toBe('/a:/b:/rt/bin');
  });
});

describe('applyBundledRuntime', () => {
  it('设 CPM_CALCULATE_PYTHON 与 PYTHONDONTWRITEBYTECODE，runtime/bin 追加到 PATH 末尾', () => {
    const resources = fakePayload();
    const p = bundledRuntimePaths(resources);
    const env: NodeJS.ProcessEnv = { PATH: '/usr/local/bin:/usr/bin:/bin' };
    const r = applyBundledRuntime({ platform: 'darwin', resourcesDir: resources, env, developerToolsPresent: () => true });
    expect(r.python).toBe(p.python);
    expect(r.binDir).toBe(p.binDir);
    expect(env.CPM_CALCULATE_PYTHON).toBe(p.python);
    expect(env.PYTHONDONTWRITEBYTECODE).toBe('1');
    expect(env.PATH).toBe(`/usr/local/bin:/usr/bin:/bin:${p.binDir}`);
    // 用户级包的隔离只对内置解释器（包装脚本里设），不能全局设
    expect(env.PYTHONNOUSERSITE).toBeUndefined();
    expect(r.notes.join('\n')).toContain('追加到 PATH 末尾');
  });

  it('尊重已设置的 CPM_CALCULATE_PYTHON / PYTHONDONTWRITEBYTECODE', () => {
    const resources = fakePayload();
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin', CPM_CALCULATE_PYTHON: '/my/python3', PYTHONDONTWRITEBYTECODE: '0' };
    const r = applyBundledRuntime({ platform: 'darwin', resourcesDir: resources, env, developerToolsPresent: () => true });
    expect(env.CPM_CALCULATE_PYTHON).toBe('/my/python3');
    expect(env.PYTHONDONTWRITEBYTECODE).toBe('0');
    expect(r.notes.join('\n')).toContain('保留已设置的 CPM_CALCULATE_PYTHON');
  });

  it('空串的 CPM_CALCULATE_PYTHON 视同未设', () => {
    const resources = fakePayload();
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin', CPM_CALCULATE_PYTHON: '  ' };
    applyBundledRuntime({ platform: 'darwin', resourcesDir: resources, env, developerToolsPresent: () => true });
    expect(env.CPM_CALCULATE_PYTHON).toBe(bundledRuntimePaths(resources).python);
  });

  it('系统 python3 是安装桩（没装命令行工具）时，runtime/bin 插到桩所在目录前面', () => {
    const resources = fakePayload();
    const stub = path.join(tmp, 'sys', 'bin', 'python3');
    writeExecutable(stub);
    const stubDir = path.dirname(stub);
    const env: NodeJS.ProcessEnv = { PATH: `/opt/x/bin:${stubDir}:/bin` };
    let probed = 0;
    const r = applyBundledRuntime({
      platform: 'darwin',
      resourcesDir: resources,
      env,
      systemPythonStub: stub,
      developerToolsPresent: () => {
        probed += 1;
        return false;
      },
    });
    expect(probed).toBe(1);
    expect(env.PATH).toBe(`/opt/x/bin:${r.binDir}:${stubDir}:/bin`);
    expect(r.notes.join('\n')).toContain('安装桩');
  });

  it('装了命令行工具时即使 PATH 里有 /usr/bin/python3 也只追加到末尾', () => {
    const resources = fakePayload();
    const stub = path.join(tmp, 'sys', 'bin', 'python3');
    writeExecutable(stub);
    const env: NodeJS.ProcessEnv = { PATH: `${path.dirname(stub)}:/bin` };
    const r = applyBundledRuntime({ platform: 'darwin', resourcesDir: resources, env, systemPythonStub: stub, developerToolsPresent: () => true });
    expect(env.PATH).toBe(`${path.dirname(stub)}:/bin:${r.binDir}`);
  });

  it('runtime/bin 里没有 python3 包装时不去探测命令行工具，也不往前插', () => {
    const resources = fakePayload({ binPython: false });
    const stub = path.join(tmp, 'sys', 'bin', 'python3');
    writeExecutable(stub);
    const env: NodeJS.ProcessEnv = { PATH: `${path.dirname(stub)}:/bin` };
    const r = applyBundledRuntime({
      platform: 'darwin',
      resourcesDir: resources,
      env,
      systemPythonStub: stub,
      developerToolsPresent: () => {
        throw new Error('不该探测');
      },
    });
    expect(env.PATH).toBe(`${path.dirname(stub)}:/bin:${r.binDir}`);
  });

  it('payload 里没有 runtime/（旧包 / 源码运行）时什么都不改', () => {
    const resources = fakePayload({ python: false, bin: false });
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };
    const r = applyBundledRuntime({ platform: 'darwin', resourcesDir: resources, env });
    expect(r.binDir).toBeUndefined();
    expect(r.python).toBeUndefined();
    expect(env).toEqual({ PATH: '/usr/bin:/bin' });
  });

  it('python3 不可执行时不设 CPM_CALCULATE_PYTHON', () => {
    const resources = fakePayload();
    fs.chmodSync(bundledRuntimePaths(resources).python, 0o644);
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    const r = applyBundledRuntime({ platform: 'darwin', resourcesDir: resources, env, developerToolsPresent: () => true });
    expect(r.python).toBeUndefined();
    expect(env.CPM_CALCULATE_PYTHON).toBeUndefined();
    expect(r.binDir).toBeDefined();
  });
});

describe('seedBundledModels', () => {
  function fakeModels(resources: string, files: Record<string, string>): void {
    for (const [rel, body] of Object.entries(files)) {
      const file = path.join(resources, 'models', rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
    }
  }

  it('缺哪个拷哪个（含子目录），已有的不覆盖，返回清单', () => {
    const resources = fakePayload();
    fakeModels(resources, {
      'silero_vad.onnx': 'vad-bytes',
      'kws/tokens.txt': 'tokens',
      'kws/encoder.int8.onnx': 'encoder-bytes',
      '.DS_Store': 'junk',
    });
    const dataDir = path.join(tmp, 'home', 'data');
    fs.mkdirSync(path.join(dataDir, 'models', 'kws'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'models', 'kws', 'tokens.txt'), 'user-provided');

    const r = seedBundledModels({ resourcesDir: resources, dataDir });
    expect(r.modelsDir).toBe(path.join(dataDir, 'models'));
    expect(r.copied).toEqual(['kws/encoder.int8.onnx', 'silero_vad.onnx']);
    expect(r.skipped).toEqual(['kws/tokens.txt']);
    expect(r.failed).toEqual([]);
    expect(fs.readFileSync(path.join(dataDir, 'models', 'silero_vad.onnx'), 'utf8')).toBe('vad-bytes');
    expect(fs.readFileSync(path.join(dataDir, 'models', 'kws', 'encoder.int8.onnx'), 'utf8')).toBe('encoder-bytes');
    expect(fs.readFileSync(path.join(dataDir, 'models', 'kws', 'tokens.txt'), 'utf8')).toBe('user-provided');
    expect(fs.existsSync(path.join(dataDir, 'models', '.DS_Store'))).toBe(false);
    // 不留临时文件
    expect(fs.readdirSync(path.join(dataDir, 'models')).some((n) => n.endsWith('.part'))).toBe(false);

    // 第二次：全部已就位
    const again = seedBundledModels({ resourcesDir: resources, dataDir });
    expect(again.copied).toEqual([]);
    expect(again.skipped).toEqual(['kws/encoder.int8.onnx', 'kws/tokens.txt', 'silero_vad.onnx']);
  });

  it('断掉的软链也算「已有」，不往链接目标里写', () => {
    const resources = fakePayload();
    fakeModels(resources, { 'silero_vad.onnx': 'vad-bytes' });
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(path.join(dataDir, 'models'), { recursive: true });
    const outside = path.join(tmp, 'outside.onnx');
    fs.symlinkSync(outside, path.join(dataDir, 'models', 'silero_vad.onnx'));
    const r = seedBundledModels({ resourcesDir: resources, dataDir });
    expect(r.skipped).toEqual(['silero_vad.onnx']);
    expect(fs.existsSync(outside)).toBe(false);
  });

  it('安装包里没有 models/ 时返回空清单、不建目录', () => {
    const resources = fakePayload();
    const dataDir = path.join(tmp, 'data');
    const r = seedBundledModels({ resourcesDir: resources, dataDir });
    expect(r).toEqual({ modelsDir: path.join(dataDir, 'models'), copied: [], skipped: [], failed: [] });
    expect(fs.existsSync(path.join(dataDir, 'models'))).toBe(false);
  });

  it('目标不可写时记进 failed 而不是抛异常', () => {
    const resources = fakePayload();
    fakeModels(resources, { 'kws/tokens.txt': 'tokens' });
    const dataDir = path.join(tmp, 'data');
    fs.mkdirSync(path.join(dataDir, 'models'), { recursive: true });
    // 用一个同名文件挡住 kws/ 目录
    fs.writeFileSync(path.join(dataDir, 'models', 'kws'), 'not a directory');
    const r = seedBundledModels({ resourcesDir: resources, dataDir });
    expect(r.copied).toEqual([]);
    expect(r.failed.map((f) => f.file)).toEqual(['kws/tokens.txt']);
  });
});

/**
 * 0.2.52 → 0.2.53 真机事故（2026-12-01）：自动更新把 CPM Harness.app 归一改名为 CPM-o Desktop.app，
 * 换包脚本继承旧 sidecar 的环境、经 `open` 交给新应用——CPM_WEB_DIST / CPM_CALCULATE_PYTHON / PATH 全指向已删的旧包，
 * 新 sidecar 一启动就「找不到界面文件」。老版本的换包脚本改不了，只能靠新 sidecar 启动最先把这些清掉。
 */
describe('scrubForeignBundleEnv', () => {
  /** /Applications 下新包（在）+ 旧包（已删）的布局；新包里有界面文件与内置 Python。 */
  function bundles() {
    const apps = path.join(tmp, 'Applications');
    const current = path.join(apps, 'CPM-o Desktop.app');
    const resources = path.join(current, 'Contents', 'Resources', 'app');
    fs.mkdirSync(bundledWebDist(resources), { recursive: true });
    fs.writeFileSync(path.join(bundledWebDist(resources), 'index.html'), '<!doctype html>');
    writeExecutable(bundledRuntimePaths(resources).python);
    fs.mkdirSync(bundledRuntimePaths(resources).binDir, { recursive: true });
    const old = path.join(apps, 'CPM Harness.app'); // 换包脚本已删掉，不创建
    const oldResources = path.join(old, 'Contents', 'Resources', 'app');
    return { apps, current, resources, old, oldResources };
  }

  it('当前包根 = resourcesDir 向上第一个 .app；不在 .app 里为 undefined', () => {
    const b = bundles();
    expect(enclosingAppBundle(b.resources)).toBe(b.current);
    expect(enclosingAppBundle(b.current)).toBe(b.current);
    expect(enclosingAppBundle(path.join(tmp, 'repo'))).toBeUndefined();
  });

  it('真机现场：指向已删旧包的产品变量全部删掉，接着按当前包重算（applyBundledRuntime 不再「保留」旧 Python）', () => {
    const b = bundles();
    const env: NodeJS.ProcessEnv = {
      CPM_WEB_DIST: bundledWebDist(b.oldResources),
      CPM_CALCULATE_PYTHON: bundledRuntimePaths(b.oldResources).python,
      CPMO_SOME_PATH: path.join(b.oldResources, 'x'),
      CPM_HARNESS_SOME_PATH: path.join(b.old, 'Contents', 'MacOS', 'cpm-node'),
      PATH: '/usr/bin:/bin',
    };
    const notes = scrubForeignBundleEnv(env, b.resources, { platform: 'darwin' });
    expect(env.CPM_WEB_DIST).toBeUndefined();
    expect(env.CPM_CALCULATE_PYTHON).toBeUndefined();
    expect(env.CPMO_SOME_PATH).toBeUndefined();
    expect(env.CPM_HARNESS_SOME_PATH).toBeUndefined();
    expect(notes).toHaveLength(4);
    expect(notes.join('\n')).toContain(`丢弃继承自另一个安装包（${b.old}）的 CPM_WEB_DIST=`);
    // 下游接着跑：内置 Python 指向当前包，而不是「保留已设置的」旧包路径
    applyBundledRuntime({ platform: 'darwin', resourcesDir: b.resources, env, developerToolsPresent: () => true });
    expect(env.CPM_CALCULATE_PYTHON).toBe(bundledRuntimePaths(b.resources).python);
  });

  it('当前包里的路径保留（含包内嵌套的 helper .app），不在任何 .app 里的绝对路径与非路径值也保留', () => {
    const b = bundles();
    const env: NodeJS.ProcessEnv = {
      CPM_WEB_DIST: bundledWebDist(b.resources),
      CPM_CALCULATE_PYTHON: bundledRuntimePaths(b.resources).python,
      CPM_HELPER: path.join(b.current, 'Contents', 'Frameworks', 'Helper.app', 'Contents', 'MacOS', 'helper'),
      CPM_DATA_DIR: path.join(tmp, 'home', '.cpm-harness', 'data'),
      CPMO_HOME: path.join(tmp, 'home', '.cpm-harness'),
      CPM_DESKTOP_PORT: '46330',
      CPMO_MODE: 'desktop',
      CPM_RELATIVE: 'CPM Harness.app/Contents',
    };
    const before = { ...env };
    expect(scrubForeignBundleEnv(env, b.resources, { platform: 'darwin' })).toEqual([]);
    expect(env).toEqual(before);
  });

  it('壳显式设置的变量与非本产品前缀的变量一律不碰（哪怕值落在另一个 .app 里）', () => {
    const b = bundles();
    const env: NodeJS.ProcessEnv = {
      CPM_DESKTOP: '1',
      CPM_DESKTOP_APP: b.old,
      CPM_DESKTOP_RESOURCES: b.oldResources,
      CPM_DESKTOP_SHELL_PID: '42',
      CPM_DESKTOP_SHELL_FEATURES: 'appearance',
      DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer',
      MY_TOOL: path.join(b.oldResources, 'runtime', 'bin', 'node'),
      XCPM_WEB_DIST: bundledWebDist(b.oldResources),
    };
    const before = { ...env };
    expect(scrubForeignBundleEnv(env, b.resources, { platform: 'darwin' })).toEqual([]);
    expect(env).toEqual(before);
  });

  it('源码运行 / 开发（resourcesDir 不在 .app 里）：什么都不做', () => {
    const b = bundles();
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(bundledWebDist(repo), { recursive: true });
    fs.writeFileSync(path.join(bundledWebDist(repo), 'index.html'), '<!doctype html>');
    const env: NodeJS.ProcessEnv = {
      CPM_WEB_DIST: bundledWebDist(b.oldResources),
      CPM_CALCULATE_PYTHON: bundledRuntimePaths(b.oldResources).python,
      PATH: `${bundledRuntimePaths(b.oldResources).binDir}:/usr/bin`,
    };
    const before = { ...env };
    expect(scrubForeignBundleEnv(env, repo, { platform: 'darwin' })).toEqual([]);
    expect(env).toEqual(before);
  });

  it('PATH：去掉已删的包与本产品新旧名的包（哪怕还在），当前包与仍在的别家包保留、顺序不变', () => {
    const b = bundles();
    const xcode = path.join(tmp, 'Applications', 'Xcode.app');
    fs.mkdirSync(xcode, { recursive: true });
    const mounted = path.join(tmp, 'Volumes', 'CPM-o Desktop', 'CPM-o Desktop.app'); // 没卸载的安装盘里的同名包
    fs.mkdirSync(mounted, { recursive: true });
    const gone = path.join(tmp, 'Applications', 'Gone.app');
    const env: NodeJS.ProcessEnv = {
      PATH: [
        path.join(b.oldResources, 'runtime', 'bin'),
        path.join(b.old, 'Contents', 'MacOS'),
        path.join(b.current, 'Contents', 'MacOS'),
        '/opt/homebrew/bin',
        path.join(xcode, 'Contents', 'Developer', 'usr', 'bin'),
        path.join(gone, 'Contents', 'bin'),
        path.join(mounted, 'Contents', 'MacOS'),
        '/usr/bin',
        bundledRuntimePaths(b.resources).binDir,
      ].join(':'),
    };
    const notes = scrubForeignBundleEnv(env, b.resources, { platform: 'darwin' });
    expect(env.PATH).toBe(
      [
        path.join(b.current, 'Contents', 'MacOS'),
        '/opt/homebrew/bin',
        path.join(xcode, 'Contents', 'Developer', 'usr', 'bin'),
        '/usr/bin',
        bundledRuntimePaths(b.resources).binDir,
      ].join(':'),
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain('PATH 去掉 4 条');
  });

  it('PATH 没有要去掉的条目时原样不动、不出说明行', () => {
    const b = bundles();
    const env: NodeJS.ProcessEnv = { PATH: `/usr/bin::/bin:${path.join(b.current, 'Contents', 'MacOS')}` };
    expect(scrubForeignBundleEnv(env, b.resources, { platform: 'darwin' })).toEqual([]);
    expect(env.PATH).toBe(`/usr/bin::/bin:${path.join(b.current, 'Contents', 'MacOS')}`);
  });

  it('兜底：CPM_WEB_DIST 指向没有 index.html 的目录（不在 .app 里）→ 改用当前包的界面', () => {
    const b = bundles();
    const env: NodeJS.ProcessEnv = { CPM_WEB_DIST: path.join(tmp, 'elsewhere', 'dist') };
    const notes = scrubForeignBundleEnv(env, b.resources, { platform: 'darwin' });
    expect(env.CPM_WEB_DIST).toBe(bundledWebDist(b.resources));
    expect(notes.join('\n')).toContain('下没有 index.html，改用当前安装包的界面');
  });

  it('兜底不越权：CPM_WEB_DIST 自己有 index.html、或当前包也没有界面文件时不改（后者照常 fatal 报安装包不完整）', () => {
    const b = bundles();
    const custom = path.join(tmp, 'custom', 'dist');
    fs.mkdirSync(custom, { recursive: true });
    fs.writeFileSync(path.join(custom, 'index.html'), '<!doctype html>');
    const ok: NodeJS.ProcessEnv = { CPM_WEB_DIST: custom };
    expect(scrubForeignBundleEnv(ok, b.resources, { platform: 'darwin' })).toEqual([]);
    expect(ok.CPM_WEB_DIST).toBe(custom);

    fs.rmSync(path.join(bundledWebDist(b.resources), 'index.html'));
    const missing: NodeJS.ProcessEnv = { CPM_WEB_DIST: path.join(tmp, 'elsewhere', 'dist') };
    expect(scrubForeignBundleEnv(missing, b.resources, { platform: 'darwin' })).toEqual([]);
    expect(missing.CPM_WEB_DIST).toBe(path.join(tmp, 'elsewhere', 'dist'));
  });
});

describe('多平台（Linux / Windows）', () => {
  it('Windows 布局：内置 Python 是 runtime\\python\\python.exe（没有 bin/）；其余平台 runtime/python/bin/python3', () => {
    expect(bundledRuntimePaths('C:\\CPM\\resources\\app', 'win32')).toEqual({
      binDir: 'C:\\CPM\\resources\\app\\runtime\\bin',
      python: 'C:\\CPM\\resources\\app\\runtime\\python\\python.exe',
      modelsDir: 'C:\\CPM\\resources\\app\\models',
    });
    expect(bundledRuntimePaths('/opt/cpm-harness/resources/app', 'linux')).toEqual({
      binDir: '/opt/cpm-harness/resources/app/runtime/bin',
      python: '/opt/cpm-harness/resources/app/runtime/python/bin/python3',
      modelsDir: '/opt/cpm-harness/resources/app/models',
    });
  });

  it('Windows 的 PATH 用 ; 拼、去重不分大小写', () => {
    expect(withBundledBin('C:\\Windows;C:\\CPM\\RUNTIME\\BIN;C:\\Tools', 'C:\\CPM\\runtime\\bin', undefined, 'win32')).toBe(
      'C:\\Windows;C:\\Tools;C:\\CPM\\runtime\\bin',
    );
    expect(withBundledBin(undefined, 'C:\\CPM\\runtime\\bin', undefined, 'win32')).toBe('C:\\CPM\\runtime\\bin');
  });

  it('Linux：没有 macOS 的 python3 安装桩——哪怕 /usr/bin/python3 在、也不探测命令行工具，runtime/bin 只追加到末尾', () => {
    const resources = fakePayload();
    const stub = path.join(tmp, 'usr', 'bin', 'python3');
    writeExecutable(stub);
    const env: NodeJS.ProcessEnv = { PATH: `${path.dirname(stub)}:/bin` };
    let probed = false;
    const r = applyBundledRuntime({
      platform: 'linux',
      resourcesDir: resources,
      env,
      systemPythonStub: stub,
      developerToolsPresent: () => {
        probed = true;
        return false;
      },
    });
    expect(probed).toBe(false);
    expect(env.PATH).toBe(`${path.dirname(stub)}:/bin:${r.binDir}`);
    expect(env.CPM_CALCULATE_PYTHON).toBe(bundledRuntimePaths(resources, 'linux').python);
  });

  it('Linux / Windows：不在 .app 里、也没有改名换包，scrubForeignBundleEnv 什么都不做（哪怕路径里碰巧有 .app）', () => {
    const resources = path.join(tmp, 'Old.app', 'Contents', 'Resources', 'app');
    const env: NodeJS.ProcessEnv = { CPM_WEB_DIST: path.join(tmp, 'CPM Harness.app', 'x'), PATH: `${path.join(tmp, 'CPM Harness.app', 'bin')}:/usr/bin` };
    const before = { ...env };
    expect(scrubForeignBundleEnv(env, resources, { platform: 'linux' })).toEqual([]);
    expect(scrubForeignBundleEnv(env, resources, { platform: 'win32' })).toEqual([]);
    expect(env).toEqual(before);
  });
});
