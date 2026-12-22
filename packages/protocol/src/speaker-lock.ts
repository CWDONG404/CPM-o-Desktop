/**
 * 声纹锁（speakerLock）运行状态与默认模型（GET /speaker-lock/status、设置 › 对话 › 声纹锁 的模型卡、就绪体检用）。
 *
 * - 默认模型只有一个：3D-Speaker CAM++（sherpa-onnx 导出，中文 16kHz，192 维，约 27MB）；
 *   「模型目录」留空 = 自动目录 <数据根>/models/speaker/<模型名>/model.onnx。
 * - 安装包不带模型。口径：mode 从 off 切到 observe / enforce（用户明确开启）且模型缺失、目录是自动目录时，后台自动下载一次；
 *   启动时 mode 已非 off 且缺模型也自动下一次；默认 mode=off 时绝不下载。自动下载失败不自动重试，等用户在模型卡上点「重试」。
 * - 自定义模型目录 = 文件由用户自己管：不自动下载、不经界面下载 / 删除（接口回明确报错）。
 * - 模型没就绪时 observe / enforce 都静默降级为不拦截；effective 如实反映「现在到底有没有在过滤」。
 */
import type { ModelDownloadFailureKind } from './model-download';

/** 工作模式：off = 关闭；observe = 只打分记日志；enforce = 真拦截。 */
export const SPEAKER_LOCK_MODES = ['off', 'observe', 'enforce'] as const;
export type SpeakerLockMode = (typeof SPEAKER_LOCK_MODES)[number];

/** 模型文件状态：未下载 / 下载中（含校验）/ 上次下载失败 / 文件体积不符（不完整或被改过）/ 已就绪。 */
export type SpeakerLockModelState = 'missing' | 'downloading' | 'failed' | 'sizeMismatch' | 'installed';

/** 下载状态（与 EmbeddingModelDownloadState 同结构，多一个会话中限速）。 */
export type SpeakerLockModelDownloadPhase = 'idle' | 'downloading' | 'verifying' | 'error';

export interface SpeakerLockModelDownloadState {
  phase: SpeakerLockModelDownloadPhase;
  receivedBytes: number;
  totalBytes: number;
  /** 当前下载源主机名。 */
  source?: string;
  bytesPerSecond?: number;
  /** 有语音会话进行时的限速（字节/秒）；没限速时不出现。 */
  limitBytesPerSecond?: number;
  /** phase=error 时的中文原文（面向排查）。 */
  error?: string;
  /** phase=error 时的失败大类（机器码）：模型卡据此渲染本地化指路文案，别去解析 error 原文。 */
  errorKind?: ModelDownloadFailureKind;
  startedAt?: number;
  updatedAt?: number;
}

/** 默认模型信息 + 盘上状态。 */
export interface SpeakerLockModelInfo {
  /** 模型标识（上游模型名）。 */
  id: string;
  /** 显示名（「3D-Speaker CAM++」）。 */
  label: string;
  /** 下载体积（字节）。 */
  sizeBytes: number;
  /** 嵌入维度（192）。 */
  dim: number;
  /** 采样率（16000）。 */
  sampleRateHz: number;
  /** 训练语种（BCP-47，「zh-CN」）。 */
  language: string;
  /** 实际读取的模型文件路径。 */
  path: string;
  /** 模型目录根（自动 = <数据根>/models/speaker；自定义 = 配置的 modelsDir）。 */
  modelsDir: string;
  /** 用户配置了自定义模型目录（文件自己管：不自动下载、不经界面下载 / 删除）。 */
  customDir: boolean;
  state: SpeakerLockModelState;
  /** 盘上文件体积（文件存在时；sizeMismatch 时与 sizeBytes 不同）。 */
  fileBytes?: number;
  download: SpeakerLockModelDownloadState;
}

/** 声纹引擎（worker 线程）状态。 */
export interface SpeakerLockEngineStatus {
  state: 'idle' | 'loading' | 'ready' | 'failed';
  detail?: string;
  loadMs?: number;
  dim?: number;
  lastComputeMs?: number;
}

/**
 * 账号级声纹（用户在设置页主动录一段音频注册）：注册后持久化到数据目录，所有新会话一建门就冻结为主人声纹，
 * 开场即可信——不再靠「会话首句谁先说够 2s 谁是主人」的隐式注册（易被旁人占据、预热期污染中心向量）。
 */
export interface SpeakerLockVoiceprintInfo {
  /** 是否已录入账号声纹。 */
  enrolled: boolean;
  /** 录入音频的有效时长（秒）；未录入为 0。 */
  enrolledSec: number;
  /** 声纹维度（= 模型 dim，录入时记下；维度与当前模型不符时视为失效）。 */
  dim: number;
  /** 录入时间戳（ms）；未录入为 0。 */
  updatedAt: number;
}

export interface SpeakerLockStatus {
  /** 插件级开关（speakerLock.enabled）。 */
  enabled: boolean;
  mode: SpeakerLockMode;
  /** 实际在生效：插件启用 + mode≠off + 模型就绪 + 引擎没失败（false 时不拦截、不打分）。 */
  effective: boolean;
  /** 不生效的原因（effective=true 时缺席）。 */
  unavailable?: string;
  model: SpeakerLockModelInfo;
  /** = model.path（旧字段，保留兼容）。 */
  modelPath: string;
  /** = model.state === 'installed'（旧字段，保留兼容）。 */
  modelInstalled: boolean;
  engine: SpeakerLockEngineStatus;
  /** 账号级声纹录入状态（设置页「录入我的声纹」）。 */
  voiceprint: SpeakerLockVoiceprintInfo;
  /** 持有声纹门的会话数。 */
  activeSessions: number;
  /** 进程级允许自动下载（CPM_SPEAKER_LOCK_AUTO_DOWNLOAD=0 时关）。 */
  autoDownload: boolean;
}

/** admin-server 声纹锁网关（路由 / 体检用）。 */
export interface SpeakerLockGateway {
  status(): SpeakerLockStatus;
  /** 开始（或续传）下载默认模型；幂等（正在下载再调不重复起）；force=true 先删再下。自定义目录抛错。 */
  downloadModel(options?: { force?: boolean }): SpeakerLockStatus;
  /** 删除自动目录下的模型（正在下载先取消、引擎先卸下）；自定义目录抛错、不删。 */
  deleteModel(): Promise<SpeakerLockStatus>;
  /**
   * 录入账号级声纹：从一段 PCM16（s16le 16kHz mono）提取嵌入、持久化、并立即种入所有在跑 / 之后的会话门。
   * 模型未就绪 / 音频太短 / 提取失败抛错（文案由调用方透出）。
   */
  enrollVoiceprint(pcm16: Uint8Array, durationSec: number): Promise<SpeakerLockStatus>;
  /** 清除账号级声纹（删持久化文件、从在跑会话门撤下冻结向量）。 */
  clearVoiceprint(): SpeakerLockStatus;
}
