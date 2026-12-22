/**
 * 大搜 / 本机 Embedding 共享类型。
 *
 * - search.provider = local | remote：local = CPM-o Desktop 启动后自动拉起本机 ONNX worker；
 *   remote = 用户自己配的 OpenAI 兼容 embedding 端点（原有逻辑）。
 * - 两档本机模型：small（multilingual-e5-small int8，129MB，384 维，默认档）/
 *   large（multilingual-e5-large q8，552MB，1024 维，手动下载）。
 *   两档都只在用户在设置页 / 安装引导里点了下载之后才下载——不自动下载；没装就是 FTS-only，不是错误。
 *   维度不同的模型之间切换时 memory_l2_vec（vec0 虚表维度固定）由 search 插件自动重建；
 *   重建时旧向量清空，由 search.reindexMissing 定时补齐。
 */
import type { ModelDownloadFailureKind } from './model-download';

/** Embedding 方式：local = 本机自启 ONNX worker；remote = 外部端点（原有）。 */
export const SEARCH_EMBEDDING_PROVIDERS = ['local', 'remote'] as const;
export type SearchEmbeddingProvider = (typeof SEARCH_EMBEDDING_PROVIDERS)[number];

/** 本机 Embedding 模型 ID。 */
export const EMBEDDING_LOCAL_MODEL_IDS = ['multilingual-e5-small', 'multilingual-e5-large'] as const;
export type EmbeddingLocalModelId = (typeof EMBEDDING_LOCAL_MODEL_IDS)[number];

/** 模型下载状态（与 asr.AsrModelDownloadState 同结构）。 */
export type EmbeddingModelDownloadPhase = 'idle' | 'downloading' | 'verifying' | 'error';

export interface EmbeddingModelDownloadState {
  phase: EmbeddingModelDownloadPhase;
  receivedBytes: number;
  totalBytes: number;
  source?: string;
  bytesPerSecond?: number;
  /** phase=error 时的中文原文（面向排查）。 */
  error?: string;
  /** phase=error 时的失败大类（机器码）：界面据此渲染本地化指路文案，别去解析 error 原文。 */
  errorKind?: ModelDownloadFailureKind;
  startedAt?: number;
  updatedAt?: number;
}

/** 本机模型信息（设置页 / 体检用）。 */
export interface EmbeddingLocalModelInfo {
  id: EmbeddingLocalModelId;
  label: string;
  /** 向量维度（384 或 1024）。 */
  dim: number;
  /** 下载体积（字节，全部文件合计）。 */
  sizeBytes: number;
  /** 加载后常驻内存估算（MB）。 */
  residentMb: number;
  /** 文件齐备（体积一致；SHA256 在下载时已校验）。 */
  installed: boolean;
  dir: string;
  download: EmbeddingModelDownloadState;
}

/** 本机 Embedding 引擎状态。 */
export type EmbeddingEngineState = 'idle' | 'loading' | 'ready' | 'failed';

export interface EmbeddingEngineStatus {
  state: EmbeddingEngineState;
  modelId?: EmbeddingLocalModelId;
  detail?: string;
  /** 最近一次加载耗时（ms）。 */
  loadMs?: number;
  /** 最近一次 embed 单条文本耗时（ms）。 */
  lastEmbedMs?: number;
}

/** search_memory 用的 provider / 模型 / 引擎完整状态（GET /search/embedding/status）。 */
export interface SearchEmbeddingStatus {
  provider: SearchEmbeddingProvider;
  /** 当前配置选中的本机模型。 */
  localModel: EmbeddingLocalModelId;
  /** 本机模型信息（两档）。 */
  models: EmbeddingLocalModelInfo[];
  engine: EmbeddingEngineStatus;
  /** 向量路是否可用（false = FTS-only 降级）。 */
  vectorEnabled: boolean;
  /** 本机模型目录根（设置页展示）。 */
  modelsRoot: string;
}

/** admin-server Embedding 网关（路由注册用）。 */
export interface SearchEmbeddingGateway {
  /** 当前状态（provider / 模型安装 / 引擎）。 */
  status(): SearchEmbeddingStatus;
  /** 开始（或续传）下载本机模型；force=true 先删再下。 */
  downloadModel(id: string, options?: { force?: boolean }): SearchEmbeddingStatus;
  /** 删除本机模型（正在下载先取消；正在用它的引擎先退役）。 */
  deleteModel(id: string): Promise<SearchEmbeddingStatus>;
}
