/**
 * 子智能体档位接口：GET /agents（含适配器状态）与 POST /agents/:name/warmup（开始预热、档位不存在 404、不走适配器 400、
 * 网关缺席 503）；运行查询 GET /agent-runner/runs（列表，查询参数校验）与 /agent-runner/runs/:id（详情，404）；
 * 按任务计数 GET /agent-runner/runs/by-task（不被 :id 路由吞掉）；单独停止 POST /agent-runner/runs/:id/cancel（200 / 404 / 409 / 400 / 503）。
 * 网关用最小实现（预热立即返回进行中，再查一次是完成）。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import express from 'express';
import type { AgentCliStatus, AgentRunCancelOptions, AgentRunCancelResult, AgentRunDetail, AgentRunList, AgentRunListQuery, AgentRunnerGateway } from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';

const servers: http.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function listen(options: Parameters<typeof createApiRouter>[0]): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createApiRouter(options));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

function status(name: string, overrides: Partial<AgentCliStatus> = {}): AgentCliStatus {
  return {
    name,
    driver: name,
    label: name,
    enabled: true,
    builtin: true,
    isDefault: name === 'claude',
    binPath: name,
    mode: 'acp',
    modeExplicit: false,
    approvals: true,
    questions: 'mcp',
    modeSummary: '',
    viaNpx: false,
    found: true,
    installHint: '',
    ...overrides,
  };
}

function fakeGateway(): { gateway: AgentRunnerGateway; warmed: string[] } {
  const warmed: string[] = [];
  let state: 'idle' | 'running' | 'ok' = 'idle';
  const claude = (): AgentCliStatus =>
    status('claude', {
      viaNpx: true,
      nativeMode: 'interactive',
      adapter: {
        spec: '@agentclientprotocol/claude-agent-acp@0.85.0',
        version: '0.85.0',
        cached: state === 'ok',
        downloadMb: 130,
        ...(state !== 'idle' ? { warmup: state === 'running' ? { state: 'running', phase: 'downloading', percent: 40, startedAt: 1 } : { state: 'ok', startedAt: 1, finishedAt: 2, message: '已下载并验证' } } : {}),
      },
    });
  const list = (): AgentCliStatus[] => [claude(), status('grok')];
  return {
    warmed,
    gateway: {
      list,
      refresh: async () => {
        if (state === 'running') state = 'ok';
        return list();
      },
      warmup: (name) => {
        warmed.push(name);
        const found = list().find((item) => item.name === name);
        if (found?.adapter !== undefined && state === 'idle') state = 'running';
        return found === undefined ? undefined : list().find((item) => item.name === name);
      },
    },
  };
}

describe('POST /agents/:name/warmup', () => {
  it('开始预热：立即返回进行中，GET /agents 轮询到完成且已缓存', async () => {
    const { gateway, warmed } = fakeGateway();
    const base = await listen({ agents: gateway });
    const started = (await (await fetch(`${base}/agents/claude/warmup`, { method: 'POST' })).json()) as { code: number; data: { profile: AgentCliStatus } };
    expect(started.code).toBe(0);
    expect(started.data.profile.adapter?.warmup).toMatchObject({ state: 'running', phase: 'downloading', percent: 40 });
    const after = (await (await fetch(`${base}/agents`)).json()) as { data: { profiles: AgentCliStatus[] } };
    expect(after.data.profiles[0]?.adapter).toMatchObject({ cached: true, warmup: { state: 'ok' } });
    expect(warmed).toEqual(['claude']);
  });

  it('档位不存在 404；不走适配器 400；网关缺席或不支持预热 503', async () => {
    const { gateway } = fakeGateway();
    const base = await listen({ agents: gateway });
    expect((await fetch(`${base}/agents/nope/warmup`, { method: 'POST' })).status).toBe(404);
    const grok = await fetch(`${base}/agents/grok/warmup`, { method: 'POST' });
    expect(grok.status).toBe(400);
    expect(((await grok.json()) as { msg: string }).msg).toContain('ACP adapter');
    const bare = await listen({});
    expect((await fetch(`${bare}/agents/claude/warmup`, { method: 'POST' })).status).toBe(503);
    const legacy = await listen({ agents: { list: gateway.list, refresh: gateway.refresh } });
    expect((await fetch(`${legacy}/agents/claude/warmup`, { method: 'POST' })).status).toBe(503);
  });
});

describe('GET /agent-runner/runs', () => {
  const run = { runId: 'ar_1234abcd', profile: 'claude', label: 'Claude Code', status: 'running' as const, task: '修测试', taskId: 't1', sessionId: 's1', createdAt: 1, startedAt: 2, durationMs: 5 };
  function runsGateway(): { gateway: AgentRunnerGateway; queries: AgentRunListQuery[]; cancels: Array<{ id: string; options: AgentRunCancelOptions }>; detailIds: string[] } {
    const queries: AgentRunListQuery[] = [];
    const cancels: Array<{ id: string; options: AgentRunCancelOptions }> = [];
    const detailIds: string[] = [];
    const { gateway } = fakeGateway();
    return {
      queries,
      cancels,
      detailIds,
      gateway: {
        ...gateway,
        listRuns: (query = {}): AgentRunList => {
          queries.push(query);
          return { active: [run], recent: [], maxConcurrent: 3, generatedAt: 10 };
        },
        getRun: (id): AgentRunDetail | undefined => {
          detailIds.push(id);
          return id === run.runId ? { ...run, timeline: [{ at: 3, text: '开始：Claude Code（acp）' }] } : undefined;
        },
        cancelRun: (id, options): AgentRunCancelResult => {
          cancels.push({ id, options });
          if (id === run.runId) return { ok: true, state: 'stopping', run };
          if (id === 'ar_done0000') return { ok: false, reason: 'finished', message: 'ar_done0000 已经结束（成功），不用再停。', run: { ...run, runId: id, status: 'succeeded' } };
          if (id === 'ar_other000') return { ok: false, reason: 'other-instance', message: 'ar_other000 在另一个 harness 实例里运行（宿主进程 4242），这里停不了。' };
          return { ok: false, reason: 'not-found', message: `没有找到子智能体运行 ${id}` };
        },
        countsByTask: () => ({ counts: { t1: { active: 1, total: 3, failed: 1 } }, generatedAt: 11 }),
      },
    };
  }

  it('列表：透传筛选参数（limit 转数字）；详情：命中 200、没有 404、id 不合法 400', async () => {
    const { gateway, queries } = runsGateway();
    const base = await listen({ agents: gateway });
    const list = (await (await fetch(`${base}/agent-runner/runs?profile=claude&sessionId=s1&limit=5`)).json()) as { code: number; data: AgentRunList };
    expect(list.code).toBe(0);
    expect(list.data.active[0]).toMatchObject({ runId: 'ar_1234abcd', status: 'running' });
    expect(queries).toEqual([{ profile: 'claude', sessionId: 's1', limit: 5 }]);
    const detail = (await (await fetch(`${base}/agent-runner/runs/ar_1234abcd`)).json()) as { data: { run: AgentRunDetail } };
    expect(detail.data.run.timeline).toHaveLength(1);
    expect((await fetch(`${base}/agent-runner/runs/ar_ffffffff`)).status).toBe(404);
    expect((await fetch(`${base}/agent-runner/runs/${encodeURIComponent('../etc')}`)).status).toBe(400);
  });

  it('查询参数不合法 400；网关缺席或不支持运行查询 503', async () => {
    const { gateway } = runsGateway();
    const base = await listen({ agents: gateway });
    expect((await fetch(`${base}/agent-runner/runs?limit=0`)).status).toBe(400);
    expect((await fetch(`${base}/agent-runner/runs?limit=abc`)).status).toBe(400);
    expect((await fetch(`${base}/agent-runner/runs?taskId=${encodeURIComponent('a b')}`)).status).toBe(400);
    const bare = await listen({});
    expect((await fetch(`${bare}/agent-runner/runs`)).status).toBe(503);
    const { gateway: legacy } = fakeGateway();
    const old = await listen({ agents: legacy });
    expect((await fetch(`${old}/agent-runner/runs`)).status).toBe(503);
    expect((await fetch(`${old}/agent-runner/runs/ar_1234abcd`)).status).toBe(503);
  });

  it('by-task：按任务聚合计数 200，不被 /runs/:id 吞掉；网关不支持 503', async () => {
    const { gateway, detailIds } = runsGateway();
    const base = await listen({ agents: gateway });
    const body = (await (await fetch(`${base}/agent-runner/runs/by-task`)).json()) as { code: number; data: { counts: Record<string, unknown>; generatedAt: number } };
    expect(body.code).toBe(0);
    expect(body.data).toEqual({ counts: { t1: { active: 1, total: 3, failed: 1 } }, generatedAt: 11 });
    expect(detailIds).toEqual([]); // 没有被当成 run id 去查详情
    const { gateway: legacy } = fakeGateway();
    const old = await listen({ agents: legacy });
    expect((await fetch(`${old}/agent-runner/runs/by-task`)).status).toBe(503);
  });

  it('POST /runs/:id/cancel：运行中 200（发起方「管理界面」，reason 去空白透传）；没有 404；已结束 / 另一实例 409；id / reason 不合法 400；网关不支持 503', async () => {
    const { gateway, cancels } = runsGateway();
    const base = await listen({ agents: gateway });
    const post = (id: string, body?: unknown): Promise<Response> =>
      fetch(`${base}/agent-runner/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const okRes = await post('ar_1234abcd', { reason: '  用户在界面上点了停止 ' });
    expect(okRes.status).toBe(200);
    expect(((await okRes.json()) as { data: AgentRunCancelResult }).data).toMatchObject({ ok: true, state: 'stopping', run: { runId: 'ar_1234abcd' } });
    expect(cancels).toEqual([{ id: 'ar_1234abcd', options: { by: '管理界面', reason: '用户在界面上点了停止' } }]);
    const bare = await post('ar_1234abcd');
    expect(bare.status).toBe(200);
    expect(cancels[1]?.options).toEqual({ by: '管理界面' }); // 没有 reason 就不带
    expect((await post('ar_ffffffff')).status).toBe(404);
    const finished = await post('ar_done0000');
    expect(finished.status).toBe(409);
    expect(((await finished.json()) as { msg: string }).msg).toContain('已经结束');
    const other = await post('ar_other000');
    expect(other.status).toBe(409);
    expect(((await other.json()) as { msg: string }).msg).toContain('另一个 harness 实例');
    expect((await post('../etc')).status).toBe(400);
    expect((await post('ar_1234abcd', { reason: 'x'.repeat(301) })).status).toBe(400);
    expect((await post('ar_1234abcd', { reason: 7 })).status).toBe(400);
    const { gateway: legacy } = fakeGateway();
    const old = await listen({ agents: legacy });
    expect((await fetch(`${old}/agent-runner/runs/ar_1234abcd/cancel`, { method: 'POST' })).status).toBe(503);
  });
});
