/**
 * 前台语音模型的服务商预设（纯数据 + 纯函数，无 React；savedModels / ModelEntryEditor / SavedModelList / 开始页与单测共用）。
 *
 * 用户反馈 10-10：「现在这个前台模型，你改成后台模型的设置，不用『类型』，改为服务商」——与 brainProviders.ts 同构：
 * 编辑器里一个「服务商」下拉，选中后按 applyVoiceProviderPreset 预填 WS 地址 / 协议 / 模型名 / 音色（手改过的不覆盖）。
 *
 * - omni：MiniCPM-o（Omni / MiniCPM-o 5.5），经 FC duplex 网关接入；WS 地址不预填，协议固定为 semantic-v5，支持配方快照；
 * - gpt-live：OpenAI GPT-Live（模型 gpt-live-1，`wss://<host>/v1/live/sessions` + Bearer token）。10-12 起 core 以 o5-adapter 的
 *   wire 协议 `gpt-live` 实现（GPT-Live 规范）：协议固定（编辑器不出协议行），「使用」写 dialect=gpt-live +
 *   liveModel / liveVoice；不支持配方 / 视频，会话按分钟计费。
 * - gemini-live：Google Gemini Live API（BidiGenerateContent，默认模型 models/gemini-4-live、默认音色 Zephyr，x-goog-api-key 鉴权）；
 *   协议固定为 gemini-live，「使用」写 dialect=gemini-live + providerModel / providerVoice；不支持配方 / 视频。
 * - qwen-omni-realtime：Qwen-Omni Realtime（DashScope Realtime API，默认模型 qwen3.8-omni-flash-realtime、默认音色 Tina，
 *   Bearer 鉴权）；协议固定为 qwen-omni-realtime，「使用」写 dialect=qwen-omni-realtime + providerModel / providerVoice；
 *   不支持配方 / 视频。
 * - moss-live：MOSS Live（直连官方端点 wss://ruiyumaas.com/v1/realtime，Bearer 鉴权）；协议固定为 moss-live，不支持配方。
 * 「开源中性默认」口径同 brainProviders：只内置官方地址，不内置任何自建网关；兼容网关由用户自填（帮助文案里给网关占位示例）。
 * 显示名在文案包 settings.modelsPanel.voice.providers.<id>（六语），这里不放文字。
 */
import type { VoiceDialect } from './savedModels';

export type VoiceProviderId = 'omni' | 'gpt-live' | 'moss-live' | 'gemini-live' | 'qwen-omni-realtime';

