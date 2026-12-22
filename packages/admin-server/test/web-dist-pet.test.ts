/**
 * admin-web 产物托管里的桌宠页（docs/desktop-pet.md §7）：真 admin-server（port 0）+ 临时 dist 目录：
 * - GET /pet、/pet/ → dist/pet.html（no-cache），不受 Accept 影响；dist/pet/ 是真目录也不 301；
 * - /pet/role-packages/…、/pet/vendor/… 是真实文件，照常由静态托管；
 * - 主界面不变：/ 与深链（Accept text/html）→ index.html，/assets 长缓存；
 * - pet.html 不存在：/pet 回 404 JSON，不落到 SPA 回退（不会把主界面当桌宠页返回）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAdminServer, type AdminServer } from '../src/index';

const INDEX_HTML = '<!doctype html><html><body>main-ui</body></html>';
const PET_HTML = '<!doctype html><html data-cpm-pet><body>pet-ui</body></html>';
const ROLE_INDEX = JSON.stringify({ roles: [{ id: 'orb', name: 'Orb' }] });
/**
 * pet/vendor 下的一个文件：测的是**静态托管**（200 + no-cache），文件名任意 ——
 * 所以这里用中性名，不写某个具体渲染运行时的文件名（那是用户自备的东西，不同装法名字不同）。
 */
const VENDOR_FILE = 'pet/vendor/runtime.js';
const VENDOR_BODY = '/* vendor runtime */';

const servers: AdminServer[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 临时 dist：index.html、（可选）pet.html、pet/role-packages/index.json、pet/vendor/<一个文件>、assets/app-123.js。 */
function makeDist(options: { pet: boolean }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-webdist-'));
  dirs.push(dir);
  const write = (relative: string, content: string): void => {
    const file = path.join(dir, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  write('index.html', INDEX_HTML);
  if (options.pet) write('pet.html', PET_HTML);
  write('pet/role-packages/index.json', ROLE_INDEX);
  write(VENDOR_FILE, VENDOR_BODY);
  write('assets/app-123.js', 'console.log(1)');
  return dir;
}

async function start(webDist: string): Promise<string> {
  const admin = await createAdminServer(0, { host: '127.0.0.1', webDist });
  servers.push(admin);
  return `http://127.0.0.1:${admin.port}`;
}

describe('桌宠页托管（/pet → pet.html）', () => {
  it('/pet 与 /pet/ 都回 pet.html（no-cache，不 301、不看 Accept）；pet/ 下的真实文件照常静态托管；主界面与 SPA 回退不变', async () => {
    const base = await start(makeDist({ pet: true }));
    for (const pathname of ['/pet', '/pet/']) {
      for (const accept of ['text/html', '*/*']) {
        const res = await fetch(`${base}${pathname}`, { headers: { accept }, redirect: 'manual' });
        expect(res.status, `${pathname} ${accept}`).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-cache');
        expect(res.headers.get('content-type')).toContain('text/html');
        expect(await res.text()).toBe(PET_HTML);
      }
    }
    const roles = await fetch(`${base}/pet/role-packages/index.json`);
    expect(roles.status).toBe(200);
    expect(await roles.json()).toEqual({ roles: [{ id: 'orb', name: 'Orb' }] });
    const vendor = await fetch(`${base}/${VENDOR_FILE}`);
    expect([vendor.status, await vendor.text()]).toEqual([200, VENDOR_BODY]);
    expect(vendor.headers.get('cache-control')).toBe('no-cache');
    // pet.html 本身按文件名访问也行（静态托管）
    expect(await (await fetch(`${base}/pet.html`)).text()).toBe(PET_HTML);

    // 主界面：/ 与深链回 index.html；/assets 长缓存；接口路径不被托管吞掉
    expect(await (await fetch(`${base}/`)).text()).toBe(INDEX_HTML);
    const deepLink = await fetch(`${base}/settings?g=pet`, { headers: { accept: 'text/html' } });
    expect([deepLink.status, await deepLink.text()]).toEqual([200, INDEX_HTML]);
    const petsLookalike = await fetch(`${base}/petting`, { headers: { accept: 'text/html' } });
    expect(await petsLookalike.text()).toBe(INDEX_HTML); // 只精确匹配 /pet、/pet/
    const asset = await fetch(`${base}/assets/app-123.js`);
    expect(asset.headers.get('cache-control')).toContain('immutable');
    const live = await fetch(`${base}/api/v1/interaction/live`);
    expect(((await live.json()) as { data: unknown }).data).toEqual({ active: false });
    // pet/ 下不存在的资源：非 HTML 请求照常 404（不回桌宠页）
    const missing = await fetch(`${base}/pet/role-packages/nope.json`);
    expect(missing.status).toBe(404);
  });

  it('pet.html 不存在：/pet 回 404 JSON，不落到 SPA 回退', async () => {
    const base = await start(makeDist({ pet: false }));
    for (const pathname of ['/pet', '/pet/']) {
      const res = await fetch(`${base}${pathname}`, { headers: { accept: 'text/html' }, redirect: 'manual' });
      expect(res.status, pathname).toBe(404);
      expect(res.headers.get('content-type')).toContain('application/json');
      const body = (await res.json()) as { code: number; msg: string };
      expect(body.code).toBe(404);
      expect(body.msg).toContain('pet.html');
    }
    // 主界面不受影响
    expect(await (await fetch(`${base}/`)).text()).toBe(INDEX_HTML);
  });
});
