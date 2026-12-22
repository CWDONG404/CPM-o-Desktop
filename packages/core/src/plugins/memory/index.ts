/**
 * memory 插件 —— 记忆中心（architecture.md §7）。
 *
 * - 长期记忆事件（memory_events，v35 起取代 L1 键值）：偏好 / 事实 / 约定 / 待办 / 经历，按命名空间跨会话共享，
 *   可更新状态；buildLongTermMemory 渲染进语音模型任务段（每次 init，含首代），search_memory 可检索；
 * - L2 追加（memory_l2 表，jieba 预分词后同事务写 FTS5，向量经 search.indexEntry 异步入 sqlite-vec）；
 * - 旧 L1 键值（memory_l1）只读保留：v35 迁移已把它们转成事件，不再写入、不再注入。
 * 任务收尾自动提炼在 brain 插件（distillMemory：一次 LLM 调用产出 L2 大块 + 长期事件变更）。
 */
import { randomUUID } from 'node:crypto';
import { Context } from 'cordis';
import { z } from 'zod';
import type { MemoryEventSource, MemoryEventView, MemoryGateway, MemorySearchHitView } from '@cpmo/protocol';
import {
  CHARS_PER_TOKEN_ESTIMATE,
  MEMORY_L1_DEFAULT_MAX_ENTRIES,
  MEMORY_L1_DEFAULT_TOKEN_BUDGET,
} from '../../constants';
import { ConfigurablePlugin, defineConfigSpec, isDisabledResult } from '../../services/configurable';
import { segmentText } from '../../services/segmenter';
import { EMBEDDING_BATCH_SIZE, EMBEDDING_TIMEOUT_MS } from '../../services/embedding';
import {
  applyEventChanges,
  getEvent,
  listEvents,
  pendingEventVectors,
  reindexEventFts,
  renderLongTermMemory,
  searchEvents,
  vectorSearchEvents,
  writeEventVectors,
  type ApplyResult,
  type MemoryEventChange,
  type MemoryLanguage,
} from './events';

export { renderEventLine, type MemoryEventChange, type MemoryLanguage } from './events';
// 类型侧引入以激活 Context 模块增强（ctx.search）
import type {} from '../search';
import type {} from '../foreground-memory';

declare module 'cordis' {
  interface Context {
    memory: MemoryCenter;
  }
}

export type MemoryL1Kind = 'user_short_term' | 'user_profile' | 'last_session_brief';

export interface MemoryL1Item {
  kind: MemoryL1Kind;
  key: string;
  value: string;
  updatedAt: number;
}

export interface MemoryL2Item {
  id: string;
  taskId: string | null;
  kind: string;
  title: string;
  body: string;
  createdAt: number;
}

/** 长期记忆注入预算（沿用 l1* 键名；架构硬约束"几百 token"，可实验调参）+ L2 提炼开关（消融说明 §四③）。 */
export const memoryConfigSpec = defineConfigSpec({
  namespace: 'memory',
  label: '记忆中心',
  description: '长期记忆事件注入语音模型任务段的预算；任务收尾提炼开关。',
  schema: z.object({
    namespace: z.string().min(1),
    l1MaxEntries: z.number().int().min(1),
    l1TokenBudget: z.number().int().min(1),
    distillEnabled: z.boolean(),
    distillSkipTrivial: z.boolean(),
  }),
  defaults: {
    namespace: 'default',
    l1MaxEntries: MEMORY_L1_DEFAULT_MAX_ENTRIES,
    l1TokenBudget: MEMORY_L1_DEFAULT_TOKEN_BUDGET,
    distillEnabled: true,
    distillSkipTrivial: true,
  },
  uiHints: {
    namespace: {
      label: '记忆命名空间',
      help:
        '记忆读写与检索的隔离域（默认 default）。测试/联调时切到独立命名空间（如 test-0903），' +
        '写入与召回都只在该域内，绝不污染生产记忆；切回 default 即恢复。热生效。',
      tier: 'common',
    },
    l1MaxEntries: {
      label: '长期记忆注入条数上限',
      help: '每次语音会话初始化和后台任务开始时，按更新时间取最近 N 条偏好 / 事实 / 约定 / 未完成待办注入。',
      tier: 'common',
    },
    l1TokenBudget: {
      label: '长期记忆注入预算（token）',
      help: '注入文本总量硬约束（几百 token，按 1 token≈2 字符估算）；下一条放不下即停，不截断单条。',
      tier: 'common',
    },
    distillEnabled: {
      label: '任务收尾提炼开关',
      help: '关闭后任务模型收尾不再提炼（不写 L2、不更新长期记忆事件）；已有内容保留可查。',
      tier: 'common',
    },
    distillSkipTrivial: {
      label: '琐碎任务不提炼',
      help:
        '开启后单轮且内容很短的任务（如口算、寒暄、连通测试）跳过记忆提炼——' +
        '防琐碎任务沉淀成长期记忆造成跨任务噪声。默认开。',
      tier: 'common',
    },
  },
});

