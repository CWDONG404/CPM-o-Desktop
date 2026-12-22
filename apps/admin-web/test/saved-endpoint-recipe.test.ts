/**
 * 条目配方（savedModels.ts 的配方项 + recipeSuggestion store + o5-recipe/recipeMatch.ts；移植自 saved-endpoint-recipe 补丁）：
 * - 配方项 ENTRY_RECIPE_FIELDS（壳 / 两个音频 / unit 策略 / 解码策略）：omni 的协议词表只剩 semantic-v5，它不读两个 init 音频键 → 条目的配方项
 *   只剩壳 / unit 策略 / 解码策略；缺项 / 清除 / 运行键快照 / 配方预览记回条目；
 * - 推荐配方提示：recipeSwitchOf（协议变了且缺配方；空协议 = core 默认 semantic-v5；GPT-Live 条目不提示）、recipeSuggestionOf、activeSuggestion；
 * - 预选：pickPreferredRecipe 的 ① 地址 ② v4 端点名 ③ job 号（数字边界）④ 同协议默认 ⑤ 同协议第一份，没有同协议回落第一份；
 *   preferenceMissed / canRememberRecipe；
 * - 配方摘要：无壳 / 壳文本 N 段 / unit 策略跟随部署 / N 项 / 解码策略 / 配方未记录。
 */
import { describe, expect, it } from 'vitest';
import { canRememberRecipe, comparableUrl, jobIdOf, pickPreferredRecipe, preferenceMissed, recipeDialectOf, v4EndpointNameOf } from '../src/components/o5-recipe/recipeMatch';
import { activeSuggestion, useRecipeSuggestion } from '../src/components/settings/models/recipeSuggestion';
import {
  entryRecipeFieldsOf,
  missingRecipeFields,
  recipeFieldsFromPreview,
  recipeSuggestionOf,
  recipeSummary,
  recipeSwitchOf,
  runtimeRecipeOf,
  withoutRecipe,
  type SavedVoiceEndpoint,
} from '../src/components/settings/models/savedModels';
import { getMessages } from '../src/i18n/messages';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor, O5RecipePreview } from '../src/types/api';

const te = getMessages('zh-CN').settings.modelsPanel.editor;
const V3: SavedVoiceEndpoint = { id: 've_3', label: 'F9T3', provider: 'omni', backendWsUrl: 'wss://a/job/9000001/v1', dialect: 'semantic-v3', createdAt: 1, updatedAt: 1 };
const V4: SavedVoiceEndpoint = { id: 've_4', label: 'v4', provider: 'omni', backendWsUrl: 'wss://h:7029/e/demo-128k-300step/v1/realtime?mode=audio', dialect: 'semantic-v4', createdAt: 2, updatedAt: 2 };

function descriptor(values: Record<string, unknown>): ConfigNamespaceDescriptor {
  return {
    namespace: 'o5-adapter',
    label: 'Voice',
    version: 1,
    fields: Object.entries(values).map(([key, value]): ConfigFieldDescriptor => ({ key, kind: 'string', defaultValue: value, value, uiHint: { label: `L:${key}`, tier: 'advanced' } })),
  };
}

function recipe(id: string, dialect: string | undefined, extra: Partial<O5RecipePreview> = {}): O5RecipePreview {
  return { id, label: id, default: false, fingerprint: id, fields: dialect !== undefined ? [{ path: 'o5-adapter.dialect', namespace: 'o5-adapter', key: 'dialect', label: 'dialect', next: dialect, status: 'write' }] : [], ...extra };
}

