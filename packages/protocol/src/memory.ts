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
  l1: MemoryL1EntryView[];
  l2: MemoryL2EntryView[];
  /** search 插件缺席时缺省。 */
  indexHealth?: MemoryIndexHealthView;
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