/** 长期记忆事件向量巡检间隔（补齐换模型 / 端点故障期间的缺口）。 */
const EVENT_VECTOR_SWEEP_MS = 10 * 60_000;
/** 向量化失败后的退避。 */
const EVENT_VECTOR_RETRY_MS = 60_000;

export class MemoryCenter extends ConfigurablePlugin<typeof memoryConfigSpec.schema> {
  private vectorRun: Promise<void> | undefined;
  private vectorRerun = false;
  private vectorRetryAt = 0;
  private stopped = false;

  constructor(ctx: Context) {
    super(ctx, memoryConfigSpec);
    try {
      reindexEventFts(ctx.sqlite.db);
    } catch (error) {
      ctx.logger?.warn?.('memory: event index repair failed: %s', String(error));
    }
    const timer = setInterval(() => this.scheduleEventVectors(), EVENT_VECTOR_SWEEP_MS);
    timer.unref?.();
    const kick = setTimeout(() => this.scheduleEventVectors(), 0); // 启动后补一轮（换过模型 / 迁移来的旧事件）
    kick.unref?.();
    ctx.on('dispose', () => {
      this.stopped = true;
      clearInterval(timer);
      clearTimeout(kick);
    });
  }

  /**
   * 长期记忆事件向量补齐（fire-and-forget；单飞，跑的时候又有新写入就再跑一轮）。
   * 向量模型来自搜索中心当前生效的配置（本机模型或远端端点）；不可用时什么也不做，检索只走 BM25。
   */
  scheduleEventVectors(): void {
    if (this.stopped) return;
    if (this.vectorRun !== undefined) {
      this.vectorRerun = true;
      return;
    }
    this.vectorRun = (async () => {
      do {
        this.vectorRerun = false;
        await this.indexEventVectors();
      } while (this.vectorRerun && !this.stopped);
    })().finally(() => { this.vectorRun = undefined; });
  }

  /** 等在途向量补齐跑完（测试 / 关停用）。 */
  async flushEventVectors(): Promise<void> {
    while (this.vectorRun !== undefined) await this.vectorRun;
  }

  private async indexEventVectors(): Promise<void> {
    const search = this.ctx.search;
    const identity = search?.embeddingIdentity();
    if (search === undefined || identity === undefined || Date.now() < this.vectorRetryAt) return;
    const db = this.ctx.sqlite.db;
    for (;;) {
      if (this.stopped || search.embeddingIdentity()?.key !== identity.key) return;
      const batch = pendingEventVectors(db, identity.key, EMBEDDING_BATCH_SIZE);
      if (batch.length === 0) return;
      try {
        const vectors = await search.embedTexts(batch.map((item) => item.text), AbortSignal.timeout(EMBEDDING_TIMEOUT_MS));
        const width = identity.dim ?? vectors[0]?.length;
        if (vectors.length !== batch.length || vectors.some((v) => v.length !== width || !v.every(Number.isFinite))) {
          throw new Error('invalid_event_embedding');
        }
        if (this.stopped || search.embeddingIdentity()?.key !== identity.key) return;
        writeEventVectors(db, identity.key, batch.map((item, index) => ({ rowId: item.rowId, hash: item.hash, vector: vectors[index]! })));
      } catch (error) {
        this.vectorRetryAt = Date.now() + EVENT_VECTOR_RETRY_MS;
        this.ctx.logger?.warn?.('memory: 长期记忆向量化失败，检索暂时只走 BM25：%s', String(error));
        return;
      }
    }
  }

