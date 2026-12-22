/**
 * 对话录音共享类型（仿 Go 版服务端 VoiceUtterance：会话内逐段音频 + 文字观测）。
 *
 * - UtteranceItem：utterances 表行的查询形态（SessionsPage「对话」tab 数据源）；
 * - RecordingGateway：core recording 插件经 gateway 注入 admin-server
 *   （同 InteractionBridgeGateway 模式）——列表查询 + 音频文件路径解析
 *   （路径解析在 core 侧校验，admin-server 只负责流式回吐）。
 */

/** 说话方（user=上行 16kHz；assistant=下行口播 24kHz）。 */
export const UTTERANCE_ROLES = ['user', 'assistant'] as const;
export type UtteranceRole = (typeof UTTERANCE_ROLES)[number];

/**
 * 文字来源：model=模型侧转写（助手 turn 的 transcript.delta 拼接）；
 * asr=ASR 插件异步回填（用户段收段后转写）；none=无文字（ASR 未启用/失败降级）。
 */
export const UTTERANCE_TEXT_SOURCES = ['model', 'asr', 'none'] as const;
export type UtteranceTextSource = (typeof UTTERANCE_TEXT_SOURCES)[number];

export interface UtteranceItem {
  id: string;
  sessionId: string;
  role: UtteranceRole;
  /** 段起始墙钟（ms epoch）。 */
  startedAt: number;
  /** 音频时长（ms，按 PCM16 字节数/采样率推算；纯文字段为 0）。 */
  durationMs: number;
  text: string;
  textSource: UtteranceTextSource;
  /** 段起止时的 unit 序号（无法归属时为 null）。 */
  unitFrom: number | null;
  unitTo: number | null;
  /**
   * 助手段所属的口播回合号（交互桥 assistantTurn，与 audio.out / transcript.delta 的 turn 同一个数）。
   * 一个回合通常一行；回合进行中用户开口会切成前后两行（同一个回合号）。用户段、老库的行为 null；老服务端不带此字段。
   */
  turn?: number | null;
  /** 是否有音频文件可播（GET /api/v1/recordings/:id.wav）。 */
  hasAudio: boolean;
  /** WAV 采样率（user 16000 / assistant 24000）。 */
  sampleRate: number;
}

/** admin-server 面向录音库的网关（由 @cpmo/core recording 插件实现并注入）。 */
export interface RecordingGateway {
  /** 会话内 utterance 列表（时间升序）。 */
  listUtterances(sessionId: string): UtteranceItem[];
  /**
   * utterance 音频文件绝对路径（防穿越：core 侧校验解析结果必须落在
   * recordings 根目录内且文件存在；无音频/不存在返回 undefined）。
   */
  audioFilePath(uttId: string): string | undefined;
  /** Label-aware WAV delivery; optional for compatibility with older gateway providers. */
  audioFileBytes?(uttId: string): Uint8Array | undefined;
}
