/**
 * 体检「计算器（calculate）」项与工具页的可用性刷新：
 * - runPrecheck：没接工具表不出这一项；可用 → ok（说明照搬工具可用性）；不可用 → warn（不拦发车）；前后台都关 → ok + off；
 *   只关后台 → ok（说明前台照常可用）；工具表里没有 calculate → warn；英文文案；
 * - GET /health/precheck 与 GET /tools/brain 读之前先等 calculate 的 Python 自检（refreshBrainTools / refreshToolAvailability）。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { BrainGateway, BrainToolAvailability, BrainToolInfo, ConfigGateway, ConfigNamespaceDescriptor } from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';
import { runPrecheck, type HealthPrecheckItem } from '../src/routes-health';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-calc-precheck-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

function config(frontEnabled: boolean): ConfigGateway {
  const o5: ConfigNamespaceDescriptor = {
    namespace: 'o5-adapter',
    label: 'o5-adapter',
    version: 1,
    fields: [{ key: 'calculateEnabled', kind: 'boolean', defaultValue: true, value: frontEnabled, uiHint: { label: 'calculateEnabled', tier: 'common' } }],
  };
  return { describeAll: () => [o5], describe: (namespace: string) => (namespace === 'o5-adapter' ? o5 : undefined) } as unknown as ConfigGateway;
}

function calculateInfo(availability: BrainToolAvailability, enabled = true): BrainToolInfo {
  return { name: 'calculate', description: '', source: 'builtin', availability, switchKey: 'calculateEnabled', enabled, definitionChars: 0 };
}

function calculateItem(items: HealthPrecheckItem[]): HealthPrecheckItem | undefined {
  return items.find((item) => item.key === 'calculate');
}

const base = { env: {}, dbFile: path.join(tmp, 'harness.db'), dataDir: tmp };

describe('precheck: calculate', () => {
  it('没接工具表时不出这一项', () => {
    expect(calculateItem(runPrecheck({ ...base, config: config(true) }))).toBeUndefined();
  });

  it('可用 → ok，说明照搬自检结果，入口到能力页', () => {
    const detail = 'Python 3.12.14（/app/python3）· relativedelta：python-dateutil 2.9.0.post0 · 每次调用独立进程、用完即销毁';
    const item = calculateItem(runPrecheck({ ...base, config: config(true), brainTools: () => [calculateInfo({ status: 'ok', detail })] }));
    expect(item).toEqual({ key: 'calculate', label: '计算器（calculate）', status: 'ok', detail, action: { label: '看工具管理', href: '/capabilities' } });
  });

  it('不可用 → warn（不拦发车），说明里带原因', () => {
    const item = calculateItem(
      runPrecheck({
        ...base,
        config: config(true),
        brainTools: () => [calculateInfo({ status: 'unavailable', detail: 'Python 版本过低：python3 没有 zoneinfo，calculate 需要 Python ≥3.9' })],
      }),
    );
    expect(item?.status).toBe('warn');
    expect(item?.detail).toBe(
      'Python 版本过低：python3 没有 zoneinfo，calculate 需要 Python ≥3.9——用到计算时只会回「计算器运行环境不可用」（不拦发车）',
    );
  });

  it('前后台都关 → ok + off；只关后台 → ok，说明前台照常可用；工具表里没有 → warn', () => {
    const disabled = calculateInfo({ status: 'disabled', detail: '已停用（brain-tools 开关）' }, false);
    const off = calculateItem(runPrecheck({ ...base, config: config(false), brainTools: () => [disabled] }));
    expect(off).toMatchObject({ status: 'ok', off: true, detail: '前台与后台的 calculate 都已关闭' });
    const backgroundOff = calculateItem(runPrecheck({ ...base, config: config(true), brainTools: () => [disabled] }));
    expect(backgroundOff?.status).toBe('ok');
    expect(backgroundOff?.off).toBeUndefined();
    expect(backgroundOff?.detail).toContain('前台照常可用');
    const missing = calculateItem(runPrecheck({ ...base, config: config(true), brainTools: () => [] }));
    expect(missing).toMatchObject({ status: 'warn', detail: '工具表里没有 calculate（服务端是旧构建？）' });
  });

  it('只关后台、前台照用：运行环境看工具自己报的（calculateRuntime），有问题照样 warn，说明里注明只有前台在用', () => {
    const disabled = calculateInfo({ status: 'disabled', detail: '已停用（brain-tools 开关）' }, false);
    const broken = calculateItem(
      runPrecheck({
        ...base,
        config: config(true),
        brainTools: () => [disabled],
        calculateRuntime: () => ({ status: 'unavailable', detail: 'Python 不可执行：python3' }),
      }),
    );
    expect(broken).toMatchObject({ status: 'warn' });
    expect(broken?.detail).toBe('Python 不可执行：python3——用到计算时只会回「计算器运行环境不可用」（不拦发车）（后台任务模型已停用 calculate，只有前台在用）');
    const fine = calculateItem(
      runPrecheck({ ...base, config: config(true), brainTools: () => [disabled], calculateRuntime: () => ({ status: 'ok', detail: 'Python 3.12.14' }) }),
    );
    expect(fine).toMatchObject({ status: 'ok', detail: 'Python 3.12.14（后台任务模型已停用 calculate，只有前台在用）' });
  });

  it('英文文案', () => {
    const item = calculateItem(
      runPrecheck({ ...base, config: config(true), brainTools: () => [calculateInfo({ status: 'unavailable', detail: 'Python not executable' })] }, 'en'),
    );
    expect(item).toMatchObject({ label: 'Calculator (calculate)', status: 'warn', action: { label: 'View tools', href: '/capabilities' } });
    expect(item?.detail).toContain('calculator runtime unavailable');
  });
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

describe('routes wait for the calculate self-check before reading availability', () => {
  it('GET /health/precheck 先等 refreshBrainTools 再出 calculate 项', async () => {
    let refreshed = false;
    const url = await listen({
      health: {
        ...base,
        brainTools: () => [
          calculateInfo(refreshed ? { status: 'ok', detail: 'Python 3.12.14 · relativedelta：内置实现' } : { status: 'ok', detail: '自检中' }),
        ],
        refreshBrainTools: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          refreshed = true;
        },
      },
    });
    const body = (await (await fetch(`${url}/health/precheck`)).json()) as { data: { items: HealthPrecheckItem[] } };
    expect(calculateItem(body.data.items)?.detail).toBe('Python 3.12.14 · relativedelta：内置实现');
  });

  it('GET /tools/brain 先等 refreshToolAvailability（旧网关没有这个方法时照常返回）', async () => {
    let refreshed = false;
    const brain = {
      listTools: () => [calculateInfo(refreshed ? { status: 'unavailable', detail: 'Python 不可执行：python3' } : { status: 'ok', detail: '自检中' })],
      refreshToolAvailability: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        refreshed = true;
      },
    } as unknown as BrainGateway;
    const url = await listen({ brain });
    const body = (await (await fetch(`${url}/tools/brain`)).json()) as { data: BrainToolInfo[] };
    expect(body.data[0]?.availability).toEqual({ status: 'unavailable', detail: 'Python 不可执行：python3' });

    // 工具表读出错：回 500，不让 async 处理器的异常变成未处理的 rejection
    const failing = {
      listTools: () => {
        throw new Error('tool table broken');
      },
      refreshToolAvailability: async () => {},
    } as unknown as BrainGateway;
    const failingUrl = await listen({ brain: failing });
    const failed = await fetch(`${failingUrl}/tools/brain`);
    expect(failed.status).toBe(500);
    expect(((await failed.json()) as { msg: string }).msg).toContain('tool table broken');

    const legacy = { listTools: () => [calculateInfo({ status: 'ok', detail: '旧构建' })] } as unknown as BrainGateway;
    const legacyUrl = await listen({ brain: legacy });
    const legacyBody = (await (await fetch(`${legacyUrl}/tools/brain`)).json()) as { data: BrainToolInfo[] };
    expect(legacyBody.data[0]?.availability.detail).toBe('旧构建');
  });
});
