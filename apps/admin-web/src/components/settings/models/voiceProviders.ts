/**
 * 前台语音模型的服务商预设（纯数据 + 纯函数，无 React；savedModels / ModelEntryEditor / SavedModelList / 开始页与单测共用）。
 *
 * 用户反馈 10-10：「现在这个前台模型，你改成后台模型的设置，不用『类型』，改为服务商」——与 brainProviders.ts 同构：
 *
 * - gpt-live：OpenAI GPT-Live（模型 gpt-live-1，`wss://<host>/v1/live/sessions` + Bearer token）。10-12 起 core 以 o5-adapter 的
 *   liveModel / liveVoice；不支持配方 / 视频，会话按分钟计费。
 * 「开源中性默认」口径同 brainProviders：只内置官方地址，不内置任何自建网关；兼容网关同为 /v1/live/sessions 路径，由用户自填
 * （帮助文案里给自建网关示例）。显示名在文案包 settings.modelsPanel.voice.providers.<id>（六语），这里不放文字。
 */
import type { VoiceDialect } from './savedModels';

export type VoiceProviderId = 'omni' | 'gpt-live' | 'moss-live';

export interface VoiceProviderPreset {
  id: VoiceProviderId;
  /** 预填的 WS 地址（omni 为空：用户填部署暴露的地址）。 */
  endpoint: string;
  /**
   */
  dialects: readonly VoiceDialect[];
  /** 是否支持 checkpoint 配方快照（编辑器的配方行、解释面板的配方条目、「拉取原生配方」只对它显示）。 */
  supportsRecipe: boolean;
  needsToken: boolean;
  models: readonly string[];
  /** 音色常见值（编辑器 AutoComplete 的候选，第一个为默认，允许自填；空 = 没有音色行）。 */
  voices: readonly string[];
}

/** GPT-Live 会话端点的路径（官方与兼容网关同路径；按 URL 反推服务商时用）。 */
export const GPT_LIVE_SESSIONS_PATH = '/v1/live/sessions';

