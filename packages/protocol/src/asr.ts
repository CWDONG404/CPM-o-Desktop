/**
 * 语音转写（ASR）共享类型：两种转写方式 + 本机自启（sherpa-onnx 离线识别）的模型 / 引擎状态 + admin 网关。
 *
 * - 转写方式（asr.provider）：local = 本机自启（离线模型，首次使用时自动下载，无需 Key）；
 *   remote = 配置的外部服务地址（asr.remoteProvider 选 openai-compatible / dashscope / dashscope-ws / custom-http）。
 * - 两遍式（本机方式，asr.streaming）：说话期间流式小模型出临时字（transcript.partial），收段后离线模型定稿替换。
 * - AsrGateway：admin-server 只依赖本接口（实现见 @cpmo/core plugins/asr，与 PerceptionGateway 同一模式）；
 *   模型下载 / 删除、状态卡、就绪体检都走它。
 */
import type { ModelDownloadFailureKind } from './model-download';

/** 转写方式：local=本机自启（默认）/ remote=配置的外部服务。 */
export const ASR_PROVIDERS = ['local', 'remote'] as const;
export type AsrProvider = (typeof ASR_PROVIDERS)[number];

/** 外部服务的协议（即 remote 下的档位）。custom-http：自定义 HTTP 转写（POST {endpoint}/api/v1/asr/transcriptions，multipart 字段 audio，Bearer Key）。 */
export const ASR_REMOTE_PROVIDERS = ['openai-compatible', 'dashscope', 'dashscope-ws', 'custom-http'] as const;
export type AsrRemoteProvider = (typeof ASR_REMOTE_PROVIDERS)[number];

/** 本机模型（目录名、文件清单与 SHA256 见 core plugins/asr/local-models.ts）。 */
export const ASR_LOCAL_MODEL_IDS = ['sensevoice-small', 'paraformer-zh-small'] as const;
export type AsrLocalModelId = (typeof ASR_LOCAL_MODEL_IDS)[number];

/** 设置项 asr.localModel 的取值：auto = 按本机内存挑（≤8GB 用 Paraformer，其余 SenseVoice）。 */
export const ASR_LOCAL_MODEL_CHOICES = ['auto', ...ASR_LOCAL_MODEL_IDS] as const;
export type AsrLocalModelChoice = (typeof ASR_LOCAL_MODEL_CHOICES)[number];

/**
 * 本机 SenseVoice 的识别语种（asr.localLanguage；Paraformer 只认中英、不受影响）：zh = 按中文识别（默认，中英混说照常出英文）；
 * auto = 让模型自己判语种（短句容易被误判成日语 / 粤语）；其余为指定语种。
 */
export const ASR_LOCAL_LANGUAGES = ['zh', 'auto', 'en', 'yue', 'ja', 'ko'] as const;
export type AsrLocalLanguage = (typeof ASR_LOCAL_LANGUAGES)[number];

/** 流式模型（两遍式的第一遍：说话期间出临时字；定稿仍由上面的离线模型出）。 */
export const ASR_STREAMING_MODEL_IDS = ['zipformer-ctc-small-zh'] as const;
export type AsrStreamingModelId = (typeof ASR_STREAMING_MODEL_IDS)[number];

/** 所有可下载的本机模型（离线 + 流式；下载 / 删除接口认这些 id）。 */
export type AsrModelId = AsrLocalModelId | AsrStreamingModelId;

/** 模型下载状态：idle 未在下载 / downloading 下载中 / verifying 校验中 / error 失败（可重试，已下载部分保留续传）。 */
export type AsrModelDownloadPhase = 'idle' | 'downloading' | 'verifying' | 'error';

export interface AsrModelDownloadState {
  phase: AsrModelDownloadPhase;
  /** 已落盘字节（含续传前已有的部分）。 */
  receivedBytes: number;
  /** 全部文件的总字节。 */
  totalBytes: number;
  /** 当前下载源主机名（如 hf-mirror.com）。 */
  source?: string;
  /** 最近一秒级窗口的下载速度（字节/秒）。 */
  bytesPerSecond?: number;
  /** phase=error 时的中文原文（面向排查：带源主机名、字节数、底层错误码）。 */
  error?: string;
  /** phase=error 时的失败大类（机器码）：界面据此渲染本地化的指路文案，别去解析 error 原文。 */
  errorKind?: ModelDownloadFailureKind;
  /** 正在限速（字节/秒）：有语音会话进行时后台下载让路，不跟会话抢带宽；没限速时不出现。 */
  limitBytesPerSecond?: number;
  startedAt?: number;
  updatedAt?: number;
}

export interface AsrLocalModelInfo {
  id: AsrModelId;
  /** 展示名（含版本）。 */
  label: string;
  /** 上游出处（模型仓库 + 版本）。 */
  origin: string;
  /** 下载体积（字节，全部文件之和）。 */
  sizeBytes: number;
  /** 加载后常驻内存估算（MB，M5 实测）。 */
  residentMb: number;
  /** 是否自带标点与数字规整。 */
  punctuation: boolean;
  /** 支持的语种（一句话）。 */
  languages: string;
  /** 文件齐备（体积一致；SHA256 在下载时已校验）。 */
  installed: boolean;
  /** 模型目录（<数据根>/models/asr/<目录名> 或 asr.modelsDir/<目录名>）。 */
  dir: string;
  download: AsrModelDownloadState;
}

/** 单个模型文件的校验结果状态：ok 完整 / missing 缺文件 / size 体积不符 / sha256 哈希不符。 */
export type AsrModelVerifyFileState = 'ok' | 'missing' | 'size' | 'sha256';

