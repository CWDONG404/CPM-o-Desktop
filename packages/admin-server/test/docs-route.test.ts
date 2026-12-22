/**
 * 管理面自述文档路由：GET /docs（HTML）与 /docs.md（Markdown）免鉴权、无需任何网关。
 * 内容锁关键词：画布组、对外 Brain 文档转链（文档漂移时此测试先红）。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import { createApiRouter } from '../src/routes';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function listen(): Promise<string> {
  const app = express();
  app.use('/api/v1', createApiRouter({}));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('管理面接口文档（/docs 与 /docs.md）', () => {
  it('免鉴权可达；Markdown 含画布组与 debug-show；HTML 版可渲染并转链 /docs.md 与 /brain/docs', async () => {
    const base = await listen();
    const markdownRes = await fetch(`${base}/api/v1/docs.md`);
    expect(markdownRes.status).toBe(200);
    expect(markdownRes.headers.get('content-type')).toContain('text/markdown');
    const markdown = await markdownRes.text();
    expect(markdown).toContain('# CPM-o Desktop 管理面接口');
    expect(markdown).toContain('/canvas/debug-show');
    expect(markdown).toContain('restore-official');
    expect(markdown).toContain('/api/v1/brain/docs');
    const htmlRes = await fetch(`${base}/api/v1/docs`);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toContain('text/html');
    const html = await htmlRes.text();
    expect(html).toContain('/api/v1/docs.md');
    expect(html).toContain('/api/v1/brain/docs');
  });
});
