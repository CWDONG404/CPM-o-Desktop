/**
 * 音色库前端镜像常量与纯函数（设置 › 音色、开始页「音色」下拉、对话页音色核对提示共用）。
 *
 * 常量与 @cpmo/protocol voice.ts 逐个一致（test/voice-library.test.ts 对照）：admin-web 运行时不能 import @cpmo/protocol
 * （CJS，浏览器白屏），这里镜像一份，类型照旧 import type。
 *
 * - 选用 = 写配置 o5-adapter.voice：'' = 跟随模型设置；否则是库里的音色 id（随包默认音色 builtin:ref_minicpm_signature_fix.wav）。
 * - 只有 semantic-v4 读本机参考音频，其余协议下「选用」禁用并说明原因（voiceUnavailableOf）。
 * - 随包预置音色（7 个，GET /voices 里排最前）的名字按 preset.key 出当前语言（服务端给的是中文名，不显示）；
 *   开始页下拉、摘要行、会话提示、设置卡片都走 voiceDisplayName / voiceNameOfId / sessionVoiceName 这一组，处处一致。
 * - 音频的解码、转换、首尾静音修剪、时长 / 有声校验全在服务端（单一事实源）：前端只传原文件字节，
 *   这里不镜像时长 / 帧能量 / 修剪这些阈值，只留界面要用的（名字上限、上传上限、录音建议时长）。
 */
import type { SessionVoiceState, VoiceInfo, VoicePresetKey } from '@cpmo/protocol';

export const VOICE_CONFIG_NAMESPACE = 'o5-adapter';
export const VOICE_CONFIG_KEY = 'voice';
export const VOICE_FOLLOW_MODEL = '';
export const VOICE_BUILTIN_PREFIX = 'builtin:';
export const VOICE_DEFAULT_ID = 'builtin:ref_minicpm_signature_fix.wav';
export const VOICE_NAME_MAX = 40;
/** 上传的原文件字节上限：超了就地提示、不上传。 */
export const VOICE_UPLOAD_MAX_BYTES = 12 * 1024 * 1024;
export const VOICE_RECORD_SUGGESTED_SEC = [6, 10] as const;
/** 音色库能生效的协议。 */
export const VOICE_DIALECTS = ['semantic-v4', 'semantic-v5'] as const;
export const VOICE_REF_AUDIO_LANGS = ['zh', 'en'] as const;
export type VoiceRefAudioLang = (typeof VOICE_REF_AUDIO_LANGS)[number];
/** 预置音色的键（随包 7 个，前端按它出各语言的名字）与性别。 */
export const VOICE_PRESET_KEYS = ['o5-signature', 'zh-female-bright', 'zh-female-calm', 'zh-male-young', 'zh-male-deep', 'en-female', 'en-male'] as const;
export const VOICE_PRESET_GENDERS = ['female', 'male'] as const;

/** TanStack Query 键（增删改后失效它）。 */
export const VOICES_QUERY_KEY = ['voices'] as const;
/** 深链：设置 › 音色 分组（开始页「管理音色…」、对话页「音色设置」用；分组 key 见 settingsSections）。 */
export const VOICE_SETTINGS_PATH = '/settings?g=voice';
/** 字段深链（服务端 errorField='o5-adapter.voice'、体检 action 发的就是它）：同样落到「音色」分组（fieldHomes.ts）。 */
export const VOICE_FIELD_SETTINGS_PATH = `/settings?ns=${VOICE_CONFIG_NAMESPACE}&field=${VOICE_CONFIG_KEY}`;
/** 录一段：满这么多秒自动停。 */
export const VOICE_RECORD_MAX_SEC = 15;
/** 录一段的采样率（会话同款采集管线的输出 = protocol INPUT_SAMPLE_RATE）。 */
export const VOICE_SAMPLE_RATE = 16_000;
/** 录一段上传时给服务端的格式提示。 */
export const VOICE_RECORDING_FILENAME = 'recording.wav';

export function isBuiltinVoiceId(id: string): boolean {
  return id.startsWith(VOICE_BUILTIN_PREFIX);
}

/** 预置音色对应 semantic-v5 的 ref_audio_lang。未知语言不发送。 */
export function voiceRefAudioLangOf(voice: Pick<VoiceInfo, 'id' | 'preset'> | undefined): VoiceRefAudioLang | undefined {
  const primary = voice?.preset?.language?.split('-')[0]?.toLowerCase() ?? (voice?.id.startsWith(`${VOICE_BUILTIN_PREFIX}zh-`) ? 'zh' : voice?.id.startsWith(`${VOICE_BUILTIN_PREFIX}en-`) ? 'en' : undefined);
  return primary === 'zh' || primary === 'en' ? primary : undefined;
}

/** 「选用」为什么不可用：semantic-v4 → undefined（可用）；协议还不知道（配置没到）→ 'loading'；其余按协议给原因键。 */
export type VoiceUnavailable = 'loading' | 'semantic-v3' | 'realtime-plain' | 'gpt-live' | 'other';