export interface VoiceProviderPreset {
  id: VoiceProviderId;
  /** 预填的 WS 地址（omni 为空：用户填部署暴露的地址）。 */
  endpoint: string;
  /**
   * 可用的 wire 协议（o5-adapter.dialect 取值；第一个为默认，「使用」时没存 / 不在词表里就写它）。
   * 只有一个 = 协议固定，编辑器不出协议行（gpt-live）；多个才让用户选（omni）。
   */
  dialects: readonly VoiceDialect[];
  /** 是否支持 checkpoint 配方快照（编辑器的配方行、解释面板的配方条目、「拉取原生配方」只对它显示）。 */
  supportsRecipe: boolean;
  /** 是否必须带 Token（GPT-Live 走 Bearer 鉴权；MiniCPM-o 5.5 部署可不带）。 */
  needsToken: boolean;
  /** 模型名预设（编辑器 AutoComplete 的候选，第一个为默认；空 = 该服务商没有模型名行，MiniCPM-o 5.5 的模型由部署决定）。 */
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
/** o5-adapter.dialect 里 Gemini Live 的取值（core WIRE_DIALECTS 同名）。 */
export const GEMINI_LIVE_DIALECT = 'gemini-live' as const;
/** o5-adapter.dialect 里 Qwen-Omni Realtime 的取值（core WIRE_DIALECTS 同名）。 */
export const QWEN_OMNI_REALTIME_DIALECT = 'qwen-omni-realtime' as const;
/** MOSS 实时端点（直连 ruiyu 官方接口 ruiyumaas.com，上游 api.mosi.cn）。路径 /v1/realtime 与 MiniCPM-o 5.5 部署相同，反推服务商认这两个主机。 */
export const MOSS_REALTIME_HOST = 'ruiyumaas.com';
/** 旧默认主机（历史保存的存量端点仍按 moss-live 反推，避免升级后被误认成 omni）。 */
export const MOSS_LEGACY_REALTIME_HOST = 'api.mosi.cn';
export const MOSS_DEFAULT_ENDPOINT = 'wss://ruiyumaas.com/v1/realtime';
/** o5-adapter.liveModel / liveVoice 的默认值（与 core 配置面默认值一致；条目没填时「使用」写它）。 */
export const GPT_LIVE_DEFAULT_MODEL = 'gpt-live-1';
export const GPT_LIVE_DEFAULT_VOICE = 'marin';
/** GPT-Live 音色常见值（官方文档列出的内置音色；网关可能另有，允许自填）。 */
export const GPT_LIVE_VOICES: readonly string[] = [GPT_LIVE_DEFAULT_VOICE, 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse'];
/** Gemini Live 官方 WebSocket 地址、主机与路径后缀（按地址反推服务商用）。 */
export const GEMINI_LIVE_HOST = 'generativelanguage.googleapis.com';
export const GEMINI_LIVE_ENDPOINT_PATH = '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
export const GEMINI_LIVE_DEFAULT_ENDPOINT = `wss://${GEMINI_LIVE_HOST}${GEMINI_LIVE_ENDPOINT_PATH}`;
/** o5-adapter.providerModel / providerVoice 的 Gemini Live 默认值（与 core 配置面默认值一致）。 */
export const GEMINI_LIVE_DEFAULT_MODEL = 'models/gemini-4-live';
export const GEMINI_LIVE_DEFAULT_VOICE = 'Zephyr';
export const GEMINI_LIVE_VOICES: readonly string[] = [GEMINI_LIVE_DEFAULT_VOICE];
/** Qwen-Omni Realtime（DashScope Realtime API）官方 WebSocket 地址、主机与路径（按地址反推服务商用）。 */
export const QWEN_OMNI_REALTIME_HOST = 'dashscope.aliyuncs.com';
export const QWEN_OMNI_REALTIME_PATH = '/api-ws/v1/realtime';
export const QWEN_OMNI_REALTIME_DEFAULT_ENDPOINT = `wss://${QWEN_OMNI_REALTIME_HOST}${QWEN_OMNI_REALTIME_PATH}`;
/** o5-adapter.providerModel / providerVoice 的 Qwen-Omni Realtime 默认值（与 core 配置面默认值一致）。 */
export const QWEN_OMNI_REALTIME_DEFAULT_MODEL = 'qwen3.8-omni-flash-realtime';
export const QWEN_OMNI_REALTIME_DEFAULT_VOICE = 'Tina';
export const QWEN_OMNI_REALTIME_VOICES: readonly string[] = [QWEN_OMNI_REALTIME_DEFAULT_VOICE];

export const VOICE_PROVIDERS: readonly VoiceProviderPreset[] = [
  { id: 'omni', endpoint: '', dialects: ['semantic-v5'], supportsRecipe: true, needsToken: false, models: [], voices: [] },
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
  {
    id: 'gemini-live',
    endpoint: GEMINI_LIVE_DEFAULT_ENDPOINT,
    dialects: [GEMINI_LIVE_DIALECT],
    supportsRecipe: false,
    needsToken: true,
    models: [GEMINI_LIVE_DEFAULT_MODEL],
    voices: GEMINI_LIVE_VOICES,
  },
  {
    id: 'qwen-omni-realtime',
    endpoint: QWEN_OMNI_REALTIME_DEFAULT_ENDPOINT,
    dialects: [QWEN_OMNI_REALTIME_DIALECT],
    supportsRecipe: false,
    needsToken: true,
    models: [QWEN_OMNI_REALTIME_DEFAULT_MODEL],
    voices: QWEN_OMNI_REALTIME_VOICES,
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

/**
 * 按 WS 地址反推服务商：路径以 /v1/live/sessions 结尾 → gpt-live；MOSS 主机（ruiyumaas.com 或旧 api.mosi.cn）→ moss-live；
 * Gemini Live 官方主机 / BidiGenerateContent 路径 → gemini-live；Qwen-Omni Realtime 官方主机 / DashScope Realtime 路径 → qwen-omni-realtime；
 * 否则 omni（含空串）。兼容网关填同协议的地址也能按路径认出来。
 */
export function inferVoiceProviderFromUrl(url: string): VoiceProviderId {
  const path = pathOf(url);
  if (path.endsWith(GPT_LIVE_SESSIONS_PATH)) return 'gpt-live';
  const host = hostOf(url);
  if (host === MOSS_REALTIME_HOST || host === MOSS_LEGACY_REALTIME_HOST) return 'moss-live';
  if (host === GEMINI_LIVE_HOST || path.endsWith('bidigeneratecontent')) return 'gemini-live';
  if (host === QWEN_OMNI_REALTIME_HOST || path.endsWith(QWEN_OMNI_REALTIME_PATH)) return 'qwen-omni-realtime';
  return 'omni';
}

/**
 * 条目当前对应的服务商：存的 provider 认识就用它；不认识 / 缺失时按 WS 地址反推，反推不出来再看已存协议
 * （dialect=gemini-live/qwen-omni-realtime 的存量条目归到对应服务商，别当成 omni）。
 */
export function inferVoiceProvider(entry: { provider?: string; backendWsUrl: string; dialect?: string }): VoiceProviderId {
  if (isVoiceProviderId(entry.provider)) return entry.provider;
  const byUrl = inferVoiceProviderFromUrl(entry.backendWsUrl);
  if (byUrl !== 'omni') return byUrl;
  const byDialect = voiceProviderOfDialect(entry.dialect);
  // 第三方前台模型（gemini-live / qwen-omni-realtime）的存量条目可能只存了协议、地址是兼容网关：按协议归位，别当成 omni
  if (byDialect === 'gemini-live' || byDialect === 'qwen-omni-realtime') return byDialect;
  return 'omni';
}

/** 服务商的默认协议（没有协议 → undefined）。 */
export function defaultDialectOf(preset: VoiceProviderPreset): VoiceDialect | undefined {
  return preset.dialects[0];
}

/** 协议是否让用户选（多于一个才出协议行；只有一个 = 固定）。 */
export function dialectSelectable(preset: VoiceProviderPreset): boolean {
  return preset.dialects.length > 1;
}

/** o5-adapter.dialect 的运行值是否是 GPT-Live（去首尾空白比较；空 / 其它 = MiniCPM-o 5.5）。 */
export function isGptLiveDialect(dialect: string | undefined): boolean {
  return (dialect ?? '').trim() === GPT_LIVE_DIALECT;
}

/** o5-adapter.dialect 的运行值是否是 MOSS Live。 */
export function isMossLiveDialect(dialect: string | undefined): boolean {
  return (dialect ?? '').trim() === MOSS_LIVE_DIALECT;
}

/** o5-adapter.dialect 的运行值是否是 Gemini Live。 */
export function isGeminiLiveDialect(dialect: string | undefined): boolean {
  return (dialect ?? '').trim() === GEMINI_LIVE_DIALECT;
}

/** o5-adapter.dialect 的运行值是否是 Qwen-Omni Realtime。 */
export function isQwenOmniRealtimeDialect(dialect: string | undefined): boolean {
  return (dialect ?? '').trim() === QWEN_OMNI_REALTIME_DIALECT;
}

/** 运行协议 → 服务商（gpt-live / moss-live / gemini-live / qwen-omni-realtime 各自归位；其余含空串 → omni）。 */
export function voiceProviderOfDialect(dialect: string | undefined): VoiceProviderId {
  if (isGptLiveDialect(dialect)) return 'gpt-live';
  if (isMossLiveDialect(dialect)) return 'moss-live';
  if (isGeminiLiveDialect(dialect)) return 'gemini-live';
  if (isQwenOmniRealtimeDialect(dialect)) return 'qwen-omni-realtime';
  return 'omni';
}

/** o5-adapter.dialect 里 MiniCPM-o 5.5 Realtime API v4 的取值（core WIRE_DIALECTS 同名；历史兼容）。 */
export const SEMANTIC_V4_DIALECT = 'semantic-v4' as const;

/** o5-adapter.dialect 的运行值是否是 semantic-v4（去首尾空白比较）。 */
export function isSemanticV4Dialect(dialect: string | undefined): boolean {
  return (dialect ?? '').trim() === SEMANTIC_V4_DIALECT;
}

export function isBase64SemanticDialect(dialect: string | undefined): boolean {
  return ['semantic-v4', 'semantic-v5'].includes((dialect ?? '').trim());
}

/**
 * 随包训练参考音频（core o5-adapter/assets/ 下的文件，sha256 b5b40ca8…）：历史 semantic-v4 的两个音频键可填 `builtin:<文件名>` 引用；
 * semantic-v5 不读取这两个键。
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

/** 历史协议含义随协议变的两个 o5-adapter 音频键：semantic-v3 / realtime-plain = 部署服务器上的路径；semantic-v4 = 本机 WAV 绝对路径或 builtin:。 */
export const O5_AUDIO_PATH_FIELDS: readonly string[] = ['systemRefAudioPath', 'ttsPromptAudioPath'];

/** 该 o5-adapter 键在给定协议下是否按本机文件理解（只有 semantic-v4 下的两个音频键；输入框占位 / 解释面板据此换说法）。 */
export function readsLocalAudioFile(key: string, dialect: string | undefined): boolean {
  return isSemanticV4Dialect(dialect) && O5_AUDIO_PATH_FIELDS.includes(key);
}

/** 本机音频提示的文案（当前语言的 m.settings.configForm.o5LocalAudio；参数 = BUILTIN_REF_AUDIO）。 */
export interface LocalAudioHintText {
  placeholder: (builtin: string) => string;
  help: (builtin: string) => string;
}

/** 协议联动的输入提示：placeholder = 输入框占位，help = 解释面板 / 字段说明的首行。 */
export interface FieldInputHint {
  placeholder: string;
  help: string;
}

/**
 * o5-adapter 两个音频键在 semantic-v4 下的输入提示（「本机 WAV 绝对路径，或 builtin:…」）；其余配置面 / 键 / 协议 → undefined，
 * v3 / realtime-plain 下照旧什么都不出。设置的紧凑行（协议取配置面现值）与引导的 ConfigForm（协议取表单草稿）共用。
 */
export function localAudioHintOf(namespace: string, key: string, dialect: string | undefined, t: LocalAudioHintText): FieldInputHint | undefined {
  if (namespace !== 'o5-adapter' || !readsLocalAudioFile(key, dialect)) return undefined;
  return { placeholder: t.placeholder(BUILTIN_REF_AUDIO), help: t.help(BUILTIN_REF_AUDIO) };
}
