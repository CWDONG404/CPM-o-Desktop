/**
 * 子智能体运行事件广播：真 admin-server（port 0）+ 测试替身网关（AgentRunnerGateway.subscribe 记下监听者）——
 * 网关发出的 AgentRunEvent 原样进管理 WS `/ws` 帧 `{ type: 'agent_run.event', data }`（与 delegation.event 同一出口）；
 * 没有客户端时不发；服务关停时退订（监听者清空）；网关没有 subscribe（旧网关）照常启动。
 */
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { WS_MSG_AGENT_RUN_EVENT, type AgentRunEvent, type AgentRunSummary, type AgentRunnerGateway } from '@cpmo/protocol';
import { createAdminServer, type AdminServer } from '../src/index';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(label: string, probe: () => T | undefined, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
    await sleep(10);
  }
}

const servers: AdminServer[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const server of servers.splice(0)) await server.close();
});

const RUN: AgentRunSummary = {
  runId: 'ar_1a2b3c4d',
  profile: 'claude',
  label: 'Claude Code',
  status: 'running',
  task: '整理 docs 目录并生成索引',
  taskId: 't-1',
  createdAt: 1_000,
  startedAt: 1_200,
  origin: { iteration: 3, toolCallId: 'call_1' },
  stats: { toolCalls: 2, toolErrors: 0, notes: 3 },
  currentTool: 'Edit docs/index.md',
  progressText: '目录里有 14 个文件',
};

function fakeGateway(): { gateway: AgentRunnerGateway; listeners: Set<(event: AgentRunEvent) => void> } {
  const listeners = new Set<(event: AgentRunEvent) => void>();
  return {
    listeners,
    gateway: {
      list: () => [],
      refresh: async () => [],
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  };
}

async function connectAdmin(port: number): Promise<{ frames: Array<{ type: string; data?: unknown }> }> {
  const frames: Array<{ type: string; data?: unknown }> = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  sockets.push(ws);
  ws.on('message', (raw) => frames.push(JSON.parse(String(raw)) as { type: string; data?: unknown }));
  await waitFor('管理 WS hello', () => (frames.some((frame) => frame.type === 'hello') ? true : undefined));
  return { frames };
}

describe('agent_run.event 经管理 WS 广播', () => {
  it('网关事件原样进 /ws 帧（queued → progress → finished），多客户端都收到；关停后退订', async () => {
    const { gateway, listeners } = fakeGateway();
    const admin = await createAdminServer(0, { host: '127.0.0.1', agents: gateway });
    servers.push(admin);
    expect(listeners.size).toBe(1); // 启动即订阅（与 delegation.event 同一时机）
    const a = await connectAdmin(admin.port);
    const b = await connectAdmin(admin.port);
    const emit = (event: AgentRunEvent): void => {
      for (const listener of listeners) listener(event);
    };
    emit({ type: 'queued', run: { ...RUN, status: 'queued', startedAt: undefined, queueAhead: 1 }, ts: 1_000 });
    emit({ type: 'progress', run: RUN, ts: 2_000 });
    emit({ type: 'finished', run: { ...RUN, status: 'succeeded', endedAt: 9_000, durationMs: 7_800, resultSummary: '已生成 3 个文件' }, ts: 9_000 });
    const ofA = await waitFor('客户端 A 收到三帧', () => {
      const hits = a.frames.filter((frame) => frame.type === WS_MSG_AGENT_RUN_EVENT);
      return hits.length === 3 ? hits : undefined;
    });
    expect(ofA.map((frame) => (frame.data as AgentRunEvent).type)).toEqual(['queued', 'progress', 'finished']);
    expect((ofA[1]!.data as AgentRunEvent).run).toEqual(RUN); // 原样透传（含 origin / stats / currentTool / progressText）
    expect((ofA[2]!.data as AgentRunEvent).run).toMatchObject({ runId: 'ar_1a2b3c4d', status: 'succeeded', resultSummary: '已生成 3 个文件' });
    expect((ofA[0]!.data as AgentRunEvent).run.queueAhead).toBe(1);
    await waitFor('客户端 B 也收到三帧', () => (b.frames.filter((frame) => frame.type === WS_MSG_AGENT_RUN_EVENT).length === 3 ? true : undefined));
    await admin.close();
    servers.splice(servers.indexOf(admin), 1);
    expect(listeners.size).toBe(0);
  });

  it('旧网关没有 subscribe 也能启动；网关缺席同样正常', async () => {
    const { gateway } = fakeGateway();
    const legacy: AgentRunnerGateway = { list: gateway.list, refresh: gateway.refresh };
    const admin = await createAdminServer(0, { host: '127.0.0.1', agents: legacy });
    servers.push(admin);
    const client = await connectAdmin(admin.port);
    // /ws 连上后除 hello 还会补发一帧 interaction.state 归属快照（非持有窗口跟随），与子智能体帧无关，这里不计
    expect(client.frames.map((frame) => frame.type).filter((type) => type !== 'interaction.state')).toEqual(['hello']);
    const bare = await createAdminServer(0, { host: '127.0.0.1' });
    servers.push(bare);
    expect((await fetch(`http://127.0.0.1:${bare.port}/api/v1/agent-runner/runs/by-task`)).status).toBe(503);
  });
});
