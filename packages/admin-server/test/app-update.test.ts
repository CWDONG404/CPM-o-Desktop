/**
 * 版本检查与更新下载（app-update.ts）：semver 比较、latest.json 解析与相对 URL、403=暂无发布、
 * 缓存/强制刷新、超时、下载 sha256 校验（本地 http server 模拟 depot，不打真网）。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MSG_NO_UPDATE_SOURCE,
  UpdateConflictError,
  UpdateService,
  compareSemver,
  downloadFileName,
  isNewerVersion,
  latestManifestUrl,
  sanitizeFileName,
  parseLatestManifest,
  parseSemver,
} from '../src/app-update';

interface FakeDepot {
  base: string;
  hits: Map<string, number>;
  /** 按路径覆盖响应（status/body）；缺省 404。 */
  routes: Map<string, { status: number; body: Buffer | string; hang?: boolean }>;
}

const servers: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function fakeDepot(): Promise<FakeDepot> {
  const depot: FakeDepot = { base: '', hits: new Map(), routes: new Map() };
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname;
    depot.hits.set(pathname, (depot.hits.get(pathname) ?? 0) + 1);
    const route = depot.routes.get(pathname);
    if (route?.hang === true) return; // 永不响应（超时用）
    if (route === undefined) {
      res.writeHead(404).end();
      return;
    }
    const body = typeof route.body === 'string' ? Buffer.from(route.body) : route.body;
    res.writeHead(route.status, { 'content-length': body.length }).end(body);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  depot.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/depot/release`;
  return depot;
}

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-update-test-'));
  tempDirs.push(dir);
  return dir;
}

const LATEST_PATH = '/depot/release/cpm-harness/darwin-arm64/latest.json';

function publish(depot: FakeDepot, version: string, payload: Buffer, overrides: Record<string, unknown> = {}): string {
  const fileName = `CPM Harness-${version}-darwin-arm64.dmg`;
  depot.routes.set(`/depot/release/cpm-harness/darwin-arm64/${encodeURIComponent(fileName)}`, { status: 200, body: payload });
  depot.routes.set(LATEST_PATH, {
    status: 200,
    body: JSON.stringify({
      version,
      pubDate: '2026-09-28T12:00:00+08:00',
      url: encodeURIComponent(fileName),
      size: payload.length,
      sha256: createHash('sha256').update(payload).digest('hex'),
      notes: `v${version} 更新说明`,
      ...overrides,
    }),
  });
  return fileName;
}

function service(depot: FakeDepot, options: Partial<ConstructorParameters<typeof UpdateService>[0]> = {}): UpdateService {
  return new UpdateService({
    currentVersion: '0.1.0',
    base: depot.base,
    downloadsDir: tempDir(),
    platform: 'darwin',
    arch: 'arm64',
    ...options,
  });
}

describe('semver 比较', () => {
  it('x.y.z 与 v 前缀、预发布后缀', () => {
    expect(parseSemver('v1.2.3')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] });
    expect(parseSemver('1.2')).toBeUndefined();
    expect(parseSemver('latest')).toBeUndefined();
    expect(compareSemver('0.1.0', '0.1.1')).toBeLessThan(0);
    expect(compareSemver('v1.2.3', '1.2.3')).toBe(0);
    expect(compareSemver('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareSemver('1.0.0-beta', '1.0.0')).toBeLessThan(0);
    expect(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.beta')).toBeLessThan(0);
    expect(compareSemver('1.0.0-2', '1.0.0-10')).toBeLessThan(0);
    expect(compareSemver('1.0.0-rc.1', '1.0.0-rc.1.1')).toBeLessThan(0);
    expect(compareSemver('1.0.0+build.9', '1.0.0')).toBe(0);
    expect(compareSemver('x', '1.0.0')).toBeUndefined();
  });

  it('只有 latest 严格更新才算有新版（回滚/同版/无法解析都不提示）', () => {
    expect(isNewerVersion('0.1.1', '0.1.0')).toBe(true);
    expect(isNewerVersion('v0.2.0', '0.1.9')).toBe(true);
    expect(isNewerVersion('0.1.0', '0.1.0')).toBe(false);
    expect(isNewerVersion('0.0.9', '0.1.0')).toBe(false);
    expect(isNewerVersion('0.1.1-beta.1', '0.1.1')).toBe(false);
    expect(isNewerVersion('garbage', '0.1.0')).toBe(false);
  });
});

describe('latest.json 解析', () => {
  const latestUrl = 'https://depot.example/depot/release/cpm-harness/darwin-arm64/latest.json?t=123';

  it('url 是同目录文件名 → 转绝对地址（去掉 ?t= 缓存参数）', () => {
    const sha = 'A'.repeat(64);
    const parsed = parseLatestManifest(
      { version: 'v0.1.1', pubDate: '2026-09-28', url: 'CPM%20Harness-0.1.1.dmg', size: 123, sha256: sha, notes: '修复若干问题' },
      latestUrl,
    );
    expect(parsed).toEqual({
      version: 'v0.1.1',
      pubDate: '2026-09-28',
      notes: '修复若干问题',
      size: 123,
      sha256: 'a'.repeat(64),
      url: 'https://depot.example/depot/release/cpm-harness/darwin-arm64/CPM%20Harness-0.1.1.dmg',
    });
  });

  it('绝对 url 原样保留；别名字段（pub_date/releaseNotes/checksum）可识别', () => {
    const parsed = parseLatestManifest(
      { version: '1.0.0', url: 'https://cdn.example/x.dmg', pub_date: 'd', releaseNotes: 'n', checksum: `sha256:${'b'.repeat(64)}`, size: '42' },
      latestUrl,
    );
    expect(parsed.url).toBe('https://cdn.example/x.dmg');
    expect(parsed.pubDate).toBe('d');
    expect(parsed.notes).toBe('n');
    expect(parsed.sha256).toBe('b'.repeat(64));
    expect(parsed.size).toBe(42);
  });

  it('非法清单抛错：版本号无法识别 / 缺 url / sha256 格式错 / 非 http 协议', () => {
    expect(() => parseLatestManifest({ version: 'latest', url: 'a.dmg' }, latestUrl)).toThrow(/版本号/);
    expect(() => parseLatestManifest({ version: '1.0.0' }, latestUrl)).toThrow(/url/);
    expect(() => parseLatestManifest({ version: '1.0.0', url: 'a.dmg', sha256: 'xyz' }, latestUrl)).toThrow(/sha256/);
    expect(() => parseLatestManifest({ version: '1.0.0', url: 'file:///etc/passwd' }, latestUrl)).toThrow(/协议/);
    expect(() => parseLatestManifest([], latestUrl)).toThrow();
  });

  it('清单地址与落盘文件名', () => {
    expect(latestManifestUrl('https://d.example/depot/release/', 'darwin-arm64', 9)).toBe(
      'https://d.example/depot/release/cpm-harness/darwin-arm64/latest.json?t=9',
    );
    expect(latestManifestUrl('https://d.example/depot/release', 'windows-amd64', 9)).toBe(
      'https://d.example/depot/release/cpm-harness/windows-amd64/latest.json?t=9',
    );
    expect(downloadFileName('https://d.example/a/CPM%20Harness-0.1.1.dmg', '0.1.1')).toBe('CPM Harness-0.1.1.dmg');
    expect(downloadFileName('https://d.example/a/..%2F..%2Fevil.dmg', '0.1.1')).toBe('_.._evil.dmg');
    expect(downloadFileName('https://d.example/', 'v0.1.1')).toBe('cpm-harness-0.1.1.dmg');
  });

  it('落盘文件名：取不到时按渠道给扩展名（不写死 .dmg）；清单里的文件名照用', () => {
    expect(downloadFileName('https://d.example/', '0.2.0', 'darwin-amd64')).toBe('cpm-harness-0.2.0.dmg');
    expect(downloadFileName('https://d.example/', '0.2.0', 'windows-amd64')).toBe('cpm-harness-0.2.0.exe');
    expect(downloadFileName('https://d.example/', '0.2.0', 'linux-amd64')).toBe('cpm-harness-0.2.0.tar.gz');
    expect(downloadFileName('https://d.example/', '0.2.0', 'freebsd-amd64')).toBe('cpm-harness-0.2.0');
    expect(downloadFileName('https://d.example/a/cpm-harness-0.2.0-windows-amd64-setup.exe', '0.2.0', 'windows-amd64')).toBe(
      'cpm-harness-0.2.0-windows-amd64-setup.exe',
    );
  });

  it('文件名消毒：Windows 不允许的字符换成 _、去掉结尾的点（各平台一个口径）', () => {
    expect(sanitizeFileName('a<b>c:"d"|e?f*.txt')).toBe('a_b_c__d__e_f_.txt');
    expect(sanitizeFileName('report.md...')).toBe('report.md');
    expect(sanitizeFileName('..hidden')).toBe('hidden');
    expect(sanitizeFileName('普通 文件 (1).zip')).toBe('普通 文件 (1).zip');
  });
});

describe('UpdateService.check', () => {
  it('没有配置更新源（base 空）→ 如实回「没有配置更新源」，一个请求都不发', async () => {
    const depot = await fakeDepot();
    const svc = service(depot, { base: '' });
    const result = await svc.check();
    expect(result).toMatchObject({ current: '0.1.0', latest: null, hasUpdate: false, source: '' });
    expect(result.error).toBe(MSG_NO_UPDATE_SOURCE);
    expect([...depot.hits.values()].reduce((a, b) => a + b, 0)).toBe(0);
    // 下载同一条守卫：不会去拼一个相对 URL 再撞 fetch 的「Failed to parse URL」
    await expect(svc.startDownload()).rejects.toThrow(MSG_NO_UPDATE_SOURCE);
  });

  it('depot 回 403（对象不存在）→ 暂无发布，不算错误', async () => {
    const depot = await fakeDepot();
    depot.routes.set(LATEST_PATH, { status: 403, body: '<Error><Code>AccessDenied</Code></Error>' });
    const result = await service(depot).check();
    expect(result).toMatchObject({ current: '0.1.0', latest: null, hasUpdate: false });
    expect(result.error).toBeUndefined();
    expect(result.source).toContain('/cpm-harness/darwin-arm64/latest.json?t=');
  });

  it('渠道：Go 风格 GOOS-GOARCH——Intel Mac 请求 darwin-amd64（不是 darwin-x64）、Windows 请求 windows-amd64；构建写的 channel 优先', async () => {
    const depot = await fakeDepot();
    expect((await service(depot, { platform: 'darwin', arch: 'x64' }).check()).source).toContain('/cpm-harness/darwin-amd64/latest.json?t=');
    expect((await service(depot, { platform: 'win32', arch: 'x64' }).check()).source).toContain('/cpm-harness/windows-amd64/latest.json?t=');
    expect((await service(depot, { platform: 'linux', arch: 'arm64' }).check()).source).toContain('/cpm-harness/linux-arm64/latest.json?t=');
    // app-version.json 的 channel（构建脚本写入）优先于本机推导
    expect((await service(depot, { channel: 'linux-amd64', platform: 'darwin', arch: 'arm64' }).check()).source).toContain(
      '/cpm-harness/linux-amd64/latest.json?t=',
    );
    // 源码运行的 'source'、形状不对的值不拿去拼 URL：回落本机推导
    expect(service(depot, { channel: 'source', platform: 'darwin', arch: 'x64' }).channel).toBe('darwin-amd64');
    expect(service(depot, { channel: '../evil', platform: 'win32', arch: 'x64' }).channel).toBe('windows-amd64');
  });

  it('404 同样按暂无发布；500 报错误', async () => {
    const depot = await fakeDepot();
    expect((await service(depot).check()).error).toBeUndefined();
    depot.routes.set(LATEST_PATH, { status: 500, body: 'boom' });
    expect((await service(depot).check()).error).toContain('HTTP 500');
    depot.routes.set(LATEST_PATH, { status: 200, body: '{not json' });
    expect((await service(depot).check()).error).toContain('JSON');
  });

  it('有新版：hasUpdate=true，下载地址按清单目录转成绝对地址；同版不提示', async () => {
    const depot = await fakeDepot();
    const fileName = publish(depot, '0.1.1', Buffer.from('dmg-bytes'));
    const result = await service(depot).check();
    expect(result.hasUpdate).toBe(true);
    expect(result.latest?.version).toBe('0.1.1');
    expect(result.latest?.url).toBe(`${depot.base}/cpm-harness/darwin-arm64/${encodeURIComponent(fileName)}`);
    expect((await service(depot, { currentVersion: '0.1.1' }).check()).hasUpdate).toBe(false);
  });

  it('结果缓存 10 分钟（force 跳过缓存）；并发检查合并成一次请求', async () => {
    const depot = await fakeDepot();
    publish(depot, '0.2.0', Buffer.from('x'));
    let now = 1_000_000;
    const svc = service(depot, { now: () => now });
    await Promise.all([svc.check(), svc.check(), svc.check()]);
    expect(depot.hits.get(LATEST_PATH)).toBe(1);
    now += 9 * 60_000;
    await svc.check();
    expect(depot.hits.get(LATEST_PATH)).toBe(1);
    await svc.check(true);
    expect(depot.hits.get(LATEST_PATH)).toBe(2);
    now += 11 * 60_000;
    await svc.check();
    expect(depot.hits.get(LATEST_PATH)).toBe(3);
  });

  it('更新源不响应 → 超时错误（不抛）', async () => {
    const depot = await fakeDepot();
    depot.routes.set(LATEST_PATH, { status: 200, body: '', hang: true });
    const result = await service(depot, { timeoutMs: 200 }).check();
    expect(result.latest).toBeNull();
    expect(result.error).toContain('超时');
  });
});

describe('UpdateService 下载与 sha256 校验', () => {
  async function waitSettled(svc: UpdateService): Promise<void> {
    await svc.settle();
  }

  it('sha 匹配：先写 .part 再改名，状态 ready，进度=总大小', async () => {
    const depot = await fakeDepot();
    const payload = Buffer.alloc(256 * 1024, 7);
    const fileName = publish(depot, '0.1.1', payload);
    const downloadsDir = tempDir();
    const svc = service(depot, { downloadsDir });
    const first = await svc.startDownload();
    expect(['downloading', 'verifying', 'ready']).toContain(first.state);
    await waitSettled(svc);
    const status = svc.status();
    expect(status).toMatchObject({ state: 'ready', version: '0.1.1', received: payload.length, total: payload.length, error: null });
    expect(status.file).toBe(path.join(downloadsDir, fileName));
    expect(fs.readFileSync(status.file!)).toEqual(payload);
    expect(fs.existsSync(`${status.file!}.part`)).toBe(false);
    expect(svc.readyDownload()).toEqual({ file: status.file, version: '0.1.1' });
    // 用户把安装包从「下载」里删了 → 状态退回 idle（界面重新给「下载更新」）
    fs.rmSync(status.file!);
    expect(svc.status().state).toBe('idle');
    expect(svc.readyDownload()).toBeUndefined();
  });

  it('sha 不符：状态 error、删除半成品，不留目标文件', async () => {
    const depot = await fakeDepot();
    const fileName = publish(depot, '0.1.1', Buffer.from('real'), { sha256: 'c'.repeat(64) });
    const downloadsDir = tempDir();
    const svc = service(depot, { downloadsDir });
    await svc.startDownload();
    await waitSettled(svc);
    const status = svc.status();
    expect(status.state).toBe('error');
    expect(status.error).toContain('sha256');
    expect(fs.existsSync(path.join(downloadsDir, fileName))).toBe(false);
    expect(fs.existsSync(path.join(downloadsDir, `${fileName}.part`))).toBe(false);
    expect(svc.readyDownload()).toBeUndefined();
  });

  it('「下载」里已有同名且 sha 匹配的文件 → 直接复用，不再请求', async () => {
    const depot = await fakeDepot();
    const payload = Buffer.from('already-downloaded');
    const fileName = publish(depot, '0.1.1', payload);
    const downloadsDir = tempDir();
    fs.writeFileSync(path.join(downloadsDir, fileName), payload);
    const svc = service(depot, { downloadsDir });
    await svc.startDownload();
    await waitSettled(svc);
    expect(svc.status().state).toBe('ready');
    expect(depot.hits.get(`/depot/release/cpm-harness/darwin-arm64/${encodeURIComponent(fileName)}`)).toBeUndefined();
  });

  it('已有同名但内容不同 → 重新下载覆盖', async () => {
    const depot = await fakeDepot();
    const payload = Buffer.from('fresh-bytes');
    const fileName = publish(depot, '0.1.1', payload);
    const downloadsDir = tempDir();
    fs.writeFileSync(path.join(downloadsDir, fileName), 'stale');
    const svc = service(depot, { downloadsDir });
    await svc.startDownload();
    await waitSettled(svc);
    expect(svc.status().state).toBe('ready');
    expect(fs.readFileSync(path.join(downloadsDir, fileName))).toEqual(payload);
  });

  it('没有新版本 / 清单缺 sha256 → UpdateConflictError', async () => {
    const depot = await fakeDepot();
    await expect(service(depot).startDownload()).rejects.toBeInstanceOf(UpdateConflictError);
    publish(depot, '0.1.0', Buffer.from('same'));
    await expect(service(depot).startDownload()).rejects.toThrow(/已是最新/);
    publish(depot, '0.3.0', Buffer.from('nosha'), { sha256: '' });
    await expect(service(depot).startDownload()).rejects.toThrow(/sha256/);
  });

  it('下载地址返回 404 → 状态 error', async () => {
    const depot = await fakeDepot();
    const payload = Buffer.from('x');
    publish(depot, '0.1.1', payload, { url: 'missing.dmg' });
    const svc = service(depot);
    await svc.startDownload();
    await waitSettled(svc);
    expect(svc.status()).toMatchObject({ state: 'error' });
    expect(svc.status().error).toContain('HTTP 404');
  });
});