/** o5-adapter.dialect 里 GPT-Live 的取值（core WIRE_DIALECTS 同名）。 */
export const GPT_LIVE_DIALECT = 'gpt-live' as const;
/** o5-adapter.dialect 里 MOSS Live 的取值（core WIRE_DIALECTS 同名）。 */
export const MOSS_LIVE_DIALECT = 'moss-live' as const;
/** o5-adapter.liveModel / liveVoice 的默认值（与 core 配置面默认值一致；条目没填时「使用」写它）。 */
export const GPT_LIVE_DEFAULT_MODEL = 'gpt-live-1';
export const GPT_LIVE_DEFAULT_VOICE = 'marin';
/** GPT-Live 音色常见值（官方文档列出的内置音色；网关可能另有，允许自填）。 */
export const GPT_LIVE_VOICES: readonly string[] = [GPT_LIVE_DEFAULT_VOICE, 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse'];

export const VOICE_PROVIDERS: readonly VoiceProviderPreset[] = [
  {
    id: 'gpt-live',
    endpoint: `wss://api.openai.com${GPT_LIVE_SESSIONS_PATH}`,
    dialects: [GPT_LIVE_DIALECT],
    supportsRecipe: false,
    needsToken: true,
    models: [GPT_LIVE_DEFAULT_MODEL],
    voices: GPT_LIVE_VOICES,
  },
  {
    id: 'moss-live',
    endpoint: MOSS_DEFAULT_ENDPOINT,
    dialects: [MOSS_LIVE_DIALECT],
    supportsRecipe: false,
    needsToken: true,
    models: [],
    voices: [],
  },
];

export const DEFAULT_VOICE_PROVIDER_ID: VoiceProviderId = 'omni';

export function isVoiceProviderId(value: unknown): value is VoiceProviderId {
  return typeof value === 'string' && VOICE_PROVIDERS.some((preset) => preset.id === value);
}

/** id → 预设（不认识 → omni）。 */
export function voiceProviderById(id: string | undefined): VoiceProviderPreset {
  return VOICE_PROVIDERS.find((preset) => preset.id === id) ?? VOICE_PROVIDERS[0]!;
}

/** URL 的 path（去查询串 / 片段与末尾斜杠，小写）；解析失败按原文截。 */
function pathOf(url: string): string {
  const text = url.trim();
  let path: string;
  try {
    path = new URL(text).pathname;
  } catch {
    path = text.replace(/^[a-z]+:\/\/[^/]*/i, '').split(/[?#]/)[0] ?? '';
  }
  return path.replace(/\/+$/, '').toLowerCase();
}

/** URL 主机（小写，去端口）；解析失败返回空串。 */
function hostOf(url: string): string {
  try {
    return new URL(url.trim()).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function inferVoiceProviderFromUrl(url: string): VoiceProviderId {
  const path = pathOf(url);
  if (path.endsWith(GPT_LIVE_SESSIONS_PATH)) return 'gpt-live';
  return 'omni';
}

/** 条目当前对应的服务商：存的 provider 认识就用它，不认识 / 缺失按 WS 地址反推。 */
export function inferVoiceProvider(entry: { provider?: string; backendWsUrl: string }): VoiceProviderId {
  return isVoiceProviderId(entry.provider) ? entry.provider : inferVoiceProviderFromUrl(entry.backendWsUrl);
}

export function defaultDialectOf(preset: VoiceProviderPreset): VoiceDialect | undefined {
  return preset.dialects[0];
}

export function dialectSelectable(preset: VoiceProviderPreset): boolean {
  return preset.dialects.length > 1;
}

export function isGptLiveDialect(dialect: string | undefined): boolean {
  return (dialect ?? '').trim() === GPT_LIVE_DIALECT;
}

/** o5-adapter.dialect 的运行值是否是 MOSS Live。 */
export function isMossLiveDialect(dialect: string | undefined): boolean {
  return (dialect ?? '').trim() === MOSS_LIVE_DIALECT;
}

export function voiceProviderOfDialect(dialect: string | undefined): VoiceProviderId {
  if (isGptLiveDialect(dialect)) return 'gpt-live';
  if (isMossLiveDialect(dialect)) return 'moss-live';
  return 'omni';
}

export const SEMANTIC_V4_DIALECT = 'semantic-v4' as const;

export function isSemanticV4Dialect(dialect: string | undefined): boolean {
  return (dialect ?? '').trim() === SEMANTIC_V4_DIALECT;
}

export function isBase64SemanticDialect(dialect: string | undefined): boolean {
  return ['semantic-v4', 'semantic-v5'].includes((dialect ?? '').trim());
}

/**
 */
export const BUILTIN_REF_AUDIO = 'builtin:ref_minicpm_signature_fix.wav';

/** o5-adapter 里「跳过 TLS 证书校验」的键（条目同名字段；证书问题的深链 / 一键重测都落到它）。 */
export const TLS_SKIP_FIELD = 'tlsInsecureSkipVerify';

/**
 * 一段报错是不是证书校验没通过（与 core o5-adapter isCertificateFailure 同口径：Node 的证书类错误原文都带 certificate，
 * 自签另带 self-signed / SELF_SIGNED；core 指路句是中文，另认「证书」）。测试连接结果、会话连接失败条共用。
 * 自签 / 内网 CA / 过期 / 域名不符，跳过校验都能连上。
 */
export function isTlsCertificateProblem(text: string | undefined): boolean {
  return text !== undefined && /certificate|self[-_ ]?signed|证书/i.test(text);
}

export const O5_AUDIO_PATH_FIELDS: readonly string[] = ['systemRefAudioPath', 'ttsPromptAudioPath'];

export function readsLocalAudioFile(key: string, dialect: string | undefined): boolean {
}

/** 本机音频提示的文案（当前语言的 m.settings.configForm.o5LocalAudio；参数 = BUILTIN_REF_AUDIO）。 */
export interface LocalAudioHintText {
  placeholder: (builtin: string) => string;
  help: (builtin: string) => string;
}

export interface FieldInputHint {
  placeholder: string;
  help: string;
}

/**
 */
export function localAudioHintOf(namespace: string, key: string, dialect: string | undefined, t: LocalAudioHintText): FieldInputHint | undefined {
  if (namespace !== 'o5-adapter' || !readsLocalAudioFile(key, dialect)) return undefined;
  return { placeholder: t.placeholder(BUILTIN_REF_AUDIO), help: t.help(BUILTIN_REF_AUDIO) };
}
