/**
 * 已保存端点的端点级设置（savedModels.ts，端点级设置的设计说明 §1，存没存按「有没有这个键」判）：
 * - endpointSettingsOf：只收类型对的五项，`[]` / `{}` / `false` 照收，壳文本段原样不 trim，数组 / 对象复制一份；
 * - parse / normalize 往返不丢（omni 条目另外补上 refAudioLang 缺省）；「使用」：老条目（五项一个没存）就只写主键；MiniCPM-o 5.5 存了才写（含 false / [] / {}）；GPT-Live 只写 TLS；
 * - writableActivation：旧核心没有的键 / 配置文件提供的键不写，其余原样；
 * - 运行键读取 voiceRuntimeOf、首次迁移 importRuntimeEntry 快照 TLS 与配方（v4 另记 standalone / 解码策略）；
 * - 编辑器的三态与收尾：tlsChoiceOf / standaloneChoiceOf、withDialect（改选 v4 定成开）、settleEntrySettings、换服务商保留 TLS 清 MiniCPM-o 5.5 四项；
 * - 回滚防线：@cpmo/protocol 的 savedVoiceEndpointSchema 声明了全部五个键（没声明的键会被 zod 静默剥掉），解码策略词表同源。
 */
import { savedVoiceEndpointSchema, SAVED_VOICE_DECODING_POLICIES } from '@cpmo/protocol';
import { describe, expect, it } from 'vitest';
import {
  DECODING_POLICIES,
  ENTRY_SETTING_FIELDS,
  activationPayload,
  applyVoiceProviderPreset,
  blankEntry,
  endpointSettingsOf,
  importRuntimeEntry,
  normalizeEntry,
  parseSavedList,
  settleEntrySettings,
  standaloneChoiceOf,
  standaloneSettingOf,
  tlsChoiceOf,
  tlsSettingOf,
  voiceRuntimeOf,
  withDialect,
  writableActivation,
  type SavedVoiceEndpoint,
} from '../src/components/settings/models/savedModels';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';

const SHELL = ['你是面壁小钢炮。\n'];
const V3: SavedVoiceEndpoint = { id: 've_3', label: 'F9T3', provider: 'omni', backendWsUrl: 'wss://a:1/v1', dialect: 'semantic-v3', createdAt: 1, updatedAt: 1 };
const V4: SavedVoiceEndpoint = { id: 've_4', label: 'v4', provider: 'omni', backendWsUrl: 'wss://b:2/e/x/v1/realtime', dialect: 'semantic-v4', createdAt: 2, updatedAt: 2 };
const LIVE: SavedVoiceEndpoint = { id: 've_l', label: 'Live', provider: 'gpt-live', backendWsUrl: 'wss://gw/v1/live/sessions', dialect: 'gpt-live', createdAt: 3, updatedAt: 3 };
const FULL = { tlsInsecureSkipVerify: false, standaloneEnabled: true, systemSegments: SHELL, unitPolicy: {}, decodingPolicy: 'constrained_decoding' as const };

function field(key: string, value: unknown, extra: Partial<ConfigFieldDescriptor> = {}): ConfigFieldDescriptor {
  return { key, kind: typeof value === 'boolean' ? 'boolean' : typeof value === 'object' ? 'json' : 'string', defaultValue: value, value, uiHint: { label: key, tier: 'advanced' }, ...extra };
}

function o5(values: Record<string, unknown>, extra: Record<string, Partial<ConfigFieldDescriptor>> = {}): ConfigNamespaceDescriptor {
  return { namespace: 'o5-adapter', label: 'Voice', version: 1, fields: Object.entries(values).map(([key, value]) => field(key, value, extra[key])) };
}