  /** 当前记忆命名空间（配置中心热生效；所有读写/检索/注入都限定在此域内）。 */
  get currentNamespace(): string {
    const value = this.config.namespace.trim();
    return value === '' ? 'default' : value;
  }

  /** 琐碎任务是否跳过提炼（brain distillMemory 据此判定）。 */
  get distillSkipTrivial(): boolean {
    return this.config.distillSkipTrivial;
  }

  /** 覆盖域归一化：显式给且非空用之，否则回落配置域。 */
  resolveNamespace(override?: string): string {
    const value = override?.trim();
    return value !== undefined && value !== '' ? value : this.currentNamespace;
  }

  /**
   * 长期记忆事件写入（namespace 可覆盖：请求级记忆域）。带 id 的变更只更新本域已有事件；id=null 同标题归并或新建。
   * 不抛错：不合法 / 越域的变更计入 rejected。
   */
  applyEvents(changes: readonly MemoryEventChange[], source: MemoryEventSource, namespace?: string): ApplyResult {
    const result = applyEventChanges(this.ctx.sqlite.db, this.resolveNamespace(namespace), changes, source, Date.now());
    if (result.written.length > 0) this.scheduleEventVectors();
    return result;
  }

  /** 长期记忆事件列表（新→旧）。 */
  events(limit = 100, namespace?: string): MemoryEventView[] {
    return listEvents(this.ctx.sqlite.db, this.resolveNamespace(namespace), limit);
  }

  event(id: string, namespace?: string): MemoryEventView | undefined {
    return getEvent(this.ctx.sqlite.db, this.resolveNamespace(namespace), id);
  }

  /** 长期记忆事件检索（标题 + 摘要 BM25，命名空间内；同步，只走全文）。 */
  searchEvents(query: string, limit = 5, namespace?: string): MemoryEventView[] {
    return searchEvents(this.ctx.sqlite.db, this.resolveNamespace(namespace), query, limit);
  }

  /**
   * 长期记忆事件混合检索：BM25 + 向量（配了向量模型时），RRF 融合。向量化查询失败 / 没配向量模型时只走 BM25，不报错。
   */
  async searchEventsHybrid(
    query: string,
    limit = 5,
    namespace?: string,
    signal?: AbortSignal,
  ): Promise<{ mode: 'hybrid' | 'bm25'; events: MemoryEventView[] }> {
    const ns = this.resolveNamespace(namespace);
    const db = this.ctx.sqlite.db;
    const candidates = Math.max(12, limit * 4);
    const lexical = searchEvents(db, ns, query, candidates);
    const search = this.ctx.search;
    const identity = search?.embeddingIdentity();
    let semantic: MemoryEventView[] = [];
    if (search !== undefined && identity !== undefined && query.trim() !== '') {
      try {
        const timeout = AbortSignal.timeout(EMBEDDING_TIMEOUT_MS);
        const [vector] = await search.embedTexts([query], signal !== undefined ? AbortSignal.any([timeout, signal]) : timeout);
        if (vector !== undefined && search.embeddingIdentity()?.key === identity.key) {
          semantic = vectorSearchEvents(db, ns, identity.key, vector, candidates);
        }
      } catch {
        /* 向量路故障不影响全文检索 */
      }
    }
    if (semantic.length === 0) return { mode: 'bm25', events: lexical.slice(0, limit) };
    const k = this.ctx.configCenter.get('search', 'rrfK', 60);
    const scores = new Map<string, { score: number; event: MemoryEventView }>();
    for (const ranking of [lexical, semantic]) {
      ranking.forEach((event, index) => {
        const entry = scores.get(event.id) ?? { score: 0, event };
        entry.score += 1 / (k + index + 1);
        scores.set(event.id, entry);
      });
    }
    const events = [...scores.values()].sort((a, b) => b.score - a.score || b.event.updatedAt - a.event.updatedAt).slice(0, limit).map((entry) => entry.event);
    return { mode: 'hybrid', events };
  }

  /** 旧 L1 键值（只读；v35 起已迁入长期记忆事件）。 */
  l1Get(kind: MemoryL1Kind, key: string): MemoryL1Item | undefined {
    const row = this.ctx.sqlite.db
      .prepare('SELECT kind, key, value, updated_at FROM memory_l1 WHERE namespace = ? AND kind = ? AND key = ?')
      .get(this.currentNamespace, kind, key) as
      | { kind: MemoryL1Kind; key: string; value: string; updated_at: number }
      | undefined;
    if (!row) return undefined;
    return { kind: row.kind, key: row.key, value: row.value, updatedAt: row.updated_at };
  }

