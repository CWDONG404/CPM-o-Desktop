/**
 * 音色测试夹具：服务端 GET /voices 的形状（随包 7 个预置音色在前，中文名 + preset 说明；随后是用户音色）。
 * 预置清单与 protocol VOICE_PRESET_KEYS 同序；来源 / 许可取服务端清单里的写法。
 */
import type { VoiceInfo, VoicePresetInfo } from '@cpmo/protocol';

export const DEFAULT_VOICE_ID = 'builtin:ref_minicpm_signature_fix.wav';

function preset(id: string, name: string, info: VoicePresetInfo): VoiceInfo {
  return { id, name, source: 'builtin', builtin: true, preset: info, durationSec: 6, sha256: `sha-${info.key}`, createdAt: 0, updatedAt: 0 };
}

export const PRESET_VOICES: VoiceInfo[] = [
  preset(DEFAULT_VOICE_ID, '默认 · 温柔女声', { key: 'o5-signature', gender: 'female', language: 'zh-CN', isDefault: true, source: 'MiniCPM-o 5.5 training reference audio', license: '' }),
  preset('builtin:zh-female-bright.wav', '清亮女声', { key: 'zh-female-bright', gender: 'female', language: 'zh-CN', isDefault: false, source: 'AISHELL-3 (OpenSLR 93), speaker SSB0057', license: 'Apache-2.0', sourceUrl: 'https://www.openslr.org/93/' }),
  preset('builtin:zh-female-calm.wav', '沉稳女声', { key: 'zh-female-calm', gender: 'female', language: 'zh-CN', isDefault: false, source: 'AISHELL-3 (OpenSLR 93), speaker SSB1135', license: 'Apache-2.0', sourceUrl: 'https://www.openslr.org/93/' }),
  preset('builtin:zh-male-young.wav', '青年男声', { key: 'zh-male-young', gender: 'male', language: 'zh-CN', isDefault: false, source: 'AISHELL-3 (OpenSLR 93), speaker SSB1630', license: 'Apache-2.0', sourceUrl: 'https://www.openslr.org/93/' }),
  preset('builtin:zh-male-deep.wav', '低沉男声', { key: 'zh-male-deep', gender: 'male', language: 'zh-CN', isDefault: false, source: 'AISHELL-3 (OpenSLR 93), speaker SSB0273', license: 'Apache-2.0', sourceUrl: 'https://www.openslr.org/93/' }),
  preset('builtin:en-female.wav', '英式女声', { key: 'en-female', gender: 'female', language: 'en-GB', isDefault: false, source: 'Mozilla Common Voice 26.0 (en-GB), speaker F029', license: 'CC0-1.0' }),
  preset('builtin:en-male.wav', '英式男声', { key: 'en-male', gender: 'male', language: 'en-GB', isDefault: false, source: 'Mozilla Common Voice 26.0 (en-GB), speaker M022', license: 'CC0-1.0' }),
];

export const DEFAULT_PRESET = PRESET_VOICES[0]!;

export function userVoice(partial: Partial<VoiceInfo> & { id: string; name: string }): VoiceInfo {
  return { source: 'import', builtin: false, durationSec: 6, sha256: 'x', createdAt: 1, updatedAt: 1, ...partial };
}