describe('endpointSettingsOf / parse / normalize', () => {
  it('只收类型对的；[] / {} / false 照收；类型不对当没存；壳文本段不 trim；数组 / 对象复制一份', () => {
    const source = { ...FULL, systemSegments: [...SHELL] };
    const out = endpointSettingsOf(source);
    expect(out).toEqual(FULL);
    expect(out.systemSegments).not.toBe(source.systemSegments);
    expect(out.systemSegments?.[0]?.endsWith('\n')).toBe(true);
    expect(endpointSettingsOf({ tlsInsecureSkipVerify: 'yes', standaloneEnabled: 1, systemSegments: [1], unitPolicy: [], decodingPolicy: 'bogus' })).toEqual({});
    expect(endpointSettingsOf({ systemSegments: [], unitPolicy: {}, tlsInsecureSkipVerify: false })).toEqual({ systemSegments: [], unitPolicy: {}, tlsInsecureSkipVerify: false });
    expect(DECODING_POLICIES).toEqual([...SAVED_VOICE_DECODING_POLICIES]);
  });
  it('parseSavedList / normalizeEntry 往返不丢；老条目没有这几项就不带（omni 的 refAudioLang 除外：规整时补缺省 zh）', () => {
    const [parsed, old] = parseSavedList('voice', [{ ...V4, ...FULL }, { ...V3 }]) as SavedVoiceEndpoint[];
    expect(parsed).toMatchObject(FULL);
    expect(normalizeEntry(parsed!, 9)).toMatchObject(FULL);
    for (const key of ENTRY_SETTING_FIELDS) expect(old, key).not.toHaveProperty(key);
    // parse 不替条目补 refAudioLang（存了才带），normalizeEntry（保存前规整）给每条 omni 条目补上缺省 zh
    expect(old).not.toHaveProperty('refAudioLang');
    expect(normalizeEntry(V3, 9)).toEqual({ ...V3, refAudioLang: 'zh', updatedAt: 9 });
    expect(normalizeEntry({ ...V3, refAudioLang: 'en' }, 9)).toMatchObject({ refAudioLang: 'en' });
    expect(normalizeEntry(LIVE, 9)).not.toHaveProperty('refAudioLang');
  });
});

describe('「使用」写回', () => {
  it('老条目（一项没存）：只写主键，五个键一个不写（omni 的协议写成 semantic-v5 并带上 refAudioLang）', () => {
    // omni 的协议词表只剩 semantic-v5：条目存的旧协议不在词表里 → 写服务商默认 semantic-v5，并带 ref_audio_lang（条目没存 = zh）
    expect(activationPayload('voice', V3)).toEqual({ backendWsUrl: 'wss://a:1/v1', dialect: 'semantic-v5', refAudioLang: 'zh', checkpointProfileId: '' });
    expect(activationPayload('voice', { ...V3, refAudioLang: 'en' })).toMatchObject({ refAudioLang: 'en' });
    expect(activationPayload('voice', LIVE)).toEqual({ backendWsUrl: 'wss://gw/v1/live/sessions', dialect: 'gpt-live', liveModel: 'gpt-live-1', liveVoice: 'marin' });
  });
  it('MiniCPM-o 5.5 存了才写（false / [] / {} 也写）；GPT-Live 只写 TLS，不写 MiniCPM-o 5.5 四项', () => {
    expect(activationPayload('voice', { ...V4, ...FULL })).toMatchObject({ dialect: 'semantic-v5', ...FULL });
    expect(activationPayload('voice', { ...V3, systemSegments: [], unitPolicy: {} })).toMatchObject({ systemSegments: [], unitPolicy: {} });
    // semantic-v5 不读两个 init 音频键（core 的 resolveAudioPlan 对它直接返回空计划）：条目存了也不写
    const withAudio = activationPayload('voice', { ...V3, ttsPromptAudioPath: '/a.wav', systemRefAudioPath: '/b.wav' });
    for (const key of ['ttsPromptAudioPath', 'systemRefAudioPath']) expect(withAudio, key).not.toHaveProperty(key);
    const live = activationPayload('voice', { ...LIVE, ...FULL, tlsInsecureSkipVerify: true });
    expect(live.tlsInsecureSkipVerify).toBe(true);
    for (const key of ['standaloneEnabled', 'systemSegments', 'unitPolicy', 'decodingPolicy']) expect(live, key).not.toHaveProperty(key);
  });
  it('writableActivation：配置面里没有该键（旧核心）或由配置文件提供 → 去掉；主键与其余键原样；配置面没到 → 原样', () => {
    const values = { backendWsUrl: 'wss://b', dialect: 'semantic-v4', tlsInsecureSkipVerify: true, standaloneEnabled: true, unitPolicy: {} };
    const descriptor = o5({ backendWsUrl: '', dialect: 'semantic-v3', tlsInsecureSkipVerify: false, unitPolicy: { a: 1 } }, { unitPolicy: { source: 'file', sourceFile: '/x/config.json' } });
    expect(writableActivation(values, descriptor)).toEqual({ backendWsUrl: 'wss://b', dialect: 'semantic-v4', tlsInsecureSkipVerify: true });
    expect(writableActivation(values, undefined)).toEqual(values);
  });
});

