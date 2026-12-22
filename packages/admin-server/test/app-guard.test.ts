/**
 * Host/Origin 守卫（host-guard.ts）：防 DNS rebinding（Host 白名单）+ 跨站写（非安全方法校验 Origin）
 * + WS upgrade 的 Origin 校验；并用真 admin-server（port 0 → 实际端口）端到端验一遍。
 */
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createAdminServer, type AdminServer } from '../src/index';
import { createHostGuard, parseAllowedHosts } from '../src/host-guard';

const PORT = 46330;
const guard = createHostGuard({ loopback: true }, () => PORT);

function req(host: string | undefined, method = 'GET', origin?: string) {
  return { headers: { ...(host !== undefined ? { host } : {}), ...(origin !== undefined ? { origin } : {}) }, method };
}

describe('Host 校验（防 DNS rebinding）', () => {
  it('只放行 127.0.0.1 / localhost 加实际端口', () => {
    expect(guard.checkRequest(req(`127.0.0.1:${PORT}`)).ok).toBe(true);
    expect(guard.checkRequest(req(`localhost:${PORT}`)).ok).toBe(true);
    expect(guard.checkRequest(req(`LOCALHOST:${PORT}`)).ok).toBe(true);
    expect(guard.checkRequest(req('127.0.0.1:1234')).ok).toBe(false);
    expect(guard.checkRequest(req('127.0.0.1')).ok).toBe(false);
    expect(guard.checkRequest(req(`evil.com:${PORT}`)).ok).toBe(false);
    expect(guard.checkRequest(req('evil.com')).ok).toBe(false);
    expect(guard.checkRequest(req(undefined)).ok).toBe(false);
    expect(guard.checkRequest(req(`[::1]:${PORT}`)).ok).toBe(false);
  });

  it('端口按 getter 现取（随机端口回退后仍对得上）', () => {
    let port = 1;
    const dynamic = createHostGuard({}, () => port);
    expect(dynamic.checkRequest(req('127.0.0.1:2')).ok).toBe(false);
    port = 2;
    expect(dynamic.checkRequest(req('127.0.0.1:2')).ok).toBe(true);
  });

  it('CPM_ALLOWED_HOSTS：host 放行任意端口，host:port 精确匹配；非法项忽略', () => {
    expect(parseAllowedHosts(undefined)).toBeUndefined();
    expect(parseAllowedHosts(' , ')).toBeUndefined();
    expect(parseAllowedHosts('myhost, box.local:8080, a:b:c')).toEqual(['myhost', 'box.local:8080']);
    const extra = createHostGuard({ loopback: true, extraHosts: ['myhost', 'box.local:8080'] }, () => PORT);
    expect(extra.checkRequest(req('myhost:1')).ok).toBe(true);
    expect(extra.checkRequest(req('myhost')).ok).toBe(true);
    expect(extra.checkRequest(req('box.local:8080')).ok).toBe(true);
    expect(extra.checkRequest(req('box.local:8081')).ok).toBe(false);
    const noLoopback = createHostGuard({ loopback: false, extraHosts: ['myhost'] }, () => PORT);
    expect(noLoopback.checkRequest(req(`127.0.0.1:${PORT}`)).ok).toBe(false);
  });
});

