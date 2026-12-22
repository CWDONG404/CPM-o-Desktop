/**
 * 设置 › 模型列表「排序 / 使用中 / 写回」（12-01 排查「模型列表不好用」的修法）：
 * - activeEntryOf / isActiveEntry：activeEntryId 优先且唯一；记的是账户来源 → 没有条目使用中；记录的条目已删 / 运行键被别处改得对不上 → 按运行键回退，
 *   回退命中多条时取最近使用 / 更新的那条（唯一），WS 地址按 endpointKey 口径（忽略 ?mode=audio、末尾斜杠）；
 * - orderEntries：使用中置顶，其余按 max(lastUsedAt, updatedAt) 降序，同值稳定；
 * - activationWithActiveId：运行键 + activeEntryId（配置面有该键且非文件锁才带）；
 * - mergeSavedList / resolveSavedListPlan / activationPlan / removalPlan：在最新原始数组上按 id 合并，认不出但能存的项原样保留、
 *   存不了的能解析就换成解析形态、都不行才丢（计数）；列表只读 / 旧核心不写列表；「使用」把换下来的那条记成 now - 1；删的正是记录的那条时清空记录；
 * - 首次迁移：activeEntryId 是账户来源时不把账户写的运行键迁成自定义条目；
 * - 与协议包的字面副本对照：storableSavedItem 与 zod schema（前端对协议包只做 type-only 导入）。
 * - 「代管来源」一律经 ext/account 的 isManagedActiveId 判定：这里用假提供方（managed:demo），自带提供方的那套 id 由它自己的用例覆盖。
 */
import { describe, expect, it } from 'vitest';
import { savedBrainModelSchema, savedVoiceEndpointSchema } from '@cpmo/protocol';
import { FAKE_MANAGED_ID, useFakeAccount } from './helpers/fakeAccount';
import {
  activationWithActiveId,
  activeEntryOf,
  managedActiveIdOf,
  importRuntimeEntry,
  isActiveEntry,
  orderEntries,
  parseSavedList,
  storableSavedItem,
  unreadableCount,
  type SavedBrainModel,
  type SavedVoiceEndpoint,
} from '../src/components/settings/models/savedModels';
import { activationPlan, mergeSavedList, removalPlan, resolveSavedListPlan } from '../src/components/settings/models/savedListWrite';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';

function field(key: string, value: unknown, extra: Partial<ConfigFieldDescriptor> = {}): ConfigFieldDescriptor {
  return { key, kind: Array.isArray(value) ? 'json' : 'string', defaultValue: Array.isArray(value) ? [] : value, value, uiHint: { label: key, tier: 'common' }, ...extra };
}

