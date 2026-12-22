/**
 * 音色库（设置 › 音色、开始页「音色」快捷选择）。
 *
 * 背景：O5 semantic-v4 的音色由 session.init 里的参考音频决定——system.segments 里的 audio 段（sysalign 布局才有）与
 * tts_prompt_audio 两处要一起换；semantic-v3 / realtime-plain 的参考音频是部署服务器上的路径、gpt-live 有自己的音色名，
 * 音色库只对 semantic-v4 生效。
 *
 * - 解码转换只在服务端（前端上传原文件字节，不用 WebAudio 解码）：WAV 自己解，其它格式交 macOS afconvert，其次 ffmpeg；
 *   首尾静音也在服务端剪（某侧超过 VOICE_TRIM_MIN_SEC=1 秒才剪，剪完留 VOICE_TRIM_PAD_SEC=0.5 秒）。
 * - 存储：<数据根>/voices/<sha256>.wav（统一 16 kHz 单声道 PCM16 WAV，sha256 = 文件整体字节；服务端开会话时原字节上传，
 *   模型在 session.created 的 resume.tts_prompt_audio_sha256 回报同一个值）+ SQLite 表 voices（名字 / 来源 / 时长 / 时间）。
 * - 预置音色：7 个随包音色（builtin:<文件名>：「默认 · 温柔女声」= builtin:ref_minicpm_signature_fix.wav，另有中文女 2 / 中文男 2 /
 *   英式女 1 / 英式男 1，来自 AISHELL-3（Apache-2.0）与 Common Voice（CC0））排在库的最前面，可试听、可选用，不可改名、不可删；
 *   用户导入 / 录制的排在后面，可改名、可删。没选过音色 = 跟随模型设置（行为不变）。
 * - 选用：配置键 o5-adapter.voice —— 空串 = 跟随模型设置（照旧用 systemRefAudioPath / ttsPromptAudioPath）；否则是库里的音色 id。
 *   生效规则（core o5-adapter）：semantic-v4 且生成音频时，用选中音色替换 tts_prompt_audio；system 参考音频只在模型设置本来就带
 *   参考音频段时替换（task_only 布局不加）。会话开始时定下，本场会话之后的每一代连接（会话切换 / 预热交接 / 中途换媒体模式）都沿用。
 * - 核对：v4 session.created 回报的 sha256 与发出去的不一致 / 没回报 → session.state.voice.check（replaced / unreported），
 *   界面提示 + wire note，不假装成功。
 *
 * REST（admin-server，ApiResponse 壳；错误 msg 按 Accept-Language 出中文 / 英文）：
 * - GET    /voices              音色列表（随包在前，其余按创建时间新→旧）→ VoiceInfo[]
 * - POST   /voices/check        预检（body VoiceCheckRequest：audio = 原文件字节的 base64）→ VoiceCheckResult，不存
 * - POST   /voices              新增（body VoiceCreateRequest：audio = 原文件字节的 base64，任意常见格式，服务端转换）→ VoiceCreateResult；
 *                               同一段声音（转换后字节相同）已在库里时不重复存，回那一条 + duplicate=true
 * - PATCH  /voices/:id          改名（body { name }）→ VoiceInfo；随包音色 400
 * - DELETE /voices/:id          删除 → { id }；随包音色 400、正在使用（= o5-adapter.voice）409
 * - GET    /voices/:id/audio    试听（audio/wav，支持 Range）
 * :id 里随包音色带冒号，路径里按 encodeURIComponent 编码。
 */
import { z } from 'zod';

/** 选用音色的配置键（o5-adapter 面）。 */
export const VOICE_CONFIG_NAMESPACE = 'o5-adapter';
export const VOICE_CONFIG_KEY = 'voice';
/** o5-adapter.voice 的「跟随模型设置」取值。 */
export const VOICE_FOLLOW_MODEL = '';
/** 随包音色 id 前缀（= core init-audio 的 BUILTIN_AUDIO_PREFIX，id 本身就是可直接用的 builtin: 取值）。 */
export const VOICE_BUILTIN_PREFIX = 'builtin:';
/** 默认音色「默认 · 温柔女声」（随包训练参考音频，16k 单声道 6.0 秒；预置音色 o5-signature）。 */
export const VOICE_DEFAULT_ID = 'builtin:ref_minicpm_signature_fix.wav';
/** 用户音色 id：v_ + 文件 sha256 前 16 位十六进制。 */
export const VOICE_USER_ID_PATTERN = /^v_[0-9a-f]{16}$/;
/** 时长上下限（秒，与 core init-audio 的 INIT_AUDIO_MAX_DURATION_SEC 同口径）。 */
export const VOICE_MIN_DURATION_SEC = 1;
export const VOICE_MAX_DURATION_SEC = 60;
/** 有声部分（20ms 一帧、能量 ≥ VOICE_VOICED_THRESHOLD_DB 的帧）至少这么长，否则按「几乎是静音」拒绝。 */
export const VOICE_MIN_VOICED_SEC = 1;
export const VOICE_VOICED_THRESHOLD_DB = -45;
/** 能量统计的帧长（毫秒）。 */
export const VOICE_FRAME_MS = 20;
/** 名字上限（字符）。 */
export const VOICE_NAME_MAX = 40;
/** 上传的原文件字节上限（base64 解码后；原样上传 mp3 / m4a / wav，60 秒 48k 双声道 PCM16 WAV ≈ 11 MB）。 */
export const VOICE_UPLOAD_MAX_BYTES = 12 * 1024 * 1024;
/**
 * 修剪首尾静音：某一侧静音超过这么久才剪（秒），剪完那一侧留 VOICE_TRIM_PAD_SEC。阈值取 1 秒：正常录好的参考音频首尾本来就有零点几秒
 * 静音（随包训练参考音频开头 0.38 秒），不动它们、原字节保留；只剪「点了录音过一会儿才开口 / 说完过一会儿才点停」那种长空白。
 */
