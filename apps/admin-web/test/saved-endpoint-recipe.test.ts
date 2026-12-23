/**
 * 条目本地配方快照（savedModels.ts 的配方项与摘要）：
 * - 配方项 ENTRY_RECIPE_FIELDS：壳文本段 / unit 策略 / 解码策略；缺项 / 清除 / 运行键快照 / 配方摘要；
 * - semantic-v5 不读本机音频，历史方言条目也不带两个音频键。
 */
import { describe, expect, it } from 'vitest';
import {
  entryRecipeFieldsOf,
  missingRecipeFields,
  recipeSummary,
  runtimeRecipeOf,
  withoutRecipe,
  type SavedVoiceEndpoint,
} from '../src/components/settings/models/savedModels';
import { getMessages } from '../src/i18n/messages';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';

const te = getMessages('zh-CN').settings.modelsPanel.editor;
const V5: SavedVoiceEndpoint = { id: 've_5', label: 'v5', provider: 'omni', backendWsUrl: 'wss://h:7029/e/demo-128k-300step/v1/realtime?mode=audio', dialect: 'semantic-v5', createdAt: 2, updatedAt: 2 };
const LEGACY_EMPTY: SavedVoiceEndpoint = { ...V5, id: 've_4', label: '旧条目', dialect: undefined, createdAt: 4, updatedAt: 4 };

function descriptor(values: Record<string, unknown>): ConfigNamespaceDescriptor {
  return {
    namespace: 'o5-adapter',
    label: 'Voice',
    version: 1,
    fields: Object.entries(values).map(([key, value]): ConfigFieldDescriptor => ({ key, kind: 'string', defaultValue: value, value, uiHint: { label: `L:${key}`, tier: 'advanced' } })),
  };
}

describe('配方项', () => {
  it('omni 条目一律按 semantic-v5 算：壳文本段 / unit 策略 / 解码策略三项；缺项按有没有这个键（[] / {} 算存了）', () => {
    expect(entryRecipeFieldsOf(V5)).toEqual(['systemSegments', 'unitPolicy', 'decodingPolicy']);
    expect(entryRecipeFieldsOf(LEGACY_EMPTY)).toEqual(['systemSegments', 'unitPolicy', 'decodingPolicy']);
    expect(missingRecipeFields({ ...V5, systemSegments: [], unitPolicy: {} })).toEqual(['decodingPolicy']);
    expect(missingRecipeFields({ ...V5, systemSegments: [], unitPolicy: {}, decodingPolicy: 'constrained_decoding' })).toEqual([]);
  });
  it('withoutRecipe 去掉三项，profile / TLS / standalone 不动；runtimeRecipeOf 快照运行键三项', () => {
    const full: SavedVoiceEndpoint = { ...V5, checkpointProfileId: 'cp', tlsInsecureSkipVerify: true, standaloneEnabled: true, systemSegments: ['壳\n'], unitPolicy: {}, decodingPolicy: 'constrained_decoding' };
    expect(withoutRecipe(full)).toEqual({ ...V5, checkpointProfileId: 'cp', tlsInsecureSkipVerify: true, standaloneEnabled: true });
    const runtime = descriptor({ systemSegments: ['壳\n'], unitPolicy: { a: 1 }, decodingPolicy: 'raise_protocol_error' });
    expect(runtimeRecipeOf(runtime)).toEqual({ systemSegments: ['壳\n'], unitPolicy: { a: 1 }, decodingPolicy: 'raise_protocol_error' });
  });
});

describe('配方摘要', () => {
  it('无壳 / 壳文本 N 段 / unit 策略跟随部署 / N 项 / 解码策略；一项没存 → 配方未记录', () => {
    expect(recipeSummary({ ...V5, systemSegments: [], unitPolicy: {}, decodingPolicy: 'constrained_decoding' }, te)).toBe('Profile 跟随部署 · 无壳 · unit 策略跟随部署 · 解码 constrained_decoding');
    expect(recipeSummary({ ...V5, systemSegments: ['a\n', 'b'], unitPolicy: { x: 1, y: 2 } }, te)).toBe('Profile 跟随部署 · 壳文本 2 段 · unit 策略 2 项');
    expect(recipeSummary(V5, te)).toBe('Profile 跟随部署 · 配方未记录（使用时沿用当前值）');
    expect(recipeSummary({ ...V5, systemSegments: [] }, te)).toBe('Profile 跟随部署 · 无壳');
  });
});
