/**
 * cua-helper 客户端单测（真起 Swift helper 进程，但全程 dryRun——绝不在开发机桌面上点击 / 打字）。
 * 非 macOS 或 helper 没编译（bash desktop/cua-helper/build.sh）时整组跳过。
 */
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CuaHelperClient, resolveHelperBinPath } from '../src/plugins/cua/helper-client';

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const binPath = path.join(repoRoot, 'desktop', 'cua-helper', 'bin', 'cua-helper');
const available = process.platform === 'darwin' && existsSync(binPath);

interface AppInfo {
  name: string;
  bundle_id: string;
  path: string;
}

describe.skipIf(!available)('CuaHelperClient (dry run)', () => {
  const logs: string[] = [];
  const client = new CuaHelperClient({ binPath, dryRun: true, log: (m) => logs.push(m) });

  beforeAll(async () => {
    await client.start();
  }, 10_000);

  afterAll(async () => {
    await client.stop();
  });

  it('resolves the repo binary path', () => {
    expect(resolveHelperBinPath(repoRoot)).toBeDefined();
  });

  it('ping', async () => {
    expect(client.running).toBe(true);
    const r = await client.request<{ pong: boolean }>('ping');
    expect(r.result.pong).toBe(true);
    expect(typeof r.ms).toBe('number');
    expect(r.rttMs).toBeGreaterThanOrEqual(0);
  });

  it('permissions returns booleans', async () => {
    const r = await client.request<{ accessibility: boolean }>('permissions');
    expect(typeof r.result.accessibility).toBe('boolean');
  });

  it('app.list includes Finder / 访达', async () => {
    const r = await client.request<AppInfo[]>('app.list');
    expect(r.result.length).toBeGreaterThan(0);
    expect(r.result.some((a) => a.bundle_id === 'com.apple.finder' && (a.name === 'Finder' || a.name === '访达'))).toBe(true);
  });

  it('app.open dry resolves 访达 / Finder and the 浏览器 alias', async () => {
    for (const name of ['访达', 'Finder']) {
      const r = await client.request<{ dry: boolean; resolved: AppInfo }>('app.open', { name });
      expect(r.result.dry).toBe(true);
      expect(r.result.resolved.bundle_id).toBe('com.apple.finder');
    }
    const browser = await client.request<{ dry: boolean; resolved: AppInfo }>('app.open', { name: '浏览器' });
    expect(browser.result.dry).toBe(true);
    expect(browser.result.resolved.path.endsWith('.app')).toBe(true);
    expect(browser.result.resolved.bundle_id).not.toBe('');
  });

  it('app.open unknown → app_not_found with suggestions', async () => {
    await expect(client.request('app.open', { name: 'zz-no-such-app-zz' })).rejects.toThrow(/^app_not_found: .*did you mean/);
  });

  it('key.press parses cmd+shift+t and rejects cmd+nonsense', async () => {
    const r = await client.request<{ dry: boolean; key: string; keycode: number; modifiers: string[] }>('key.press', {
      keys: 'cmd+shift+t',
    });
    expect(r.result.dry).toBe(true);
    expect(r.result.key).toBe('t');
    expect(r.result.keycode).toBe(17);
    expect(r.result.modifiers).toEqual(['cmd', 'shift']);
    await expect(client.request('key.press', { keys: 'cmd+nonsense' })).rejects.toThrow(/^bad_args: /);
  });

  it('key.type dry counts chunks without typing', async () => {
    const text = '你好，世界！这是一个用于测试分块输入的中文句子 hello';
    const r = await client.request<{ dry: boolean; chars: number; chunks: number }>('key.type', { text });
    expect(r.result.dry).toBe(true);
    expect(r.result.chars).toBe(text.length);
    expect(r.result.chunks).toBe(Math.ceil(text.length / 20));
  });

  it('volume.set dry', async () => {
    const r = await client.request<{ dry: boolean; amount: number }>('volume.set', { amount: 35 });
    expect(r.result).toMatchObject({ dry: true, amount: 35 });
    await expect(client.request('volume.set', { amount: 300 })).rejects.toThrow(/^bad_args: /);
  });

  it('file.copy dry resolves the file and flags images, without touching the clipboard', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cua-file-copy-'));
    const file = path.join(dir, 'pic.png');
    writeFileSync(file, Buffer.from('89504e470d0a1a0a', 'hex'));
    const r = await client.request<{ dry: boolean; path: string; image: boolean }>('file.copy', { name: file });
    expect(r.result).toMatchObject({ dry: true, path: file, image: true });
    const text = path.join(dir, 'note.txt');
    writeFileSync(text, 'hi');
    const t = await client.request<{ image: boolean }>('file.copy', { name: text });
    expect(t.result.image).toBe(false);
    await expect(client.request('file.copy', { name: path.join(dir, 'missing.png') })).rejects.toThrow(/^file_not_found: /);
  });

  it('unknown op → unknown_op', async () => {
    await expect(client.request('no.such.op')).rejects.toThrow(/^unknown_op: /);
  });

  it('per-request timeout rejects, and the helper keeps serving afterwards', async () => {
    await expect(client.request('wait', { ms: 2000 }, { timeoutMs: 200 })).rejects.toThrow(/^timeout: /);
    // 串行队列：等前面那个 wait 结束后的下一个请求照常返回
    const r = await client.request<{ pong: boolean }>('ping', {}, { timeoutMs: 4000 });
    expect(r.result.pong).toBe(true);
  });

  it('observe returns a snapshot or the dry accessibility descriptor', async () => {
    const perm = await client.request<{ accessibility: boolean }>('permissions');
    const r = await client.request<Record<string, unknown>>('observe', { max_elements: 40 });
    if (perm.result.accessibility) {
      expect(Array.isArray(r.result.elements)).toBe(true);
      expect(r.result.app).toBeDefined();
    } else {
      expect(r.result).toMatchObject({ dry: true, requires: ['accessibility'], accessibility: false });
    }
  });

  it('ui.press on an unknown id fails without side effects', async () => {
    // 报错里必须是元素 id 本身（曾被信封里的请求序号覆盖成数字）
    await expect(client.request('ui.press', { id: 'e99999' })).rejects.toThrow(/^element_not_found: e99999 /);
  });

  it('ui.press resolves the element id from the last observe, not the request id', async () => {
    const perm = await client.request<{ accessibility: boolean }>('permissions');
    if (!perm.result.accessibility) return; // 没有辅助功能权限的环境跳过
    const snap = await client.request<{ elements: Array<{ id: string }> }>('observe', { max_elements: 40 });
    const target = snap.result.elements.at(-1);
    if (target === undefined) return;
    const r = await client.request<{ element?: { id?: string } }>('ui.press', { id: target.id });
    expect(r.result.element?.id).toBe(target.id);
  });

  it('per-request dry flag on a non-dry client', async () => {
    const live = new CuaHelperClient({ binPath });
    await live.start();
    try {
      const r = await live.request<{ dry: boolean; keycode: number }>('key.press', { keys: 'esc' }, { dry: true });
      expect(r.result).toMatchObject({ dry: true, keycode: 53 });
      // 非 dry 下 observe 缺权限要报 no_accessibility（有权限则正常返回）
      const perm = await live.request<{ accessibility: boolean }>('permissions');
      if (!perm.result.accessibility) {
        await expect(live.request('observe')).rejects.toThrow(/^no_accessibility: /);
      }
    } finally {
      await live.stop();
    }
    expect(live.running).toBe(false);
  });

  it('auto-restarts once after an unexpected exit, rejecting pending requests', async () => {
    const c = new CuaHelperClient({ binPath, dryRun: true });
    await c.start();
    try {
      const pid1 = c.pid;
      expect(pid1).toBeDefined();
      const pendingWait = c.request('wait', { ms: 3000 }, { timeoutMs: 4000 });
      await new Promise((r) => setTimeout(r, 50));
      process.kill(pid1!, 'SIGKILL');
      await expect(pendingWait).rejects.toThrow(/^helper_exited/);
      const deadline = Date.now() + 5000;
      while (!c.running && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      expect(c.running).toBe(true);
      expect(c.pid).not.toBe(pid1);
      const r = await c.request<{ pong: boolean }>('ping');
      expect(r.result.pong).toBe(true);
    } finally {
      await c.stop();
    }
  }, 10_000);
});
