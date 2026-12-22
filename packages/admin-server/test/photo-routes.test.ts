/**
 * 照片路由（/photos*，前台 take_photo 拍下的高清照片）：走真 core photo-album（临时库 + 临时目录，不碰用户数据）——
 * 列表（新的在前 / 按会话 / limit 校验）、单张、图片（image/jpeg 原字节 + 长缓存）、删除、id 不合规 400、找不到 404、网关缺席 503。
 * 依赖 core 已构建（dist），与 e2e 同前提。
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { PhotoAlbumGateway, PhotoInfo } from '@cpmo/protocol';
import { createApp, createPhotoAlbumGateway, type App } from '@cpmo/core';
import * as photoAlbumPlugin from '@cpmo/core/dist/plugins/photo-album';
import { createApiRouter } from '../src/routes';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-photo-routes-'));
const servers: http.Server[] = [];
const apps: App[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const app of apps.splice(0)) await app.stop();
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

async function album(): Promise<{ ctx: App['ctx']; gateway: PhotoAlbumGateway }> {
  const dir = fs.mkdtempSync(path.join(tmp, 'album-'));
  const root = path.join(dir, 'photos');
  const app = await createApp({
    dbPath: path.join(dir, 'harness.db'),
    workspacesRoot: path.join(dir, 'ws'),
    pluginsDir: path.join(dir, 'no-plugins'),
    configFile: path.join(dir, 'config.json'),
    pluginModules: [
      { name: 'photo-album', inject: photoAlbumPlugin.inject, apply: (ctx) => photoAlbumPlugin.apply(ctx as never, { root }) } as never,
    ],
  });
  apps.push(app);
  return { ctx: app.ctx, gateway: createPhotoAlbumGateway(app.ctx.photoAlbum)! };
}

async function listen(photos?: PhotoAlbumGateway): Promise<string> {
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use('/api/v1', createApiRouter(photos !== undefined ? { photos } : {}));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

async function call(base: string, method: string, route: string) {
  const response = await fetch(`${base}${route}`, { method });
  const json = (await response.json()) as { code: number; msg: string; data: unknown };
  return { status: response.status, ...json };
}

describe('/photos 路由', () => {
  it('网关缺席：503', async () => {
    const base = await listen();
    expect((await call(base, 'GET', '/photos')).status).toBe(503);
  });

  it('列表 → 单张 → 图片 → 删除', async () => {
    const { ctx, gateway } = await album();
    const base = await listen(gateway);
    const first = ctx.photoAlbum.save({ jpeg: JPEG, width: 1920, height: 1080, sessionId: 'sess-a', createdAt: 1_000 });
    const second = ctx.photoAlbum.save({ jpeg: JPEG, width: 1280, height: 720, sessionId: 'sess-b', createdAt: 2_000 });

    const all = await call(base, 'GET', '/photos');
    expect(all.status).toBe(200);
    expect((all.data as PhotoInfo[]).map((photo) => photo.id)).toEqual([second.id, first.id]);
    const bySession = await call(base, 'GET', '/photos?sessionId=sess-a');
    expect((bySession.data as PhotoInfo[]).map((photo) => photo.id)).toEqual([first.id]);
    expect(((await call(base, 'GET', '/photos?limit=1')).data as PhotoInfo[]).map((photo) => photo.id)).toEqual([second.id]);
    expect((await call(base, 'GET', '/photos?limit=0')).status).toBe(400);
    expect((await call(base, 'GET', '/photos?limit=abc')).status).toBe(400);

    const one = await call(base, 'GET', `/photos/${first.id}`);
    expect(one.data).toMatchObject({ id: first.id, width: 1920, height: 1080, sessionId: 'sess-a' });

    const image = await fetch(`${base}/photos/${first.id}/image`);
    expect(image.status).toBe(200);
    expect(image.headers.get('content-type')).toBe('image/jpeg');
    expect(image.headers.get('cache-control')).toContain('immutable');
    expect(Buffer.from(await image.arrayBuffer()).equals(JPEG)).toBe(true);

    expect((await call(base, 'DELETE', `/photos/${first.id}`)).data).toEqual({ id: first.id });
    expect((await call(base, 'GET', `/photos/${first.id}`)).status).toBe(404);
    expect((await fetch(`${base}/photos/${first.id}/image`)).status).toBe(404);
    expect((await call(base, 'DELETE', `/photos/${first.id}`)).status).toBe(404);
  });

  it('id 不合规：400（不碰文件系统）', async () => {
    const { gateway } = await album();
    const base = await listen(gateway);
    expect((await call(base, 'GET', '/photos/..%2F..%2Fetc%2Fpasswd')).status).toBe(400);
    expect((await fetch(`${base}/photos/ph_ZZZ/image`)).status).toBe(400);
    expect((await call(base, 'DELETE', '/photos/not-a-photo')).status).toBe(400);
  });
});