describe('配方项', () => {
  it('omni 条目一律按 semantic-v5 算：两个音频键不是配方项（v5 不读），解码策略照算；缺项按有没有这个键（[] / {} 算存了）', () => {
    // 协议词表只剩 semantic-v5：存着旧协议的条目（V3 / V4）wire 协议都是它 → 两个 init 音频键不再算配方项，解码策略仍按 base64 语义协议算
    expect(entryRecipeFieldsOf(V3)).toEqual(['systemSegments', 'unitPolicy', 'decodingPolicy']);
    expect(entryRecipeFieldsOf(V4)).toEqual(['systemSegments', 'unitPolicy', 'decodingPolicy']);
    // 两个音频存没存都不影响缺项（不在 v5 的配方项里）
    expect(missingRecipeFields({ ...V3, systemSegments: [], unitPolicy: {}, ttsPromptAudioPath: ' ' })).toEqual(['decodingPolicy']);
    expect(missingRecipeFields({ ...V4, systemSegments: [], unitPolicy: {}, decodingPolicy: 'constrained_decoding' })).toEqual([]);
  });
  it('withoutRecipe 去掉五项、profile / TLS / standalone 不动；runtimeRecipeOf 快照运行键（音频空串不记，解码策略只在 v4 记）', () => {
    const full: SavedVoiceEndpoint = { ...V4, checkpointProfileId: 'cp', tlsInsecureSkipVerify: true, standaloneEnabled: true, systemSegments: ['壳\n'], systemRefAudioPath: 'a', ttsPromptAudioPath: 'b', unitPolicy: {}, decodingPolicy: 'constrained_decoding' };
    expect(withoutRecipe(full)).toEqual({ ...V4, checkpointProfileId: 'cp', tlsInsecureSkipVerify: true, standaloneEnabled: true });
    const runtime = descriptor({ systemSegments: ['壳\n'], systemRefAudioPath: '/s.wav', ttsPromptAudioPath: '', unitPolicy: { a: 1 }, decodingPolicy: 'raise_protocol_error' });
    expect(runtimeRecipeOf(runtime)).toEqual({ systemSegments: ['壳\n'], systemRefAudioPath: '/s.wav', unitPolicy: { a: 1 } });
    expect(runtimeRecipeOf(runtime, { v4: true })).toMatchObject({ decodingPolicy: 'raise_protocol_error' });
  });
  it('recipeFieldsFromPreview：只取勾了的 o5 组里 write / same 的配方项与 standalone；TLS、锁定 / 拒绝、别的组都不记；音频空串不记', () => {
    const preview = [
      { path: 'o5-adapter.systemSegments', group: 'o5', status: 'write', next: [] },
      { path: 'o5-adapter.unitPolicy', group: 'o5', status: 'same', next: {} },
      { path: 'o5-adapter.decodingPolicy', group: 'o5', status: 'write', next: 'constrained_decoding' },
      { path: 'o5-adapter.standaloneEnabled', group: 'o5', status: 'write', next: true },
      { path: 'o5-adapter.ttsPromptAudioPath', group: 'o5', status: 'write', next: '' },
      { path: 'o5-adapter.systemRefAudioPath', group: 'o5', status: 'locked-file', next: '/x.wav' },
      { path: 'o5-adapter.tlsInsecureSkipVerify', group: 'o5', status: 'write', next: true },
      { path: 'interaction.taskPrompt', group: 'prompts', status: 'write', next: 'p' },
    ];
    expect(recipeFieldsFromPreview(preview, ['o5', 'prompts'])).toEqual({ systemSegments: [], unitPolicy: {}, decodingPolicy: 'constrained_decoding', standaloneEnabled: true });
    expect(recipeFieldsFromPreview(preview, ['prompts'])).toEqual({});
  });
});

describe('推荐配方提示', () => {
  it('recipeSwitchOf：协议变了且缺配方才提示；运行协议空 = semantic-v5（与 omni 条目同协议 → 不提示）；从旧协议 / GPT-Live 切回来也算；GPT-Live 条目 / 协议没变 / 配方齐了 → 不提示', () => {
    // 运行协议留空 = core 默认 semantic-v5，omni 条目「使用」写的也是它 → 协议没变，不提示
    expect(recipeSwitchOf(V4, { dialect: '' })).toBeUndefined();
    expect(recipeSwitchOf(V4, { dialect: 'semantic-v5' })).toBeUndefined();
    // 运行键还停在旧协议（存量部署）：切过来算协议变了
    expect(recipeSwitchOf(V4, { dialect: 'semantic-v4' })).toEqual({ from: 'semantic-v4', to: 'semantic-v5', missing: ['systemSegments', 'unitPolicy', 'decodingPolicy'] });
    expect(recipeSwitchOf(V3, { dialect: 'gpt-live' })?.from).toBe('gpt-live');
    expect(recipeSwitchOf({ ...V4, systemSegments: [], unitPolicy: {}, decodingPolicy: 'constrained_decoding' }, { dialect: 'semantic-v3' })).toBeUndefined();
    expect(recipeSwitchOf({ ...V4, provider: 'gpt-live', backendWsUrl: 'wss://gw/v1/live/sessions', dialect: 'gpt-live' }, { dialect: 'semantic-v3' })).toBeUndefined();
    expect(recipeSuggestionOf(V4, descriptor({ dialect: 'semantic-v3' }))).toMatchObject({ entryId: 've_4', label: 'v4', backendWsUrl: V4.backendWsUrl, to: 'semantic-v5' });
  });
  it('store：suggest 覆盖、undefined 清掉、dismiss 清掉；activeSuggestion 只在那条仍是使用中时给', () => {
    const suggestion = recipeSuggestionOf(V4, descriptor({ dialect: 'semantic-v3' }))!;
    useRecipeSuggestion.getState().suggest(suggestion);
    expect(useRecipeSuggestion.getState().suggestion).toEqual(suggestion);
    expect(activeSuggestion(useRecipeSuggestion.getState().suggestion, 've_4')).toEqual(suggestion);
    expect(activeSuggestion(useRecipeSuggestion.getState().suggestion, 've_3')).toBeUndefined();
    useRecipeSuggestion.getState().suggest(undefined);
    expect(useRecipeSuggestion.getState().suggestion).toBeNull();
    useRecipeSuggestion.getState().suggest(suggestion);
    useRecipeSuggestion.getState().dismiss();
    expect(activeSuggestion(useRecipeSuggestion.getState().suggestion, 've_4')).toBeUndefined();
  });
});

