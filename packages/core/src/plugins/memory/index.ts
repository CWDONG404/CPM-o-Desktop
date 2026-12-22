/**
 *
 */
import { randomUUID } from 'node:crypto';
import { Context } from 'cordis';
import { z } from 'zod';
import {
  CHARS_PER_TOKEN_ESTIMATE,
  MEMORY_L1_DEFAULT_MAX_ENTRIES,
  MEMORY_L1_DEFAULT_TOKEN_BUDGET,
} from '../../constants';
import { ConfigurablePlugin, defineConfigSpec, isDisabledResult } from '../../services/configurable';
import { segmentText } from '../../services/segmenter';
// 类型侧引入以激活 Context 模块增强（ctx.search）
import type {} from '../search';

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

export const memoryConfigSpec = defineConfigSpec({
  namespace: 'memory',
  label: '记忆中心',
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
    distillEnabled: {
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

export class MemoryCenter extends ConfigurablePlugin<typeof memoryConfigSpec.schema> {
  constructor(ctx: Context) {
    super(ctx, memoryConfigSpec);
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
    const value = override?.trim();
    return value !== undefined && value !== '' ? value : this.currentNamespace;
  }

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

    if (!this.enabled) return '';
    const { l1MaxEntries, l1TokenBudget } = this.config;
  }
}

/** 正文预览截断字符数（列表/搜索命中不下发全文，防大 payload）。 */
const MEMORY_PREVIEW_CHARS = 160;

/** L2 列表默认取最近条数（GET /api/v1/memory）。 */
const MEMORY_OVERVIEW_L2_LIMIT = 100;

/**
 * admin-server 记忆网关（与 createConfigGateway 同一模式）：
 * GET /memory 实况总览 + GET /memory/search 服务端混合检索（FTS5+vec+RRF）。
 * search 插件缺席/停用时检索路降级为空命中 + notice（不抛错）。
 */
export function createMemoryGateway(ctx: Context): MemoryGateway {
  return {
    overview: () => ({
      l1: ctx.memory.l1List(),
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
};

export function apply(ctx: Context): void {
  ctx.provide('memory', new MemoryCenter(ctx));
}
