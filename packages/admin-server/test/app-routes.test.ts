/**
 * /api/v1/app 路由（routes-app.ts）：info 字段、非桌面 409、open-external 协议白名单、reveal、quit 延迟退出、
 * 下载→安装（open 模式 / auto 前置不满足回落 open / auto 走通）、save-download 落盘不重名、
 * 安装包善后（install 记下安装包 → 新版本启动 reconcile → GET / mode / resolve 三个接口；非桌面不跑 reconcile）。
 * 更新源用本地 http server 模拟 depot；系统命令全部经假执行器记录，不真的 open 任何东西。
 * 平台缺省按 darwin 跑（不随跑测试的机器变）；Linux / Windows 的「交给系统打开」经假启动器（launch）记录与注入结局。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { RELEASE_PROFILE } from '@cpmo/protocol';
import type { AppEnvironment, AppVersionInfo } from '../src/app-info';
import { PUBLIC_PRODUCT_LINKS, readPackagedLinks, resolveProductLinks } from '../src/app-info';
import type { CommandRunner } from '../src/app-install';
import type { LaunchOutcome, Launcher } from '../src/desktop-open';
import { UpdateService } from '../src/app-update';
import { readUpdateState, UPDATE_STATE_FILE_NAME, writeUpdateState } from '../src/app-update-cleanup';
import { createAppRouter, uniqueFilePath, type AppRoutesOptions } from '../src/routes-app';

const servers: http.Server[] = [];
const tempDirs: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-routes-test-'));
  tempDirs.push(dir);
  return dir;
}

async function listen(app: express.Express): Promise<string> {
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const VERSION: AppVersionInfo = {
  product: 'cpm-harness',
  version: '0.1.0',
  commit: 'abc1234',
  builtAt: '2026-09-28T00:00:00Z',
  channel: 'darwin-arm64',
  node: 'v22.12.0',
  fromPackage: true,
};

function environment(home: string, desktop: boolean): AppEnvironment {
  return {
    desktop,
    home,
    dataDir: path.join(home, 'data'),
    configFile: path.join(home, 'config.json'),
    logsDir: path.join(home, 'logs'),
    logFile: desktop ? path.join(home, 'logs', 'desktop.log') : null,
    appPath: desktop ? path.join(home, 'Applications', 'CPM Harness.app') : null,
    resourcesDir: null,
    shellPid: null,
    updateBase: 'http://127.0.0.1:1/depot/release',
    homepageUrl: 'https://example.invalid/home',
    userGuideUrl: 'https://example.invalid/guide',
    downloadsDir: path.join(home, 'Downloads'),
  };
}

interface Harness {
  base: string;
  calls: Array<{ command: string; args: readonly string[] }>;
  /** Linux / Windows 「交给系统打开」的启动记录（verbatim = Windows 原样拼命令行）。 */
  launches: Array<{ command: string; args: readonly string[]; verbatim: boolean }>;
  /** 打开类动作失败细节的日志行。 */
  errors: string[];
  quits: number[];
  home: string;
}

async function harness(options: {
  desktop: boolean;
  /** 复用同一个家目录（模拟「重启成新版本」）；缺省新建临时目录。 */
  home?: string;
  version?: AppVersionInfo;
  updates?: UpdateService;
  /** 平台（缺省 darwin）。 */
  platform?: string;
  /** 假启动器的结局（缺省 exited 0）。 */
  launchOutcome?: LaunchOutcome;
  extra?: Partial<AppRoutesOptions>;
}): Promise<Harness> {
  const home = options.home ?? tempDir();
  const calls: Harness['calls'] = [];
  const launches: Harness['launches'] = [];
  const errors: string[] = [];
  const quits: number[] = [];
  const launch: Launcher = async (command, args, launchOptions) => {
    launches.push({ command, args, verbatim: launchOptions?.verbatim === true });
    return options.launchOutcome ?? { kind: 'exited', code: 0, signal: null };
  };
  const run: CommandRunner = async (command, args) => {
    calls.push({ command, args });
    return { code: 0, stdout: '', stderr: '' };
  };
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1/app',
    createAppRouter({
      environment: environment(home, options.desktop),
      version: options.version ?? VERSION,
      ...(options.updates !== undefined ? { updates: options.updates } : {}),
      run,
      launch,
      platform: options.platform ?? 'darwin',
      logError: (line) => errors.push(line),
      spawnDetached: () => undefined,
      requestQuit: (code) => quits.push(code),
      quitDelayMs: 0,
      ...options.extra,
    }),
  );
  return { base: `${await listen(app)}/api/v1/app`, calls, launches, errors, quits, home };
}

async function post(url: string, body?: unknown): Promise<{ status: number; json: { code: number; msg: string; data: any } }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: response.status, json: (await response.json()) as { code: number; msg: string; data: any } };
}

async function get(url: string): Promise<{ status: number; json: { code: number; msg: string; data: any } }> {
  const response = await fetch(url);
  return { status: response.status, json: (await response.json()) as { code: number; msg: string; data: any } };
}

/** 等下载落定（ready / error）。 */
async function waitReady(base: string): Promise<any> {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { json } = await get(`${base}/update/status`);
    if (json.data.state === 'ready' || json.data.state === 'error') return json.data;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('download did not settle');
}