export interface AsrModelVerifyFile {
  rel: string;
  path: string;
  expectedSize: number;
  expectedSha256: string;
  /** 盘上实际体积 / 实际 SHA256（缺文件时没有；体积不符时不计算哈希）。 */
  size?: number;
  sha256?: string;
  state: AsrModelVerifyFileState;
}

/** 按需校验（POST /asr/models/:id/verify）：逐文件核对体积与 SHA256。 */
export interface AsrModelVerifyResult {
  id: AsrModelId;
  ok: boolean;
  dir: string;
  files: AsrModelVerifyFile[];
}

/** 本机识别引擎状态：idle 未加载（按需加载）/ loading 加载中 / ready 已加载常驻 / failed 不可用（detail 给原因）。 */
export type AsrEngineState = 'idle' | 'loading' | 'ready' | 'failed';

export interface AsrEngineStatus {
  state: AsrEngineState;
  /** 已加载（或正在加载）的模型。 */
  modelId?: AsrLocalModelId;
  /** 失败原因 / 附加说明。 */
  detail?: string;
  /** 排队中（含在途）的转写条数。 */
  queueLength: number;
  /** 最近一次模型加载耗时（ms）。 */
  loadMs?: number;
  /** 最近一次转写：音频时长与解码耗时（ms）。 */
  lastAudioMs?: number;
  lastDecodeMs?: number;
  /** 空闲多久后释放模型（分钟；0 = 不自动释放）。 */
  idleReleaseMinutes: number;
}

/** 外部转写失败的大类（界面按类出文案，原始报错另给）。 */
export type AsrRemoteFailureKind = 'config' | 'auth' | 'timeout' | 'unreachable' | 'protocol' | 'other';

/** 外部转写的运行状况（进程内统计，重启清零；失败同时记进流水账 asr.remote.failed）。 */
export interface AsrRemoteHealth {
  /** 最近一次外部转写失败：时间、大类、原始报错（可直接展示）。 */
  lastFailure?: { at: number; kind: AsrRemoteFailureKind; error: string };
  /** 最近一次外部转写成功（拿到结果，含服务端判定的「无可识别语音」）的时间。 */
  lastSuccessAt?: number;
  /** 连续失败段数（成功一次清零）。 */
  consecutiveFailures: number;
  /** 本次启动以来失败 / 成功的段数。 */
  failures: number;
  successes: number;
  /** 外部失败时改用本机模型转写的开关（asr.remoteFallbackLocal）。 */
  fallbackEnabled: boolean;
  /** 现在能否回退：开关开着且本机模型已下载（回退不会触发下载）。 */
  fallbackReady: boolean;
  /** 本次启动以来改用本机转写的段数与最近一次时间。 */
  fallbacks: number;
  lastFallbackAt?: number;
}

/** 边说边出字（两遍式流式转写）的状态。 */
export interface AsrStreamingStatus {
  /** 开关 asr.streaming（只在本机方式下生效；外部方式不做流式）。 */
  enabled: boolean;
  /** 现在会不会出临时字：开关开着 + 本机方式 + 流式模型与离线模型都已下载 + 流式识别线程没失败。 */
  active: boolean;
  /** 流式模型（体积 / 是否齐备 / 下载进度）。 */
  model: AsrLocalModelInfo;
  /** 流式识别线程：idle 未加载 / loading / ready / failed（detail 给原因）；streams = 正在出字的段数。 */
  engine: { state: AsrEngineState; detail?: string; streams: number; loadMs?: number };
}

export interface AsrStatus {
  enabled: boolean;
  provider: AsrProvider;
  /** 边说边出字（本机方式）。 */
  streaming: AsrStreamingStatus;
  /** 本机方式开着而模型缺失时是否在后台自动下载（进程级开关：桌面 / 开发服务默认开，测试与脚本经 CPM_ASR_AUTO_DOWNLOAD=0 关）。 */
  autoDownload: boolean;
  /** 外部服务转写的运行状况（provider=remote 时才有意义）。 */
  remote: AsrRemoteHealth;
  /** 设置项取值（auto 或具体模型）。 */
  localModel: AsrLocalModelChoice;
  /** 实际使用的模型（auto 已按内存解析）。 */
  effectiveModelId: AsrLocalModelId;
  /** auto 会选哪个（设置页提示用）。 */
  autoModelId: AsrLocalModelId;
  /** 本机物理内存（字节）。 */
  totalMemoryBytes: number;
  /** 解码线程数（已按 CPU 核数钳制）。 */
  threads: number;
  /** 模型根目录（<数据根>/models/asr）。 */
  modelsRoot: string;
  models: AsrLocalModelInfo[];
  engine: AsrEngineStatus;
}

/** admin-server 语音转写网关（gateway 模式；实现见 @cpmo/core plugins/asr）。 */
export interface AsrGateway {
  status(): AsrStatus;
  /** 开始（或续传）下载；force=true 先删掉已有文件再下（「重新下载」）。已在下载时原样返回当前状态。未知模型抛 Error（路由折叠为 400）。 */
  downloadModel(id: string, options?: { force?: boolean }): AsrStatus;
  /** 删除模型文件（在下载就先取消；正在用它的引擎先退役）。未知模型抛 Error。 */
  deleteModel(id: string): Promise<AsrStatus>;
  /** 核验盘上模型文件（体积 + SHA256，不下载不删除）。未知模型抛 Error。 */
  verifyModel(id: string): Promise<AsrModelVerifyResult>;
}
