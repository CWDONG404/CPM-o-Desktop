/**
 * Coding 前台托管（/coding-front/…，apps/coding-web 的生产构建）：真 admin-server（port 0）+ 临时 apps/{admin-web,coding-web}/dist：
 * - 缺省目录 = admin-web dist 的兄弟目录 apps/coding-web/dist（桌面包与源码树同一布局）；CPM_CODING_WEB_DIST 优先；
 * - /coding-front → 补斜杠（保留查询串）；/coding-front/ 与深链（Accept text/html）→ coding 的 index.html，不落到主界面；
 * - /coding-front/assets 长缓存；缺的资源 404 JSON；主界面的 / 与深链照旧；
 * - coding 产物不在：/coding-front/ 回 404（主界面据此不出入口按钮），不回主界面的 index.html。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAdminServer, defaultCodingWebDist, type AdminServer } from '../src/index';

const MAIN_HTML = '<!doctype html><html><body>main-ui</body></html>';
const CODING_HTML = '<!doctype html><html><body>coding-ui</body></html>';

const servers: AdminServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeApps(options: { coding: boolean }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-coding-dist-'));
  dirs.push(root);
  const write = (relative: string, content: string): void => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write('apps/admin-web/dist/index.html', MAIN_HTML);
  write('apps/admin-web/dist/assets/main-1.js', 'main()');
  if (options.coding) {
    write('apps/coding-web/dist/index.html', CODING_HTML);
    write('apps/coding-web/dist/assets/coding-1.js', 'coding()');
  }
  return path.join(root, 'apps/admin-web/dist');
}

async function start(webDist: string): Promise<string> {
  const admin = await createAdminServer(0, { host: '127.0.0.1', webDist });
  servers.push(admin);
  return `http://127.0.0.1:${admin.port}`;
}

const html = { accept: 'text/html' };

describe('Coding 前台托管（/coding-front/）', () => {
  it('缺省目录 = admin-web dist 的兄弟目录；环境变量优先', () => {
    expect(defaultCodingWebDist('/r/apps/admin-web/dist', {})).toBe(path.resolve('/r/apps/coding-web/dist'));
    expect(defaultCodingWebDist('/r/apps/admin-web/dist', { CPM_CODING_WEB_DIST: '/elsewhere' })).toBe('/elsewhere');
  });

  it('入口、深链、资源都由 coding 产物回答；主界面不受影响', async () => {
    const base = await start(makeApps({ coding: true }));
    const bare = await fetch(`${base}/coding-front?x=1`, { headers: html, redirect: 'manual' });
    expect(bare.status).toBe(302);
    expect(bare.headers.get('location')).toBe('/coding-front/?x=1');

    // redirect: 'manual'：/coding-front/ 必须直接 200，不能再跳（曾经跳到 /coding-front//）
    for (const pathname of ['/coding-front/', '/coding-front/?x=1', '/coding-front/coding/cs_123']) {
      const res = await fetch(`${base}${pathname}`, { headers: html, redirect: 'manual' });
      expect(res.status, pathname).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-cache');
      expect(await res.text()).toBe(CODING_HTML);
    }
    const head = await fetch(`${base}/coding-front/`, { method: 'HEAD', headers: html, redirect: 'manual' });
    expect(head.status).toBe(200);

    const asset = await fetch(`${base}/coding-front/assets/coding-1.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get('cache-control')).toContain('immutable');
    expect(await asset.text()).toBe('coding()');
    const missing = await fetch(`${base}/coding-front/assets/nope.js`, { headers: html });
    expect(missing.status).toBe(404);

    expect(await (await fetch(`${base}/`, { headers: html })).text()).toBe(MAIN_HTML);
    expect(await (await fetch(`${base}/settings`, { headers: html })).text()).toBe(MAIN_HTML);
    expect((await fetch(`${base}/assets/main-1.js`)).status).toBe(200);
  });

  it('coding 产物不在：/coding-front/ 回 404，不回主界面', async () => {
    const base = await start(makeApps({ coding: false }));
    const res = await fetch(`${base}/coding-front/`, { headers: html, redirect: 'manual' });
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('main-ui');
    expect((await fetch(`${base}/coding-front/`, { method: 'HEAD', headers: html, redirect: 'manual' })).status).toBe(404);
    expect(await (await fetch(`${base}/`, { headers: html })).text()).toBe(MAIN_HTML);
  });
});