async function fakeDepot(version: string, payload: Buffer, channel = 'darwin-arm64', fileName = `CPM Harness-${version}.dmg`): Promise<string> {
  const app = express();
  app.get(`/depot/release/cpm-harness/${channel}/latest.json`, (_req, res) => {
    res.json({
      version,
      pubDate: '2026-09-28',
      url: encodeURIComponent(fileName),
      size: payload.length,
      sha256: createHash('sha256').update(payload).digest('hex'),
      notes: '新版说明',
    });
  });
  app.get(`/depot/release/cpm-harness/${channel}/${encodeURIComponent(fileName)}`, (_req, res) => {
    res.setHeader('content-length', String(payload.length));
    res.end(payload);
  });
  return `${await listen(app)}/depot/release`;
}

describe('产品链接的两个注入口（app-info.resolveProductLinks）', () => {
  /** 桌面包里的 app-version.json（打包脚本写的那份）。 */
  function packaged(links: Record<string, unknown> | undefined): string {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'app-version.json'), JSON.stringify({ product: 'cpm-harness', version: '0.1.0', ...(links ? { links } : {}) }));
    return dir;
  }

  it('什么都没注入 → 首页与指南都回落公开缺省，更新源仍为空（没有更新源这档没有缺省）', () => {
    expect(resolveProductLinks({}, null)).toEqual({ updateBase: '', ...PUBLIC_PRODUCT_LINKS });
    // 包里有 app-version.json 但没有 links 块（老包）：同样回落公开缺省
    expect(resolveProductLinks({}, packaged(undefined))).toEqual({ updateBase: '', ...PUBLIC_PRODUCT_LINKS });
    // 公开缺省就是公开仓的入口，不是任何部署方的地址：首页 → Releases，使用文档 → 公开仓里那份开源版手册
    expect(PUBLIC_PRODUCT_LINKS.homepage.startsWith('https://github.com/OpenBMB/CPM-o-Desktop/')).toBe(true);
    expect(PUBLIC_PRODUCT_LINKS.userGuide).toBe('https://github.com/OpenBMB/CPM-o-Desktop/blob/main/docs/user-guide.zh-CN.md');
  });

  it('包里的 links 生效；环境变量优先于包；更新源尾斜杠去掉', () => {
    const dir = packaged({ updateBase: 'https://pkg.example.invalid/release/', homepage: 'https://pkg.example.invalid', userGuide: 'https://pkg.example.invalid/guide' });
    expect(resolveProductLinks({}, dir)).toEqual({
      updateBase: 'https://pkg.example.invalid/release',
      homepage: 'https://pkg.example.invalid',
      userGuide: 'https://pkg.example.invalid/guide',
    });
    expect(resolveProductLinks({ CPM_HOMEPAGE_URL: 'https://env.example.invalid' }, dir).homepage).toBe('https://env.example.invalid');
    expect(resolveProductLinks({ CPM_UPDATE_BASE: 'https://env.example.invalid/r//' }, dir).updateBase).toBe('https://env.example.invalid/r');
  });

  it('注入了就不回落：部署方给的地址不会被公开缺省盖掉（内部构建零行为变化）', () => {
    // 包里给了两条：原样用，一条都不是公开缺省
    const dir = packaged({ homepage: 'https://pkg.example.invalid/home', userGuide: 'https://pkg.example.invalid/guide' });
    const fromPackage = resolveProductLinks({}, dir);
    expect(fromPackage.homepage).toBe('https://pkg.example.invalid/home');
    expect(fromPackage.userGuide).toBe('https://pkg.example.invalid/guide');
    // 环境变量给了两条：同样原样用（优先级在包之上）
    const fromEnv = resolveProductLinks(
      { CPM_HOMEPAGE_URL: 'https://env.example.invalid/home', CPM_USER_GUIDE_URL: 'https://env.example.invalid/guide' },
      dir,
    );
    expect(fromEnv.homepage).toBe('https://env.example.invalid/home');
    expect(fromEnv.userGuide).toBe('https://env.example.invalid/guide');
    for (const links of [fromPackage, fromEnv]) {
      expect(links.homepage).not.toBe(PUBLIC_PRODUCT_LINKS.homepage);
    }
    // 只注入首页：使用文档回落到公开缺省那份开源手册——官方发行必须两条都注入，否则内部包会指向公开仓
    const half = resolveProductLinks({ CPM_HOMEPAGE_URL: 'https://env.example.invalid/home' }, null);
    expect(half.homepage).toBe('https://env.example.invalid/home');
    expect(half.userGuide).toBe(PUBLIC_PRODUCT_LINKS.userGuide);
    expect(half.userGuide.startsWith('https://github.com/OpenBMB/CPM-o-Desktop/')).toBe(true);
  });

  it('links 字段不是字符串（包被改坏）→ 当没有，不抛错', () => {
    expect(resolveProductLinks({}, packaged({ homepage: 42, updateBase: null })).homepage).toBe(PUBLIC_PRODUCT_LINKS.homepage);
    expect(resolveProductLinks({}, packaged({ homepage: 42, updateBase: null })).updateBase).toBe('');
    expect(readPackagedLinks(tempDir())).toEqual({});
  });
});