export const VOICE_TRIM_MIN_SEC = 1;
export const VOICE_TRIM_PAD_SEC = 0.5;
/** 录一段的建议时长（秒）。 */
export const VOICE_RECORD_SUGGESTED_SEC = [6, 10] as const;

export const VOICE_SOURCES = ['builtin', 'import', 'record'] as const;
export type VoiceSource = (typeof VOICE_SOURCES)[number];

/** 音色库能生效的方言（只有 semantic-v4 读本机参考音频）。 */
export const VOICE_DIALECTS = ['semantic-v4', 'semantic-v5'] as const;

/** 预置音色（随包，7 个：中文女 3 / 中文男 2 / 英式女 1 / 英式男 1）的键：前端按它出各语言的名字。 */
export const VOICE_PRESET_KEYS = ['o5-signature', 'zh-female-bright', 'zh-female-calm', 'zh-male-young', 'zh-male-deep', 'en-female', 'en-male'] as const;
export type VoicePresetKey = (typeof VOICE_PRESET_KEYS)[number];
export const VOICE_PRESET_GENDERS = ['female', 'male'] as const;
export type VoicePresetGender = (typeof VOICE_PRESET_GENDERS)[number];

/** 预置音色的说明（VoiceInfo.preset；只有随包预置音色有）。 */
export interface VoicePresetInfo {
  key: VoicePresetKey;
  gender: VoicePresetGender;
  /** 说话语种（BCP 47：zh-CN / en-GB）。 */
  language: string;
  /** 「默认 · 温柔女声」（= VOICE_DEFAULT_ID）为 true：界面标「默认」。 */
  isDefault: boolean;
  /** 来源（专有名词，各语言通用，如「AISHELL-3 (OpenSLR 93), speaker SSB0057」）；界面小字展示，Apache-2.0 素材需保留署名。 */
  source: string;
  /** 许可（SPDX：Apache-2.0 / CC0-1.0；项目自有的为空串）。 */
  license: string;
  sourceUrl?: string;
}

export interface VoiceInfo {
  id: string;
  /** 显示名（预置音色是服务端的中文名，前端按 preset.key 换成当前语言）。 */
  name: string;
  source: VoiceSource;
  /** 随包音色（含 7 个预置音色）：不可改名、不可删。 */
  builtin: boolean;
  /** 预置音色才有：性别 / 语种 / 是否默认 / 来源与许可。 */
  preset?: VoicePresetInfo;
  /** 时长（秒，保留一位小数）。 */
  durationSec: number;
  /** 存储文件的 sha256（排障 / 对账用，界面不显示）。 */
  sha256: string;
  /** 创建 / 更新时间（ms；随包音色为 0）。 */
  createdAt: number;
  updatedAt: number;
}

export const voiceNameSchema = z.string().trim().min(1).max(VOICE_NAME_MAX);

/**
 * 新增音色：audio = 原文件整体字节的 base64（任意常见格式：wav / mp3 / m4a / aac / flac / ogg / caf / aiff…；录一段 = 前端用会话同款采集管线
 * 拼好的 16k PCM16 WAV）。**解码转换全在服务端**（core voice-library：WAV 自己解，其它格式交 macOS afconvert，其次 ffmpeg），
 * 前端不做 WebAudio 解码（桌面壳 / 各家 WebView 的解码不可靠）。filename 只当格式提示。
 */
export const voiceCreateRequestSchema = z.object({
  name: voiceNameSchema,
  source: z.enum(['import', 'record']),
  audio: z.string().min(1),
  filename: z.string().max(255).optional(),
});
export type VoiceCreateRequest = z.infer<typeof voiceCreateRequestSchema>;

