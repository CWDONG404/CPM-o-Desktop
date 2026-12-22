/**
 * 环境变量新旧名兼容层（env-names.ts）与它的两个消费者（app-info 的家目录、desktop 的登录 shell 标记）。
 *
 * 为什么值得钉死：旧名 `CPM_HARNESS_*` 由仓外多方在设（各类集成方与评测方，以及**已发布出去**、
 * 不会再更新的部署组件 hooks）。兼容层一旦失效不会报错，
 * 只会静默回落默认值——落错家目录、跑错形态，极难排查。所以三种情形（新名优先 / 只有旧名回落 /
 * 都没有走默认）各有一条用例，回写双名也有一条。
 */
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PRODUCT_ENV_ALIASES, productEnvNames, readProductEnv, writeProductEnv } from '../src/env-names';
import { resolveProductHome } from '../src/app-info';

describe('readProductEnv：新名 → 旧名 → 默认', () => {
  it('新名优先（旧名同时存在也不看）', () => {
    expect(readProductEnv({ CPMO_HOME: '/new', CPM_HARNESS_HOME: '/old' }, 'CPMO_HOME')).toBe('/new');
    expect(readProductEnv({ CPMO_MODE: 'hybrid', CPM_HARNESS_MODE: 'eval-bridge' }, 'CPMO_MODE')).toBe('hybrid');
  });

  it('只有旧名 → 回落旧名（外部仓与已发布的沙盒 hooks 还在设它）', () => {
    expect(readProductEnv({ CPM_HARNESS_HOME: '/old' }, 'CPMO_HOME')).toBe('/old');
    expect(readProductEnv({ CPM_HARNESS_MODE: 'kernel-serve' }, 'CPMO_MODE')).toBe('kernel-serve');
    expect(readProductEnv({ CPM_HARNESS_MCP_TOKEN: 'tok' }, 'CPMO_MCP_TOKEN')).toBe('tok');
    expect(readProductEnv({ CPM_HARNESS_VERSION: '9.9.9' }, 'CPMO_VERSION')).toBe('9.9.9');
    expect(readProductEnv({ CPM_HARNESS_RESOLVING_ENVIRONMENT: '1' }, 'CPMO_RESOLVING_ENVIRONMENT')).toBe('1');
  });

  it('两个都没有 → undefined（由调用方给默认值）', () => {
    expect(readProductEnv({}, 'CPMO_HOME')).toBeUndefined();
    expect(readProductEnv({ UNRELATED: 'x' }, 'CPMO_MODE')).toBeUndefined();
  });

  it('空串 / 纯空白视为没设：新名为空照样回落旧名，两个都空回 undefined', () => {
    expect(readProductEnv({ CPMO_HOME: '   ', CPM_HARNESS_HOME: '/old' }, 'CPMO_HOME')).toBe('/old');
    expect(readProductEnv({ CPMO_HOME: '', CPM_HARNESS_HOME: '' }, 'CPMO_HOME')).toBeUndefined();
    expect(readProductEnv({ CPMO_MODE: '  hybrid  ' }, 'CPMO_MODE')).toBe('hybrid'); // 取值去空白
  });
});

describe('writeProductEnv：新旧两个名字都写', () => {
  it('回写后两边同值（下游壳与子进程可能只认其中一个）', () => {
    const env: NodeJS.ProcessEnv = {};
    writeProductEnv(env, 'CPMO_HOME', '/tmp/home');
    expect(env).toEqual({ CPMO_HOME: '/tmp/home', CPM_HARNESS_HOME: '/tmp/home' });
    writeProductEnv(env, 'CPMO_RESOLVING_ENVIRONMENT', '1');
    expect(env.CPMO_RESOLVING_ENVIRONMENT).toBe('1');
    expect(env.CPM_HARNESS_RESOLVING_ENVIRONMENT).toBe('1');
  });

  it('回写会覆盖原先只设了旧名的值', () => {
    const env: NodeJS.ProcessEnv = { CPM_HARNESS_HOME: '/old' };
    writeProductEnv(env, 'CPMO_HOME', '/resolved');
    expect(env.CPM_HARNESS_HOME).toBe('/resolved');
    expect(env.CPMO_HOME).toBe('/resolved');
  });
});

describe('别名表', () => {
  it('产品自有变量全表：新名 CPMO_ 前缀、旧名 CPM_HARNESS_ 前缀，且一一对应', () => {
    const entries = Object.entries(PRODUCT_ENV_ALIASES);
    // 表在 @cpmo/protocol（core 与沙盒脚本也从它派生）。本包只消费其中 5 个，
    // 另外两个（CPMO_OVERRIDES / CPMO_WAIT_S）归沙盒启动器；这里校验整表口径而不是条数。
    expect(entries.length).toBeGreaterThanOrEqual(5);
    for (const [next, legacy] of entries) {
      expect(next.startsWith('CPMO_')).toBe(true);
      expect(legacy.startsWith('CPM_HARNESS_')).toBe(true);
      expect(legacy).toBe(`CPM_HARNESS_${next.slice('CPMO_'.length)}`);
    }
  });

  it('productEnvNames 按读取优先级给出二元组', () => {
    expect(productEnvNames('CPMO_MODE')).toEqual(['CPMO_MODE', 'CPM_HARNESS_MODE']);
  });
});

describe('resolveProductHome（兼容层的真实消费者）', () => {
  const fallback = path.join(os.homedir(), '.cpm-harness');

  it('新名优先 / 只有旧名回落 / 都没有走默认', () => {
    expect(resolveProductHome({ CPMO_HOME: '/tmp/new-home', CPM_HARNESS_HOME: '/tmp/old-home' })).toBe('/tmp/new-home');
    expect(resolveProductHome({ CPM_HARNESS_HOME: '/tmp/old-home' })).toBe('/tmp/old-home');
    // 默认路径按「用户数据零迁移」保持 ~/.cpm-harness，不随产品更名
    expect(resolveProductHome({})).toBe(fallback);
  });
});
