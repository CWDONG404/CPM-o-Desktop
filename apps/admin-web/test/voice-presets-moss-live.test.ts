/**
 * 自带的那条语音模型预设（ext/voice-presets/providers/moss-live.ts）——取值与六语文案用例。
 *
 * 对外发行同样随包提供这条预设（用户要求「新版本对外也要提供多种 provider」），
 * 断言在内部与公开树都成立。
 * 与预设无关的机制（注册表语义、填入、同地址、补齐、通用文案）在 voice-presets.test.ts 里用假预设守。
 *
 * 装载口径：import ext/voice-presets 时 `import.meta.glob('./providers/*.ts', { eager: true })` 会把这条预设注册进来，
 * 所以这份用例不自己 register —— 它要验的正是「glob 真的把自带预设装上了」。
 */
import { describe, expect, it } from 'vitest';
import { voicePresetById, voicePresets } from '../src/components/settings/models/voicePresets';
import { MOSS_DEFAULT_ENDPOINT, MOSS_LIVE_DIALECT } from '../src/components/settings/models/voiceProviders';
import { LOCALES } from '../src/i18n/locale';

const CJK = /[぀-ヿ一-鿿]/;
const preset = voicePresetById('moss-live');

describe('自带预设 moss-live', () => {
  it('glob 把它装上了：注册表第一条就是它（入口按钮用第一条）', () => {
    expect(voicePresets()[0]?.id).toBe('moss-live');
    expect(preset).toBeDefined();
  });
  it('公开端点 + 固定协议；MiniCPM-o 5.5 专属的配方项留空（对该服务商不生效）', () => {
    expect(preset).toMatchObject({
      id: 'moss-live',
      provider: 'moss-live',
      backendWsUrl: MOSS_DEFAULT_ENDPOINT,
      dialect: MOSS_LIVE_DIALECT,
      tlsInsecureSkipVerify: false,
      standaloneEnabled: false,
      systemSegments: [],
      systemRefAudioPath: '',
      ttsPromptAudioPath: '',
      unitPolicy: {},
      checkpointProfileId: '',
      decodingPolicy: 'constrained_decoding',
    });
    // 预设只带公开可达的官方地址，不内置任何自建网关（口径同 voiceProviders / brainProviders）
    expect(MOSS_DEFAULT_ENDPOINT).toBe('wss://ruiyumaas.com/v1/realtime');
  });
  it('六语文案随预设自带：名称 / 入口文案 / 说明都在，用服务商的公开名字，非中文语言不串中文', () => {
    for (const locale of LOCALES) {
      const words = preset!.words(locale);
      for (const value of [words.label, words.action, words.help]) {
        expect(value.trim(), `${locale}`).not.toBe('');
        if (locale === 'en' || locale === 'fr' || locale === 'ru') expect(CJK.test(value), `${locale}: ${value}`).toBe(false);
      }
      // 显示名与入口文案都不许带内部 checkpoint 代号 / 内网地址：用服务商的公开名字
      expect(words.label).toContain('MOSS');
      expect(words.action).toContain('MOSS');
    }
    // 不认识的语言回落到源语言，而不是 undefined
    expect(preset!.words('xx' as never).label).toBe('MOSS Live');
  });
});