export function voiceUnavailableOf(dialect: string): VoiceUnavailable | undefined {
  const value = dialect.trim();
  if ((VOICE_DIALECTS as readonly string[]).includes(value)) return undefined;
  if (value === '') return 'loading';
  if (value === 'semantic-v3' || value === 'realtime-plain' || value === 'gpt-live') return value;
  return 'other';
}

/** 名字相关文案（i18n voices.names）。 */
export interface VoiceNameWords {
  follow: string;
  missing: string;
  /** 预置音色各语言的名字（键 = VOICE_PRESET_KEYS）。 */
  presets: Record<VoicePresetKey, string>;
}

export function isVoicePresetKey(key: unknown): key is VoicePresetKey {
  return typeof key === 'string' && (VOICE_PRESET_KEYS as readonly string[]).includes(key);
}

/**
 * 音色的显示名：预置音色按 preset.key 出当前语言；默认音色 id（老服务端没带 preset）也认得；
 * 其余（用户音色 / 认不出的随包音色）用服务端的名字。
 */
export function voiceDisplayName(voice: Pick<VoiceInfo, 'id' | 'name' | 'preset'>, words: VoiceNameWords): string {
  const key = voice.preset?.key;
  if (isVoicePresetKey(key)) return words.presets[key];
  if (voice.id === VOICE_DEFAULT_ID) return words.presets['o5-signature'];
  return voice.name;
}

/** 按配置取值找名字：'' = 跟随模型设置；库里有 → 显示名；默认音色 id → 本地化名；库里没有（已删 / 列表没到）→ missing。 */
export function voiceNameOfId(id: string, voices: readonly VoiceInfo[] | undefined, words: VoiceNameWords): string {
  if (id === VOICE_FOLLOW_MODEL) return words.follow;
  const hit = voices?.find((voice) => voice.id === id);
  if (hit !== undefined) return voiceDisplayName(hit, words);
  return id === VOICE_DEFAULT_ID ? words.presets['o5-signature'] : words.missing;
}

/**
 * 本场会话音色的名字（session.state.voice / voice.actual）：按 id 在音色列表里找（预置音色按 preset.key 本地化、用户音色改过名用新名）；
 * 找不到时默认音色 id 照样本地化，其余用服务端带的名字；都没有 → 「跟随模型设置」的说法（服务端只给随包 / 库里的音色带名字）。
 */
export function sessionVoiceName(voice: Pick<SessionVoiceState, 'id' | 'name'>, voices: readonly VoiceInfo[] | undefined, words: VoiceNameWords): string {
  if (voice.id === VOICE_FOLLOW_MODEL) return words.follow;
  const fromLibrary = voices?.find((item) => item.id === voice.id);
  if (fromLibrary !== undefined) return voiceDisplayName(fromLibrary, words);
  if (voice.id === VOICE_DEFAULT_ID) return words.presets['o5-signature'];
  return voice.name !== undefined && voice.name !== '' ? voice.name : words.follow;
}

/** 导入音频的默认名字：文件名去扩展名、去首尾空白，截到 VOICE_NAME_MAX 字（按字符，不拆代理对）。 */
export function voiceNameFromFile(fileName: string): string {
  const base = fileName.replace(/\.[^./\\]+$/, '').trim();
  return Array.from(base).slice(0, VOICE_NAME_MAX).join('');
}

/** 录一段的默认名字：「<base> <n>」，n 取不与已有名字重复的最小正整数。 */
export function nextRecordName(base: string, existing: readonly string[]): string {
  const taken = new Set(existing.map((name) => name.trim()));
  for (let n = 1; ; n += 1) {
    const candidate = `${base} ${n}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** 名字是否可保存（去首尾空白后 1..VOICE_NAME_MAX 字，与服务端 voiceNameSchema 一致）。 */
export function voiceNameValid(name: string): boolean {
  const length = Array.from(name.trim()).length;
  return length >= 1 && length <= VOICE_NAME_MAX;
}

/** 配置字段 o5-adapter.voice 的读法（字段形状只取用到的部分，便于单测造数据）。 */
export interface VoiceFieldLike {
  key: string;
  value: unknown;
  source?: 'file' | 'db' | 'default';
  sourceFile?: string;
}

export interface VoiceSetting {
  /** 当前取值（'' = 跟随模型设置）；配置没到 = undefined。 */
  value: string | undefined;
  /** 配置文件提供（设置页只读）。 */
  locked: boolean;
  /** locked 时的文件路径。 */
  file?: string;
  /** 老核心没有这个键（字段不存在）。 */
  missing: boolean;
}

export function voiceSettingOf(fields: readonly VoiceFieldLike[] | undefined): VoiceSetting {
  if (fields === undefined) return { value: undefined, locked: false, missing: false };
  const field = fields.find((item) => item.key === VOICE_CONFIG_KEY);
  if (field === undefined) return { value: undefined, locked: false, missing: true };
  const value = typeof field.value === 'string' ? field.value.trim() : VOICE_FOLLOW_MODEL;
  const locked = field.source === 'file';
  return { value, locked, missing: false, ...(locked && field.sourceFile !== undefined ? { file: field.sourceFile } : {}) };
}
