import { z } from 'zod';

/** 原文来源区间：[start, end)，单位 UTF-16；recordId 属于 session_transcript。 */
export const foregroundMemorySourceSchema = z.object({
  recordId: z.number().int().positive(),
  start: z.number().int().nonnegative(),
  end: z.number().int().positive(),
}).strict().refine((source) => source.end > source.start);

/**
 * 事件关联的多模态素材：photo=照片库 id（ph_…）/ utterance=录音段 id（utterances 表，WAV）。
 * 由 CPM-o Desktop 按事件 sources 所引转写行的 meta 推导，不由压缩模型填写。
 */
export const foregroundMemoryMediaRefSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('photo'), id: z.string().min(1).max(100) }).strict(),
  z.object({ type: z.literal('utterance'), id: z.string().min(1).max(100) }).strict(),
]);
export type ForegroundMemoryMediaRef = z.infer<typeof foregroundMemoryMediaRefSchema>;

export const foregroundMemoryEventSchema = z.object({
  id: z.string().min(1).max(100),
  kind: z.enum(['episode', 'fact', 'preference', 'decision', 'task', 'legacy']),
  title: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1),
  status: z.enum(['open', 'completed', 'superseded', 'unknown']),
  /** 对话中明确提及的事件时间；未知为 null，不使用写库时间冒充发生时间。 */
  time: z.string().trim().min(1).max(200).nullable(),
  participants: z.array(z.string().trim().min(1).max(100)).max(32),
  sources: z.array(foregroundMemorySourceSchema).max(256),
  /** 该事件包含来自旧版自由文本摘要、无法定位原文的内容。 */
  legacySource: z.boolean(),
  /** 关联的照片 / 录音段；没有多模态来源的事件缺省（旧事件 JSON 不变）。 */
  media: z.array(foregroundMemoryMediaRefSchema).max(64).optional(),
}).strict();
export type ForegroundMemoryEvent = z.infer<typeof foregroundMemoryEventSchema>;

export const foregroundMemoryChangesSchema = z.object({
  schemaVersion: z.literal(1),
  /** 本批原文的简短总览，后续压缩仅携带有限的历史总览。 */
  summary: z.string().trim().max(1000),
  /** id=null 新建；已有 id 更新。未出现的事件保持原样，空数组表示本批无新增记忆。 */
  events: z.array(foregroundMemoryEventSchema.extend({ id: z.string().min(1).max(100).nullable() })).max(128),
}).strict();
export type ForegroundMemoryChanges = z.infer<typeof foregroundMemoryChangesSchema>;

/**
 * 记忆事件（L1，memory_events 一张表，按记忆命名空间跨会话共享；v36 起前台对话事件与后台长期事件合表）。
 * 来源：transcript=语音对话原文（前台压缩）/ task=委派任务收尾提炼 / tool=任务模型调用 memory_l1_update / legacy-l1=从旧 L1 键值迁移。
 */
export const memoryEventSourceSchema = z.discriminatedUnion('type', [
  /** 语音对话原文区间（前台压缩写入）：sessionId 的 session_transcript 行 recordId，[start, end) UTF-16。 */
  z.object({
    type: z.literal('transcript'),
    sessionId: z.string().min(1).max(200),
    recordId: z.number().int().positive(),
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
  }).strict(),
  z.object({ type: z.literal('task'), taskId: z.string().min(1).max(100) }).strict(),
  z.object({ type: z.literal('tool'), taskId: z.string().min(1).max(100).optional() }).strict(),
  z.object({ type: z.literal('legacy-l1'), kind: z.string().min(1).max(40), key: z.string().min(1).max(200) }).strict(),
]);
export type MemoryEventSource = z.infer<typeof memoryEventSourceSchema>;

export const MEMORY_EVENT_KINDS = ['preference', 'fact', 'decision', 'task', 'episode'] as const;
export type MemoryEventKind = (typeof MEMORY_EVENT_KINDS)[number];

export const memoryEventSchema = z.object({
  id: z.string().min(1).max(100),
  kind: z.enum(MEMORY_EVENT_KINDS),
  title: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(8000),
  status: z.enum(['open', 'completed', 'superseded', 'unknown']),
  /** 明确提及的事件时间；未知为 null。 */
  time: z.string().trim().min(1).max(200).nullable(),
  /** 来源：对话原文区间（最多 256 条）+ 任务 / 工具 / 旧版来源（新→旧合并去重，最多 64 条）。 */
  sources: z.array(memoryEventSourceSchema).max(320),
  /** 参与者（对话事件）；没有则缺省。 */
  participants: z.array(z.string().trim().min(1).max(100)).max(32).optional(),
  /** 关联的照片 / 录音段（由对话原文行推导）；没有则缺省。 */
  media: z.array(foregroundMemoryMediaRefSchema).max(64).optional(),
  /** 含旧版自由文本摘要、无法定位原文的内容。 */
  legacySource: z.boolean().optional(),
}).strict();
export type MemoryEvent = z.infer<typeof memoryEventSchema>;

