/**
 * reading-companion 插件（浏览器伴读的本机 WS 服务，docs/reading-companion.md）：
 * - 默认关：不监听端口、request 拒 disabled、status.listening=false；
 * - 打开：首次启用自动生成令牌、只绑 127.0.0.1；令牌不对 4001、网页 Origin 4003、扩展 Origin / 无 Origin 凭令牌放行；
 * - 假扩展客户端：hello → connected；cmd/result 按 id 路由、错误回机器码、超时 / 中途断线；事件归一化分发；新连接顶掉旧连接 4002；
 * - 关掉：停监听、在途请求按 disabled 失败；
 * - 导出：写出 cpmo-reading-companion/（config.js 带端口与令牌 + 标记文件），只替换自己的导出目录；关着拒导出；
 * - 剧本暂存：归一化、取走即清、过期作废。
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import WebSocket from 'ws';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as readingCompanionPlugin from '../src/plugins/reading-companion';
import {
  READING_COMPANION_PREPARED_TOUR_TTL_MS,
  ReadingCompanionError,
  admitConnection,
  normalizeTourSteps,
} from '../src/plugins/reading-companion';
import { READING_COMPANION_CLOSE, READING_COMPANION_EXPORT_DIR, type ReadingCompanionEvent } from '@cpmo/protocol';

const contexts: Context[] = [];
const sockets: WebSocket[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function boot(options: { now?: () => number; extensionDir?: string } = {}): Promise<Context> {
  const ctx = new Context();
  contexts.push(ctx);
  ctx.configFile = path.join(tmpDir('cpm-rc-cfg-'), 'no-such-config.json');
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  await ctx.start();
  ctx.plugin(configCenterPlugin);
  ctx.plugin(readingCompanionPlugin, options);
  await tick();
  if (!ctx.readingCompanion) throw new Error('reading-companion plugin failed to load');
  return ctx;
}

/** 打开插件并等它真的在监听。 */
async function enable(ctx: Context): Promise<{ port: number; token: string }> {
  const port = await freePort();
  ctx.configCenter.setMany('reading-companion', { port, enabled: true });
  await waitFor(() => ctx.readingCompanion.status().listening);
  return { port, token: ctx.readingCompanion.config.token };
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface FakeExtension {
  socket: WebSocket;
  frames: Array<Record<string, unknown>>;
  closed: Promise<{ code: number; reason: string }>;
}

async function connect(port: number, token: string, headers: Record<string, string> = { Origin: 'chrome-extension://abcdefghijklmnop' }): Promise<FakeExtension> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`, { headers });
  sockets.push(socket);
  const frames: Array<Record<string, unknown>> = [];
  socket.on('message', (data) => frames.push(JSON.parse(String(data)) as Record<string, unknown>));
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    socket.on('close', (code, reason) => resolve({ code, reason: String(reason) }));
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  return { socket, frames, closed };
}

async function connectExtension(ctx: Context, port: number, token: string): Promise<FakeExtension> {
  const ext = await connect(port, token);
  ext.socket.send(JSON.stringify({ type: 'hello', version: '0.2.0', protocol: 1, ua: 'Mozilla/5.0 Chrome/151' }));
  await waitFor(() => ctx.readingCompanion.status().connected && ctx.readingCompanion.status().browser !== undefined);
  return ext;
}

/** 假扩展：收到 cmd 就按 handler 回 result。 */
function autoReply(ext: FakeExtension, handler: (action: string, args: Record<string, unknown>) => { ok: true; data: unknown } | { ok: false; error: { code: string; message?: string } } | 'silent'): void {
  ext.socket.on('message', (data) => {
    const frame = JSON.parse(String(data)) as { type?: string; id?: number; action?: string; args?: Record<string, unknown> };
    if (frame.type !== 'cmd') return;
    const reply = handler(frame.action ?? '', frame.args ?? {});
    if (reply === 'silent') return;
    ext.socket.send(JSON.stringify({ type: 'result', id: frame.id, ...reply }));
  });
}

describe('reading-companion 插件：默认关', () => {
  it('不监听、request 拒 disabled、status 如实', async () => {
    const ctx = await boot();
    const status = ctx.readingCompanion.status();
    expect(status).toMatchObject({ enabled: false, listening: false, connected: false, recentlyAlive: false, tokenConfigured: false, port: 18931 });
    await expect(ctx.readingCompanion.request('page_read')).rejects.toMatchObject({ code: 'disabled' });
    // 默认端口没人在听（插件没起服务）
    await new Promise<void>((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port: ctx.readingCompanion.config.port });
      socket.once('connect', () => {
        socket.destroy();
        // 端口被本机别的进程占着也可能连上——那就至少确认不是本插件在听
        expect(ctx.readingCompanion.status().listening).toBe(false);
        resolve();
      });
      socket.once('error', () => resolve());
    });
    expect(() => ctx.readingCompanion.exportExtension(tmpDir('cpm-rc-dl-'))).toThrow(ReadingCompanionError);
  });
});

describe('reading-companion 插件：连入鉴权', () => {
  it('首次启用自动生成令牌；令牌不对 4001、网页 Origin 4003、扩展 Origin / 无 Origin 放行', async () => {
    const ctx = await boot();
    const { port, token } = await enable(ctx);
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(ctx.readingCompanion.status().tokenConfigured).toBe(true);

    const wrong = await connect(port, 'f'.repeat(32));
    expect((await wrong.closed).code).toBe(READING_COMPANION_CLOSE.badToken);

    const web = await connect(port, token, { Origin: 'https://evil.example.com' });
    expect((await web.closed).code).toBe(READING_COMPANION_CLOSE.forbiddenOrigin);

    const ext = await connectExtension(ctx, port, token);
    expect(ext.socket.readyState).toBe(WebSocket.OPEN);
    expect(ctx.readingCompanion.status()).toMatchObject({ connected: true, extensionVersion: '0.2.0', browser: 'Mozilla/5.0 Chrome/151' });

    // 无 Origin 的本机客户端（脚本 / 测试）凭令牌也放行；新连接顶掉旧连接
    const local = await connect(port, token, {});
    expect((await ext.closed).code).toBe(READING_COMPANION_CLOSE.replaced);
    expect(local.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('admitConnection：缺令牌 / 空令牌一律拒', () => {
    expect(admitConnection({ url: '/', headers: {} }, 'a'.repeat(32))).toBe('bad_token');
    expect(admitConnection({ url: '/?token=', headers: {} }, '')).toBe('bad_token');
    expect(admitConnection({ url: `/?token=${'a'.repeat(32)}`, headers: { origin: 'chrome-extension://x' } }, 'a'.repeat(32))).toBe('ok');
    expect(admitConnection({ url: `/?token=${'a'.repeat(32)}`, headers: { origin: 'http://localhost:46173' } }, 'a'.repeat(32))).toBe('forbidden_origin');
  });

  it('换令牌：在线扩展被踢（4001），新令牌才能连', async () => {
    const ctx = await boot();
    const { port, token } = await enable(ctx);
    const ext = await connectExtension(ctx, port, token);
    const next = 'b'.repeat(32);
    ctx.configCenter.set('reading-companion', 'token', next);
    expect((await ext.closed).code).toBe(READING_COMPANION_CLOSE.badToken);
    const stale = await connect(port, token);
    expect((await stale.closed).code).toBe(READING_COMPANION_CLOSE.badToken);
    await connectExtension(ctx, port, next);
  });
});

describe('reading-companion 插件：请求 / 结果 / 事件', () => {
  it('cmd 按 id 路由，成功回 data、失败回机器码、未知码归 script_error', async () => {
    const ctx = await boot();
    const { port, token } = await enable(ctx);
    const ext = await connectExtension(ctx, port, token);
    autoReply(ext, (action, args) => {
      if (action === 'page_read') return { ok: true, data: { title: 'Doc', url: 'https://a.example', blocks: [], paragraphs: 3 } };
      if (action === 'highlight') return { ok: false, error: { code: 'block_not_found', message: `block=${String(args.block)}` } };
      return { ok: false, error: { code: 'weird_code' } };
    });
    const [read, highlight, other] = await Promise.allSettled([
      ctx.readingCompanion.request('page_read'),
      ctx.readingCompanion.request('highlight', { block: 9, note: 'x' }),
      ctx.readingCompanion.request('tour_state'),
    ]);
    expect(read).toMatchObject({ status: 'fulfilled', value: { title: 'Doc', paragraphs: 3 } });
    expect(highlight.status).toBe('rejected');
    expect((highlight as PromiseRejectedResult).reason).toMatchObject({ code: 'block_not_found', detail: 'block=9' });
    expect((other as PromiseRejectedResult).reason).toMatchObject({ code: 'script_error' });
    const commands = ext.frames.filter((frame) => frame.type === 'cmd');
    expect(commands.map((frame) => frame.action)).toEqual(['page_read', 'highlight', 'tour_state']);
    expect(new Set(commands.map((frame) => frame.id)).size).toBe(3);
  });

  it('超时回 timeout；中途断线回 disconnected；外部取消按 signal 抛', async () => {
    const ctx = await boot();
    const { port, token } = await enable(ctx);
    const ext = await connectExtension(ctx, port, token);
    autoReply(ext, () => 'silent');
    await expect(ctx.readingCompanion.request('page_read', {}, { timeoutMs: 50 })).rejects.toMatchObject({ code: 'timeout' });
    const controller = new AbortController();
    const aborted = ctx.readingCompanion.request('page_read', {}, { signal: controller.signal });
    controller.abort(new Error('cancelled by task'));
    await expect(aborted).rejects.toThrow('cancelled by task');
    const pending = ctx.readingCompanion.request('page_read', {}, { timeoutMs: 5_000 });
    ext.socket.close();
    await expect(pending).rejects.toMatchObject({ code: 'disconnected' });
  });

  it('从没连过 = not_connected；近期在线又断了 = 宽限内等它回来', async () => {
    const ctx = await boot();
    const { port, token } = await enable(ctx);
    await expect(ctx.readingCompanion.request('page_read')).rejects.toMatchObject({ code: 'not_connected' });
    const first = await connectExtension(ctx, port, token);
    first.socket.close();
    await waitFor(() => !ctx.readingCompanion.status().connected);
    expect(ctx.readingCompanion.status().recentlyAlive).toBe(true);
    // 断线宽限：请求先挂着，扩展回来后照常执行
    const request = ctx.readingCompanion.request<{ ok: boolean }>('highlight_clear');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const second = await connect(port, token);
    autoReply(second, () => ({ ok: true, data: { ok: true } }));
    second.socket.send(JSON.stringify({ type: 'hello', version: '0.2.0' }));
    await expect(request).resolves.toEqual({ ok: true });
  });

  it('事件归一化分发（坏事件丢弃）；扩展连上时发 connected', async () => {
    const ctx = await boot();
    const { port, token } = await enable(ctx);
    const events: ReadingCompanionEvent[] = [];
    ctx.readingCompanion.onEvent((event) => events.push(event));
    const ext = await connectExtension(ctx, port, token);
    ext.socket.send(JSON.stringify({ type: 'event', name: 'tour_step', data: { index: 2, total: 5, block: 7, note: '第三段' } }));
    ext.socket.send(JSON.stringify({ type: 'event', name: 'tour_step', data: { index: -1, total: 5 } }));
    ext.socket.send(JSON.stringify({ type: 'event', name: 'unknown_event', data: {} }));
    ext.socket.send(JSON.stringify({ type: 'event', name: 'page_changed', data: { url: 'https://b.example' } }));
    ext.socket.send(JSON.stringify({ type: 'event', name: 'tour_end' }));
    await waitFor(() => events.length >= 4);
    expect(events).toEqual([
      { name: 'connected', browser: 'Mozilla/5.0 Chrome/151' },
      { name: 'tour_step', index: 2, total: 5, block: 7, note: '第三段' },
      { name: 'page_changed', url: 'https://b.example' },
      { name: 'tour_end' },
    ]);
  });

  it('关掉总开关：停监听，在途请求按 disabled 失败', async () => {
    const ctx = await boot();
    const { port, token } = await enable(ctx);
    const ext = await connectExtension(ctx, port, token);
    autoReply(ext, () => 'silent');
    const pending = ctx.readingCompanion.request('page_read', {}, { timeoutMs: 5_000 });
    ctx.configCenter.set('reading-companion', 'enabled', false);
    await expect(pending).rejects.toMatchObject({ code: 'disabled' });
    await ext.closed;
    expect(ctx.readingCompanion.status()).toMatchObject({ enabled: false, listening: false, connected: false });
    await expect(connect(port, token)).rejects.toBeDefined();
  });

  it('端口被占：status.listenError=port_in_use', async () => {
    const blocker = net.createServer();
    const port = await new Promise<number>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve((blocker.address() as net.AddressInfo).port)));
    try {
      const ctx = await boot();
      ctx.configCenter.setMany('reading-companion', { port, enabled: true });
      await waitFor(() => ctx.readingCompanion.status().listenError !== undefined);
      expect(ctx.readingCompanion.status()).toMatchObject({ listening: false, listenError: 'port_in_use' });
    } finally {
      blocker.close();
    }
  });
});

describe('reading-companion 插件：导出扩展', () => {
  it('写出扩展目录，config.js 带真实端口与令牌；重新导出原地替换；不碰同名的别人的目录', async () => {
    const extensionDir = tmpDir('cpm-rc-ext-');
    fs.writeFileSync(path.join(extensionDir, 'manifest.json'), '{"manifest_version":3}');
    fs.writeFileSync(path.join(extensionDir, 'config.js'), "export const BRIDGE_PORT = 18931;\nexport const BRIDGE_TOKEN = '';\n");
    fs.writeFileSync(path.join(extensionDir, 'background.js'), '// bg');
    const ctx = await boot({ extensionDir });
    const { port, token } = await enable(ctx);
    const downloads = tmpDir('cpm-rc-dl-');
    const result = ctx.readingCompanion.exportExtension(downloads);
    expect(result).toEqual({ path: path.join(downloads, READING_COMPANION_EXPORT_DIR), port });
    const config = fs.readFileSync(path.join(result.path, 'config.js'), 'utf8');
    expect(config).toContain(`export const BRIDGE_PORT = ${port};`);
    expect(config).toContain(`export const BRIDGE_TOKEN = '${token}';`);
    expect(fs.readFileSync(path.join(result.path, 'background.js'), 'utf8')).toBe('// bg');
    // 重新导出：旧文件不残留
    fs.writeFileSync(path.join(result.path, 'stale.txt'), 'x');
    ctx.readingCompanion.exportExtension(downloads);
    expect(fs.existsSync(path.join(result.path, 'stale.txt'))).toBe(false);
    // 用户自己的同名目录（没有导出标记）：拒绝覆盖
    const other = tmpDir('cpm-rc-dl2-');
    fs.mkdirSync(path.join(other, READING_COMPANION_EXPORT_DIR));
    fs.writeFileSync(path.join(other, READING_COMPANION_EXPORT_DIR, 'mine.txt'), 'keep');
    expect(() => ctx.readingCompanion.exportExtension(other)).toThrow();
    expect(fs.readFileSync(path.join(other, READING_COMPANION_EXPORT_DIR, 'mine.txt'), 'utf8')).toBe('keep');
  });

  it('随包扩展目录存在且 manifest 是 MV3（导出源）', async () => {
    const ctx = await boot();
    await enable(ctx);
    const downloads = tmpDir('cpm-rc-dl-');
    const result = ctx.readingCompanion.exportExtension(downloads);
    const manifest = JSON.parse(fs.readFileSync(path.join(result.path, 'manifest.json'), 'utf8')) as { manifest_version: number };
    expect(manifest.manifest_version).toBe(3);
    expect(fs.readdirSync(result.path)).toEqual(expect.arrayContaining(['background.js', 'content.js', 'content.css', 'reading-core.js', 'config.js']));
  });
});

describe('reading-companion 插件：后台备好的剧本', () => {
  it('normalizeTourSteps：坏步丢弃、编号转整数、超 12 步截断', () => {
    expect(normalizeTourSteps('x')).toEqual([]);
    expect(normalizeTourSteps([{ block: '3', note: ' 第一段 ' }, { note: '没目标' }, { block: -1 }, { text: '标题' }, null])).toEqual([
      { block: 3, note: '第一段' },
      { text: '标题' },
    ]);
    expect(normalizeTourSteps(Array.from({ length: 20 }, (_, i) => ({ block: i + 1 })))).toHaveLength(12);
  });

  it('取走即清、过期作废', async () => {
    let now = 1_000_000;
    const ctx = await boot({ now: () => now });
    ctx.readingCompanion.setPreparedTour([{ block: 2, note: 'a' }]);
    expect(ctx.readingCompanion.hasPreparedTour()).toBe(true);
    expect(ctx.readingCompanion.takePreparedTour()).toEqual([{ block: 2, note: 'a' }]);
    expect(ctx.readingCompanion.takePreparedTour()).toBeUndefined();
    ctx.readingCompanion.setPreparedTour([{ block: 2 }]);
    now += READING_COMPANION_PREPARED_TOUR_TTL_MS + 1;
    expect(ctx.readingCompanion.hasPreparedTour()).toBe(false);
    expect(ctx.readingCompanion.takePreparedTour()).toBeUndefined();
  });
});
