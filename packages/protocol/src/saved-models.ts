/**
 * 设置页「模型与端点」的「已配置模型列表」：两个 json 配置键的条目契约。
 *
 * - o5-adapter.savedEndpoints：已保存的语音模型端点（名称 / 服务商 / WS 地址 / Token / 方言 / 配方；GPT-Live / Gemini Live / Qwen-Omni Realtime 条目另带模型名 / 音色），
 * - brain.savedModels：已保存的任务模型（名称 / 服务商 / 端点 / 模型名 / API Key）。
 *
 * 两个键只是配置中心里的持久化数据（整数组覆盖写入，核心代码不读它们；前端写之前先取最新列表、按 id 合并，见 admin-web savedListWrite.ts）：设置页一级显示列表、可新增 / 修改，
 * 点「使用」时由前端把条目字段写进现有运行键（o5-adapter.backendWsUrl / backendToken / dialect /
 * checkpointProfileId / ttsPromptAudioPath / systemRefAudioPath / tlsInsecureSkipVerify，O5 条目另有 standaloneEnabled 与配方快照
 * systemSegments / unitPolicy / decodingPolicy（这几项存了才写，`[]` / `{}` / `false` 也算存了）；GPT-Live 条目写 dialect=gpt-live +
 * liveModel / liveVoice（+ tlsInsecureSkipVerify）；Gemini Live / Qwen-Omni Realtime 条目写 dialect + providerModel / providerVoice
 * （+ tlsInsecureSkipVerify）；brain.endpoint / model / apiKey）。
 *
 * 凭据口径与现有 secret 字段一致：backendToken / apiKey 明文存本地单机库，describe / registry 原样返回
 * （前端要靠明文完成「使用」）；GET /config/export 导出时按键名脱敏为空串（core config-redact 规则②）。
 * zod schema 由 core 插件直接嵌进配置面（z.array(...)），注册表按数组推导成 kind=json。
 */
import { z } from 'zod';

/** o5-adapter 配置面里的键名。 */
export const SAVED_VOICE_ENDPOINTS_KEY = 'savedEndpoints';
/** brain 配置面里的键名。 */
export const SAVED_BRAIN_MODELS_KEY = 'savedModels';

/** 与 core o5-adapter 的 WIRE_DIALECTS 同词表（协议包不依赖 core，这里是字面副本）。 */
export const SAVED_VOICE_ENDPOINT_DIALECTS = [
  'semantic-v3',
  'semantic-v4',
  'semantic-v5',
  'realtime-plain',
  'gpt-live',
  'moss-live',
  'gemini-live',
  'qwen-omni-realtime',
] as const;

/** 与 core o5-adapter 的 O5_DECODING_POLICIES 同词表（v4 init config.decoding_policy；字面副本）。 */
export const SAVED_VOICE_DECODING_POLICIES = ['constrained_decoding', 'raise_protocol_error'] as const;