const POOL = 'wss://gw.example.com/e/v4/v1/realtime';
const V4_A: SavedVoiceEndpoint = { id: 've_a', label: '池子 A', provider: 'omni', backendWsUrl: `${POOL}?mode=audio`, dialect: 'semantic-v4', createdAt: 1, updatedAt: 100 };
const V4_B: SavedVoiceEndpoint = { id: 've_b', label: '池子 A（备用）', provider: 'omni', backendWsUrl: POOL, dialect: 'semantic-v4', createdAt: 2, updatedAt: 200 };
const V3: SavedVoiceEndpoint = { id: 've_3', label: 'F9T3', provider: 'omni', backendWsUrl: 'wss://h:1/v1/realtime', dialect: 'semantic-v3', createdAt: 3, updatedAt: 300 };
const LIVE: SavedVoiceEndpoint = { id: 've_l', label: 'Live', provider: 'gpt-live', backendWsUrl: 'wss://gw/v1/live/sessions', dialect: 'gpt-live', voice: 'cedar', createdAt: 4, updatedAt: 50 };
const LC_1: SavedBrainModel = { id: 'bm_1', label: '网关模型', provider: 'custom', endpoint: 'https://gw.example.com/v1', model: 'gw-model-v1', createdAt: 1, updatedAt: 10 };
const LC_2: SavedBrainModel = { id: 'bm_2', label: '网关模型（个人 Key）', provider: 'custom', endpoint: 'https://gw.example.com/v1/', model: 'gw-model-v1', createdAt: 2, updatedAt: 20 };
const DS: SavedBrainModel = { id: 'bm_ds', label: 'DeepSeek', provider: 'deepseek', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat', createdAt: 3, updatedAt: 30 };

function voiceDescriptor(opts: { url?: string; dialect?: string; active?: string | null; list?: unknown; listSource?: ConfigFieldDescriptor['source']; activeSource?: ConfigFieldDescriptor['source'] } = {}): ConfigNamespaceDescriptor {
  const { url = `${POOL}?mode=audio`, dialect = 'semantic-v4', active = '', list = [V4_A, V4_B, V3, LIVE], listSource, activeSource } = opts;
  return {
    namespace: 'o5-adapter',
    label: 'voice',
    version: 1,
    fields: [
      field('backendWsUrl', url),
      field('dialect', dialect),
      field('savedEndpoints', list, listSource !== undefined ? { source: listSource } : {}),
      ...(active !== null ? [field('activeEntryId', active, activeSource !== undefined ? { source: activeSource } : {})] : []),
    ],
  };
}

function brainDescriptor(opts: { endpoint?: string; model?: string; active?: string | null; list?: unknown } = {}): ConfigNamespaceDescriptor {
  const { endpoint = 'https://gw.example.com/v1', model = 'gw-model-v1', active = '', list = [LC_1, LC_2, DS] } = opts;
  return {
    namespace: 'brain',
    label: 'brain',
    version: 1,
    fields: [field('endpoint', endpoint, { defaultValue: 'http://localhost:8000/v1' }), field('model', model), field('savedModels', list), ...(active !== null ? [field('activeEntryId', active)] : [])],
  };
}

describe('activeEntryOf / isActiveEntry：activeEntryId 优先，回退唯一', () => {
  it('记录了同地址里的第二条：就是它（以前按地址取第一条，「使用中」总落在第一条）', () => {
    const descriptor = voiceDescriptor({ active: 've_b' });
    expect(activeEntryOf('voice', [V4_A, V4_B, V3], descriptor)?.id).toBe('ve_b');
    expect(isActiveEntry('voice', V4_A, descriptor)).toBe(false);
    expect(isActiveEntry('voice', V4_B, descriptor)).toBe(true);
  });
  it('没记录：按运行键回退，同地址（忽略 ?mode=audio）多条命中时取最近使用 / 更新的那条', () => {
    const descriptor = voiceDescriptor({ active: '' });
    expect(activeEntryOf('voice', [V4_A, V4_B, V3], descriptor)?.id).toBe('ve_b');
    // lastUsedAt 比 updatedAt 新 → 它赢
    expect(activeEntryOf('voice', [{ ...V4_A, lastUsedAt: 500 }, V4_B], descriptor)?.id).toBe('ve_a');
    // 完全同值：取列表里靠前的
    expect(activeEntryOf('voice', [{ ...V4_A, updatedAt: 200 }, V4_B], descriptor)?.id).toBe('ve_a');
    const live = [V4_A, V4_B, V3, LIVE];
    expect(live.filter((entry) => isActiveEntry('voice', entry, descriptor, live)).map((entry) => entry.id)).toEqual(['ve_b']);
  });
  it('后台同端点同模型存了两条：回退时只亮更近的一条；端点末尾斜杠不算区别', () => {
    const list = [LC_1, LC_2, DS];
    const descriptor = brainDescriptor();
    expect(list.filter((entry) => isActiveEntry('brain', entry, descriptor, list)).map((entry) => entry.id)).toEqual(['bm_2']);
    expect(activeEntryOf('brain', list, brainDescriptor({ active: 'bm_1' }))?.id).toBe('bm_1');
  });
  it('记录是账户代管的来源：自定义列表里没有条目使用中（哪怕运行键地址一样）', () => {
    const restore = useFakeAccount();
    try {
      const descriptor = voiceDescriptor({ active: FAKE_MANAGED_ID });
      expect(activeEntryOf('voice', [V4_A, V4_B], descriptor)).toBeUndefined();
      expect(managedActiveIdOf(descriptor)).toBe(FAKE_MANAGED_ID);
      expect(activeEntryOf('brain', [LC_1, LC_2], brainDescriptor({ active: FAKE_MANAGED_ID }))).toBeUndefined();
      // 没有提供方时同一个值只是普通条目 id：不算代管
      restore();
      expect(managedActiveIdOf(voiceDescriptor({ active: FAKE_MANAGED_ID }))).toBeUndefined();
    } finally {
      restore();
    }
  });
  it('记录的条目已删 / 运行键被别处改得对不上：按运行键回退', () => {
    expect(activeEntryOf('voice', [V4_A, V3], voiceDescriptor({ active: 've_gone' }))?.id).toBe('ve_a');
    // 记的是 V3，但运行键已是池子地址（比如在别处改了）→ 不再说 V3 在用
    expect(activeEntryOf('voice', [V4_A, V3], voiceDescriptor({ active: 've_3' }))?.id).toBe('ve_a');
    // GPT-Live 的音色在高级设置里改过：记录仍认它（宽口径不比模型名 / 音色）
    const liveDescriptor = { ...voiceDescriptor({ url: LIVE.backendWsUrl, dialect: 'gpt-live', active: 've_l' }) };
    liveDescriptor.fields = [...liveDescriptor.fields, field('liveVoice', 'marin'), field('liveModel', 'gpt-live-1')];
    expect(activeEntryOf('voice', [LIVE], liveDescriptor)?.id).toBe('ve_l');
  });
  it('旧核心没有 activeEntryId 键：照旧按运行键', () => {
    expect(activeEntryOf('voice', [V3, V4_B], voiceDescriptor({ active: null }))?.id).toBe('ve_b');
  });
});

describe('orderEntries', () => {
  it('使用中置顶；其余按 max(lastUsedAt, updatedAt) 降序；同值保持原顺序', () => {
    const list = [V4_A, V4_B, V3, LIVE, { ...V3, id: 've_tie', updatedAt: 300 }];
    expect(orderEntries(list).map((entry) => entry.id)).toEqual(['ve_3', 've_tie', 've_b', 've_a', 've_l']);
    expect(orderEntries(list, 've_l').map((entry) => entry.id)).toEqual(['ve_l', 've_3', 've_tie', 've_b', 've_a']);
    expect(orderEntries([V4_A, { ...LIVE, lastUsedAt: 999 }]).map((entry) => entry.id)).toEqual(['ve_l', 've_a']);
    // 不改入参
    expect(list[0]?.id).toBe('ve_a');
  });
});

describe('activationWithActiveId', () => {
  it('运行键 + activeEntryId；配置面没有该键 / 文件锁时不带', () => {
    expect(activationWithActiveId('brain', DS, brainDescriptor())).toEqual({ endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat', activeEntryId: 'bm_ds' });
    expect(activationWithActiveId('brain', DS, brainDescriptor({ active: null }))).not.toHaveProperty('activeEntryId');
    expect(activationWithActiveId('voice', V3, voiceDescriptor({ activeSource: 'file' }))).not.toHaveProperty('activeEntryId');
    // omni 的协议词表只剩 semantic-v5：条目存的旧协议（这里 semantic-v3）不在词表里，「使用」写服务商默认 semantic-v5
    expect(activationWithActiveId('voice', V3, voiceDescriptor())).toMatchObject({ backendWsUrl: 'wss://h:1/v1/realtime', dialect: 'semantic-v5', activeEntryId: 've_3' });
  });
});

describe('mergeSavedList / 写回计划', () => {
  const BROKEN = { id: 've_bad', label: '坏条目', backendWsUrl: '   ', createdAt: 1, updatedAt: 1 };
  it('认不出但能存的项原样保留、位置不变；parseSavedList 不收它，unreadableCount 数得到', () => {
    const raw = [V4_A, BROKEN, V3];
    expect(parseSavedList('voice', raw).map((entry) => entry.id)).toEqual(['ve_a', 've_3']);
    expect(unreadableCount('voice', raw)).toBe(1);
    const { list, dropped } = mergeSavedList('voice', raw, [{ kind: 'upsert', entry: { ...V3, label: 'F9T3 改' } }]);
    expect(dropped).toBe(0);
    expect(list).toEqual([V4_A, BROKEN, { ...V3, label: 'F9T3 改' }]);
  });
  it('upsert 原位替换 / 追加；remove 按 id；touch 只改 lastUsedAt（条目不在了什么都不做）', () => {
    const { list } = mergeSavedList('voice', [V4_A, V3], [
      { kind: 'upsert', entry: V4_B },
      { kind: 'remove', id: 've_a' },
      { kind: 'touch', id: 've_3', at: 999 },
      { kind: 'touch', id: 've_gone', at: 1 },
    ]);
    expect(list).toEqual([{ ...V3, lastUsedAt: 999 }, V4_B]);
  });
  it('存不了的项（核心会拒整个数组）：能解析就换成解析形态（缺 provider 的老后台条目补反推值），解析不了才丢、计数', () => {
    const legacy = { id: 'bm_old', label: '老条目', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat', createdAt: 1, updatedAt: 1 };
    const junk = { id: 'bm_junk', label: 7 };
    const { list, dropped } = mergeSavedList('brain', [legacy, junk, 'x', DS], []);
    expect(dropped).toBe(2);
    expect(list).toEqual([{ ...legacy, provider: 'deepseek' }, DS]);
  });
  it('「使用」计划：touch 新的 + 换下来的记 now - 1 + 运行键与 activeEntryId；upsert 版连条目一起写', () => {
    const before = voiceDescriptor({ active: 've_b' });
    const { written } = resolveSavedListPlan('voice', before, activationPlan('voice', V3, 1000));
    expect(written.activeEntryId).toBe('ve_3');
    expect(written.backendWsUrl).toBe('wss://h:1/v1/realtime');
    const saved = written.savedEndpoints as Array<{ id: string; lastUsedAt?: number }>;
    expect(saved.find((item) => item.id === 've_3')?.lastUsedAt).toBe(1000);
    expect(saved.find((item) => item.id === 've_b')?.lastUsedAt).toBe(999);
    expect(saved.find((item) => item.id === 've_a')).not.toHaveProperty('lastUsedAt');
    const fresh = { ...V3, id: 've_new', label: '新' };
    const upserted = resolveSavedListPlan('voice', before, activationPlan('voice', fresh, 1000, { upsert: true })).written.savedEndpoints as SavedVoiceEndpoint[];
    expect(upserted.at(-1)).toEqual({ ...fresh, lastUsedAt: 1000 });
  });
  it('列表由配置文件提供：不写列表，只写运行键；旧核心同理', () => {
    const { written } = resolveSavedListPlan('voice', voiceDescriptor({ listSource: 'file' }), activationPlan('voice', V3, 1000));
    expect(written).not.toHaveProperty('savedEndpoints');
    expect(written.backendWsUrl).toBe('wss://h:1/v1/realtime');
  });
  it('删除计划：从最新列表去掉；删的正是记录的那条时清空记录，否则不动', () => {
    expect(resolveSavedListPlan('voice', voiceDescriptor({ active: 've_b' }), removalPlan('ve_b')).written).toEqual({ savedEndpoints: [V4_A, V3, LIVE], activeEntryId: '' });
    expect(resolveSavedListPlan('voice', voiceDescriptor({ active: 've_b' }), removalPlan('ve_3')).written).toEqual({ savedEndpoints: [V4_A, V4_B, LIVE] });
  });
});

describe('首次迁移遇到代管来源', () => {
  it('activeEntryId 是代管来源：运行键是提供方写的，不迁成自定义条目', () => {
    const restore = useFakeAccount();
    try {
      expect(importRuntimeEntry('voice', voiceDescriptor({ active: FAKE_MANAGED_ID, list: [] }), { label: '当前配置', now: 1 })).toBeUndefined();
      expect(importRuntimeEntry('voice', voiceDescriptor({ active: '', list: [] }), { label: '当前配置', now: 1, id: 've_x' })).toMatchObject({ id: 've_x', backendWsUrl: `${POOL}?mode=audio` });
      expect(importRuntimeEntry('brain', brainDescriptor({ active: FAKE_MANAGED_ID, list: [] }), { label: '当前配置', now: 1 })).toBeUndefined();
    } finally {
      restore();
    }
  });
});

describe('与协议包的字面副本对照', () => {
  it('storableSavedItem 与 zod schema 判定一致（含边界：空串 / 超长 / 错类型 / 词表外 / 可选键 null）', () => {
    const voiceSamples: unknown[] = [
      V4_A,
      V3,
      LIVE,
      { ...V3, lastUsedAt: 5 },
      { ...V3, backendWsUrl: '   ' },
      { ...V3, backendWsUrl: '' },
      { ...V3, label: '' },
      { ...V3, label: 'x'.repeat(81) },
      { ...V3, id: 'x'.repeat(65) },
      { ...V3, dialect: 'semantic-v9' },
      { ...V3, decodingPolicy: 'nope' },
      { ...V3, systemSegments: ['a', 1] },
      { ...V3, unitPolicy: [] },
      { ...V3, unitPolicy: {} },
      { ...V3, tlsInsecureSkipVerify: 'yes' },
      { ...V3, note: 'n'.repeat(201) },
      { ...V3, model: 'm'.repeat(81) },
      { ...V3, provider: '' },
      { ...V3, backendToken: null },
      { ...V3, createdAt: '1' },
      { ...V3, extra: 'stripped' },
      null,
      'x',
      [],
    ];
    for (const sample of voiceSamples) expect(storableSavedItem('voice', sample), JSON.stringify(sample)).toBe(savedVoiceEndpointSchema.safeParse(sample).success);
    const brainSamples: unknown[] = [DS, LC_1, { ...DS, provider: undefined }, { ...DS, model: '' }, { ...DS, apiKey: 1 }, { ...DS, lastUsedAt: 'x' }, { ...DS, note: 'n'.repeat(200) }, { ...DS, provider: 'p'.repeat(33) }];
    for (const sample of brainSamples) expect(storableSavedItem('brain', sample), JSON.stringify(sample)).toBe(savedBrainModelSchema.safeParse(sample).success);
  });
});