/** 长期记忆事件视图（记忆页 / 检索结果）。 */
export interface MemoryEventView extends MemoryEvent {
  /** 由哪次语音会话的对话压缩出（后台任务 / 工具写入的事件缺省）。 */
  sessionId?: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * 记忆中心共享类型（「记忆」页数据源；architecture.md §7 双层记忆 + §8 混合搜索）。
 *
 * admin-server 只依赖本文件的 MemoryGateway（由 @cpmo/core memory/search 插件实现并注入），
 * 与 ConfigGateway 同一模式。
 */

export interface MemoryL1EntryView {
  kind: string;
  key: string;
  value: string;
  updatedAt: number;
}

export interface MemoryL2EntryView {
  id: string;
  taskId: string | null;
  kind: string;
  title: string;
  /** 正文预览（截断；全文不下发——列表页不需要，防大 payload）。 */
  preview: string;
  createdAt: number;
}

/** 检索索引健康（覆盖率一眼可见，防"向量召回全灭"类静默故障）。 */
export interface MemoryIndexHealthView {
  /** 当前记忆命名空间（memory.namespace 配置）。 */
  namespace: string;
  /** memory_l2 总行数（全命名空间）。 */
  l2Total: number;
  /** FTS 索引行数（应等于 l2Total；差值 = 待回灌）。 */
  ftsRows: number;
  /** 向量索引行数（差值 = 缺向量待回灌，巡检每 10 分钟自动补）。 */
  vecRows: number;
  /** 向量路是否可用（embedding key 已配且端点未降级）。 */
  vectorEnabled: boolean;
  /** jieba 分词层是否可用（不可用时中文 BM25 召回受限）。 */
  segmenterEnabled: boolean;
}

export interface MemoryOverviewView {
  /** 旧 L1 键值（v35 起已迁入 events，只读保留）。 */
  l1: MemoryL1EntryView[];
  /** 长期记忆事件（当前命名空间，新→旧）。 */
  events: MemoryEventView[];
  l2: MemoryL2EntryView[];
  /** search 插件缺席时缺省。 */
  indexHealth?: MemoryIndexHealthView;
  /** 前台独立文本压缩：当前域最近 20 个会话的快照与执行状态。 */
  foreground?: ForegroundMemoryView[];
}

export interface ForegroundMemoryView {
  sessionId: string;
  namespace: string;
  version: number;
  /** 兼容旧读者的派生文本；存储和压缩输入以 events 为准。 */
  text: string;
  schemaVersion: 1;
  events: ForegroundMemoryEvent[];
  summaries: Array<{ version: number; summary: string; createdAt: number }>;
  /** 转写行 id + 行内 UTF-16 偏移；offset=0 表示该行已完整覆盖。 */
  cursor: { id: number; offset: number };
  closed: boolean;
  updatedAt: number;
  retryAt: number;
  failures: number;
  status: 'disabled' | 'unconfigured' | 'compressing' | 'retrying' | 'idle';
  lastError?: string;
}

/** 混合检索命中（FTS5 BM25 + 向量 KNN + RRF；score 为融合分）。 */
export interface MemorySearchHitView {
  id: string;
  title: string;
  /** 正文预览（截断）。 */
  preview: string;
  score: number;
  /** 与 L2 台账 join 的元信息（命中行不在最近列表时可能缺席）。 */
  kind?: string;
  taskId?: string | null;
  createdAt?: number;
}

export interface MemorySearchResult {
  query: string;
  hits: MemorySearchHitView[];
  /** 检索路降级说明（search 插件停用/无 embedding key 走 FTS-only 等）。 */
  notice?: string;
}

/** admin-server 面向记忆中心的网关。 */
/** 单条 L2 全文（GET /api/v1/memory/l2/:id；成果页详情 / 任务页产出）。 */
export interface MemoryL2DetailView extends MemoryL2EntryView {
  body: string;
  /** 正文字节数（UTF-8）。 */
  bytes: number;
}

export interface MemoryGateway {
  /** L1 全量 + L2 最近 N 条（GET /api/v1/memory）。 */
  overview(): MemoryOverviewView;
  /** 单条 L2 全文（当前命名空间内；不存在 undefined）。 */
  l2Detail(id: string): MemoryL2DetailView | undefined;
  /** 服务端混合检索（GET /api/v1/memory/search?q=&topK=&kind=）。 */
  search(query: string, topK?: number, kind?: string): Promise<MemorySearchResult>;
}
