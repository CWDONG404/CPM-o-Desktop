/**
 * 浏览器伴读端到端（docs/reading-companion.md）：真 Chromium + 真 MV3 扩展（导出目录）+ 真 core 插件。
 *
 * 只在设了 `CPM_RC_CHROME=<Chromium 可执行文件>` 时跑，否则整组跳过。品牌版 Google Chrome 137+ 不认 `--load-extension`，
 * 用 Playwright 缓存里的 Chrome for Testing / Chromium，例如：
 *   CPM_RC_CHROME="$HOME/Library/Caches/ms-playwright/chromium-1254/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
 * （`chromium_headless_shell` 不支持扩展。）可选 `CPM_RC_SCREENSHOT_DIR=<目录>`：把高亮 / 导览气泡截图写进去，供人看视觉。
 *
 * 链路：插件起 WS 服务 → exportExtension 写出扩展（真端口 / 令牌）→ Chromium `--headless=new --load-extension` 加载 →
 * 扩展 service worker 连回插件 → 测试经 `ctx.readingCompanion.request()` 下发全部命令，用 CDP（`ws` 直连，不引 Playwright）
 * 打开页面、点气泡按钮、核对页面 DOM。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import WebSocket from 'ws';
import type {
  ReadingCompanionControl,
  ReadingCompanionEvent,
  ReadingCompanionPageRead,
  ReadingCompanionSectionRead,
  ReadingCompanionTab,
  ReadingCompanionTourState,
} from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as readingCompanionPlugin from '../src/plugins/reading-companion';
import { ReadingCompanionError } from '../src/plugins/reading-companion';

const CHROME = process.env.CPM_RC_CHROME ?? '';
const EXTENSION_NAME = 'CPM-o 浏览器伴读';
const SCREENSHOT_DIR = process.env.CPM_RC_SCREENSHOT_DIR ?? '';

// ─────────────────────────────────────────────────────────────
// 小工具
// ─────────────────────────────────────────────────────────────

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`waitFor timeout (${timeoutMs} ms): ${what}`);
    await sleep(50);
  }
}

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

/** 期望请求以某个机器码失败。 */
async function expectCode(promise: Promise<unknown>, code: string): Promise<ReadingCompanionError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ReadingCompanionError);
    expect((error as ReadingCompanionError).code).toBe(code);
    return error as ReadingCompanionError;
  }
  throw new Error(`expected ReadingCompanionError(${code}), but the request succeeded`);
}

// ─────────────────────────────────────────────────────────────
// 测试页面
// ─────────────────────────────────────────────────────────────

const LONG_PARAGRAPH =
  'This paragraph is deliberately long so that section_read with full=true returns more than the ninety-character preview. ' +
  'It keeps going with a second sentence about reading companions, highlights and guided tours, ' +
  'and a third sentence that pushes it well past two hundred characters so truncation is obvious.';

const SECTIONS = [
  { id: 'intro', title: 'Why reading companions help', lead: 'Reading a long technical article alone is slow' },
  { id: 'design', title: 'How the extension is wired', lead: 'The extension keeps a WebSocket to the desktop app' },
  { id: 'tour', title: 'Guided tours step by step', lead: 'A tour walks through two to eight page modules' },
  { id: 'risks', title: 'Risks and mitigations', lead: 'Only the local desktop app may connect to the port' },
];

function articleHtml(): string {
  const sections = SECTIONS.map((s, si) => {
    const paragraphs = Array.from({ length: 6 }, (_, pi) =>
      si === 0 && pi === 1
        ? `<p id="long">${LONG_PARAGRAPH}</p>`
        : `<p>${s.lead}; paragraph ${pi + 1} of section ${si + 1} adds a few more words to read.</p>`,
    ).join('\n');
    return `<section id="${s.id}" class="module"><h2>${s.title}</h2>\n${paragraphs}\n</section>`;
  }).join('\n');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Reading companion test article</title>
<style>
  body { margin: 0; font: 16px/1.6 Georgia, serif; color: #222; background: #fafaf7; }
  main { max-width: 720px; margin: 0 auto; padding: 32px 24px 400px; }
  h1 { font-size: 30px; margin: 0 0 24px; }
  section { margin: 0 0 40px; padding: 8px 0; }
  form { display: flex; gap: 8px; align-items: center; padding: 16px; border: 1px solid #ddd; border-radius: 8px; }
</style></head>
<body><main>
<h1 id="title">A field guide to the browser reading companion</h1>
${sections}
<section id="try" class="module"><h2>Try it yourself</h2>
<form onsubmit="return false">
  <label for="name">Name</label><input id="name" name="name" placeholder="Your name">
  <button id="btn" type="button" onclick="this.textContent = 'Pressed!'">Press me</button>
</form>
<p>The form above is used by the act command: fill sets the value, click presses the button.</p>
</section>
</main>
<script>
  window.__inputEvents = 0;
  window.__changeEvents = 0;
  document.getElementById('name').addEventListener('input', () => { window.__inputEvents += 1; });
  document.getElementById('name').addEventListener('change', () => { window.__changeEvents += 1; });
</script>
</body></html>`;
}

const SECOND_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Second page</title></head>
<body><main><h1>Second page</h1><p>This is the second page that the goto command navigates to.</p></main></body></html>`;

// ─────────────────────────────────────────────────────────────
// CDP（DevTools 协议，flatten 会话）
// ─────────────────────────────────────────────────────────────

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message: string };
  sessionId?: string;
}

class Cdp {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();

  private constructor(private readonly socket: WebSocket) {
    socket.on('message', (data) => {
      const msg = JSON.parse(String(data)) as CdpMessage;
      if (typeof msg.id !== 'number') return;
      const waiter = this.pending.get(msg.id);
      if (waiter === undefined) return;
      this.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) waiter.reject(new Error(`CDP ${msg.error.message}`));
      else waiter.resolve(msg.result ?? {});
    });
    socket.on('close', () => {
      for (const waiter of this.pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('CDP connection closed'));
      }
      this.pending.clear();
    });
  }

  static async connect(url: string): Promise<Cdp> {
    const socket = new WebSocket(url, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    return new Cdp(socket);
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 20_000): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject, timer });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  close(): void {
    this.socket.terminate();
  }
}

