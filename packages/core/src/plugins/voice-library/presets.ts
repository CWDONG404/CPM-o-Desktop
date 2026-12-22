/**
 * 预置音色清单（7 个随包音色；文件在 o5-adapter/assets/，与训练参考音频放一起、走 builtin: 前缀，build 时拷进 dist）。
 * 来源：维护者整理的 voices.json（2026-10-18；每条都对真实语音模型端点实测过：发出的参考音频 sha = 模型回报的，
 * 输出基频与参考一致）。纯数据、不 import 任何模块（o5-adapter 也读它取名字，免得两边循环依赖）。
 * 许可：AISHELL-3（OpenSLR 93）Apache-2.0，需保留署名（assets/VOICES-NOTICE.txt 随包）；Common Voice CC0-1.0。
 * test/voice-library.test.ts 逐个核对：init-audio 能原字节读出、sha256 与这里一致。
 */
export interface VoicePresetEntry {
  key: 'o5-signature' | 'zh-female-bright' | 'zh-female-calm' | 'zh-male-young' | 'zh-male-deep' | 'en-female' | 'en-male';
  /** 随包文件名（builtin:<file> 就是音色 id）。 */
  file: string;
  /** 中文显示名（前端按 key 出当前语言的名字）。 */
  name: string;
  gender: 'female' | 'male';
  language: string;
  isDefault: boolean;
  sha256: string;
  source: string;
  license: string;
  sourceUrl?: string;
  /** 朗读原文（排障 / 以后做「音色说明」用；界面暂不显示）。 */
  refText?: string;
}

const AISHELL3 = 'https://www.openslr.org/93/';
const COMMON_VOICE = 'https://commonvoice.mozilla.org/';

export const VOICE_PRESETS: readonly VoicePresetEntry[] = [
  {
    key: 'o5-signature',
    file: 'ref_minicpm_signature_fix.wav',
    name: '默认 · 温柔女声',
    gender: 'female',
    language: 'zh-CN',
    isDefault: true,
    sha256: 'b5b40ca8879bf167f357d495fac44f660d9ee0c67c71c7723745698b23415c4b',
    source: 'MiniCPM-o 5.5 training reference audio',
    license: '',
  },
  {
    key: 'zh-female-bright',
    file: 'zh-female-bright.wav',
    name: '清亮女声',
    gender: 'female',
    language: 'zh-CN',
    isDefault: false,
    sha256: '9ce7736cd46e82a165fc76eb11f2c118fbcc478d7ded782ec6e2982a21458a64',
    source: 'AISHELL-3 (OpenSLR 93), speaker SSB0057',
    license: 'Apache-2.0',
    sourceUrl: AISHELL3,
    refText: '二季度全国住宅地价环比速位居各用途之首',
  },
  {
    key: 'zh-female-calm',
    file: 'zh-female-calm.wav',
    name: '沉稳女声',
    gender: 'female',
    language: 'zh-CN',
    isDefault: false,
    sha256: '1efbb37fda5f83be614fb8679a8865d4819b9e5fc478f13e0f331465b84d0b38',
    source: 'AISHELL-3 (OpenSLR 93), speaker SSB1135',
    license: 'Apache-2.0',
    sourceUrl: AISHELL3,
    refText: '圈内对外其行为毁誉参半既代表国家队出战',
  },
  {
    key: 'zh-male-young',
    file: 'zh-male-young.wav',
    name: '青年男声',
    gender: 'male',
    language: 'zh-CN',
    isDefault: false,
    sha256: 'cf3562c8d18e03f1823567869ffc6e9555ec51f8b8144f2d314e2e9cd1f2f6c4',
    source: 'AISHELL-3 (OpenSLR 93), speaker SSB1630',
    license: 'Apache-2.0',
    sourceUrl: AISHELL3,
    refText: '宝安中心区宝安西乡两区房价也出现微跌',
  },
  {
    key: 'zh-male-deep',
    file: 'zh-male-deep.wav',
    name: '低沉男声',
    gender: 'male',
    language: 'zh-CN',
    isDefault: false,
    sha256: 'de2a71343b5b537811343c8e78eab8677a7a9226fa243f6b5f00aecb895212c8',
    source: 'AISHELL-3 (OpenSLR 93), speaker SSB0273',
    license: 'Apache-2.0',
    sourceUrl: AISHELL3,
    refText: '相关公司股票走势中国人寿中国平安新华保险',
  },
  {
    key: 'en-female',
    file: 'en-female.wav',
    name: '英式女声',
    gender: 'female',
    language: 'en-GB',
    isDefault: false,
    sha256: '18ba44ec3d5f217d51f0d113d3c46d160e3f560b741cd37b76662ea120e48135',
    source: 'Mozilla Common Voice 26.0 (en-GB), speaker F029',
    license: 'CC0-1.0',
    sourceUrl: COMMON_VOICE,
    refText: 'The carbon black component was used to match the low albedo of the object.',
  },
  {
    key: 'en-male',
    file: 'en-male.wav',
    name: '英式男声',
    gender: 'male',
    language: 'en-GB',
    isDefault: false,
    sha256: 'a62c4da698ef01aa01c327d78577cabe8f9286946aece73e6b6478d2804d1090',
    source: 'Mozilla Common Voice 26.0 (en-GB), speaker M022',
    license: 'CC0-1.0',
    sourceUrl: COMMON_VOICE,
    refText: 'The designated items are located in Buddhist temples, Shinto shrines, museums, and private collections.',
  },
];

/** builtin:<文件名> → 预置音色（不是预置的随包文件 = undefined）。 */
export function voicePresetOfFile(file: string): VoicePresetEntry | undefined {
  return VOICE_PRESETS.find((preset) => preset.file === file);
}