describe('GET /app/info', () => {
  it('版本 + 运行环境字段齐全；非桌面给出不可自动安装原因', async () => {
    const { base, home } = await harness({ desktop: false });
    const { json } = await get(`${base}/info`);
    expect(json.code).toBe(0);
    expect(json.data).toMatchObject({
      product: 'cpm-harness',
      version: '0.1.0',
      commit: 'abc1234',
      builtAt: '2026-09-28T00:00:00Z',
      channel: 'darwin-arm64',
      desktop: false,
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      home,
      dataDir: path.join(home, 'data'),
      configFile: path.join(home, 'config.json'),
      configFileExists: false,
      logFile: null,
      appPath: null,
      canAutoInstall: false,
    });
    expect(json.data.autoInstallBlockedReason).toContain('源码运行');
    expect(typeof json.data.updateBase).toBe('string');
    // 发行口径标识：对着一个成品能当场核出它是哪一套发行版（值由 RELEASE_PROFILE 这份数据给，导出时整份替换）
    expect(json.data.releaseProfile).toBe(RELEASE_PROFILE.id);
    expect(typeof RELEASE_PROFILE.id).toBe('string');
    expect(RELEASE_PROFILE.id).not.toBe('');
    // 产品链接由 /app/info 供给（前端据空串隐藏入口），所以三项必须出现在响应里
    expect(json.data.homepageUrl).toBe('https://example.invalid/home');
    expect(json.data.userGuideUrl).toBe('https://example.invalid/guide');
  });

  it('配置文件存在时 configFileExists=true', async () => {
    const { base, home } = await harness({ desktop: true, extra: { evaluateInstall: () => ({ canAutoInstall: true }) } });
    fs.writeFileSync(path.join(home, 'config.json'), '{}');
    const { json } = await get(`${base}/info`);
    expect(json.data.configFileExists).toBe(true);
    expect(json.data.canAutoInstall).toBe(true);
    expect(json.data.autoInstallBlockedReason).toBeUndefined();
  });
});