  /**
   * L2 追加（大脑每次任务收尾落一条；jieba 预分词后同事务写 FTS5，rowid 对齐主表）。
   * 向量入索引异步 fire-and-forget（不阻塞写路径；失败由 search.reindexMissing 回灌）。
   */
  l2Append(entry: { taskId?: string; kind: string; title: string; body: string; namespace?: string }): MemoryL2Item {
    const item: MemoryL2Item = {
      id: `mem_${randomUUID().slice(0, 8)}`,
      taskId: entry.taskId ?? null,
      kind: entry.kind,
      title: entry.title,
      body: entry.body,
      createdAt: Date.now(),
    };
    const db = this.ctx.sqlite.db;
    db.transaction(() => {
      const info = db
        .prepare(
          'INSERT INTO memory_l2 (id, namespace, task_id, kind, title, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(item.id, this.resolveNamespace(entry.namespace), item.taskId, item.kind, item.title, item.body, item.createdAt);
      db.prepare('INSERT INTO memory_l2_fts (rowid, title, body) VALUES (?, ?, ?)').run(
        info.lastInsertRowid,
        segmentText(item.title),
        segmentText(item.body),
      );
    })();
    void this.ctx.search?.indexEntry({ id: item.id, title: item.title, body: item.body });
    return item;
  }

  /** 旧 L1 全量列举（只读遗留；当前命名空间，按更新时间新→旧）。 */
  l1List(): MemoryL1Item[] {
    const rows = this.ctx.sqlite.db
      .prepare('SELECT kind, key, value, updated_at FROM memory_l1 WHERE namespace = ? ORDER BY updated_at DESC')
      .all(this.currentNamespace) as Array<{ kind: MemoryL1Kind; key: string; value: string; updated_at: number }>;
    return rows.map((row) => ({ kind: row.kind, key: row.key, value: row.value, updatedAt: row.updated_at }));
  }

  /** L2 最近 N 条（管理面「记忆」页数据源；当前命名空间，新→旧）。 */
  /** 单条 L2（当前命名空间内；跨域不可见——命名空间隔离纪律）。 */
  l2Get(id: string, namespace?: string): MemoryL2Item | undefined {
    const row = this.ctx.sqlite.db
      .prepare('SELECT id, task_id, kind, title, body, created_at FROM memory_l2 WHERE namespace = ? AND id = ?')
      .get(this.resolveNamespace(namespace), id) as
      | { id: string; task_id: string | null; kind: string; title: string; body: string; created_at: number }
      | undefined;
    if (!row) return undefined;
    return { id: row.id, taskId: row.task_id, kind: row.kind, title: row.title, body: row.body, createdAt: row.created_at };
  }

  l2List(limit = 100): MemoryL2Item[] {
    const rows = this.ctx.sqlite.db
      .prepare(
        'SELECT id, task_id, kind, title, body, created_at FROM memory_l2 WHERE namespace = ? ORDER BY created_at DESC LIMIT ?',
      )
      .all(this.currentNamespace, limit) as Array<{
      id: string;
      task_id: string | null;
      kind: string;
      title: string;
      body: string;
      created_at: number;
    }>;
    return rows.map((row) => ({
      id: row.id,
      taskId: row.task_id,
      kind: row.kind,
      title: row.title,
      body: row.body,
      createdAt: row.created_at,
    }));
  }

  /** L2 提炼是否生效（模块开关与提炼开关任一关闭即停；brain 收尾钩子据此跳过）。 */
  get distillEnabled(): boolean {
    return this.enabled && this.config.distillEnabled;
  }

  /**
   * 语音模型任务段里的长期记忆（条数 + token 预算双约束，配置中心可调；中文粗估 1 token ≈ CHARS_PER_TOKEN_ESTIMATE 字符）。
   * 插件级开关：memory.enabled=false 时不注入（返回空串，"更失忆但能聊"）。
   */
  buildLongTermMemory(namespace?: string, language: MemoryLanguage = 'zh', excludeSessionId?: string): string {
    if (!this.enabled) return '';
    const { l1MaxEntries, l1TokenBudget } = this.config;
    try {
      return renderLongTermMemory(this.ctx.sqlite.db, this.resolveNamespace(namespace), {
        maxEntries: l1MaxEntries,
        maxChars: l1TokenBudget * CHARS_PER_TOKEN_ESTIMATE,
        language,
        ...(excludeSessionId !== undefined ? { excludeSessionId } : {}),
      }).text;
    } catch (error) {
      // 注入是旁路：读库失败只告警，会话照常开始
      this.ctx.logger?.warn?.('memory: long-term memory render failed: %s', String(error));
      return '';
    }
  }
}

/** 正文预览截断字符数（列表/搜索命中不下发全文，防大 payload）。 */
const MEMORY_PREVIEW_CHARS = 160;

/** L2 列表默认取最近条数（GET /api/v1/memory）。 */
const MEMORY_OVERVIEW_L2_LIMIT = 100;
/** 长期记忆事件列表条数（GET /api/v1/memory）。 */
const MEMORY_OVERVIEW_EVENT_LIMIT = 200;

/**
 * admin-server 记忆网关（与 createConfigGateway 同一模式）：
 * GET /memory 实况总览 + GET /memory/search 服务端混合检索（FTS5+vec+RRF）。
 * search 插件缺席/停用时检索路降级为空命中 + notice（不抛错）。
 */
export function createMemoryGateway(ctx: Context): MemoryGateway {
  return {
    overview: () => ({
      ...(ctx.foregroundMemory ? { foreground: ctx.foregroundMemory.list(ctx.memory.currentNamespace) } : {}),
      l1: ctx.memory.l1List(),
      events: ctx.memory.events(MEMORY_OVERVIEW_EVENT_LIMIT),
      l2: ctx.memory.l2List(MEMORY_OVERVIEW_L2_LIMIT).map((item) => ({
        id: item.id,
        taskId: item.taskId,
        kind: item.kind,
        title: item.title,
        preview: item.body.slice(0, MEMORY_PREVIEW_CHARS),
        createdAt: item.createdAt,
      })),
      ...(ctx.search !== undefined
        ? { indexHealth: { namespace: ctx.memory.currentNamespace, ...ctx.search.indexStats() } }
        : {}),
    }),
    l2Detail: (id) => {
      const item = ctx.memory.l2Get(id);
      if (item === undefined) return undefined;
      return {
        id: item.id,
        taskId: item.taskId,
        kind: item.kind,
        title: item.title,
        preview: item.body.slice(0, MEMORY_PREVIEW_CHARS),
        createdAt: item.createdAt,
        body: item.body,
        bytes: Buffer.byteLength(item.body, 'utf8'),
      };
    },
    search: async (query, topK, kind) => {
      if (!ctx.search) {
        return { query, hits: [], notice: '搜索中心缺席：search 插件未装配，无法混合检索' };
      }
      const raw = await ctx.search.searchMemory(query, topK, kind !== undefined ? { kind } : undefined);
      if (isDisabledResult(raw)) {
        return { query, hits: [], notice: raw.notice };
      }
      // 元信息 join（kind/taskId/createdAt 不在 SearchHit 里，从 L2 表按 id 补齐）
      const db = ctx.sqlite.db;
      const hits: MemorySearchHitView[] = raw.map((hit) => {
        const row = db
          .prepare('SELECT task_id, kind, created_at FROM memory_l2 WHERE id = ?')
          .get(hit.id) as { task_id: string | null; kind: string; created_at: number } | undefined;
        return {
          id: hit.id,
          title: hit.title,
          preview: hit.body.slice(0, MEMORY_PREVIEW_CHARS),
          score: hit.score,
          ...(row !== undefined ? { kind: row.kind, taskId: row.task_id, createdAt: row.created_at } : {}),
        };
      });
      return { query, hits };
    },
  };
}

export const name = 'memory';
/** search 为可选依赖：缺席（精简测试上下文）时向量入索引静默跳过。 */
export const inject = {
  sqlite: { required: true },
  configCenter: { required: true },
  configRegistry: { required: true },
  search: { required: false },
  foregroundMemory: { required: false },
};

export function apply(ctx: Context): void {
  ctx.provide('memory', new MemoryCenter(ctx));
}