describe('运行键读取 / 首次迁移', () => {
  const runtime = (dialect: string): ConfigNamespaceDescriptor =>
    o5({ backendWsUrl: 'wss://run/e/x/v1/realtime', dialect, tlsInsecureSkipVerify: true, standaloneEnabled: false, systemSegments: SHELL, unitPolicy: { decode_ms_per_step: 40 }, decodingPolicy: 'raise_protocol_error', systemRefAudioPath: '/s.wav', ttsPromptAudioPath: '', savedEndpoints: [] });
  it('voiceRuntimeOf 带上五项现值（描述符没有 → 不带）', () => {
    expect(voiceRuntimeOf(runtime('semantic-v4'))).toMatchObject({ tlsInsecureSkipVerify: true, standaloneEnabled: false, systemSegments: SHELL, unitPolicy: { decode_ms_per_step: 40 }, decodingPolicy: 'raise_protocol_error' });
    expect(voiceRuntimeOf(o5({ backendWsUrl: 'x' }))).not.toHaveProperty('tlsInsecureSkipVerify');
  });
  it('importRuntimeEntry：TLS 两种都快照；MiniCPM-o 5.5 快照配方（音频空串不记），v4 另记 standalone / 解码策略；semantic-v5 另记参考音频语言（没这个键 → zh）；GPT-Live 不带 MiniCPM-o 5.5 四项', () => {
    const options = { label: '当前配置', now: 7, id: 've_imp' };
    expect(importRuntimeEntry('voice', runtime('semantic-v3'), options)).toEqual({
      id: 've_imp', label: '当前配置', createdAt: 7, updatedAt: 7, provider: 'omni', backendWsUrl: 'wss://run/e/x/v1/realtime', dialect: 'semantic-v3',
      tlsInsecureSkipVerify: true, systemSegments: SHELL, systemRefAudioPath: '/s.wav', unitPolicy: { decode_ms_per_step: 40 },
    });
    expect(importRuntimeEntry('voice', runtime('semantic-v4'), options)).toMatchObject({ dialect: 'semantic-v4', standaloneEnabled: false, decodingPolicy: 'raise_protocol_error' });
    // semantic-v5 的参考音频语言：运行键有就记它，描述符没这个键（旧核心）→ 记缺省 zh
    expect(importRuntimeEntry('voice', o5({ backendWsUrl: 'wss://run/v1', dialect: 'semantic-v5', refAudioLang: 'en', savedEndpoints: [] }), options)).toMatchObject({ dialect: 'semantic-v5', refAudioLang: 'en' });
    expect(importRuntimeEntry('voice', runtime('semantic-v5'), options)).toMatchObject({ dialect: 'semantic-v5', refAudioLang: 'zh' });
    const live = importRuntimeEntry('voice', runtime('gpt-live'), options);
    expect(live).toMatchObject({ provider: 'gpt-live', tlsInsecureSkipVerify: true });
    for (const key of ['standaloneEnabled', 'systemSegments', 'unitPolicy', 'decodingPolicy']) expect(live, key).not.toHaveProperty(key);
  });
});

