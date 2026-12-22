/**
 * 多平台（darwin-arm64 / darwin-amd64 / linux-amd64 / windows-amd64）的 sidecar 适配：
 * - depot 渠道名（Go 风格 GOOS-GOARCH）与 app-version.json 渠道优先；
 * - 「下载」目录（Linux 按 XDG user-dirs）；
 * - desktop.ts 的 PATH 拼接 / 登录 shell / calculate 的 python 选择按平台；
 * - desktop-open.ts「交给系统打开」：macOS open 的失败分类、detached 启动器的三种结局（真起子进程，不碰任何 GUI）。
 * 平台一律注入，不随跑测试的机器变。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defaultDownloadsDir, depotChannel, isDepotChannel, loadVersionInfo, normalizeDepotChannel } from '../src/app-info';
import { composePath, readLoginShellPath } from '../src/desktop';
import { createSystemOpener, launchDetached, windowsSelectArgument } from '../src/desktop-open';
import { whichSync } from '../src/routes-health';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-multiplatform-'));
  tempDirs.push(dir);
  return dir;
}

describe('depot 渠道名', () => {
  it('Node 的 platform/arch → GOOS-GOARCH：x64→amd64、ia32→386、win32→windows；darwin-arm64 原样', () => {
    expect(depotChannel('darwin', 'arm64')).toBe('darwin-arm64');
    expect(depotChannel('darwin', 'x64')).toBe('darwin-amd64');
    expect(depotChannel('linux', 'x64')).toBe('linux-amd64');
    expect(depotChannel('linux', 'arm64')).toBe('linux-arm64');
    expect(depotChannel('win32', 'x64')).toBe('windows-amd64');
    expect(depotChannel('win32', 'ia32')).toBe('windows-386');
    expect(depotChannel('win32', 'arm64')).toBe('windows-arm64');
  });

  it('isDepotChannel：只认 <os>-<arch> 小写字母数字（source / 路径穿越 / 大写都不算）', () => {
    expect(isDepotChannel('linux-amd64')).toBe(true);
    expect(isDepotChannel('source')).toBe(false);
    expect(isDepotChannel('../x-y')).toBe(false);
    expect(isDepotChannel('Darwin-ARM64')).toBe(false);
    expect(isDepotChannel(undefined)).toBe(false);
  });

  it('app-version.json 的 channel（构建写入）优先；缺省或形状不对时按本机推导（不再拼 darwin-x64 这类 depot 上没有的名字）', () => {
    const dir = tempDir();
    const write = (record: Record<string, unknown>): void =>
      fs.writeFileSync(path.join(dir, 'app-version.json'), JSON.stringify({ product: 'cpm-harness', version: '0.3.0', ...record }));
    write({ channel: 'windows-amd64' });
    expect(loadVersionInfo({ resourcesDir: dir }).channel).toBe('windows-amd64');
    write({});
    expect(loadVersionInfo({ resourcesDir: dir }).channel).toBe(depotChannel());
    // 误写成 Node 风格的顺手映射成 Go 风格；形状不对的回落本机推导
    write({ channel: 'win32-x64 ' });
    expect(loadVersionInfo({ resourcesDir: dir }).channel).toBe('windows-amd64');
    write({ channel: '../evil' });
    expect(loadVersionInfo({ resourcesDir: dir }).channel).toBe(depotChannel());
  });

  it('normalizeDepotChannel：Go 风格原样、Node 风格映射、其余 undefined', () => {
    expect(normalizeDepotChannel('darwin-arm64')).toBe('darwin-arm64');
    expect(normalizeDepotChannel('darwin-x64')).toBe('darwin-amd64');
    expect(normalizeDepotChannel('linux-amd64')).toBe('linux-amd64');
    expect(normalizeDepotChannel('source')).toBeUndefined();
    expect(normalizeDepotChannel(42)).toBeUndefined();
  });
});

describe('「下载」目录', () => {
  const home = '/home/u';
  it('macOS / Windows：~/Downloads（不读 XDG）', () => {
    expect(defaultDownloadsDir({ XDG_DOWNLOAD_DIR: '/x' }, { platform: 'darwin', homedir: home })).toBe('/home/u/Downloads');
    expect(defaultDownloadsDir({}, { platform: 'win32', homedir: home })).toBe(path.join(home, 'Downloads'));
  });

  it('Linux：XDG_DOWNLOAD_DIR 环境变量 → user-dirs.dirs（$HOME/下载）→ ~/Downloads', () => {
    expect(defaultDownloadsDir({ XDG_DOWNLOAD_DIR: '/data/dl' }, { platform: 'linux', homedir: home, readFile: () => undefined })).toBe('/data/dl');
    const userDirs = '# xdg-user-dirs\nXDG_DESKTOP_DIR="$HOME/桌面"\nXDG_DOWNLOAD_DIR="$HOME/下载"\n';
    expect(
      defaultDownloadsDir({}, { platform: 'linux', homedir: home, readFile: (file) => (file === '/home/u/.config/user-dirs.dirs' ? userDirs : undefined) }),
    ).toBe('/home/u/下载');
    expect(defaultDownloadsDir({ XDG_CONFIG_HOME: '/cfg' }, { platform: 'linux', homedir: home, readFile: (file) => (file === '/cfg/user-dirs.dirs' ? 'XDG_DOWNLOAD_DIR="/mnt/dl"' : undefined) })).toBe(
      '/mnt/dl',
    );
    expect(defaultDownloadsDir({}, { platform: 'linux', homedir: home, readFile: () => undefined })).toBe('/home/u/Downloads');
    expect(defaultDownloadsDir({}, { platform: 'linux', homedir: home, readFile: () => 'XDG_DOWNLOAD_DIR="$HOME"' })).toBe('/home/u/Downloads');
    expect(defaultDownloadsDir({}, { platform: 'linux', homedir: home, readFile: () => 'XDG_DOWNLOAD_DIR="relative"' })).toBe('/home/u/Downloads');
  });
});

describe('desktop.ts：PATH 与登录 shell 按平台', () => {
  it('macOS：: 分隔 + homebrew 兜底目录', () => {
    const value = composePath({ execDir: '/App/MacOS', loginPath: '/a:/b', currentPath: '/b:/c', platform: 'darwin' });
    expect(value.split(':').slice(0, 4)).toEqual(['/App/MacOS', '/a', '/b', '/c']);
    expect(value.split(':')).toContain('/opt/homebrew/bin');
  });

  it('Linux：: 分隔、不补 homebrew、补 /snap/bin', () => {
    const parts = composePath({ execDir: '/opt/cpm', currentPath: '/usr/bin:/bin', platform: 'linux' }).split(':');
    expect(parts[0]).toBe('/opt/cpm');
    expect(parts).not.toContain('/opt/homebrew/bin');
    expect(parts).toContain('/snap/bin');
  });

  it('Windows：; 分隔、不补兜底目录、去重不分大小写（C:\\ 盘符里的冒号不再被拆开）', () => {
    expect(
      composePath({ execDir: 'C:\\CPM', currentPath: 'C:\\Windows\\system32;c:\\cpm;C:\\Tools', platform: 'win32' }),
    ).toBe('C:\\CPM;C:\\Windows\\system32;C:\\Tools');
  });

  it('Windows 不读登录 shell（直接 undefined，不起子进程）', async () => {
    await expect(readLoginShellPath('/bin/zsh', 'win32')).resolves.toBeUndefined();
  });
});

describe('desktop-open：交给系统打开', () => {
  it('macOS open：退出码 0 = 成功；spawn 不起来（code -1 + ENOENT）= opener_unavailable；其余非 0 = opener_failed', async () => {
    const calls: Array<readonly string[]> = [];
    const okOpener = createSystemOpener({
      platform: 'darwin',
      run: async (_command, args) => {
        calls.push(args);
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    expect(await okOpener('reveal', '/x/a.txt')).toEqual({ ok: true });
    expect(await okOpener('url', 'https://e.example')).toEqual({ ok: true });
    expect(calls).toEqual([['-R', '/x/a.txt'], ['https://e.example']]);
    const missing = createSystemOpener({ platform: 'darwin', run: async () => ({ code: -1, stdout: '', stderr: 'spawn open ENOENT' }) });
    expect(await missing('path', '/x')).toMatchObject({ ok: false, code: 'app.opener_unavailable' });
    const failing = createSystemOpener({ platform: 'darwin', run: async () => ({ code: 1, stdout: '', stderr: 'nope' }) });
    expect(await failing('path', '/x')).toMatchObject({ ok: false, code: 'app.opener_failed' });
    const throwing = createSystemOpener({
      platform: 'darwin',
      run: async () => {
        throw new Error('boom');
      },
    });
    expect(await throwing('path', '/x')).toMatchObject({ ok: false, code: 'app.opener_failed' });
  });

  it('Windows /select 参数：explorer 自己解析逗号后的引号', () => {
    expect(windowsSelectArgument('C:\\Users\\a b\\Downloads\\x.exe')).toBe('/select,"C:\\Users\\a b\\Downloads\\x.exe"');
  });

  it('launchDetached：命令不存在 → spawn-error ENOENT（不抛）', async () => {
    const outcome = await launchDetached(path.join(tempDir(), 'no-such-opener'), []);
    expect(outcome).toMatchObject({ kind: 'spawn-error', errno: 'ENOENT' });
  });

  it('launchDetached：限时内退出 → exited + 退出码；超时还在跑 → running 并放手（不杀）', async () => {
    expect(await launchDetached(process.execPath, ['-e', 'process.exit(4)'], { graceMs: 10_000 })).toEqual({ kind: 'exited', code: 4, signal: null });
    const marker = path.join(tempDir(), 'still-running');
    const outcome = await launchDetached(
      process.execPath,
      ['-e', `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ok'), 600)`],
      { graceMs: 100 },
    );
    expect(outcome).toEqual({ kind: 'running' });
    // 放手后它照样跑完（没被杀）
    for (let attempt = 0; attempt < 50 && !fs.existsSync(marker); attempt++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fs.readFileSync(marker, 'utf8')).toBe('ok');
  });
});

describe('体检里的 whichSync（agent-runner 未接线时的兜底）', () => {
  it('Windows：按 PATHEXT 找 claude.cmd、PATH 用 ; 拆、不看执行位；POSIX 照旧要执行位', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'claude.CMD'), '@echo off\r\n');
    // 扩展名大小写随 PATHEXT（Windows 文件系统不分大小写，比较时统一小写）
    expect(whichSync('claude', { PATH: `C:\\nowhere;${dir}`, PATHEXT: '.EXE;.CMD' }, 'win32')?.toLowerCase()).toBe(path.join(dir, 'claude.cmd').toLowerCase());
    expect(whichSync('claude', { PATH: dir }, 'win32')?.toLowerCase()).toBe(path.join(dir, 'claude.cmd').toLowerCase()); // 缺省 PATHEXT
    expect(whichSync('claude', { PATH: dir }, 'linux')).toBeUndefined();
    fs.writeFileSync(path.join(dir, 'tool'), '#!/bin/sh\n', { mode: 0o755 });
    expect(whichSync('tool', { PATH: `/nowhere:${dir}` }, 'linux')).toBe(path.join(dir, 'tool'));
  });
});