/** POST /voices/check：同样转换 + 修剪 + 校验，但不存（导入 / 录音的「先试听再保存」预检）。 */
export const voiceCheckRequestSchema = z.object({
  audio: z.string().min(1),
  filename: z.string().max(255).optional(),
});
export type VoiceCheckRequest = z.infer<typeof voiceCheckRequestSchema>;

export interface VoiceCheckResult {
  /** 修剪后的时长（秒，一位小数；存进库的就是这么长）。 */
  durationSec: number;
  /** 有声部分时长（秒）。 */
  voicedSec: number;
  /** 剪掉的首尾静音合计（秒；0 = 没剪）。 */
  trimmedSec: number;
  /** 源文件格式描述（排障用，界面不显示）。 */
  sourceFormat: string;
}

export const voiceRenameRequestSchema = z.object({ name: voiceNameSchema });
export type VoiceRenameRequest = z.infer<typeof voiceRenameRequestSchema>;

export interface VoiceCreateResult {
  voice: VoiceInfo;
  /** 同一段声音已在库里：没有新存，voice 是已有的那一条（名字不改）。 */
  duplicate: boolean;
}

/**
 * 音色库拒绝的原因（core VoiceLibraryError.reason；admin-server 按它出中 / 英文案、定 HTTP 状态）：
 * invalid_audio=读不出来（文件坏了 / 不是音频）；unsupported_format=这台机器转不了这种格式（没有 afconvert / ffmpeg 能解的）；too_short / too_long=时长越界；silent=几乎没有声音；too_large=上传太大；
 * bad_name=名字为空 / 太长；not_found=没有这个音色；builtin=随包音色不能改名 / 删除；in_use=正在使用的音色不能删。
 */
export const VOICE_ERROR_REASONS = ['invalid_audio', 'unsupported_format', 'too_short', 'too_long', 'silent', 'too_large', 'bad_name', 'not_found', 'builtin', 'in_use'] as const;
export type VoiceErrorReason = (typeof VOICE_ERROR_REASONS)[number];

/** core → admin-server 的音色库网关（createVoiceLibraryGateway）。失败抛带 reason 的错误（见 isVoiceLibraryError）。 */
export interface VoiceLibraryGateway {
  list(): VoiceInfo[];
  /** 转换要起子进程（afconvert / ffmpeg），异步。 */
  create(request: VoiceCreateRequest): Promise<VoiceCreateResult>;
  check(request: VoiceCheckRequest): Promise<VoiceCheckResult>;
  rename(id: string, name: string): VoiceInfo;
  remove(id: string): void;
  /** 试听文件的本机绝对路径（没有这个音色 = undefined）。 */
  audioFile(id: string): string | undefined;
}

/** 网关抛出的错误形状（core VoiceLibraryError：message = 中文原因，reason + 数值参数供 admin-server 本地化）。 */
export interface VoiceLibraryErrorShape {
  /** 恒为 'VoiceLibraryError'。 */
  name: string;
  message: string;
  reason: VoiceErrorReason;
  /** 原因里的数值（实测时长 / 有声时长 / 字节数等），本地化时拼进文案。 */
  detail?: { durationSec?: number; voicedSec?: number; bytes?: number; format?: string; filename?: string };
}

export function isVoiceLibraryError(error: unknown): error is VoiceLibraryErrorShape {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'VoiceLibraryError' &&
    typeof (error as { reason?: unknown }).reason === 'string'
  );
}

/**
 * 本场会话的音色（session.state.voice；只有 semantic-v4 会话带）：
 * - id：会话开始时定下的 o5-adapter.voice（'' = 跟随模型设置）；name / builtin：随包 / 库里的音色才有。
 * - check：模型服务在 session.created 里回报的参考音频与发出去的对不对得上——ok 对上；replaced 对不上（服务端换掉了，
 *   例如网关配方没放行自定义音色）；unreported 服务端没回报（选了音色时才报，跟随模型设置时只记 wire note）。
 *   还没回报 / 不需要核对（没生成音频）时缺省。
 * - actual：replaced 时服务端实际用的音色（能认出来才带：库里的某个音色，或随包默认音色）。
 */
export const SESSION_VOICE_CHECKS = ['ok', 'replaced', 'unreported'] as const;
export type SessionVoiceCheck = (typeof SESSION_VOICE_CHECKS)[number];

export const sessionVoiceStateSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  builtin: z.boolean().optional(),
  check: z.enum(SESSION_VOICE_CHECKS).optional(),
  actual: z.object({ id: z.string(), name: z.string(), builtin: z.boolean() }).optional(),
});
export type SessionVoiceState = z.infer<typeof sessionVoiceStateSchema>;
