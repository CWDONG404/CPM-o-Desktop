/**
 * GET /api/v1/content-blocks[...] 路由（大段内容卡片的按编号/会话/调用反查）。
 *
 * 为什么这条接口重要：content.block 下行帧只到「发起展示的那条连接」，
 * 页面刷新 / 换设备 / 回看历史会话都必须靠这里取回——需求里
 * 「前台通过 Tool Call ID 匹配对应 Card」的浏览器侧支撑就是它。
 *
 * 覆盖：三种反查、单块 404、参数全缺 400、网关缺席 503。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { ContentBlockGateway, ContentBlockRecord } from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';

const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function listen(router: express.Router): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', router);
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

function makeRecord(blockId: string): ContentBlockRecord {
  return {
    blockId,
    seq: 1,
    block: {
      kind: 'code',
      blockId,
      title: '标题',
      subtitle: null,
      language: 'python',
      body: 'print(1)',
      lineCount: 1,
      charCount: 8,
      truncated: false,
      filePath: 'a.py',
    },
    toolCallId: 'call_1',
    sessionId: 'sess_1',
    taskId: 'task_1',
    source: 'background',
    createdAt: 1_700_000_000_000,
  };
}

const record = makeRecord('blk_1');

function fakeGateway(overrides: Partial<ContentBlockGateway> = {}): ContentBlockGateway {
  return {
    get: (blockId) => (blockId === 'blk_1' ? record : undefined),
    listBySession: () => [record],
    listByToolCall: (toolCallId) => (toolCallId === 'call_1' ? [record] : []),
    listByTask: () => [record],
    ...overrides,
  };
}

describe('content-blocks 路由', () => {
  it('按编号取单块', async () => {
    const base = await listen(createApiRouter({ contentBlocks: fakeGateway() }));
    const body = (await (await fetch(`${base}/api/v1/content-blocks/blk_1`)).json()) as {
      code: number;
      data: ContentBlockRecord;
    };
    expect(body.code).toBe(0);
    expect(body.data.blockId).toBe('blk_1');
    expect(body.data.block.kind).toBe('code');
  });

  it('按 toolCallId 反查（编号与 Tool Call ID 绑定正查）', async () => {
    const base = await listen(createApiRouter({ contentBlocks: fakeGateway() }));
    const hit = (await (await fetch(`${base}/api/v1/content-blocks?toolCallId=call_1`)).json()) as {
      data: ContentBlockRecord[];
    };
    expect(hit.data.map((item) => item.blockId)).toEqual(['blk_1']);
    const miss = (await (await fetch(`${base}/api/v1/content-blocks?toolCallId=call_none`)).json()) as {
      data: ContentBlockRecord[];
    };
    expect(miss.data).toEqual([]);
  });

  it('按 sessionId / taskId 反查', async () => {
    const base = await listen(createApiRouter({ contentBlocks: fakeGateway() }));
    for (const query of ['sessionId=sess_1', 'taskId=task_1']) {
      const body = (await (await fetch(`${base}/api/v1/content-blocks?${query}`)).json()) as {
        data: ContentBlockRecord[];
      };
      expect(body.data).toHaveLength(1);
    }
  });

  it('单块不存在 404；参数全缺 400', async () => {
    const base = await listen(createApiRouter({ contentBlocks: fakeGateway() }));
    expect((await fetch(`${base}/api/v1/content-blocks/blk_999`)).status).toBe(404);
    expect((await fetch(`${base}/api/v1/content-blocks`)).status).toBe(400);
  });

  it('网关缺席 503 指路（不裸 500）', async () => {
    const base = await listen(createApiRouter({}));
    expect((await fetch(`${base}/api/v1/content-blocks/blk_1`)).status).toBe(503);
  });
});