describe('编辑器三态与收尾', () => {
  it('TLS 三态：没存 = 沿用当前；true = 跳过；false = 不跳过（校验证书）；互逆', () => {
    expect(tlsChoiceOf(V3)).toBe('inherit');
    expect(tlsChoiceOf({ tlsInsecureSkipVerify: true })).toBe('skip');
    expect(tlsChoiceOf({ tlsInsecureSkipVerify: false })).toBe('verify');
    for (const choice of ['inherit', 'skip', 'verify'] as const) expect(tlsChoiceOf({ tlsInsecureSkipVerify: tlsSettingOf(choice) })).toBe(choice);
    for (const choice of ['inherit', 'on', 'off'] as const) expect(standaloneChoiceOf({ standaloneEnabled: standaloneSettingOf(choice) })).toBe(choice);
    // 新条目默认明确存「不跳过」
    expect(tlsChoiceOf(blankEntry('voice', 've_n', 1) as SavedVoiceEndpoint)).toBe('verify');
  });
  it('withDialect：改选 semantic-v4 且 standalone 没定 → 定成开；已定的不动；v3 / GPT-Live 不补', () => {
    expect(withDialect(V3, 'semantic-v4').standaloneEnabled).toBe(true);
    expect(withDialect({ ...V3, standaloneEnabled: false }, 'semantic-v4').standaloneEnabled).toBe(false);
    expect(withDialect(V4, 'semantic-v3')).not.toHaveProperty('standaloneEnabled');
    expect(withDialect(LIVE, 'gpt-live')).not.toHaveProperty('standaloneEnabled');
  });
  it('settleEntrySettings：MiniCPM-o 5.5 条目留着 standalone（omni 的协议只剩 semantic-v5，standalone 行照出）；GPT-Live 去掉 MiniCPM-o 5.5 四项、留 TLS；TLS「沿用当前」保持不存', () => {
    // omni 条目的 wire 协议一律是 semantic-v5（存的旧协议不在词表里），它和 semantic-v4 一样出 standalone 行 → 存进条目
    expect(settleEntrySettings({ ...V3, standaloneEnabled: true, tlsInsecureSkipVerify: true })).toEqual({ ...V3, standaloneEnabled: true, tlsInsecureSkipVerify: true });
    expect(settleEntrySettings({ ...V4, standaloneEnabled: true })).toMatchObject({ standaloneEnabled: true });
    expect(settleEntrySettings({ ...LIVE, ...FULL })).toEqual({ ...LIVE, tlsInsecureSkipVerify: false });
    expect(settleEntrySettings(V4)).not.toHaveProperty('tlsInsecureSkipVerify');
  });
  it('换服务商：MiniCPM-o 5.5 → GPT-Live 保留 TLS、清掉 MiniCPM-o 5.5 四项；留在 MiniCPM-o 5.5 原样保留', () => {
    const live = applyVoiceProviderPreset({ ...V4, ...FULL, tlsInsecureSkipVerify: true }, 'gpt-live');
    expect(live.tlsInsecureSkipVerify).toBe(true);
    for (const key of ['standaloneEnabled', 'systemSegments', 'unitPolicy', 'decodingPolicy']) expect(live, key).not.toHaveProperty(key);
    expect(applyVoiceProviderPreset({ ...V4, ...FULL }, 'omni')).toMatchObject(FULL);
  });
});

describe('回滚防线：协议 schema 声明了全部新字段', () => {
  it('savedVoiceEndpointSchema 的 shape 有五个键；[] / {} / false / 段尾换行原样通过；没声明的键会被剥掉（所以必须声明）', () => {
    for (const key of ENTRY_SETTING_FIELDS) expect(Object.keys(savedVoiceEndpointSchema.shape), key).toContain(key);
    const parsed = savedVoiceEndpointSchema.parse({ ...V4, ...FULL, somethingNew: 1 });
    expect(parsed).toMatchObject(FULL);
    expect(parsed.systemSegments?.[0]).toBe(SHELL[0]);
    expect(parsed).not.toHaveProperty('somethingNew');
    expect(() => savedVoiceEndpointSchema.parse({ ...V4, decodingPolicy: 'bogus' })).toThrow();
  });
  it('前端本地条目类型的每个键都在协议 schema 里（前端多存的键到 core 会被剥掉）', () => {
    const local: Required<SavedVoiceEndpoint> = {
      id: 'x', label: 'x', provider: 'omni', backendWsUrl: 'ws://x', backendToken: 't', dialect: 'semantic-v4', checkpointProfileId: 'p', ttsPromptAudioPath: 'a',
      systemRefAudioPath: 'b', tlsInsecureSkipVerify: true, standaloneEnabled: true, systemSegments: [], unitPolicy: {}, decodingPolicy: 'constrained_decoding',
      model: 'm', voice: 'v', note: 'n', createdAt: 1, updatedAt: 1,
    };
    for (const key of Object.keys(local)) expect(Object.keys(savedVoiceEndpointSchema.shape), key).toContain(key);
  });
});
