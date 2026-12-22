/**
 * 总线台账查询单测：createApp 的 'bus-audit' 通配订阅全量落 bus_messages，
 * listMessages / BusRegistryGateway.messages 按 sessionId/topic/limit 查询（新→旧）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BUS_PRIORITY } from '@cpmo/protocol';
import { createApp, createBusRegistryGateway, MEMORY_DB, type App } from '../src';

const apps: App[] = [];
const tmpRoots: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-busledger-'));
  tmpRoots.push(dir);
  return dir;
}

afterEach(async () => {
  for (const app of apps.splice(0)) await app.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 精简 app：只装 sqlite/bus/executor + 'bus-audit' 落库订阅（pluginsDir 指向空目录）。 */
async function buildApp(): Promise<App> {
  const app = await createApp({
    dbPath: MEMORY_DB,
    pluginsDir: path.join(makeTmpDir(), 'no-plugins'),
    workspacesRoot: makeTmpDir(),
  });
  apps.push(app);
  return app;
}

/** 落库订阅是异步投递（Promise.resolve().then），让一拍再查。 */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

describe('总线台账（bus_messages + listMessages）', () => {
  it('publish 全量落库；按 sessionId/topic 过滤，新→旧排序', async () => {
    const app = await buildApp();
    const base = Date.now();
    app.ctx.bus.publish({ topic: 'brain.task.done', priority: BUS_PRIORITY.NORMAL, summary: '任务完成', source: 'brain', session_id: 's1', body_ref: 'task_1', created_at: base });
    app.ctx.bus.publish({ topic: 'executor', priority: BUS_PRIORITY.LOW, summary: '输出片段 #0', source: 'executor', created_at: base + 1 });
    app.ctx.bus.publish({ topic: 'brain.task.failed', priority: BUS_PRIORITY.HIGH, summary: '任务失败', source: 'brain', session_id: 's2', created_at: base + 2 });
    await settle();

    const all = app.ctx.bus.listMessages();
    expect(all).toHaveLength(3);
    // 新→旧
    expect(all[0]?.summary).toBe('任务失败');
    expect(all[2]?.summary).toBe('任务完成');
    expect(all[0]?.sessionId).toBe('s2');
    expect(all[1]?.sessionId).toBeUndefined();

    expect(app.ctx.bus.listMessages({ sessionId: 's1' }).map((m) => m.summary)).toEqual(['任务完成']);
    expect(app.ctx.bus.listMessages({ topic: 'executor' }).map((m) => m.source)).toEqual(['executor']);
    expect(app.ctx.bus.listMessages({ limit: 2 })).toHaveLength(2);
  });

  it('网关 messages 走同一查询面；body_ref 映射为 bodyRef', async () => {
    const app = await buildApp();
    app.ctx.bus.publish({ topic: 'toolflow', priority: BUS_PRIORITY.NORMAL, summary: '节点 ok', source: 'toolflow', body_ref: '{"runId":"r1"}' });
    await settle();
    const gateway = createBusRegistryGateway(app.ctx.bus);
    const rows = gateway.messages({ topic: 'toolflow' });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.bodyRef).toBe('{"runId":"r1"}');
    expect(rows[0]?.createdAt).toBeGreaterThan(0);
  });
});
