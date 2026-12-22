/**
 * 桌宠角色包（src/pet/roles.ts；契约 docs/desktop-pet.md §6）：
 * - scaledWindowSize 与原桌宠 src/shared/config.ts 数值一致：Live2D 100 → 420×700 / 角色高 400，140 → 588×860 / 560；
 *   orb 100 → 320×400 / 132；缩放与界面缩放按 50–300 / 70–160 钳住，界面缩放只放大气泡区与宽度保底；
 * - 清单解析：跳过非法 / disabled / 重复 id，补 baseUrl = /pet/role-packages/<id>；
 * - 未知 role id 回落清单声明的默认角色（default: true 的那条，没标就第一条），fellBack 供告警；留空 = 未配置，不算回落；
 * - 仓库里的 public/pet/role-packages/index.json 能被原样解析，且每个 Live2D 角色的模型文件都在。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  ORB_WINDOW_SIZES,
  PET_WINDOW_SIZES,
  ROLE_INDEX_URL,
  defaultRoleOf,
  fetchRoles,
  parseRoleIndex,
  resolveRole,
  roleBaseUrl,
  scaledWindowSize,
  validateManifest,
  type RolePackageInfo,
} from '../src/pet/roles';

describe('scaledWindowSize：与原桌宠同一公式', () => {
  it('Live2D：100 → 420×700 / 400；140 → 588×860 / 560', () => {
    expect(scaledWindowSize('live2d', 100)).toEqual({ width: 420, height: 700, petHeight: 400 });
    expect(scaledWindowSize(undefined, 100)).toEqual({ width: 420, height: 700, petHeight: 400 });
    expect(scaledWindowSize('live2d', 140)).toEqual({ width: 588, height: 860, petHeight: 560 });
  });

  it('orb：100 → 320×400 / 132', () => {
    expect(scaledWindowSize('orb', 100)).toEqual({ width: 320, height: 400, petHeight: 132 });
  });

  it('基准就是各自的 medium 档', () => {
    expect(scaledWindowSize('live2d', 100)).toEqual(PET_WINDOW_SIZES.medium);
    expect(scaledWindowSize('orb', 100)).toEqual(ORB_WINDOW_SIZES.medium);
  });

  it('缩放钳在 50–300（0 / 缺省按 100）', () => {
    expect(scaledWindowSize('live2d', 10)).toEqual(scaledWindowSize('live2d', 50));
    expect(scaledWindowSize('live2d', 900)).toEqual(scaledWindowSize('live2d', 300));
    expect(scaledWindowSize('live2d', 0)).toEqual(scaledWindowSize('live2d', 100));
    // 50%：宽度保底 300，角色高 200，气泡区 300
    expect(scaledWindowSize('live2d', 50)).toEqual({ width: 300, height: 500, petHeight: 200 });
  });

  it('界面缩放只放大气泡区与宽度保底（角色高不变），钳在 70–160', () => {
    expect(scaledWindowSize('live2d', 100, 150)).toEqual({ width: 450, height: 850, petHeight: 400 });
    expect(scaledWindowSize('live2d', 100, 10)).toEqual(scaledWindowSize('live2d', 100, 70));
    expect(scaledWindowSize('live2d', 100, 999)).toEqual(scaledWindowSize('live2d', 100, 160));
    expect(scaledWindowSize('orb', 100, 160)).toEqual({ width: 480, height: 561, petHeight: 132 });
  });
});

const live2dRole = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  name: `角色 ${id}`,
  version: '1.0.0',
  live2d: { model: `live2d/${id}.model3.json` },
  ...extra,
});

describe('角色清单解析', () => {
  it('补 baseUrl、保持展示顺序', () => {
    const roles = parseRoleIndex({ roles: [live2dRole('haru'), { id: 'orb', name: '灵动圆球', version: '1.0.0', renderer: 'orb' }] });
    expect(roles.map((role) => [role.id, role.baseUrl])).toEqual([
      ['haru', '/pet/role-packages/haru'],
      ['orb', '/pet/role-packages/orb'],
    ]);
    expect(roleBaseUrl('hijiki')).toBe('/pet/role-packages/hijiki');
  });

  it('跳过 disabled、非法与重复 id', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const roles = parseRoleIndex({
      roles: [
        live2dRole('mark', { disabled: true, disabledReason: '皮肤异常' }),
        live2dRole('bad id'),
        { id: 'nomodel', name: 'x', version: '1' },
        live2dRole('../evil', {}),
        { ...live2dRole('escape'), live2d: { model: '../../etc/passwd' } },
        live2dRole('haru'),
        live2dRole('haru'),
      ],
    });
    expect(roles.map((role) => role.id)).toEqual(['haru']);
    // 非法条目告警（disabled 与重复 id 静默跳过）
    expect(warn).toHaveBeenCalledTimes(4);
    warn.mockRestore();
  });

  it('不是 { roles: [] } 的形状 → 空列表', () => {
    expect(parseRoleIndex(null)).toEqual([]);
    expect(parseRoleIndex({ roles: 'x' })).toEqual([]);
    expect(parseRoleIndex([live2dRole('haru')])).toEqual([]);
  });

  it('validateManifest：orb 不要 live2d 资源；scale 越界报错', () => {
    expect(validateManifest({ id: 'orb', name: 'o', version: '1', renderer: 'orb' })).toBeNull();
    expect(validateManifest({ id: 'x', name: 'x', version: '1', renderer: 'spine' })).toContain('renderer');
    expect(validateManifest({ ...live2dRole('x'), live2d: { model: 'a.model3.json', scale: 9 } })).toContain('scale');
  });

  it('fetchRoles 读 /pet/role-packages/index.json', async () => {
    const calls: string[] = [];
    const fake = (async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify({ roles: [live2dRole('hiyori')] }), { status: 200 });
    }) as unknown as typeof fetch;
    const roles = await fetchRoles(fake);
    expect(calls).toEqual([ROLE_INDEX_URL]);
    expect(roles.map((role) => role.id)).toEqual(['hiyori']);
    const failing = (async () => new Response('nope', { status: 404 })) as unknown as typeof fetch;
    await expect(fetchRoles(failing)).rejects.toThrow('404');
  });
});

describe('resolveRole：未知 id 回落清单声明的默认角色', () => {
  const roles = parseRoleIndex({ roles: [live2dRole('haru'), { ...live2dRole('hijiki'), default: true }] });

  it('找得到 → 原样，不告警', () => {
    expect(resolveRole(roles, 'haru')).toEqual({ role: roles[0], fellBack: false });
  });

  it('找不到 → 清单标了 default: true 的那条（不必排第一），fellBack', () => {
    expect(defaultRoleOf(roles)?.id).toBe('hijiki');
    expect(resolveRole(roles, 'rem')).toEqual({ role: roles[1], fellBack: true });
  });

  it('留空（未配置）→ 同样用默认角色，但不算回落、不告警', () => {
    expect(resolveRole(roles, '')).toEqual({ role: roles[1], fellBack: false });
    expect(resolveRole(roles, '   ')).toEqual({ role: roles[1], fellBack: false });
  });

  it('没有一条标 default → 第一条；清单为空 → null', () => {
    const only = parseRoleIndex({ roles: [live2dRole('mao'), live2dRole('haru')] });
    expect(defaultRoleOf(only)?.id).toBe('mao');
    expect(resolveRole(only, 'rem').role?.id).toBe('mao');
    expect(defaultRoleOf([])).toBeNull();
    expect(resolveRole([] as RolePackageInfo[], 'rem')).toEqual({ role: null, fellBack: false });
  });
});

describe('仓库内置清单（public/pet/role-packages/index.json）', () => {
  const root = path.resolve(__dirname, '../public/pet/role-packages');
  const index = JSON.parse(fs.readFileSync(path.join(root, 'index.json'), 'utf8')) as unknown;
  const roles = parseRoleIndex(index);

  it('全部条目合法；清单自己声明默认角色（至多一条 default: true）且它在可用角色里', () => {
    const raw = (index as { roles: Array<{ disabled?: boolean; default?: boolean }> }).roles;
    expect(roles.length).toBe(raw.filter((item) => item.disabled !== true).length);
    expect(raw.filter((item) => item.default === true).length).toBeLessThanOrEqual(1);
    const fallback = defaultRoleOf(roles);
    expect(fallback).not.toBeNull();
    expect(roles.some((role) => role.id === fallback!.id)).toBe(true);
    expect(roles.some((role) => role.renderer === 'orb')).toBe(true);
  });

  it('每个 Live2D 角色的模型清单文件都在', () => {
    for (const role of roles) {
      if (role.renderer === 'orb') continue;
      expect(fs.existsSync(path.join(root, role.id, role.live2d?.model ?? '')), role.id).toBe(true);
    }
  });
});
