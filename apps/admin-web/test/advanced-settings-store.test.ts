/**
 * 二级「高级设置」弹窗的 store（store/advancedSettings.ts）：
 * - open / close：默认 tier=advanced；tier / focusField / exclude 原样进 target；close 清空；
 * - advancedFieldCount：只算高级 + 锁定档；扣 exclude、扣 hidden（缺省取 capabilityHomes 的隐藏表）；visibleWhen 不满足不算；descriptor 没到为 0。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_ADVANCED_TIER, advancedFieldCount, useAdvancedSettings } from '../src/store/advancedSettings';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';

function field(key: string, value: unknown, tier: ConfigFieldDescriptor['uiHint']['tier'] = 'common', extra: Partial<ConfigFieldDescriptor['uiHint']> = {}): ConfigFieldDescriptor {
  return {
    key,
    kind: typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'string',
    defaultValue: value,
    value,
    uiHint: { label: key, tier, ...extra },
  };
}

const BRAIN: ConfigNamespaceDescriptor = {
  namespace: 'brain',
  label: 'Task model',
  version: 1,
  fields: [
    field('endpoint', 'http://x'),
    field('model', 'm'),
    field('apiKey', 'k'),
    field('maxRounds', 100, 'advanced'),
    field('timeoutMs', 1000, 'advanced'),
    field('protocol', 'openai', 'locked', { lockReason: '协议契约' }),
    field('tavilyApiKey', '', 'advanced'),
  ],
};

describe('useAdvancedSettings', () => {
  beforeEach(() => {
    useAdvancedSettings.setState({ target: null });
  });

  it('open 默认 tier=advanced，不带 focusField / exclude 键；close 清空', () => {
    expect(useAdvancedSettings.getState().target).toBeNull();
    useAdvancedSettings.getState().open('brain');
    expect(DEFAULT_ADVANCED_TIER).toBe('advanced');
    expect(useAdvancedSettings.getState().target).toEqual({ namespace: 'brain', tier: 'advanced' });
    useAdvancedSettings.getState().close();
    expect(useAdvancedSettings.getState().target).toBeNull();
  });

  it('open 带 tier / focusField / exclude 原样进 target；再次 open 整体替换', () => {
    useAdvancedSettings.getState().open('o5-adapter', { tier: 'all', focusField: 'ttsPromptAudioPath', exclude: ['backendWsUrl', 'backendToken'] });
    expect(useAdvancedSettings.getState().target).toEqual({ namespace: 'o5-adapter', tier: 'all', focusField: 'ttsPromptAudioPath', exclude: ['backendWsUrl', 'backendToken'] });
    useAdvancedSettings.getState().open('asr', { tier: 'common' });
    expect(useAdvancedSettings.getState().target).toEqual({ namespace: 'asr', tier: 'common' });
  });
});

describe('advancedFieldCount', () => {
  it('只算高级 + 锁定档（常用不算）；扣 exclude；descriptor 没到为 0', () => {
    expect(advancedFieldCount(BRAIN)).toBe(4);
    expect(advancedFieldCount(BRAIN, { exclude: ['endpoint', 'model', 'apiKey'] })).toBe(4);
    expect(advancedFieldCount(BRAIN, { exclude: ['maxRounds', 'protocol'] })).toBe(2);
    expect(advancedFieldCount(undefined)).toBe(0);
  });

  it('hidden 缺省取 capabilityHomes 的隐藏表（o5-adapter 的工具开关不算）；显式传 hidden 覆盖', () => {
    const o5: ConfigNamespaceDescriptor = {
      namespace: 'o5-adapter',
      label: 'Voice',
      version: 1,
      fields: [field('backendWsUrl', ''), field('delegateTaskEnabled', true, 'advanced'), field('queueGate', true, 'advanced'), field('segmentsLayout', 'x', 'locked', { lockReason: 'r' })],
    };
    expect(advancedFieldCount(o5)).toBe(2);
    expect(advancedFieldCount(o5, { hidden: [] })).toBe(3);
    expect(advancedFieldCount(o5, { hidden: ['queueGate'] })).toBe(2);
  });

  it('visibleWhen 不满足的字段不算（按 descriptor 当前值判）', () => {
    const asr: ConfigNamespaceDescriptor = {
      namespace: 'asr',
      label: 'ASR',
      version: 1,
      fields: [
        { ...field('provider', 'local'), kind: 'enum', enumOptions: ['local', 'external'] },
        field('externalUrl', '', 'advanced', { visibleWhen: { key: 'provider', equals: ['external'] } }),
        field('localThreads', 4, 'advanced', { visibleWhen: { key: 'provider', equals: ['local'] } }),
      ],
    };
    expect(advancedFieldCount(asr)).toBe(1);
    const external = { ...asr, fields: asr.fields.map((candidate) => (candidate.key === 'provider' ? { ...candidate, value: 'external' } : candidate)) };
    expect(advancedFieldCount(external)).toBe(1);
  });
});