describe('桌面动作（仅桌面模式）', () => {
  it('非桌面：写操作一律 409', async () => {
    const { base, calls, quits } = await harness({ desktop: false });
    for (const [route, body] of [
      ['open-external', { url: 'https://example.com' }],
      ['open-system-settings', { pane: 'sound' }],
      ['reveal', { target: 'home' }],
      ['quit', {}],
      ['update/download', {}],
      ['update/install', { mode: 'open' }],
      ['save-download', { filename: 'a.json', content: '{}' }],
      ['update/cleanup/mode', { mode: 'delete' }],
      ['update/cleanup/resolve', { action: 'keep' }],
    ] as const) {
      const { status, json } = await post(`${base}/${route}`, body);
      expect(status, route).toBe(409);
      expect(json.code).toBe(409);
    }
    expect(calls).toEqual([]);
    expect(quits).toEqual([]);
  });

  it('open-external：只放行 http/https/mailto', async () => {
    const { base, calls } = await harness({ desktop: true });
    expect((await post(`${base}/open-external`, { url: 'https://example.com/a?b=1' })).status).toBe(200);
    expect((await post(`${base}/open-external`, { url: 'mailto:someone@example.com' })).status).toBe(200);
    expect((await post(`${base}/open-external`, { url: 'file:///etc/passwd' })).status).toBe(400);
    expect((await post(`${base}/open-external`, { url: 'javascript:alert(1)' })).status).toBe(400);
    expect((await post(`${base}/open-external`, { url: '/relative' })).status).toBe(400);
    expect((await post(`${base}/open-external`, {})).status).toBe(400);
    expect(calls).toEqual([
      { command: 'open', args: ['https://example.com/a?b=1'] },
      { command: 'open', args: ['mailto:someone@example.com'] },
    ]);
  });

  it('open-system-settings：只认白名单面板（sound → 系统设置 › 声音），不收任意 URL / 原型链键', async () => {
    const { base, calls } = await harness({ desktop: true });
    const okRes = await post(`${base}/open-system-settings`, { pane: 'sound' });
    expect(okRes.status).toBe(200);
    expect(okRes.json.data).toEqual({ opened: true, pane: 'sound' });
    for (const body of [{ pane: 'x-apple.systempreferences:com.apple.Sound-Settings.extension' }, { pane: 'toString' }, { pane: '__proto__' }, { pane: 'webcam' }, {}]) {
      expect((await post(`${base}/open-system-settings`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(calls).toEqual([{ command: 'open', args: ['x-apple.systempreferences:com.apple.Sound-Settings.extension'] }]);
  });

  it('open-system-settings：camera → 「隐私与安全性 › 摄像头」（摄像头权限被系统拒过一次后不再弹窗，界面只能指到这里）', async () => {
    const { base, calls } = await harness({ desktop: true });
    const res = await post(`${base}/open-system-settings`, { pane: 'camera' });
    expect(res.status).toBe(200);
    expect(res.json.data).toEqual({ opened: true, pane: 'camera' });
    expect(calls).toEqual([{ command: 'open', args: ['x-apple.systempreferences:com.apple.preference.security?Privacy_Camera'] }]);
  });

  it('open-system-settings：microphone → 「隐私与安全性 › 麦克风」（麦克风权限被系统拒过一次后不再弹窗，界面只能指到这里）', async () => {
    const { base, calls } = await harness({ desktop: true });
    const res = await post(`${base}/open-system-settings`, { pane: 'microphone' });
    expect(res.status).toBe(200);
    expect(res.json.data).toEqual({ opened: true, pane: 'microphone' });
    expect(calls).toEqual([{ command: 'open', args: ['x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'] }]);
  });

  it('reveal：目录直接 open；配置文件存在时 open -R，不存在退而打开所在目录', async () => {
    const { base, calls, home } = await harness({ desktop: true });
    expect((await post(`${base}/reveal`, { target: 'logs' })).status).toBe(200);
    expect((await post(`${base}/reveal`, { target: 'config' })).status).toBe(200);
    fs.writeFileSync(path.join(home, 'config.json'), '{}');
    expect((await post(`${base}/reveal`, { target: 'config' })).status).toBe(200);
    expect((await post(`${base}/reveal`, { target: 'data' })).status).toBe(200);
    expect((await post(`${base}/reveal`, { target: '/etc' })).status).toBe(400);
    expect(calls).toEqual([
      { command: 'open', args: [path.join(home, 'logs')] },
      { command: 'open', args: [home] },
      { command: 'open', args: ['-R', path.join(home, 'config.json')] },
      { command: 'open', args: [path.join(home, 'data')] },
    ]);
    expect(fs.existsSync(path.join(home, 'data'))).toBe(true);
  });

  it('quit：先回响应，再请求退出 0', async () => {
    const { base, quits } = await harness({ desktop: true });
    const { status, json } = await post(`${base}/quit`);
    expect(status).toBe(200);
    expect(json.data).toEqual({ quitting: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(quits).toEqual([0]);
  });

  it('save-download：写到「下载」目录、文件名消毒、重名自动编号、支持 base64', async () => {
    const { base, home } = await harness({ desktop: true });
    const first = await post(`${base}/save-download`, { filename: '../../trace.json', content: '{"a":1}' });
    expect(first.status).toBe(200);
    expect(first.json.data.file).toBe(path.join(home, 'Downloads', 'trace.json'));
    const second = await post(`${base}/save-download`, { filename: 'trace.json', content: Buffer.from('bin').toString('base64'), encoding: 'base64' });
    expect(second.json.data.file).toBe(path.join(home, 'Downloads', 'trace (1).json'));
    expect(fs.readFileSync(first.json.data.file, 'utf8')).toBe('{"a":1}');
    expect(fs.readFileSync(second.json.data.file, 'utf8')).toBe('bin');
    expect((await post(`${base}/save-download`, { filename: 'x' })).status).toBe(400);
    expect(uniqueFilePath(path.join(home, 'Downloads'), 'trace.json')).toBe(path.join(home, 'Downloads', 'trace (2).json'));
  });
});

describe('检查 → 下载 → 安装', () => {
  it('open 模式：下载到「下载」→ 校验通过 → open 安装包并提示手动替换', async () => {
    const payload = Buffer.alloc(64 * 1024, 3);
    const depotBase = await fakeDepot('0.2.0', payload);
    const home = tempDir();
    const updates = new UpdateService({
      currentVersion: '0.1.0',
      base: depotBase,
      downloadsDir: path.join(home, 'Downloads'),
      platform: 'darwin',
      arch: 'arm64',
    });
    const { base, calls } = await harness({ desktop: true, updates });
    const check = await get(`${base}/update?force=1`);
    expect(check.json.data).toMatchObject({ current: '0.1.0', hasUpdate: true, latest: { version: '0.2.0', notes: '新版说明', size: payload.length } });
    expect((await post(`${base}/update/install`, { mode: 'open' })).status).toBe(409); // 还没下载
    const started = await post(`${base}/update/download`);
    expect(started.status).toBe(200);
    const status = await waitReady(base);
    expect(status).toMatchObject({ state: 'ready', version: '0.2.0', received: payload.length, total: payload.length });
    expect(fs.readFileSync(status.file)).toEqual(payload);
    expect((await post(`${base}/update/install`, { mode: 'bogus' })).status).toBe(400);
    const installed = await post(`${base}/update/install`, { mode: 'open' });
    expect(installed.status).toBe(200);
    expect(installed.json.data).toMatchObject({ mode: 'open', restarting: false, action: 'open-installer', file: status.file });
    expect(installed.json.data.message).toContain('先退出');
    expect(calls).toEqual([{ command: 'open', args: [status.file] }]);
  });

  it('auto 模式但前置条件不满足 → 回落 open，并带上原因', async () => {
    const payload = Buffer.from('dmg');
    const depotBase = await fakeDepot('0.2.0', payload);
    const home = tempDir();
    const updates = new UpdateService({ currentVersion: '0.1.0', base: depotBase, downloadsDir: path.join(home, 'Downloads'), platform: 'darwin', arch: 'arm64' });
    const { base, calls, quits } = await harness({
      desktop: true,
      updates,
      extra: { evaluateInstall: () => ({ canAutoInstall: false, reason: '应用正从安装盘运行' }) },
    });
    await post(`${base}/update/download`);
    await waitReady(base);
    const installed = await post(`${base}/update/install`, { mode: 'auto' });
    expect(installed.json.data).toMatchObject({ mode: 'open', fallbackReason: '应用正从安装盘运行' });
    expect(calls.map((call) => call.command)).toEqual(['open']);
    expect(quits).toEqual([]);
  });

  it('没有新版本时下载 → 409', async () => {
    const depotBase = await fakeDepot('0.1.0', Buffer.from('same'));
    const home = tempDir();
    const updates = new UpdateService({ currentVersion: '0.1.0', base: depotBase, downloadsDir: path.join(home, 'Downloads'), platform: 'darwin', arch: 'arm64' });
    const { base } = await harness({ desktop: true, updates });
    const { status, json } = await post(`${base}/update/download`);
    expect(status).toBe(409);
    expect(json.msg).toContain('最新');
  });
});

describe('Linux / Windows：交给系统打开 + 安装包在文件管理器中显示', () => {
  it('open-external：Linux xdg-open、Windows rundll32 url.dll,FileProtocolHandler（不经 macOS 的 open）', async () => {
    const linux = await harness({ desktop: true, platform: 'linux' });
    expect((await post(`${linux.base}/open-external`, { url: 'https://example.com/a?b=1' })).status).toBe(200);
    expect(linux.launches).toEqual([{ command: 'xdg-open', args: ['https://example.com/a?b=1'], verbatim: false }]);
    const win = await harness({ desktop: true, platform: 'win32' });
    expect((await post(`${win.base}/open-external`, { url: 'mailto:a@example.com' })).status).toBe(200);
    expect(win.launches).toEqual([{ command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', 'mailto:a@example.com'], verbatim: false }]);
    expect([...linux.calls, ...win.calls]).toEqual([]);
  });

  it('打开命令不存在 → 500 + 机器码 app.opener_unavailable（不崩），细节进日志；退出码非 0 → app.opener_failed', async () => {
    const missing = await harness({ desktop: true, platform: 'linux', launchOutcome: { kind: 'spawn-error', errno: 'ENOENT', message: 'spawn xdg-open ENOENT' } });
    const res = await post(`${missing.base}/open-external`, { url: 'https://example.com' });
    expect(res.status).toBe(500);
    expect(res.json.msg).toBe('app.opener_unavailable');
    expect(missing.errors.join('\n')).toContain('xdg-open');
    const failing = await harness({ desktop: true, platform: 'linux', launchOutcome: { kind: 'exited', code: 4, signal: null } });
    expect((await post(`${failing.base}/reveal`, { target: 'logs' })).json.msg).toBe('app.opener_failed');
    // xdg-open 退出码 3（找不到可用的程序）按「命令不可用」归类
    const noTool = await harness({ desktop: true, platform: 'linux', launchOutcome: { kind: 'exited', code: 3, signal: null } });
    expect((await post(`${noTool.base}/reveal`, { target: 'logs' })).json.msg).toBe('app.opener_unavailable');
    // Windows 不看退出码（explorer.exe 成功也常回 1）
    const win = await harness({ desktop: true, platform: 'win32', launchOutcome: { kind: 'exited', code: 1, signal: null } });
    expect((await post(`${win.base}/reveal`, { target: 'logs' })).status).toBe(200);
  });

  it('macOS 的 open 失败同样回机器码（不再拼中文原因）', async () => {
    const failing = await harness({
      desktop: true,
      extra: { run: async () => ({ code: 1, stdout: '', stderr: 'LSOpenURLsWithRole() failed' }) },
    });
    const res = await post(`${failing.base}/reveal`, { target: 'home' });
    expect(res.status).toBe(500);
    expect(res.json.msg).toBe('app.opener_failed');
    expect(failing.errors.join('\n')).toContain('LSOpenURLsWithRole');
  });

  it('reveal：Linux 打开所在目录（选不中文件）；Windows explorer.exe /select,"<文件>"（原样拼命令行）', async () => {
    const linux = await harness({ desktop: true, platform: 'linux' });
    fs.writeFileSync(path.join(linux.home, 'config.json'), '{}');
    expect((await post(`${linux.base}/reveal`, { target: 'config' })).json.data).toEqual({ revealed: path.join(linux.home, 'config.json') });
    expect((await post(`${linux.base}/reveal`, { target: 'logs' })).status).toBe(200);
    expect(linux.launches).toEqual([
      { command: 'xdg-open', args: [linux.home], verbatim: false },
      { command: 'xdg-open', args: [path.join(linux.home, 'logs')], verbatim: false },
    ]);
    const win = await harness({ desktop: true, platform: 'win32' });
    fs.writeFileSync(path.join(win.home, 'config.json'), '{}');
    expect((await post(`${win.base}/reveal`, { target: 'config' })).status).toBe(200);
    expect((await post(`${win.base}/reveal`, { target: 'data' })).status).toBe(200);
    expect(win.launches[0]).toMatchObject({ command: 'explorer.exe', verbatim: true });
    expect(win.launches[0]?.args).toHaveLength(1);
    expect(win.launches[0]?.args[0]).toMatch(/^\/select,".*config\.json"$/);
    expect(win.launches[1]).toMatchObject({ command: 'explorer.exe', verbatim: false });
  });

  it('open-system-settings：Windows 打开 ms-settings:sound；Linux 409 app.platform_unsupported（白名单照旧先校验）', async () => {
    const win = await harness({ desktop: true, platform: 'win32' });
    const okRes = await post(`${win.base}/open-system-settings`, { pane: 'sound' });
    expect(okRes.json.data).toEqual({ opened: true, pane: 'sound' });
    expect(win.launches).toEqual([{ command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', 'ms-settings:sound'], verbatim: false }]);
    const camera = await post(`${win.base}/open-system-settings`, { pane: 'camera' });
    expect(camera.json.data).toEqual({ opened: true, pane: 'camera' });
    expect(win.launches[1]).toEqual({ command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', 'ms-settings:privacy-webcam'], verbatim: false });
    const mic = await post(`${win.base}/open-system-settings`, { pane: 'microphone' });
    expect(mic.json.data).toEqual({ opened: true, pane: 'microphone' });
    expect(win.launches[2]).toEqual({ command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', 'ms-settings:privacy-microphone'], verbatim: false });
    const linux = await harness({ desktop: true, platform: 'linux' });
    const res = await post(`${linux.base}/open-system-settings`, { pane: 'sound' });
    expect(res.status).toBe(409);
    expect(res.json.msg).toBe('app.platform_unsupported');
    // 摄像头面板同理：Linux 上回 409，界面据此不给按钮、只留文字指引
    const cameraOnLinux = await post(`${linux.base}/open-system-settings`, { pane: 'camera' });
    expect(cameraOnLinux.status).toBe(409);
    expect(cameraOnLinux.json.msg).toBe('app.platform_unsupported');
    // 麦克风面板同理：Linux 上回 409
    const micOnLinux = await post(`${linux.base}/open-system-settings`, { pane: 'microphone' });
    expect(micOnLinux.status).toBe(409);
    expect(micOnLinux.json.msg).toBe('app.platform_unsupported');
    expect((await post(`${linux.base}/open-system-settings`, { pane: 'toString' })).status).toBe(400);
    expect(linux.launches).toEqual([]);
  });

  it('GET /info：Linux / Windows 不能自动安装，机器码 platform-unsupported', async () => {
    const linux = await harness({ desktop: true, platform: 'linux' });
    const info = await get(`${linux.base}/info`);
    expect(info.json.data).toMatchObject({ canAutoInstall: false, autoInstallBlockedCode: 'platform-unsupported' });
  });

  it('安装（Linux）：下载 linux-amd64 渠道的包（文件名取自清单，不是 .dmg）→ open/auto 都改为在文件管理器中显示安装包', async () => {
    const payload = Buffer.alloc(32 * 1024, 5);
    const fileName = 'cpm-harness-0.2.0-linux-amd64.tar.gz';
    const depotBase = await fakeDepot('0.2.0', payload, 'linux-amd64', fileName);
    const home = tempDir();
    const updates = new UpdateService({ currentVersion: '0.1.0', base: depotBase, downloadsDir: path.join(home, 'Downloads'), platform: 'linux', arch: 'x64' });
    const { base, calls, launches, quits } = await harness({ desktop: true, home, updates, platform: 'linux' });
    await post(`${base}/update/download`);
    const status = await waitReady(base);
    expect(status).toMatchObject({ state: 'ready', file: path.join(home, 'Downloads', fileName) });
    const installed = await post(`${base}/update/install`, { mode: 'auto' });
    expect(installed.status).toBe(200);
    expect(installed.json.data).toMatchObject({
      mode: 'open',
      restarting: false,
      action: 'reveal-installer',
      file: status.file,
      revealed: true,
      fallbackCode: 'platform-unsupported',
    });
    expect(installed.json.data.revealError).toBeUndefined();
    expect(launches).toEqual([{ command: 'xdg-open', args: [path.join(home, 'Downloads')], verbatim: false }]);
    expect(calls).toEqual([]); // 没碰 macOS 的 open / hdiutil
    expect(quits).toEqual([]);
  });

  it('安装（Windows）：显示不出来也回 200 + revealed=false + 机器码 + 文件路径（界面让用户手动找）', async () => {
    const payload = Buffer.from('exe-bytes');
    const fileName = 'cpm-harness-0.2.0-windows-amd64-setup.exe';
    const depotBase = await fakeDepot('0.2.0', payload, 'windows-amd64', fileName);
    const home = tempDir();
    const updates = new UpdateService({ currentVersion: '0.1.0', base: depotBase, downloadsDir: path.join(home, 'Downloads'), platform: 'win32', arch: 'x64' });
    const { base, launches } = await harness({
      desktop: true,
      home,
      updates,
      platform: 'win32',
      launchOutcome: { kind: 'spawn-error', errno: 'ENOENT', message: 'spawn explorer.exe ENOENT' },
    });
    await post(`${base}/update/download`);
    const status = await waitReady(base);
    const installed = await post(`${base}/update/install`, { mode: 'open' });
    expect(installed.status).toBe(200);
    expect(installed.json.data).toMatchObject({
      mode: 'open',
      action: 'reveal-installer',
      file: status.file,
      revealed: false,
      revealError: 'app.opener_unavailable',
    });
    expect(launches[0]).toMatchObject({ command: 'explorer.exe', verbatim: true });
    // 安装包善后照样记下（新版本启动后按偏好处理）
    expect(readUpdateState(path.join(home, UPDATE_STATE_FILE_NAME))).toMatchObject({ pending: { file: status.file, version: '0.2.0', mode: 'open' } });
  });
});

describe('安装包善后（/app/update/cleanup）', () => {
  const stateFileOf = (home: string): string => path.join(home, UPDATE_STATE_FILE_NAME);
  const updateLogOf = (home: string): string => path.join(home, 'logs', 'update.log');
  const PAYLOAD = Buffer.alloc(16 * 1024, 9);

  /** 旧版本 0.1.0 在 home 下：下载 0.2.0 → 以 open 模式安装；返回路由地址与安装包路径。 */
  async function installOpen(home: string): Promise<{ base: string; file: string }> {
    const depotBase = await fakeDepot('0.2.0', PAYLOAD);
    const updates = new UpdateService({ currentVersion: '0.1.0', base: depotBase, downloadsDir: path.join(home, 'Downloads'), platform: 'darwin', arch: 'arm64' });
    const { base } = await harness({ desktop: true, home, updates });
    expect((await post(`${base}/update/download`)).status).toBe(200);
    const status = await waitReady(base);
    expect(status.state).toBe('ready');
    const installed = await post(`${base}/update/install`, { mode: 'open' });
    expect(installed.status).toBe(200);
    expect(installed.json.data.mode).toBe('open');
    return { base, file: status.file as string };
  }

  it('open 模式安装成功 → <home>/update-state.json 记下安装包（file / latest 版本 / mode open / ISO 时刻），偏好仍是默认 ask', async () => {
    const home = tempDir();
    const before = Date.now();
    const { base, file } = await installOpen(home);
    expect(path.dirname(file)).toBe(path.join(home, 'Downloads'));
    const state = readUpdateState(stateFileOf(home));
    expect(state).toMatchObject({ version: 1, mode: 'ask', pending: { file, version: '0.2.0', size: PAYLOAD.length, mode: 'open' } });
    const at = state.pending!.at;
    expect(new Date(at).toISOString()).toBe(at);
    expect(Date.parse(at)).toBeGreaterThanOrEqual(before);
    // 旧版本自己看：版本还没追上 → 没有待处理（不会在旧版本里就弹提示）
    expect((await get(`${base}/update/cleanup`)).json.data).toEqual({ mode: 'ask', pending: null });
    expect(fs.existsSync(file)).toBe(true);
  });

  it('重启成新版本：GET 给 pending（mode 默认 ask）→ resolve delete+remember → 文件删掉、mode=delete、pending 清 → 再 resolve 409', async () => {
    const home = tempDir();
    const { file } = await installOpen(home);
    const { base } = await harness({ desktop: true, home, version: { ...VERSION, version: '0.2.0' } });
    const first = await get(`${base}/update/cleanup`);
    expect(first.status).toBe(200);
    expect(first.json.data).toMatchObject({ mode: 'ask', pending: { file, version: '0.2.0', mode: 'open', size: PAYLOAD.length } });
    expect(fs.existsSync(file)).toBe(true);
    const resolved = await post(`${base}/update/cleanup/resolve`, { action: 'delete', remember: true });
    expect(resolved.status).toBe(200);
    expect(resolved.json.data).toEqual({ action: 'delete', deleted: true, file, mode: 'delete', pending: null });
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(path.join(home, 'Downloads'))).toBe(true);
    expect((await get(`${base}/update/cleanup`)).json.data).toEqual({ mode: 'delete', pending: null });
    expect(readUpdateState(stateFileOf(home))).toEqual({ version: 1, mode: 'delete', pending: null });
    const again = await post(`${base}/update/cleanup/resolve`, { action: 'delete' });
    expect(again.status).toBe(409);
    expect(again.json.msg).toContain('没有待处理');
    expect(fs.readFileSync(updateLogOf(home), 'utf8')).toContain(`用户选择删除安装包 ${file}`);
  });

  it('重启成新版本：resolve keep（不记住）→ 文件保留、mode 仍 ask、pending 清', async () => {
    const home = tempDir();
    const { file } = await installOpen(home);
    const { base } = await harness({ desktop: true, home, version: { ...VERSION, version: '0.2.0' } });
    expect((await get(`${base}/update/cleanup`)).json.data.pending).not.toBeNull();
    const resolved = await post(`${base}/update/cleanup/resolve`, { action: 'keep' });
    expect(resolved.status).toBe(200);
    expect(resolved.json.data).toEqual({ action: 'keep', deleted: false, file, mode: 'ask', pending: null });
    expect(fs.existsSync(file)).toBe(true);
    expect(readUpdateState(stateFileOf(home))).toEqual({ version: 1, mode: 'ask', pending: null });
    expect((await post(`${base}/update/cleanup/resolve`, { action: 'keep' })).status).toBe(409);
  });

  it('偏好事先是 delete：新版本建路由时 reconcile 直接删安装包（GET pending=null、文件没了、update.log 记一行）', async () => {
    const home = tempDir();
    const downloads = path.join(home, 'Downloads');
    fs.mkdirSync(downloads, { recursive: true });
    const file = path.join(downloads, 'CPM Harness-0.1.0.dmg');
    fs.writeFileSync(file, PAYLOAD);
    writeUpdateState(stateFileOf(home), {
      version: 1,
      mode: 'delete',
      pending: { file, version: VERSION.version, size: PAYLOAD.length, mode: 'auto', at: new Date().toISOString() },
    });
    const { base } = await harness({ desktop: true, home });
    expect(fs.existsSync(file)).toBe(false);
    expect((await get(`${base}/update/cleanup`)).json.data).toEqual({ mode: 'delete', pending: null });
    expect(readUpdateState(stateFileOf(home))).toEqual({ version: 1, mode: 'delete', pending: null });
    expect(fs.readFileSync(updateLogOf(home), 'utf8')).toContain(`已按设置自动删除安装包 ${file}`);
  });

  it('POST mode：非法 400、合法 200 回新状态并持久化；resolve 参数不合法 400、合法但没有待处理 409', async () => {
    const { base, home } = await harness({ desktop: true });
    expect((await post(`${base}/update/cleanup/mode`, { mode: 'always' })).status).toBe(400);
    expect((await post(`${base}/update/cleanup/mode`, {})).status).toBe(400);
    const set = await post(`${base}/update/cleanup/mode`, { mode: 'keep' });
    expect(set.status).toBe(200);
    expect(set.json.data).toEqual({ mode: 'keep', pending: null });
    expect((await get(`${base}/update/cleanup`)).json.data).toEqual({ mode: 'keep', pending: null });
    expect(readUpdateState(stateFileOf(home))).toEqual({ version: 1, mode: 'keep', pending: null });
    expect((await post(`${base}/update/cleanup/resolve`, { action: 'bogus' })).status).toBe(400);
    expect((await post(`${base}/update/cleanup/resolve`, {})).status).toBe(400);
    expect((await post(`${base}/update/cleanup/resolve`, { action: 'delete', remember: 'yes' })).status).toBe(400);
    expect((await post(`${base}/update/cleanup/resolve`, { action: 'keep' })).status).toBe(409);
  });

  it('非桌面：GET 仍 200 {mode:ask, pending:null}、两个 POST 409；建路由不跑 reconcile（不创建状态文件、不删装成功的安装包）', async () => {
    const { base, home } = await harness({ desktop: false });
    expect(fs.existsSync(stateFileOf(home))).toBe(false);
    const { status, json } = await get(`${base}/update/cleanup`);
    expect(status).toBe(200);
    expect(json.data).toEqual({ mode: 'ask', pending: null });
    expect((await post(`${base}/update/cleanup/mode`, { mode: 'delete' })).status).toBe(409);
    expect((await post(`${base}/update/cleanup/resolve`, { action: 'delete', remember: true })).status).toBe(409);
    expect(fs.existsSync(stateFileOf(home))).toBe(false);
    expect(fs.existsSync(updateLogOf(home))).toBe(false);

    // 事先有「装成功 + mode=delete」的记录：非桌面也不动文件
    const other = tempDir();
    const file = path.join(other, 'Downloads', 'CPM Harness-0.1.0.dmg');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, PAYLOAD);
    writeUpdateState(stateFileOf(other), {
      version: 1,
      mode: 'delete',
      pending: { file, version: VERSION.version, size: PAYLOAD.length, mode: 'open', at: new Date().toISOString() },
    });
    const sourceRun = await harness({ desktop: false, home: other });
    expect(fs.existsSync(file)).toBe(true);
    expect((await get(`${sourceRun.base}/update/cleanup`)).json.data).toEqual({ mode: 'delete', pending: null });
    expect(readUpdateState(stateFileOf(other)).pending).not.toBeNull();
  });

  it('auto 模式走通：记下 mode=auto 的安装包、起换包脚本并请求退出', async () => {
    const home = tempDir();
    const depotBase = await fakeDepot('0.2.0', PAYLOAD);
    const updates = new UpdateService({ currentVersion: '0.1.0', base: depotBase, downloadsDir: path.join(home, 'Downloads'), platform: 'darwin', arch: 'arm64' });
    const appPath = path.join(home, 'Applications', 'CPM Harness.app');
    fs.mkdirSync(path.join(appPath, 'Contents'), { recursive: true });
    const mount = path.join(home, 'Volumes', 'CPM Harness');
    fs.mkdirSync(path.join(mount, 'CPM Harness.app', 'Contents'), { recursive: true });
    const scripts: string[] = [];
    const run: CommandRunner = async (command, args) => {
      if (command === 'hdiutil' && args[0] === 'attach') return { code: 0, stdout: '<plist/>', stderr: '' };
      if (command === 'plutil') return { code: 0, stdout: JSON.stringify({ 'system-entities': [{ 'mount-point': mount }] }), stderr: '' };
      if (command === 'ditto') {
        fs.cpSync(args[0]!, args[1]!, { recursive: true });
        return { code: 0, stdout: '', stderr: '' };
      }
      if (command === 'codesign' && args[0] === '--verify') return { code: 0, stdout: '', stderr: '' };
      if (command === 'codesign' && args[0] === '-dv') {
        return { code: 0, stdout: '', stderr: 'Identifier=cn.modelbest.cpm-harness\nTeamIdentifier=TEAMID1234\n' };
      }
      if (command === 'hdiutil' && args[0] === 'detach') return { code: 0, stdout: '', stderr: '' };
      return { code: 1, stdout: '', stderr: `unexpected ${command}` };
    };
    const { base, quits } = await harness({
      desktop: true,
      home,
      updates,
      extra: { run, spawnDetached: (script) => scripts.push(script), evaluateInstall: () => ({ canAutoInstall: true }) },
    });
    try {
      expect((await post(`${base}/update/download`)).status).toBe(200);
      const status = await waitReady(base);
      expect(status.state).toBe('ready');
      const installed = await post(`${base}/update/install`, { mode: 'auto' });
      expect(installed.status).toBe(200);
      expect(installed.json.data).toMatchObject({ mode: 'auto', restarting: true });
      expect(scripts).toHaveLength(1);
      expect(readUpdateState(stateFileOf(home))).toMatchObject({
        mode: 'ask',
        pending: { file: status.file, version: '0.2.0', mode: 'auto', size: PAYLOAD.length },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(quits).toEqual([0]);
    } finally {
      // 换包脚本写在 $TMPDIR（prepareAutoInstall 缺省），不在临时 home 里，自己收
      for (const script of scripts) fs.rmSync(script, { force: true });
    }
  });
});