interface PageHandle {
  targetId: string;
  sessionId: string;
}

// ─────────────────────────────────────────────────────────────
// 套件
// ─────────────────────────────────────────────────────────────

describe.skipIf(!CHROME)('浏览器伴读：真 Chromium + 真扩展 + 真插件（CPM_RC_CHROME）', { timeout: 60_000 }, () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const events: ReadingCompanionEvent[] = [];
  let ctx: Context;
  let chrome: ChildProcess | undefined;
  let chromeLog = '';
  let cdp: Cdp;
  let baseUrl = '';
  let article: PageHandle;

  const rc = () => ctx.readingCompanion;
  const request = <T = unknown>(action: Parameters<Context['readingCompanion']['request']>[0], args: Record<string, unknown> = {}) =>
    rc().request<T>(action, args);

  async function evaluate<T = unknown>(page: PageHandle, expression: string): Promise<T> {
    const res = await cdp.send<{ result: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true },
      page.sessionId,
    );
    if (res.exceptionDetails) throw new Error(`page eval failed: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
    return res.result.value as T;
  }

  async function openPage(url: string): Promise<PageHandle> {
    const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url });
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    const page = { targetId, sessionId };
    await waitForLoad(page, url);
    return page;
  }

  async function waitForLoad(page: PageHandle, url: string): Promise<void> {
    await waitFor(
      async () => {
        try {
          const state = await evaluate<{ href: string; ready: string }>(page, '({ href: location.href, ready: document.readyState })');
          return state.href === url && state.ready === 'complete';
        } catch {
          return false; // 导航中，执行上下文被换掉
        }
      },
      20_000,
      `page load ${url}`,
    );
  }

  async function activate(page: PageHandle): Promise<void> {
    await cdp.send('Target.activateTarget', { targetId: page.targetId });
    await cdp.send('Page.bringToFront', {}, page.sessionId);
  }

  /** 从 index 起等某个事件。 */
  async function waitEvent<N extends ReadingCompanionEvent['name']>(name: N, from: number, timeoutMs = 10_000): Promise<Extract<ReadingCompanionEvent, { name: N }>> {
    return waitFor(
      () => events.slice(from).find((e): e is Extract<ReadingCompanionEvent, { name: N }> => e.name === name),
      timeoutMs,
      `event ${name}`,
    );
  }

  /** 点气泡上的按钮（主世界 DOM 里的真按钮元素；content script 的监听在隔离世界，DOM 事件照常送达）。 */
  async function clickBubble(page: PageHandle, act: string): Promise<void> {
    const clicked = await evaluate<boolean>(
      page,
      `(() => { const b = document.querySelector('.__cpmo-root .__cpmo-bubble button[data-cpmo-act="${act}"]'); if (!b) return false; b.click(); return true; })()`,
    );
    expect(clicked, `bubble button ${act}`).toBe(true);
  }

  async function overlay(page: PageHandle): Promise<{ roots: number; box: boolean; bubble: boolean; note: string; noteHtml: string; counter: string; buttons: string[]; labels: string[] }> {
    return evaluate(
      page,
      `(() => {
        const root = document.querySelector('.__cpmo-root');
        const note = root && root.querySelector('.__cpmo-note');
        const counter = root && root.querySelector('.__cpmo-counter');
        return {
          roots: document.querySelectorAll('.__cpmo-root').length,
          box: !!(root && root.querySelector('.__cpmo-box')),
          bubble: !!(root && root.querySelector('.__cpmo-bubble')),
          note: note ? note.textContent : '',
          noteHtml: note ? note.innerHTML : '',
          counter: counter ? counter.textContent : '',
          buttons: root ? Array.from(root.querySelectorAll('.__cpmo-actions button')).map((b) => b.getAttribute('data-cpmo-act')) : [],
          labels: root ? Array.from(root.querySelectorAll('.__cpmo-actions button')).map((b) => b.textContent) : [],
        };
      })()`,
    );
  }

  /** 高亮框是否框住了指定编号的元素（容忍标题扩展到模块、6px 留白）。换目标时框带约 0.3 s 过渡，用 waitBoxCovers 等它到位。 */
  async function boxCovers(page: PageHandle, block: number): Promise<boolean> {
    return evaluate<boolean>(
      page,
      `(() => {
        const box = document.querySelector('.__cpmo-root .__cpmo-box');
        const el = document.querySelector('[data-cpmo-block="${block}"]');
        if (!box || !el) return false;
        const b = box.getBoundingClientRect(), r = el.getBoundingClientRect();
        return b.left <= r.left + 1 && b.top <= r.top + 1 && b.right >= r.right - 1 && b.bottom >= r.bottom - 1;
      })()`,
    );
  }

  async function waitBoxCovers(page: PageHandle, block: number): Promise<void> {
    await waitFor(() => boxCovers(page, block), 5_000, `box covers block ${block}`);
  }

  /** 截图（亮 / 暗两种系统配色各一张：气泡配色跟随 prefers-color-scheme）。只在设了 CPM_RC_SCREENSHOT_DIR 时截。 */
  async function screenshot(page: PageHandle, name: string): Promise<void> {
    if (!SCREENSHOT_DIR) return;
    await sleep(700); // 等进场动画 / 平滑滚动结束
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    for (const scheme of ['light', 'dark']) {
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] }, page.sessionId);
      await sleep(150);
      const { data } = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, page.sessionId);
      fs.writeFileSync(path.join(SCREENSHOT_DIR, `${name}-${scheme}.png`), Buffer.from(data, 'base64'));
    }
    await cdp.send('Emulation.setEmulatedMedia', { features: [] }, page.sessionId);
  }

  /**
   * 本扩展 service worker 的 CDP 会话（每次现找：SW 被回收 / 扩展重新加载后 target 会换）。Chromium 自带的组件扩展
   * （如 Gemini in Chrome）也有 background.js，按 manifest 名字认自己的。
   */
  async function serviceWorker(): Promise<{ targetId: string; sessionId: string; extensionId: string }> {
    return waitFor(
      async () => {
        const { targetInfos } = await cdp.send<{ targetInfos: Array<{ targetId: string; url: string; type: string }> }>('Target.getTargets');
        for (const t of targetInfos) {
          if (t.type !== 'service_worker' || !t.url.startsWith('chrome-extension://')) continue;
          const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: t.targetId, flatten: true });
          const res = await cdp.send<{ result: { value?: unknown } }>(
            'Runtime.evaluate',
            { expression: '[chrome.runtime.getManifest().name, chrome.runtime.id]', returnByValue: true },
            sessionId,
          );
          const [name, extensionId] = (res.result.value ?? []) as [string, string];
          if (name === EXTENSION_NAME) return { targetId: t.targetId, sessionId, extensionId };
          await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
        }
        return undefined;
      },
      10_000,
      'extension service worker target',
    );
  }

  async function tabs(): Promise<ReadingCompanionTab[]> {
    return request<ReadingCompanionTab[]>('tabs_list');
  }

  beforeAll(async () => {
    // ── core 插件 ──
    ctx = new Context();
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-rc-e2e-cfg-'));
    cleanups.push(() => fs.rmSync(cfgDir, { recursive: true, force: true }));
    ctx.configFile = path.join(cfgDir, 'no-such-config.json');
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    await ctx.start();
    cleanups.push(() => ctx.stop());
    ctx.plugin(configCenterPlugin);
    ctx.plugin(readingCompanionPlugin);
    await sleep(10);
    const port = await freePort();
    ctx.configCenter.setMany('reading-companion', { port, enabled: true });
    await waitFor(() => rc().status().listening && rc().status().tokenConfigured, 5_000, 'plugin listening');
    rc().onEvent((event) => events.push(event));

    // ── 导出扩展 ──
    const exportRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-rc-e2e-ext-'));
    cleanups.push(() => fs.rmSync(exportRoot, { recursive: true, force: true }));
    const exported = rc().exportExtension(exportRoot);
    expect(exported.port).toBe(port);
    expect(fs.readFileSync(path.join(exported.path, 'config.js'), 'utf8')).toContain(`BRIDGE_PORT = ${port};`);

    // ── 本地 http 页面 ──
    const server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      if (url.startsWith('/article')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(articleHtml());
      } else if (url.startsWith('/second')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(SECOND_HTML);
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr !== null ? addr.port : 0}`;

    // ── Chromium ──
    const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-rc-e2e-chrome-'));
    cleanups.push(() => fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }));
    chrome = spawn(
      CHROME,
      [
        '--headless=new',
        `--user-data-dir=${userDataDir}`,
        `--load-extension=${exported.path}`,
        `--disable-extensions-except=${exported.path}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-port=0',
        '--window-size=1280,860',
        '--lang=zh-CN', // 气泡文案按 navigator.language 选中文 / 英文：钉死中文
        '--use-mock-keychain',
        '--password-store=basic',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    chrome.stderr?.on('data', (chunk: Buffer) => {
      chromeLog = (chromeLog + String(chunk)).slice(-20_000);
    });
    const proc = chrome;
    cleanups.push(async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
      proc.kill('SIGTERM');
      const killTimer = setTimeout(() => proc.kill('SIGKILL'), 3_000);
      await Promise.race([exited, sleep(6_000)]);
      clearTimeout(killTimer);
    });
    const portFile = path.join(userDataDir, 'DevToolsActivePort');
    const [devtoolsPort, devtoolsPath] = await waitFor(
      () => {
        if (proc.exitCode !== null) throw new Error(`Chromium exited early (${proc.exitCode}):\n${chromeLog}`);
        if (!fs.existsSync(portFile)) return undefined;
        const lines = fs.readFileSync(portFile, 'utf8').split('\n').filter(Boolean);
        return lines.length >= 2 ? lines : undefined;
      },
      30_000,
      'DevToolsActivePort',
    );
    cdp = await Cdp.connect(`ws://127.0.0.1:${devtoolsPort}${devtoolsPath}`);
    cleanups.push(() => cdp.close());

    // 扩展 service worker 连回插件（导出的令牌 + chrome-extension:// Origin）
    await waitFor(() => rc().status().connected && rc().status().extensionVersion !== undefined, 30_000, `extension connected\n${chromeLog}`);
    expect(rc().status().extensionVersion).toBe('0.2.0');
    expect(rc().status().browser).toMatch(/Chrome/);
    expect(events.some((e) => e.name === 'connected')).toBe(true);

    article = await openPage(`${baseUrl}/article`);
    await activate(article);
  }, 90_000);

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch {
        // 尽量清干净
      }
    }
  }, 30_000);

  // ── 读结构 ──

  let pageRead: ReadingCompanionPageRead;
  let controls: ReadingCompanionControl[];

  it('page_read：标题 / 地址 / 编号模块 / 段落数；interactive 列出输入框与按钮', async () => {
    pageRead = await request<ReadingCompanionPageRead>('page_read');
    expect(pageRead.title).toBe('Reading companion test article');
    expect(pageRead.url).toBe(`${baseUrl}/article`);
    expect(pageRead.lang).toBe('en');
    expect(pageRead.paragraphs).toBeGreaterThanOrEqual(20);
    expect(pageRead.blocks.length).toBeGreaterThanOrEqual(5);
    expect(pageRead.blocks.length).toBeLessThanOrEqual(20);
    for (const block of pageRead.blocks) expect(Number.isInteger(block.block) && block.block > 0).toBe(true);
    expect(new Set(pageRead.blocks.map((b) => b.block)).size).toBe(pageRead.blocks.length);
    const headings = pageRead.blocks.map((b) => b.heading);
    for (const s of SECTIONS) expect(headings).toContain(s.title);
    expect(pageRead.interactive).toBeUndefined();
    // 编号真打在 DOM 上
    const tagged = await evaluate<string>(article, `document.querySelector('[data-cpmo-block="${pageRead.blocks[0]!.block}"]')?.tagName ?? ''`);
    expect(tagged).not.toBe('');

    const withControls = await request<ReadingCompanionPageRead>('page_read', { interactive: true });
    controls = withControls.interactive ?? [];
    const input = controls.find((c) => c.tag === 'input');
    const button = controls.find((c) => c.tag === 'button');
    expect(input).toMatchObject({ type: '', text: 'Name' });
    expect(button).toMatchObject({ type: 'button', text: 'Press me' });
    // 同一元素再读编号不变
    const again = await request<ReadingCompanionPageRead>('page_read');
    expect(again.blocks.map((b) => b.block)).toEqual(pageRead.blocks.map((b) => b.block));
  });

  let sectionItems: ReadingCompanionSectionRead['items'];

  it('section_read：分页 offset/limit、full 返回全文、按模块读、未知编号 block_not_found', async () => {
    const first = await request<ReadingCompanionSectionRead>('section_read');
    expect(first.offset).toBe(0);
    expect(first.total).toBe(pageRead.paragraphs);
    expect(first.items.length).toBe(Math.min(40, first.total));
    expect(first.note).toBeUndefined();
    sectionItems = first.items;
    const long = first.items.find((i) => i.text.startsWith('This paragraph is deliberately long'));
    expect(long).toBeDefined();
    expect(Array.from(long!.text)).toHaveLength(90);

    const page = await request<ReadingCompanionSectionRead>('section_read', { offset: 5, limit: 3 });
    expect(page.offset).toBe(5);
    expect(page.items.map((i) => i.block)).toEqual(first.items.slice(5, 8).map((i) => i.block));

    const full = await request<ReadingCompanionSectionRead>('section_read', { full: true });
    expect(full.items.find((i) => i.block === long!.block)?.text).toBe(LONG_PARAGRAPH);

    const intro = pageRead.blocks.find((b) => b.heading === SECTIONS[0]!.title)!;
    const scoped = await request<ReadingCompanionSectionRead>('section_read', { block: intro.block });
    expect(scoped.root).toBe(intro.block);
    expect(scoped.total).toBe(7); // h2 + 6 段
    expect(scoped.items[0]).toMatchObject({ tag: 'h2', text: SECTIONS[0]!.title });

    const missing = await expectCode(request('section_read', { block: 99_999 }), 'block_not_found');
    expect(missing.detail).toMatch(/^block=99999 candidates=\d/);
    await expectCode(request('section_read', { block: 'abc' }), 'bad_args');
  });

  // ── 高亮 ──

  it('highlight：框住目标、气泡讲解词按纯文本显示；「知道了」回发 highlight_ack', async () => {
    const target = pageRead.blocks.find((b) => b.heading === SECTIONS[1]!.title)!;
    const note = '<b>注意</b> 这一块讲扩展如何连回桌面端 & 心跳';
    const res = await request<{ block: number }>('highlight', { block: target.block, note });
    expect(res).toEqual({ block: target.block });
    await waitBoxCovers(article, target.block);
    const ui = await overlay(article);
    expect(ui).toMatchObject({ box: true, bubble: true, note, counter: '', buttons: ['ack'] });
    expect(ui.noteHtml).not.toContain('<b>'); // textContent，不是 HTML
    await screenshot(article, 'rc-e2e-highlight');

    const from = events.length;
    await clickBubble(article, 'ack');
    await waitEvent('highlight_ack', from);
    expect((await overlay(article)).bubble).toBe(false);
  });

  it('highlight 按文字兜底；highlight_clear 清掉；未知编号 block_not_found', async () => {
    const res = await request<{ block: number }>('highlight', { text: 'Guided tours step by step' });
    expect(Number.isInteger(res.block)).toBe(true);
    const ui = await overlay(article);
    expect(ui.bubble).toBe(true);
    expect(ui.note).toBe('Guided tours step by step'); // 缺讲解词 = 目标标题
    expect(await request('highlight_clear')).toEqual({ ok: true });
    expect((await overlay(article)).bubble).toBe(false);
    await expectCode(request('highlight', { block: 99_999, note: 'x' }), 'block_not_found');
    await expectCode(request('highlight', { note: 'x' }), 'bad_args');
  });

  // ── 导览 ──

  it('tour 显式步骤 + tour_control next/prev/goto/end + tour_state；模型翻页不回发事件；结束后 no_tour', async () => {
    const steps = SECTIONS.slice(0, 3).map((s, i) => ({ block: pageRead.blocks.find((b) => b.heading === s.title)!.block, note: `第 ${i + 1} 步：${s.title}` }));
    const from = events.length;
    const started = await request<ReadingCompanionTourState>('tour', { steps });
    expect(started).toEqual({ active: true, index: 0, total: 3, block: steps[0]!.block, note: steps[0]!.note });
    let ui = await overlay(article);
    expect(ui).toMatchObject({ note: steps[0]!.note, counter: '1 / 3', buttons: ['end', 'next'], labels: ['结束', '下一步'] });
    await waitBoxCovers(article, steps[0]!.block);
    await screenshot(article, 'rc-e2e-tour');

    expect(await request<ReadingCompanionTourState>('tour_state')).toEqual(started);
    expect(await request<ReadingCompanionTourState>('tour_control', { action: 'next' })).toMatchObject({ active: true, index: 1, block: steps[1]!.block });
    ui = await overlay(article);
    expect(ui).toMatchObject({ note: steps[1]!.note, counter: '2 / 3', buttons: ['end', 'prev', 'next'], labels: ['结束', '上一步', '下一步'] });
    await waitBoxCovers(article, steps[1]!.block);
    expect(await request<ReadingCompanionTourState>('tour_control', { action: 'prev' })).toMatchObject({ index: 0 });
    expect(await request<ReadingCompanionTourState>('tour_control', { action: 'goto', index: 2 })).toMatchObject({ index: 2, block: steps[2]!.block });
    expect((await overlay(article)).labels).toEqual(['结束', '上一步', '完成']); // 最后一步主按钮是「完成」（动作仍是 next）
    expect(await request<ReadingCompanionTourState>('tour_control', { action: 'next' })).toMatchObject({ index: 2 }); // 到头停住
    await expectCode(request('tour_control', { action: 'goto' }), 'bad_args');
    await expectCode(request('tour_control', { action: 'jump' }), 'bad_args');
    expect(await request<ReadingCompanionTourState>('tour_state')).toMatchObject({ active: true, index: 2 });
    expect(await request<ReadingCompanionTourState>('tour_control', { action: 'end' })).toEqual({ active: false, ended: true });
    expect((await overlay(article)).bubble).toBe(false);
    expect(await request<ReadingCompanionTourState>('tour_state')).toEqual({ active: false });
    await expectCode(request('tour_control', { action: 'next' }), 'no_tour');

    await sleep(400);
    expect(events.slice(from).filter((e) => e.name !== 'connected')).toEqual([]); // 模型驱动的翻页 / 结束一律不回发
  });

  it('tour 空步骤 = 按页面模块自动排步（≤8）', async () => {
    const started = await request<ReadingCompanionTourState>('tour', { steps: [] });
    expect(started.active).toBe(true);
    expect(started.index).toBe(0);
    expect(started.total).toBeGreaterThanOrEqual(2);
    expect(started.total).toBeLessThanOrEqual(8);
    expect(pageRead.blocks.map((b) => b.block)).toContain(started.block);
    expect(started.note).not.toBe('');
    expect((await overlay(article)).counter).toBe(`1 / ${started.total}`);
    await request('tour_control', { action: 'end' });
    await expectCode(request('tour', { steps: [{ block: 99_999, note: 'x' }] }), 'block_not_found');
    await expectCode(request('tour', { steps: 'nope' }), 'bad_args');
  });

  it('用户点气泡「下一步 / 上一步 / 结束 / 完成」：回发 tour_step{index,total,block,note} 与 tour_end', async () => {
    const steps = SECTIONS.slice(0, 3).map((s, i) => ({ block: pageRead.blocks.find((b) => b.heading === s.title)!.block, note: `讲解 ${i + 1}` }));
    await request('tour', { steps });

    let from = events.length;
    await clickBubble(article, 'next');
    expect(await waitEvent('tour_step', from)).toEqual({ name: 'tour_step', index: 1, total: 3, block: steps[1]!.block, note: '讲解 2' });
    expect(await request<ReadingCompanionTourState>('tour_state')).toMatchObject({ index: 1 });
    await waitBoxCovers(article, steps[1]!.block);

    from = events.length;
    await clickBubble(article, 'prev');
    expect(await waitEvent('tour_step', from)).toEqual({ name: 'tour_step', index: 0, total: 3, block: steps[0]!.block, note: '讲解 1' });

    from = events.length;
    await clickBubble(article, 'end');
    await waitEvent('tour_end', from);
    expect((await overlay(article)).bubble).toBe(false);
    expect(await request<ReadingCompanionTourState>('tour_state')).toEqual({ active: false });

    // 最后一步点「完成」= tour_end
    await request('tour', { steps: steps.slice(0, 2) });
    from = events.length;
    await clickBubble(article, 'next');
    await waitEvent('tour_step', from);
    from = events.length;
    await clickBubble(article, 'next');
    await waitEvent('tour_end', from);
    expect(events.slice(from).filter((e) => e.name === 'tour_step')).toEqual([]);
  });

  // ── 翻译 ──

  it('translate_apply 把译文插在原段落后（纯文本）；translate_clear 清掉', async () => {
    const [a, b] = sectionItems.filter((i) => i.tag === 'p');
    const items = [
      { block: a!.block, translation: '第一段的译文 <i>不是斜体</i>' },
      { block: b!.block, translation: '第二段的译文' },
      { block: 99_999, translation: '找不到的编号被跳过' },
    ];
    expect(await request('translate_apply', { items })).toEqual({ applied: 2 });
    const dom = await evaluate<Array<{ prev: string | null; text: string; italic: boolean }>>(
      article,
      `Array.from(document.querySelectorAll('.__cpmo-trans')).map((n) => ({
        prev: n.previousElementSibling && n.previousElementSibling.getAttribute('data-cpmo-block'),
        text: n.textContent,
        italic: !!n.querySelector('i'),
      }))`,
    );
    expect(dom).toEqual([
      { prev: String(a!.block), text: items[0]!.translation, italic: false },
      { prev: String(b!.block), text: items[1]!.translation, italic: false },
    ]);
    // 同一段再译 = 替换不叠加
    expect(await request('translate_apply', { items: [{ block: a!.block, translation: '更新后的译文' }] })).toEqual({ applied: 1 });
    expect(await evaluate<number>(article, `document.querySelectorAll('.__cpmo-trans').length`)).toBe(2);
    // 译文不算段落
    expect((await request<ReadingCompanionSectionRead>('section_read')).total).toBe(pageRead.paragraphs);
    expect(await request('translate_clear')).toEqual({ removed: 2 });
    expect(await evaluate<number>(article, `document.querySelectorAll('.__cpmo-trans').length`)).toBe(0);
    await expectCode(request('translate_apply', {}), 'bad_args');
  });

  // ── 代操作 ──

  it('act fill / click / scroll_to 真改页面；不可填 / 坏动作 bad_args', async () => {
    const input = controls.find((c) => c.tag === 'input')!;
    const button = controls.find((c) => c.tag === 'button')!;
    expect(await request('act', { action: 'fill', block: input.block, value: 'Ada Lovelace' })).toEqual({ done: 'fill', block: input.block });
    const filled = await evaluate<{ value: string; input: number; change: number }>(
      article,
      `({ value: document.getElementById('name').value, input: window.__inputEvents, change: window.__changeEvents })`,
    );
    expect(filled).toEqual({ value: 'Ada Lovelace', input: 1, change: 1 });

    expect(await request('act', { action: 'click', block: button.block })).toEqual({ done: 'click', block: button.block });
    expect(await evaluate<string>(article, `document.getElementById('btn').textContent`)).toBe('Pressed!');

    await evaluate(article, `window.scrollTo(0, 0)`);
    const last = pageRead.blocks.find((b) => b.heading === SECTIONS[3]!.title)!;
    expect(await request('act', { action: 'scroll_to', block: last.block })).toEqual({ done: 'scroll_to', block: last.block });
    await waitFor(
      () =>
        evaluate<boolean>(
          article,
          `(() => { const r = document.querySelector('[data-cpmo-block="${last.block}"]').getBoundingClientRect(); return window.scrollY > 0 && r.top < innerHeight && r.bottom > 0; })()`,
        ),
      5_000,
      'scrolled into view',
    );

    const h1 = await request<ReadingCompanionSectionRead>('section_read', { limit: 1 });
    await expectCode(request('act', { action: 'fill', block: h1.items[0]!.block, value: 'x' }), 'bad_args');
    await expectCode(request('act', { action: 'hover', block: button.block }), 'bad_args');
    await expectCode(request('act', { action: 'click', block: 99_999 }), 'block_not_found');
    await expectCode(request('nope' as 'page_read'), 'unknown_action');
  });

  // ── 标签页 ──

  let articleTabId = 0;

  it('tabs_list / goto newTab / tab_activate；goto 只收 http(s)', async () => {
    const list = await tabs();
    const mine = list.find((t) => t.url === `${baseUrl}/article`);
    expect(mine).toMatchObject({ title: 'Reading companion test article', active: true });
    articleTabId = mine!.id;

    const opened = await request<{ tabId: number }>('goto', { url: `${baseUrl}/second`, newTab: true });
    expect(Number.isInteger(opened.tabId)).toBe(true);
    await waitFor(async () => (await tabs()).find((t) => t.id === opened.tabId && t.url === `${baseUrl}/second` && t.title === 'Second page'), 15_000, 'second tab loaded');
    expect((await tabs()).find((t) => t.id === opened.tabId)?.active).toBe(true);
    expect((await request<ReadingCompanionPageRead>('page_read')).title).toBe('Second page'); // 命令跟着活动标签页走

    expect(await request('tab_activate', { tabId: articleTabId })).toEqual({ ok: true, tabId: articleTabId });
    expect((await tabs()).find((t) => t.id === articleTabId)?.active).toBe(true);
    expect((await request<ReadingCompanionPageRead>('page_read')).title).toBe('Reading companion test article');

    await expectCode(request('goto', { url: 'javascript:alert(1)' }), 'bad_args');
    await expectCode(request('goto', { url: 'file:///etc/hosts' }), 'bad_args');
    await expectCode(request('goto', { url: 'chrome://settings' }), 'bad_args');
    await expectCode(request('tab_activate', { tabId: 'x' }), 'bad_args');
    await expectCode(request('tab_activate', { tabId: 987_654_321 }), 'bad_args');
    // 关掉第二个标签页，免得干扰后面
    const second = (await cdp.send<{ targetInfos: Array<{ targetId: string; url: string; type: string }> }>('Target.getTargets')).targetInfos.find(
      (t) => t.type === 'page' && t.url === `${baseUrl}/second`,
    );
    if (second) await cdp.send('Target.closeTarget', { targetId: second.targetId });
  });

  it('高亮中的标签页跳转 → page_changed；goto 当前页可用', async () => {
    await request('highlight', { block: pageRead.blocks[0]!.block, note: '跳转前的高亮' });
    const from = events.length;
    expect(await request('goto', { url: `${baseUrl}/second` })).toEqual({ tabId: articleTabId });
    const changed = await waitEvent('page_changed', from);
    expect(changed.url).toBe(`${baseUrl}/second`);
    await waitForLoad(article, `${baseUrl}/second`);
    expect((await request<ReadingCompanionPageRead>('page_read')).title).toBe('Second page');

    // 没有高亮的页面跳转不报
    const quietFrom = events.length;
    await cdp.send('Page.navigate', { url: `${baseUrl}/article` }, article.sessionId);
    await waitForLoad(article, `${baseUrl}/article`);
    await sleep(500);
    expect(events.slice(quietFrom).filter((e) => e.name === 'page_changed')).toEqual([]);
    pageRead = await request<ReadingCompanionPageRead>('page_read'); // 新页面重新编号
    expect(pageRead.title).toBe('Reading companion test article');
  });

  it('受限页面（chrome://version、about:blank）→ restricted_page', async () => {
    for (const url of ['chrome://version/', 'about:blank']) {
      const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url });
      await cdp.send('Target.activateTarget', { targetId });
      await waitFor(async () => (await tabs()).find((t) => t.active && t.url.startsWith(url.replace(/\/$/, ''))), 10_000, `${url} active`);
      const error = await expectCode(request('page_read'), 'restricted_page');
      expect(error.detail).toContain('url=');
      await expectCode(request('highlight', { block: 1, note: 'x' }), 'restricted_page');
      await cdp.send('Target.closeTarget', { targetId });
    }
    await activate(article);
    await waitFor(async () => (await tabs()).find((t) => t.active && t.url === `${baseUrl}/article`), 10_000, 'article active again');
    expect((await request<ReadingCompanionPageRead>('page_read')).title).toBe('Reading companion test article');
  });

  it('网页里的脚本拿着正确令牌连本机端口也被拒（4003），不影响在线的扩展', async () => {
    const { port, token } = rc().config;
    const close = await evaluate<{ code: number; opened: boolean }>(
      article,
      `new Promise((resolve) => {
        let opened = false;
        const ws = new WebSocket('ws://127.0.0.1:${port}/?token=${token}');
        ws.onopen = () => { opened = true; };
        ws.onclose = (e) => resolve({ code: e.code, opened });
        setTimeout(() => resolve({ code: -1, opened }), 5000);
      })`,
    );
    expect(close.code).toBe(4003);
    expect(rc().status().connected).toBe(true);
    expect((await request<ReadingCompanionPageRead>('page_read')).title).toBe('Reading companion test article');
  });

  it('断线重连：插件停服再开，扩展在退避窗口内连回，断档期的请求等宽限后照常成功', async () => {
    ctx.configCenter.set('reading-companion', 'enabled', false);
    await waitFor(() => !rc().status().listening && !rc().status().connected, 5_000, 'server stopped');
    await expectCode(request('page_read'), 'disabled');
    const reopenedAt = Date.now();
    ctx.configCenter.set('reading-companion', 'enabled', true);
    await waitFor(() => rc().status().listening, 5_000, 'server listening again');
    // 不等连上就发：插件按「近期在线」先等 12 s 宽限，扩展 3 s 退避后连回
    const read = await request<ReadingCompanionPageRead>('page_read');
    expect(read.title).toBe('Reading companion test article');
    const reconnectMs = Date.now() - reopenedAt;
    expect(rc().status().connected).toBe(true);
    expect(reconnectMs).toBeLessThan(12_000);

    // 再断一次：这次等连上（单纯观测退避，不靠请求）
    ctx.configCenter.set('reading-companion', 'enabled', false);
    await waitFor(() => !rc().status().connected, 5_000, 'disconnected');
    ctx.configCenter.set('reading-companion', 'enabled', true);
    const t0 = Date.now();
    await waitFor(() => rc().status().connected && rc().status().extensionVersion !== undefined, 35_000, 'reconnected');
    expect(Date.now() - t0).toBeLessThan(35_000);
    const highlighted = await request<{ block: number }>('highlight', { block: pageRead.blocks[0]!.block, note: '重连后' });
    expect(highlighted.block).toBe(pageRead.blocks[0]!.block);
    await request('highlight_clear');
  }, 90_000);

  it('service worker 被回收：用户切标签唤醒后立即重连（不等 30 s alarm）', async () => {
    const sw = await serviceWorker();
    const from = events.length;
    // 模拟 MV3 回收：停掉本分区全部 service worker（含扩展的）
    await cdp.send('ServiceWorker.enable', {}, article.sessionId);
    await cdp.send('ServiceWorker.stopAllWorkers', {}, article.sessionId);
    await waitFor(() => !rc().status().connected, 10_000, 'socket closed after worker stop');
    const stillRunning = (await cdp.send<{ targetInfos: Array<{ targetId: string }> }>('Target.getTargets')).targetInfos.some((t) => t.targetId === sw.targetId);
    expect(stillRunning).toBe(false);
    // 用户切标签：tabs.onActivated 唤醒 SW，顶层 connect(true)
    const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: `${baseUrl}/second` });
    const t0 = Date.now();
    await cdp.send('Target.activateTarget', { targetId });
    await waitFor(() => rc().status().connected && events.slice(from).some((e) => e.name === 'connected'), 15_000, 'reconnected after wake');
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect((await request<ReadingCompanionPageRead>('page_read')).title).toBe('Second page');
    await cdp.send('Target.closeTarget', { targetId });
    await activate(article);
    await waitFor(async () => (await tabs()).find((t) => t.active && t.url === `${baseUrl}/article`), 10_000, 'article active again');
  });

  it('扩展被重新加载（用户重新导出后点「重新加载」）：自动重连；旧页面里失效的旧 content script 被拆掉，重新注入后照常工作', async () => {
    await request('highlight', { block: pageRead.blocks[1]!.block, note: '重新加载前的高亮' });
    expect((await overlay(article)).roots).toBe(1);
    const { extensionId } = await serviceWorker();
    // 用户的真实路径：chrome://extensions 打开「开发者模式」后点「重新加载」（= developerPrivate.reload）。
    // 注：不开开发者模式时 Chromium 137+ 会把重新加载的命令行解压扩展停用（DISABLE_UNSUPPORTED_DEVELOPER_EXTENSION）。
    const { targetId: extPage } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'chrome://extensions' });
    const extSession = (await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId: extPage, flatten: true })).sessionId;
    const page: PageHandle = { targetId: extPage, sessionId: extSession };
    await waitFor(async () => (await evaluate<string>(page, 'document.readyState').catch(() => '')) === 'complete', 10_000, 'chrome://extensions loaded');
    const from = events.length;
    const reloadError = await evaluate<string>(
      page,
      `(async () => {
        await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true });
        const e = await chrome.developerPrivate.reload(${JSON.stringify(extensionId)}, { failQuietly: true, populateErrorForUnpacked: true });
        return e ? e.error : '';
      })()`,
    );
    expect(reloadError).toBe('');
    await waitFor(() => events.slice(from).some((e) => e.name === 'connected') && rc().status().connected, 20_000, 'reconnected after extension reload');
    await cdp.send('Target.closeTarget', { targetId: extPage });
    await activate(article);
    await waitFor(async () => (await tabs()).find((t) => t.active && t.url === `${baseUrl}/article`), 10_000, 'article active again');
    // 旧 content script 成了孤儿：它自己发现失效、拆掉留在页面上的遮罩与气泡（不等下一条命令）
    await waitFor(async () => (await overlay(article)).roots === 0, 5_000, 'orphaned overlay removed');
    // 命令走「注入后重试」：新实例照常读页面，DOM 上的编号沿用
    const read = await request<ReadingCompanionPageRead>('page_read');
    expect(read.title).toBe('Reading companion test article');
    expect(read.blocks.map((b) => b.block)).toEqual(pageRead.blocks.map((b) => b.block));
    await request('highlight', { block: pageRead.blocks[2]!.block, note: '重新加载后的高亮' });
    const ui = await overlay(article);
    expect(ui).toMatchObject({ roots: 1, note: '重新加载后的高亮' });
    // 新实例的气泡按钮照常回发事件
    const ackFrom = events.length;
    await clickBubble(article, 'ack');
    await waitEvent('highlight_ack', ackFrom);
  });
});