describe('预选配方', () => {
  const v3Default = recipe('demo-zh-voice-a', undefined, { default: true });
  const v3Job = recipe('demo-v3-i4000-zh', 'semantic-v3', { description: '推理 job 9000001 的配方' });
  const v4Other = recipe('other-v4', 'semantic-v4', { default: true });
  const v4Merge = recipe('demo-128k-300step-zh-v4', 'semantic-v4');
  it('解析：协议（没写 = semantic-v3）/ 比较形地址 / v4 端点名 / job 号', () => {
    expect(recipeDialectOf(v3Default)).toBe('semantic-v3');
    expect(comparableUrl(' WSS://H:1/x/?mode=audio ')).toBe('wss://h:1/x');
    expect(v4EndpointNameOf(V4.backendWsUrl)).toBe('demo-128k-300step');
    expect(jobIdOf(V3.backendWsUrl)).toBe('9000001');
    expect(jobIdOf('wss://a/v1')).toBeUndefined();
  });
  it('顺序：① 说明里写着地址 ② v4 端点名在 id 里 ③ job 号（数字边界）④ 同协议默认 ⑤ 同协议第一份；没有同协议 → 第一份 + preferenceMissed', () => {
    const list = [v3Default, v3Job, v4Other, v4Merge];
    const byUrl = recipe('by-url', 'semantic-v4', { notes: `部署地址 ${comparableUrl(V4.backendWsUrl)}` });
    expect(pickPreferredRecipe([...list, byUrl], { dialect: 'semantic-v4', backendWsUrl: V4.backendWsUrl })?.id).toBe('by-url');
    expect(pickPreferredRecipe(list, { dialect: 'semantic-v4', backendWsUrl: V4.backendWsUrl })?.id).toBe('demo-128k-300step-zh-v4');
    expect(pickPreferredRecipe(list, { dialect: 'semantic-v3', backendWsUrl: V3.backendWsUrl })?.id).toBe('demo-v3-i4000-zh');
    expect(pickPreferredRecipe([recipe('n', 'semantic-v3', { description: 'job 90000011' }), v3Default], { dialect: 'semantic-v3', backendWsUrl: V3.backendWsUrl })?.id).toBe('demo-zh-voice-a');
    expect(pickPreferredRecipe(list, { dialect: 'semantic-v4', backendWsUrl: 'wss://z/v1' })?.id).toBe('other-v4');
    expect(pickPreferredRecipe([v4Merge, recipe('v4-b', 'semantic-v4')], { dialect: 'semantic-v4' })?.id).toBe('demo-128k-300step-zh-v4');
    expect(pickPreferredRecipe(list)?.id).toBe('demo-zh-voice-a');
    expect(pickPreferredRecipe([v3Default], { dialect: 'semantic-v4' })?.id).toBe('demo-zh-voice-a');
    expect(preferenceMissed([v3Default], { dialect: 'semantic-v4' })).toBe(true);
    expect(preferenceMissed(list, { dialect: 'semantic-v4' })).toBe(false);
    expect(preferenceMissed(list)).toBe(false);
  });
  it('canRememberRecipe：要勾 o5 组，且所选配方协议与偏好一致（没给协议不限）', () => {
    expect(canRememberRecipe(v4Merge, ['o5'], { dialect: 'semantic-v4' })).toBe(true);
    expect(canRememberRecipe(v4Merge, ['prompts'], { dialect: 'semantic-v4' })).toBe(false);
    expect(canRememberRecipe(v3Default, ['o5'], { dialect: 'semantic-v4' })).toBe(false);
    expect(canRememberRecipe(v3Default, ['o5'], undefined)).toBe(true);
    expect(canRememberRecipe(undefined, ['o5'], undefined)).toBe(false);
  });
});

describe('配方摘要', () => {
  it('无壳 / 壳文本 N 段 / unit 策略跟随部署 / N 项 / 解码策略；一项没存 → 配方未记录', () => {
    expect(recipeSummary({ ...V4, systemSegments: [], unitPolicy: {}, decodingPolicy: 'constrained_decoding' }, te)).toBe('Profile 跟随部署 · 无壳 · unit 策略跟随部署 · 解码 constrained_decoding');
    expect(recipeSummary({ ...V3, systemSegments: ['a\n', 'b'], unitPolicy: { x: 1, y: 2 } }, te)).toBe('Profile 跟随部署 · 壳文本 2 段 · unit 策略 2 项');
    expect(recipeSummary(V3, te)).toBe('Profile 跟随部署 · 配方未记录（使用时沿用当前值）');
    // v3 条目没存解码策略不算「没记录」（它不读）
    expect(recipeSummary({ ...V3, systemSegments: [] }, te)).toBe('Profile 跟随部署 · 无壳');
  });
});
