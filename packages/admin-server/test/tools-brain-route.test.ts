/**
 * GET /api/v1/tools/brain 路由（任务模型工具面元数据）：
 * - brain 网关在场：透传 BrainGateway.listTools()（ApiResponse 壳；含 parameters 入参 schema，deferred 工具也带）；
 * - 网关缺席：503 指路（与其余 brain 路由同语义）；
 * - 旧构建防御：网关无 listTools 方法时 503 指路重启（不裸 500）。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { BrainGateway, BrainToolInfo } from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';

const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function listen(router: express.Router): Promise<string> {
  const app = express();
  app.use('/api/v1', router);
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

const toolInfos: BrainToolInfo[] = [
  {
    name: 'search_memory',
    description: '混合检索记忆库',
    source: 'builtin',
    availability: { status: 'unavailable', detail: '搜索中心缺席', config: { namespace: 'search', key: 'enabled' } },
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  {
    name: 'mcp_lark_docs_search',
    description: '[MCP·飞书] 搜文档',
    source: 'mcp',
    availability: { status: 'ok', detail: '已注册' },
    deferred: true,
    mcpServer: 'lark-docs',
    mcpTool: 'search',
    parameters: { type: 'object', properties: { keyword: { type: 'string' } } },
  },
];

/** 最小假网关（listTools 之外的方法本测不触达，给上抛错桩即可）。 */
function fakeGateway(overrides: Partial<BrainGateway> = {}): BrainGateway {
  const boom = (): never => {
    throw new Error('not under test');
  };
  return {
    list: () => [],
    listTools: () => toolInfos,
    stop: boom,
    delegate: boom,
    observe: boom,
    wait: boom,
    apiAuthKey: () => undefined,
    messages: boom,
    send: boom,
    ...overrides,
  };
}

describe('GET /api/v1/tools/brain', () => {
  it('网关在场：透传 listTools 元数据（ApiResponse 壳）', async () => {
    const base = await listen(createApiRouter({ brain: fakeGateway() }));
    const response = await fetch(`${base}/api/v1/tools/brain`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { code: number; data: BrainToolInfo[] };
    expect(body.code).toBe(0);
    expect(body.data).toEqual(toolInfos);
  });

  it('网关缺席：503 指路', async () => {
    const base = await listen(createApiRouter({}));
    const response = await fetch(`${base}/api/v1/tools/brain`);
    expect(response.status).toBe(503);
  });

  it('旧构建（网关无 listTools）：503 指路重启，不裸 500', async () => {
    const legacy = fakeGateway();
    delete (legacy as Partial<BrainGateway>).listTools;
    const base = await listen(createApiRouter({ brain: legacy }));
    const response = await fetch(`${base}/api/v1/tools/brain`);
    expect(response.status).toBe(503);
    const body = (await response.json()) as { msg: string };
    expect(body.msg).toContain('旧构建');
  });
});
