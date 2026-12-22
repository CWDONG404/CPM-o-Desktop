/**
 * 浏览器伴读路由（/reading-companion/*，docs/reading-companion.md）：走真 core reading-companion 插件（临时库 + 临时下载目录，不碰用户数据）——
 * 网关缺席 503 reading_companion.not_wired；默认关：status 如实、导出 409 reading_companion.disabled；
 * 打开后导出写到 <下载目录>/cpmo-reading-companion（config.js 带端口 / 令牌），reveal 只在桌面版替用户打开目录；
 * 写盘失败 500 reading_companion.export_failed。依赖 core 已构建（dist），与 e2e 同前提。
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { READING_COMPANION_EXPORT_DIR, type ReadingCompanionGateway, type ReadingCompanionStatus } from '@cpmo/protocol';
import { createApp, createReadingCompanionGateway, type App } from '@cpmo/core';
import * as configCenterPlugin from '@cpmo/core/dist/plugins/config-center';
import * as readingCompanionPlugin from '@cpmo/core/dist/plugins/reading-companion';
import { createApiRouter } from '../src/routes';
import type { ReadingCompanionExportOptions } from '../src/routes-reading-companion';

const EXTENSION_SOURCE = path.resolve(__dirname, '../../core/src/plugins/reading-companion/extension');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-rc-routes-'));
const servers: http.Server[] = [];
const apps: App[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const app of apps.splice(0)) await app.stop();
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

async function companion(): Promise<{ ctx: App['ctx']; gateway: ReadingCompanionGateway }> {
  const dir = fs.mkdtempSync(path.join(tmp, 'app-'));
  const app = await createApp({
    dbPath: path.join(dir, 'harness.db'),
    workspacesRoot: path.join(dir, 'ws'),
    pluginsDir: path.join(dir, 'no-plugins'),
    configFile: path.join(dir, 'config.json'),
    pluginModules: [
      configCenterPlugin as never,
      {
        name: 'reading-companion',
        inject: readingCompanionPlugin.inject,
        apply: (ctx) => readingCompanionPlugin.apply(ctx as never, { extensionDir: EXTENSION_SOURCE }),
      } as never,
    ],
  });
  apps.push(app);
  return { ctx: app.ctx, gateway: createReadingCompanionGateway(app.ctx.get('readingCompanion') ?? undefined)! };
}

async function listen(gateway?: ReadingCompanionGateway, exportOptions: ReadingCompanionExportOptions = {}): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createApiRouter({ ...(gateway !== undefined ? { readingCompanion: gateway } : {}), readingCompanionExport: exportOptions }));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

async function call(base: string, method: string, route: string, body?: unknown) {
  const response = await fetch(`${base}${route}`, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const json = (await response.json()) as { code: number; msg: string; data: unknown };
  return { status: response.status, ...json };
}

describe('/reading-companion 路由', () => {
  it('网关缺席：两条路由都回 503 reading_companion.not_wired', async () => {
    const base = await listen();
    expect(await call(base, 'GET', '/reading-companion/status')).toMatchObject({ status: 503, msg: 'reading_companion.not_wired' });
    expect(await call(base, 'POST', '/reading-companion/extension/export', {})).toMatchObject({ status: 503, msg: 'reading_companion.not_wired' });
  });

  it('默认关：status 如实（不监听、没令牌），导出 409 reading_companion.disabled', async () => {
    const { gateway } = await companion();
    const downloads = fs.mkdtempSync(path.join(tmp, 'dl-'));
    const base = await listen(gateway, { downloadsDir: () => downloads });
    const status = await call(base, 'GET', '/reading-companion/status');
    expect(status.status).toBe(200);
    expect(status.data).toMatchObject({ enabled: false, listening: false, connected: false, tokenConfigured: false });
    expect(await call(base, 'POST', '/reading-companion/extension/export', {})).toMatchObject({ status: 409, msg: 'reading_companion.disabled' });
    expect(fs.existsSync(path.join(downloads, READING_COMPANION_EXPORT_DIR))).toBe(false);
  });

  it('打开后导出：写到下载目录（config.js 带端口与令牌）；reveal 只在桌面版打开目录', async () => {
    const { ctx, gateway } = await companion();
    const port = await freePort();
    ctx.configCenter.setMany('reading-companion', { port, enabled: true });
    const downloads = fs.mkdtempSync(path.join(tmp, 'dl-'));
    const revealed: string[] = [];
    let desktop = false;
    const base = await listen(gateway, { downloadsDir: () => downloads, desktop: () => desktop, reveal: async (dir) => void revealed.push(dir) });
    const exported = await call(base, 'POST', '/reading-companion/extension/export', { reveal: true });
    expect(exported.status).toBe(200);
    const target = path.join(downloads, READING_COMPANION_EXPORT_DIR);
    expect(exported.data).toEqual({ path: target, port });
    const token = (ctx.configCenter.getNamespace('reading-companion') as { token: string }).token;
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(fs.readFileSync(path.join(target, 'config.js'), 'utf8')).toContain(`export const BRIDGE_TOKEN = '${token}';`);
    expect(fs.existsSync(path.join(target, 'manifest.json'))).toBe(true);
    expect(revealed).toEqual([]);
    desktop = true;
    await call(base, 'POST', '/reading-companion/extension/export', { reveal: true });
    expect(revealed).toEqual([target]);
    const status = (await call(base, 'GET', '/reading-companion/status')).data as ReadingCompanionStatus;
    expect(status).toMatchObject({ enabled: true, port, tokenConfigured: true });
  });

  it('写盘失败：500 reading_companion.export_failed（细节只进日志）', async () => {
    const logs: string[] = [];
    const broken: ReadingCompanionGateway = {
      status: () => ({ enabled: true, listening: true, port: 18931, connected: false, recentlyAlive: false, tokenConfigured: true }),
      exportExtension: () => {
        throw new Error('EACCES: permission denied');
      },
    };
    const base = await listen(broken, { downloadsDir: () => tmp, logError: (line) => logs.push(line) });
    const response = await call(base, 'POST', '/reading-companion/extension/export', {});
    expect(response).toMatchObject({ status: 500, msg: 'reading_companion.export_failed' });
    expect(logs.join('\n')).toContain('EACCES');
  });
});