describe('Origin 校验（防跨站写）', () => {
  const host = `127.0.0.1:${PORT}`;
  it('非安全方法：带外站/不透明 Origin 拒；同源、localhost 源、无 Origin 放行', () => {
    expect(guard.checkRequest(req(host, 'POST', 'http://evil.example')).ok).toBe(false);
    expect(guard.checkRequest(req(host, 'DELETE', 'null')).ok).toBe(false);
    expect(guard.checkRequest(req(host, 'PUT', `https://127.0.0.1:${PORT + 1}`)).ok).toBe(false);
    expect(guard.checkRequest(req(host, 'POST', `http://127.0.0.1:${PORT}`)).ok).toBe(true);
    expect(guard.checkRequest(req(host, 'POST', `http://localhost:${PORT}`)).ok).toBe(true);
    expect(guard.checkRequest(req(host, 'POST')).ok).toBe(true);
  });

  it('安全方法不看 Origin（跨站 GET 读不到响应，且 <img>/<link> 等会带 Origin）', () => {
    expect(guard.checkRequest(req(host, 'GET', 'http://evil.example')).ok).toBe(true);
    expect(guard.checkRequest(req(host, 'HEAD', 'http://evil.example')).ok).toBe(true);
  });

  it('WS upgrade：Origin 缺省或本机源放行，其余拒（含 null）', () => {
    expect(guard.checkUpgrade({ headers: { host } }).ok).toBe(true);
    expect(guard.checkUpgrade({ headers: { host, origin: `http://localhost:${PORT}` } }).ok).toBe(true);
    expect(guard.checkUpgrade({ headers: { host, origin: 'http://evil.example' } }).ok).toBe(false);
    expect(guard.checkUpgrade({ headers: { host, origin: 'null' } }).ok).toBe(false);
    expect(guard.checkUpgrade({ headers: { host: 'evil.example' } }).ok).toBe(false);
  });
});

describe('admin-server 挂守卫（端到端，port 0 → 实际端口）', () => {
  let admin: AdminServer | undefined;
  afterEach(async () => {
    await admin?.close();
    admin = undefined;
  });

  function rawRequest(port: number, options: { host: string; method?: string; path?: string; origin?: string }) {
    return new Promise<number>((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          method: options.method ?? 'GET',
          path: options.path ?? '/api/v1/app/info',
          headers: { host: options.host, ...(options.origin !== undefined ? { origin: options.origin } : {}) },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      request.on('error', reject);
      request.end();
    });
  }

  function wsOutcome(port: number, origin?: string): Promise<string> {
    return new Promise((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, origin !== undefined ? { origin } : {});
      socket.on('message', () => {
        socket.close();
        resolve('open');
      });
      socket.on('unexpected-response', (_request, response) => resolve(`rejected ${response.statusCode}`));
      socket.on('error', () => resolve('error'));
    });
  }

  it('实际端口生效：伪造 Host 403、外站 Origin 的 POST 403、WS 外站 Origin 拒', async () => {
    admin = await createAdminServer(0, { host: '127.0.0.1', guard: { loopback: true } });
    const port = admin.port;
    expect(port).toBeGreaterThan(0);
    expect(await rawRequest(port, { host: `127.0.0.1:${port}` })).toBe(200);
    expect(await rawRequest(port, { host: `localhost:${port}` })).toBe(200);
    expect(await rawRequest(port, { host: 'evil.com' })).toBe(403);
    expect(await rawRequest(port, { host: `127.0.0.1:${port}`, method: 'POST', path: '/api/v1/app/quit', origin: 'http://evil.example' })).toBe(403);
    expect(await wsOutcome(port)).toBe('open');
    expect(await wsOutcome(port, `http://127.0.0.1:${port}`)).toBe('open');
    expect(await wsOutcome(port, 'http://evil.example')).toBe('rejected 403');
  });

  it('不给 guard（独立运行默认）不拦任何 Host', async () => {
    admin = await createAdminServer(0, { host: '127.0.0.1' });
    expect(await rawRequest(admin.port, { host: 'evil.com' })).toBe(200);
    expect(await wsOutcome(admin.port, 'http://evil.example')).toBe('open');
  });

  it('端口被占 + portFallback → 回退到随机端口；不开回退则照旧报 EADDRINUSE', async () => {
    const blocker = http.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const taken = (blocker.address() as { port: number }).port;
    try {
      await expect(createAdminServer(taken, { host: '127.0.0.1' })).rejects.toMatchObject({ code: 'EADDRINUSE' });
      admin = await createAdminServer(taken, { host: '127.0.0.1', portFallback: true, guard: {} });
      expect(admin.port).not.toBe(taken);
      expect(await rawRequest(admin.port, { host: `127.0.0.1:${admin.port}` })).toBe(200);
      expect(await rawRequest(admin.port, { host: `127.0.0.1:${taken}` })).toBe(403);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