export const savedVoiceEndpointSchema = z.object({
  /** 前端生成，如 `ve_${随机}`。 */
  id: z.string().min(1).max(64),
  /** 显示名。 */
  label: z.string().min(1).max(80),
  /**
   * 前端服务商预设 id：omni（MiniCPM-o / MiniCPM-o 5.5）/ gpt-live（OpenAI GPT-Live，o5-adapter 的 gpt-live 方言）…。
   * 可选：旧条目没有，前端按 WS 地址反推。必须声明在这里——core 把本 schema 直接嵌进 o5-adapter 配置面，zod object 会剥掉未知键。
   */
  provider: z.string().min(1).max(32).optional(),
  backendWsUrl: z.string().min(1),
  /** 明文（本地单机库；导出脱敏）。 */
  backendToken: z.string().optional(),
  dialect: z.enum(SAVED_VOICE_ENDPOINT_DIALECTS).optional(),
  /** semantic-v5 的 URL 查询参数 ref_audio_lang，只支持中文 zh / 英文 en。 */
  refAudioLang: z.enum(['zh', 'en']).optional(),
  checkpointProfileId: z.string().optional(),
  ttsPromptAudioPath: z.string().optional(),
  /**
   * System 参考音频（「使用」时写 o5-adapter.systemRefAudioPath；与 ttsPromptAudioPath 同口径：存了才写、没存保留运行键现值）。
   * 两个音频键的含义随方言变（semantic-v3 / realtime-plain = 部署服务器上的路径，semantic-v4 = 本机 WAV 或 builtin:），
   * 条目不记它时 v3 / v4 条目互切必有一边沿用到对方口径的值。可选：老条目没有。
   */
  systemRefAudioPath: z.string().optional(),
  /*
   * 端点级设置与配方快照（10-13 v4 一键配置，O5 v4 预设规格 §1）：字段名 = o5-adapter 运行键名，
   * 「使用」时存了才写、没存保留运行键现值（老条目没有这几项，照旧）；存没存按「有没有这个键」判（`[]` / `{}` / `false` 都是值）。
   * 新增字段必须声明在这里：core 把本 schema 直接嵌进配置面，zod object 会把没声明的键静默剥掉（回滚到旧版本同理）。
   */
  /** 跳过 TLS 证书校验（写 o5-adapter.tlsInsecureSkipVerify）：端点属性，O5 / GPT-Live 条目都适用；配方不写这个键，只能由条目带。 */
  tlsInsecureSkipVerify: z.boolean().optional(),
  /** 独立文本通道（写 o5-adapter.standaloneEnabled）：只对 O5（编辑器只对 semantic-v4 出这一行，新增 / 改选 v4 时默认开）。 */
  standaloneEnabled: z.boolean().optional(),
  /** 壳文本段快照（写 o5-adapter.systemSegments；`[]` = 无壳，也要写——覆盖 v3 配方留下的小钢炮壳；段文本原样不 trim）；只对 MiniCPM-o 5.5。 */
  systemSegments: z.array(z.string()).optional(),
  /** FC unit policy 快照（写 o5-adapter.unitPolicy；`{}` = 跟随部署，也要写——覆盖 F9T3 配方留下的 policy）；只对 MiniCPM-o 5.5。 */
  unitPolicy: z.record(z.unknown()).optional(),
  /** 解码策略（写 o5-adapter.decodingPolicy；semantic-v4 与 semantic-v5 读，其余协议不读）；只对 O5。 */
  decodingPolicy: z.enum(SAVED_VOICE_DECODING_POLICIES).optional(),
  /** 前台第三方服务商的模型名（GPT-Live 写 o5-adapter.liveModel，如 gpt-live-1；Gemini Live / Qwen-Omni Realtime 写 providerModel）；O5 条目没有。 */
  model: z.string().max(80).optional(),
  /** 前台第三方服务商的音色（GPT-Live 写 o5-adapter.liveVoice，如 marin；Gemini Live / Qwen-Omni Realtime 写 providerVoice）；O5 条目没有。 */
  voice: z.string().max(80).optional(),
  note: z.string().max(200).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  /** 最近一次「使用」的时间（设置页 / 开始页列表按它排序；老条目没有）。必须声明在这里：core 嵌的是本 schema，没声明会被静默剥掉。 */
  lastUsedAt: z.number().optional(),
});

export const savedBrainModelSchema = z.object({
  /** 前端生成，如 `bm_${随机}`。 */
  id: z.string().min(1).max(64),
  /** 显示名。 */
  label: z.string().min(1).max(80),
  /** 前端服务商预设 id：custom / anthropic / openai / dashscope / deepseek / zhipu / moonshot / ollama…。 */
  provider: z.string().min(1).max(32),
  endpoint: z.string().min(1),
  model: z.string().min(1),
  /** 明文（本地单机库；导出脱敏）。 */
  apiKey: z.string().optional(),
  note: z.string().max(200).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  /** 最近一次「使用」的时间（设置页 / 开始页列表按它排序；老条目没有）。必须声明在这里：core 嵌的是本 schema，没声明会被静默剥掉。 */
  lastUsedAt: z.number().optional(),
});

export type SavedVoiceEndpoint = z.infer<typeof savedVoiceEndpointSchema>;
export type SavedBrainModel = z.infer<typeof savedBrainModelSchema>;
