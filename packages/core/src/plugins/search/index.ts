/**
 * search 插件 —— 大搜汇总搜（FTS5 BM25 + sqlite-vec KNN + RRF 融合）。
 *
 * 已实现：FTS5 BM25 检索（@node-rs/jieba 预分词：写入侧经 memory.l2Append，
 *         查询侧 buildFtsMatchQuery；存量重建 reindexFts）、sqlite-vec KNN 向量路
 *         （本机模型，或任意 OpenAI 兼容的 embedding 端点，OpenAiEmbeddingClient）、
 *         RRF 融合、L2 向量索引写入（indexEntry）与缺失回灌（reindexMissing）。
 *
 * 降级纪律：未配 EMBEDDING_API_KEY 或端点不可达时，向量路返回空、只走 FTS5；
 * jieba 原生绑定加载失败时分词层透传 query。绝不让检索路径抛错
 * （与 health precheck 的 warn 语义一致）。
 *
 * 暴露形态：agent tool（search_memory），只给大脑与子 Agent；小脑不直接搜。
 */
import { Context } from 'cordis';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  ENV_EMBEDDING_API_KEY,
  PERCEPTION_MODELS_DIR,
  SEARCH_DEFAULT_TOP_K,
  SEARCH_REINDEX_INTERVAL_MS,
  SEARCH_RRF_K,
} from '../../constants';
import { ConfigurablePlugin, defineConfigSpec, resolveSecret, type DisabledResult } from '../../services/configurable';
import { OpenAiEmbeddingClient, type EmbeddingClient } from '../../services/embedding';
import { buildFtsMatchQuery, segmenterActive, segmentText } from '../../services/segmenter';
import { LocalEmbeddingEngine } from './local-engine';
import { EMBEDDING_LOCAL_MODELS, embeddingModelDir, embeddingModelInstalled, embeddingModelSizeBytes } from './local-models';
import { EmbeddingModelStore } from './local-model-store';
import {
  EMBEDDING_LOCAL_MODEL_IDS,
  type EmbeddingLocalModelId,
  type SearchEmbeddingGateway,
  type SearchEmbeddingProvider,
  type SearchEmbeddingStatus,
} from '@cpmo/protocol';

export * from '../../services/embedding';

declare module 'cordis' {
  interface Context {
    search: SearchCenter;
  }
}

export interface SearchHit {
  id: string;
  title: string;
  body: string;
  /** RRF 融合分。 */
  score: number;
}

interface RankedId {
  id: string;
  rank: number;
}

/** remote 档的 embedding 端点缺省留空：不内置任何共享端点，由使用方填自己的 OpenAI 兼容地址。 */
const DEFAULT_EMBEDDING_ENDPOINT = '';
const DEFAULT_EMBEDDING_MODEL = 'bge-m3';
const DEFAULT_EMBEDDING_DIM_REMOTE = 1024;

/** 本机模型目录根（<数据目录>/models/embedding/<模型目录>）。 */
const EMBEDDING_MODELS_ROOT = path.join(PERCEPTION_MODELS_DIR, 'embedding');

/** 向量索引回灌单次处理条数上限。 */
const REINDEX_DEFAULT_LIMIT = 256;

const LOCAL = { key: 'embeddingProvider', equals: ['local'] } as const;
const REMOTE = { key: 'embeddingProvider', equals: ['remote'] } as const;

/** 混合检索参数配置面（embedding key 优先配置中心 search.embeddingApiKey，回退环境变量 EMBEDDING_API_KEY）。 */
export const searchConfigSpec = defineConfigSpec({
  namespace: 'search',
  label: '大搜',
  description: 'FTS5 BM25 + 向量 KNN + RRF 融合的检索参数与 embedding 端点。',
  schema: z.object({
    topK: z.number().int().min(1),
    rrfK: z.number().int().min(1),
    embeddingProvider: z.enum(['local', 'remote'] as const),
    localModel: z.enum(EMBEDDING_LOCAL_MODEL_IDS),
    embeddingEndpoint: z.string(),
    embeddingApiKey: z.string(),
    embeddingModel: z.string().min(1),
    embeddingDim: z.number().int().min(1),
  }),
  defaults: {
    topK: SEARCH_DEFAULT_TOP_K,
    rrfK: SEARCH_RRF_K,
    embeddingProvider: 'local' as SearchEmbeddingProvider,
    localModel: 'multilingual-e5-small' as EmbeddingLocalModelId,
    embeddingEndpoint: DEFAULT_EMBEDDING_ENDPOINT,
    embeddingApiKey: '',
    embeddingModel: DEFAULT_EMBEDDING_MODEL,
    embeddingDim: DEFAULT_EMBEDDING_DIM_REMOTE,
  },
  blankMeansUnset: ['embeddingEndpoint'],
  uiHints: {
    topK: { label: '默认返回条数', help: 'search_memory 未显式传 top_k 时的默认值。', tier: 'common' },
    rrfK: { label: 'RRF 融合常数 k', help: 'score = Σ 1/(k + rank)，标准取值 60。', tier: 'advanced' },
    embeddingProvider: {
      label: 'Embedding 方式',
      help: 'local＝本机（默认）：记忆文本不出本机；模型要在设置页 / 安装引导里点一下下载（默认档 129MB），没下载前检索走全文（FTS-only），不报错。remote＝自己填的 OpenAI 兼容 embedding 端点，需配端点地址与 API Key。',
      tier: 'common',
    },
    localModel: {
      label: '本机模型',
      help: 'multilingual-e5-small int8（129MB，384维，默认档）；multilingual-e5-large q8（552MB，1024维，常驻约 900MB）。两档都要在下方模型卡里手动下载；切换到维度不同的档位会自动重建向量索引（旧向量清空，后台自动补齐）。',
      tier: 'common',
      visibleWhen: LOCAL,
    },
    embeddingEndpoint: {
      label: 'Embedding 端点',
      help: 'OpenAI 兼容的 /v1 基地址（形如 https://你的服务/v1）。默认留空＝没配远程端点，向量检索走 FTS-only 降级。',
      tier: 'common',
      visibleWhen: REMOTE,
    },
    embeddingApiKey: {
      label: 'Embedding API Key',
      help: '明文存本地 SQLite（单机库）；留空回退环境变量 EMBEDDING_API_KEY，两处都没有走 FTS-only 降级。',
      tier: 'common',
      secret: true,
      visibleWhen: REMOTE,
    },
    embeddingModel: { label: 'Embedding 模型', help: '请求 body 的 model 字段。', tier: 'advanced', visibleWhen: REMOTE },
    embeddingDim: {
      label: '向量维度',
      help: '远端端点返回向量的维度（bge-m3=1024）；本机模式不用它，按模型清单维度。维度变化时向量索引自动重建并清空旧向量。',
      tier: 'locked',
      lockReason: '与远端模型绑定（bge-m3=1024），不支持页面直改。',
      visibleWhen: REMOTE,
    },
  },
  /** 真检测：remote 向端点发一条真实向量化请求测时延；local 核对模型文件是否齐备。 */
  checkConnection: async (config, secretOf) => {
    if (config.embeddingProvider === 'local') {
      const spec = EMBEDDING_LOCAL_MODELS[String(config.localModel) as EmbeddingLocalModelId];
      const checkedAt = Date.now();
      if (spec === undefined) return { ok: false, latencyMs: 0, detail: `未知的本机模型：${String(config.localModel)}`, checkedAt };
      const dir = embeddingModelDir(EMBEDDING_MODELS_ROOT, spec);
      if (embeddingModelInstalled(EMBEDDING_MODELS_ROOT, spec)) {
        return { ok: true, latencyMs: 0, detail: `本机模型已安装：${spec.label}（${dir}）`, checkedAt };
      }
      const present = spec.files.filter((entry) => fs.existsSync(path.join(dir, entry.rel))).length;
      return {
        ok: false,
        latencyMs: 0,
        detail: `本机模型未下载：${spec.label}，文件 ${present}/${spec.files.length} 齐备（${dir}）——在「设置 › 模型与端点 › 更多模型能力 › 记忆语义检索」的模型卡里点「下载」；下载前向量检索为 FTS-only 降级`,
        checkedAt,
      };
    }
    const endpoint = String(config.embeddingEndpoint ?? '');
    const model = String(config.embeddingModel ?? '');
    const dim = Number(config.embeddingDim ?? 0);
    const apiKey = secretOf('embeddingApiKey', ENV_EMBEDDING_API_KEY);
    const started = Date.now();
    if (apiKey === undefined) {
      return {
        ok: false,
        latencyMs: 0,
        detail: '未配置 API Key（本页填入或设环境变量 EMBEDDING_API_KEY）——当前向量检索为 FTS-only 降级；Key 去你所用 embedding 服务的控制台签发',
        checkedAt: started,
      };
    }
    const client = new OpenAiEmbeddingClient(() => ({ endpoint, model, dim }), () => apiKey);
    try {
      const [vector] = await client.embed(['连通性检测']);
      return {
        ok: true,
        latencyMs: Date.now() - started,
        detail: `${model} @ ${endpoint} 返回 ${vector?.length ?? 0} 维向量`,
        checkedAt: Date.now(),
      };
    } catch (error) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        detail: `请求失败：${String(error instanceof Error ? error.message : error)}（检查端点可达性与 key 是否被吊销）`,
        checkedAt: Date.now(),
      };
    }
  },
});

export interface SearchConfig {
  embedder?: EmbeddingClient;
  /** 测试注入本机引擎（不启动真 worker）。 */
  localEngine?: LocalEmbeddingEngine;
  /** 测试注入模型仓（临时目录 / 假 fetch）。 */
  modelStore?: EmbeddingModelStore;
}

export class SearchCenter extends ConfigurablePlugin<typeof searchConfigSpec.schema> {
  private readonly injectedEmbedder: EmbeddingClient | undefined;
  private readonly openAiEmbedder: OpenAiEmbeddingClient;
  private readonly localEngine: LocalEmbeddingEngine;
  private readonly modelStore: EmbeddingModelStore;
  /** memory_l2_vec 当前建表维度缓存（undefined = 还没读过）。 */
  private vecDim: number | undefined;
  private embedFailureLogged = false;

  constructor(ctx: Context, config: SearchConfig = {}) {
    super(ctx, searchConfigSpec);
    this.injectedEmbedder = config.embedder;
    this.openAiEmbedder = new OpenAiEmbeddingClient(
      () => ({
        endpoint: this.config.embeddingEndpoint,
        model: this.config.embeddingModel,
        dim: this.config.embeddingDim,
      }),
      () => this.resolveEmbeddingKey() ?? '',
    );
    this.modelStore =
      config.modelStore ??
      new EmbeddingModelStore(EMBEDDING_MODELS_ROOT, {
        onChange: () => this.reconfigure(),
        log: (kind, msg) => this.ctx.logger?.[kind === 'error' ? 'error' : 'info']?.(msg),
      });
    this.localEngine = config.localEngine ?? new LocalEmbeddingEngine({
      workerScript: path.join(__dirname, 'local-worker.js'),
      log: (kind, msg) => this.ctx.logger?.[kind === 'error' ? 'error' : 'info']?.(msg),
    });
    this.reconfigure();
    this.reindexFts();
    const reindexTimer = setInterval(() => void this.reindexMissing(), SEARCH_REINDEX_INTERVAL_MS);
    reindexTimer.unref?.();
    ctx.on('dispose', () => {
      clearInterval(reindexTimer);
      void this.localEngine.stop();
      void this.modelStore.dispose();
    });
  }

  protected override onConfigChanged(): void {
    if (this.localEngine === undefined) return;
    this.reconfigure();
  }

  private reconfigure(): void {
    const { embeddingProvider, localModel } = this.config;
    if (embeddingProvider !== 'local') {
      this.localEngine.configure(undefined, '本机 Embedding 未启用（使用远端端点）');
      if (this.injectedEmbedder === undefined) this.ensureVecDim(this.config.embeddingDim);
      return;
    }
    const spec = EMBEDDING_LOCAL_MODELS[localModel];
    if (spec === undefined) return;
    if (this.injectedEmbedder === undefined) this.ensureVecDim(spec.dim);
    if (!embeddingModelInstalled(this.modelStore.root, spec)) {
      // 不自动下载：等用户在设置页 / 安装引导里点「下载」（gateway.downloadModel）→ 下载完成 → modelStore.onChange → 再进一次 reconfigure。
      // 没下载 = 向量路 FTS-only 降级，不是错误。
      this.localEngine.configure(undefined, `本机 Embedding 模型未下载（${spec.label}）`);
      return;
    }
    const dir = embeddingModelDir(this.modelStore.root, spec);
    this.localEngine.configure({
      modelId: localModel,
      key: `${localModel}@${dir}`,
      modelDir: dir,
      dtype: spec.dtype,
      dim: spec.dim,
      textPrefix: spec.textPrefix,
    });
  }

  /** memory_l2_vec 当前建表维度（读 sqlite_master 建表语句；带缓存）。 */
  private currentVecDim(): number | undefined {
    if (this.vecDim !== undefined) return this.vecDim;
    const row = this.ctx.sqlite.db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_l2_vec'")
      .get() as { sql: string } | undefined;
    const match = row?.sql.match(/float\[(\d+)\]/);
    this.vecDim = match !== null && match !== undefined ? Number(match[1]) : undefined;
    return this.vecDim;
  }

  /**
   * vec0 虚表建表维度固定：与当前 embedding 模型维度不符就 DROP/CREATE 重建。
   * 旧向量随之清空，由 reindexMissing（定时 + 写入路径）回灌。返回是否重建了。
   */
  ensureVecDim(dim: number): boolean {
    if (!Number.isInteger(dim) || dim <= 0) return false;
    const current = this.currentVecDim();
    if (current === dim) return false;
    this.ctx.sqlite.db.exec(`
      DROP TABLE IF EXISTS memory_l2_vec;
      CREATE VIRTUAL TABLE memory_l2_vec USING vec0(
        id TEXT PRIMARY KEY,
        embedding float[${dim}] distance_metric=cosine
      );
    `);
    this.vecDim = dim;
    this.embedFailureLogged = false;
    this.ctx.logger?.info?.(`search: memory_l2_vec 维度 ${current ?? '?'} → ${dim}，旧向量已清空，将由 reindexMissing 重建`);
    return true;
  }

  private resolveEmbeddingKey(): string | undefined {
    return resolveSecret(this.ctx.configCenter, searchConfigSpec.namespace, 'embeddingApiKey', ENV_EMBEDDING_API_KEY);
  }

  /** 当前生效 embedder（key 变更即时启用/降级）。 */
  private get embedder(): EmbeddingClient | null {
    if (this.injectedEmbedder !== undefined) return this.injectedEmbedder;
    if (this.config.embeddingProvider === 'local') {
      // 模型没装（引擎无目标）或已标记失败：向量路降级为 FTS-only，不每次都抛
      const status = this.localEngine.status();
      if (status.modelId === undefined || status.state === 'failed') return null;
      const engine = this.localEngine;
      return {
        embed: (texts) => engine.embed(texts),
      };
    }
    return this.resolveEmbeddingKey() !== undefined ? this.openAiEmbedder : null;
  }

  /** 向量路是否可用（health precheck / 管理界面展示用）。 */
  get vectorEnabled(): boolean {
    return this.embedder !== null;
  }

  /**
   * 当前生效向量模型的标识与维度（本机模型 / 远端端点 / 注入的测试 embedder）；向量路不可用时 undefined。
   * 别的记忆索引（前台对话事件、长期记忆事件）把 key 和向量一起存，key 变了就视为旧向量失效、重新向量化。
   */
  embeddingIdentity(): { key: string; dim?: number } | undefined {
    if (this.embedder === null) return undefined;
    if (this.injectedEmbedder !== undefined) return { key: 'injected' };
    if (this.config.embeddingProvider === 'local') {
      const spec = EMBEDDING_LOCAL_MODELS[this.config.localModel];
      return { key: `local:${this.config.localModel}`, ...(spec !== undefined ? { dim: spec.dim } : {}) };
    }
    const { embeddingEndpoint, embeddingModel, embeddingDim } = this.config;
    return { key: `remote:${embeddingEndpoint}|${embeddingModel}|${embeddingDim}`, dim: embeddingDim };
  }

  /** 用当前生效向量模型把文本向量化（向量路不可用时抛 embedding_unavailable）。 */
  async embedTexts(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    const embedder = this.embedder;
    if (embedder === null) throw new Error('embedding_unavailable');
    return embedder.embed(texts, signal);
  }

  /** SearchEmbeddingGateway 实现（admin-server 挂路由用）。 */
  get embeddingGateway(): import('@cpmo/protocol').SearchEmbeddingGateway {
    const self = this;
    const modelsRoot = this.modelStore.root;
    return {
      status(): import('@cpmo/protocol').SearchEmbeddingStatus {
        const engineStatus = self.localEngine.status();
        return {
          provider: self.config.embeddingProvider,
          localModel: self.config.localModel,
          models: Object.values(EMBEDDING_LOCAL_MODELS).map((spec) => ({
            id: spec.id,
            label: spec.label,
            dim: spec.dim,
            sizeBytes: embeddingModelSizeBytes(spec),
            residentMb: spec.residentMb,
            installed: embeddingModelInstalled(modelsRoot, spec),
            dir: embeddingModelDir(modelsRoot, spec),
            download: self.modelStore.downloadState(spec.id),
          })),
          engine: {
            state: engineStatus.state,
            ...(engineStatus.state !== 'idle' && 'modelId' in engineStatus ? { modelId: (engineStatus as import('./local-engine').LocalEmbeddingEngineStatus & { modelId?: import('@cpmo/protocol').EmbeddingLocalModelId }).modelId } : {}),
            ...('detail' in engineStatus ? { detail: (engineStatus as { detail: string }).detail } : {}),
            ...('loadMs' in engineStatus ? { loadMs: (engineStatus as { loadMs?: number }).loadMs } : {}),
            ...('lastEmbedMs' in engineStatus ? { lastEmbedMs: (engineStatus as { lastEmbedMs?: number }).lastEmbedMs } : {}),
          },
          vectorEnabled: self.vectorEnabled,
          modelsRoot,
        };
      },
      downloadModel(id, options) {
        self.modelStore.download(id, options);
        return this.status();
      },
      async deleteModel(id) {
        await self.modelStore.remove(id);
        return this.status();
      },
    };
  }

  /** jieba 分词层是否可用（不可用时 FTS 路透传 query，中文短语召回受限）。 */
  get segmenterEnabled(): boolean {
    return segmenterActive();
  }

  /** 当前记忆命名空间（memory.namespace 配置；filter 未显式给时的默认隔离域）。 */
  private memoryNamespace(): string {
    const raw = (this.ctx.configCenter.getNamespace('memory') as { namespace?: unknown }).namespace;
    const value = typeof raw === 'string' ? raw.trim() : '';
    return value === '' ? 'default' : value;
  }

  /** search_memory(query, top_k, filter) —— 混合检索入口（BM25 + KNN + RRF）。
   *  命名空间隔离：filter.namespace 未显式给时取 memory.namespace 配置——检索只在
   *  当前记忆域内（测试域绝不召回生产记忆，反之亦然）。
   *  插件级开关：search.enabled=false 时返回「已停用」降级结果（不抛错，不注销服务）。 */
  async searchMemory(
    query: string,
    topK: number = this.config.topK,
    filter?: { kind?: string; namespace?: string },
  ): Promise<SearchHit[] | DisabledResult> {
    if (!this.enabled) return this.disabledResult();
    const scoped = { namespace: this.memoryNamespace(), ...filter };
    const ftsRanked = this.ftsSearch(query, topK * 2, scoped);
    const vecRanked = await this.vectorSearch(query, topK * 2, scoped);
    const fused = this.rrfFuse([ftsRanked, vecRanked]);
    const top = fused.slice(0, topK);
    if (top.length === 0) return [];
    const placeholders = top.map(() => '?').join(',');
    const rows = this.ctx.sqlite.db
      .prepare(`SELECT id, title, body FROM memory_l2 WHERE id IN (${placeholders})`)
      .all(...top.map((item) => item.id)) as Array<{ id: string; title: string; body: string }>;
    const byId = new Map(rows.map((row) => [row.id, row]));
    return top.flatMap((item) => {
      const row = byId.get(item.id);
      return row ? [{ id: row.id, title: row.title, body: row.body, score: item.score }] : [];
    });
  }

  /**
   * L2 条目向量入索引（memory.l2Append 后调用；upsert 语义）。
   * 失败不抛错：留待 reindexMissing 回灌补齐。
   */
  async indexEntry(entry: { id: string; title: string; body: string }): Promise<boolean> {
    if (!this.embedder) return false;
    try {
      const [vector] = await this.embedder.embed([`${entry.title}\n${entry.body}`]);
      if (!vector) return false;
      this.upsertVector(entry.id, vector);
      return true;
    } catch (error) {
      this.logEmbedFailure(error);
      return false;
    }
  }

  /**
   * FTS 行重建：把 memory_l2 中缺 FTS 行的条目（v7 迁移前存量 / 绕过 l2Append 直写）
   * 按 jieba 预分词补齐。返回本次重建条数；失败不抛错（只告警，等下次回灌）。
   */
  reindexFts(): number {
    try {
      const db = this.ctx.sqlite.db;
      const rows = db
        .prepare(
          `SELECT m.rowid AS rid, m.title, m.body FROM memory_l2 m
           WHERE m.rowid NOT IN (SELECT rowid FROM memory_l2_fts)`,
        )
        .all() as Array<{ rid: number; title: string; body: string }>;
      if (rows.length === 0) return 0;
      db.transaction(() => {
        const insert = db.prepare('INSERT INTO memory_l2_fts (rowid, title, body) VALUES (?, ?, ?)');
        for (const row of rows) insert.run(row.rid, segmentText(row.title), segmentText(row.body));
      })();
      return rows.length;
    } catch (error) {
      this.ctx.logger?.warn?.('search fts reindex failed: %s', String(error));
      return 0;
    }
  }

  /** 回灌：把 memory_l2 中缺向量的条目补进 vec 索引。返回本次成功条数。 */
  async reindexMissing(limit: number = REINDEX_DEFAULT_LIMIT): Promise<number> {
    // 顺带重建缺失的 FTS 行（与向量回灌同为“存量补齐”入口；无 embedder 也要做）
    this.reindexFts();
    if (!this.embedder) return 0;
    const rows = this.ctx.sqlite.db
      .prepare(
        `SELECT m.id, m.title, m.body FROM memory_l2 m
         WHERE m.id NOT IN (SELECT id FROM memory_l2_vec) LIMIT ?`,
      )
      .all(limit) as Array<{ id: string; title: string; body: string }>;
    if (rows.length === 0) return 0;
    try {
      const vectors = await this.embedder.embed(rows.map((row) => `${row.title}\n${row.body}`));
      const insertAll = this.ctx.sqlite.db.transaction(() => {
        rows.forEach((row, index) => {
          const vector = vectors[index];
          if (vector) this.upsertVector(row.id, vector);
        });
      });
      insertAll();
      return vectors.length;
    } catch (error) {
      this.logEmbedFailure(error);
      return 0;
    }
  }

  /** FTS5 BM25（query 经 jieba 预分词成 MATCH 表达式；分词层不可用时透传）。 */
  private ftsSearch(query: string, limit: number, filter?: { kind?: string; namespace?: string }): RankedId[] {
    const match = buildFtsMatchQuery(query);
    if (match === '') return [];
    try {
      const kindClause = filter?.kind ? 'AND m.kind = ?' : '';
      const nsClause = filter?.namespace ? 'AND m.namespace = ?' : '';
      const params: unknown[] = [match];
      if (filter?.kind) params.push(filter.kind);
      if (filter?.namespace) params.push(filter.namespace);
      params.push(limit);
      const rows = this.ctx.sqlite.db
        .prepare(
          `SELECT m.id AS id FROM memory_l2_fts f
           JOIN memory_l2 m ON m.rowid = f.rowid
           WHERE memory_l2_fts MATCH ? ${kindClause} ${nsClause}
           ORDER BY bm25(memory_l2_fts) LIMIT ?`,
        )
        .all(...params) as Array<{ id: string }>;
      return rows.map((row, index) => ({ id: row.id, rank: index + 1 }));
    } catch {
      return []; // 非法 MATCH 语法按空结果处理
    }
  }

  /** sqlite-vec KNN 向量路（embedding 不可用/失败时返回空 → FTS-only 降级）。 */
  private async vectorSearch(
    query: string,
    limit: number,
    filter?: { kind?: string; namespace?: string },
  ): Promise<RankedId[]> {
    if (!this.embedder || query.trim() === '') return [];
    let vector: Float32Array | undefined;
    try {
      [vector] = await this.embedder.embed([query]);
    } catch (error) {
      this.logEmbedFailure(error);
      return [];
    }
    if (!vector) return [];
    if (this.currentVecDim() !== vector.length) return [];
    try {
      // vec0 KNN 不支持 JOIN 过滤：先取 KNN 再按主表 kind/namespace 过滤（k 放大补偿）
      const hasPostFilter = filter?.kind !== undefined || filter?.namespace !== undefined;
      const k = hasPostFilter ? limit * 2 : limit;
      const rows = this.ctx.sqlite.db
        .prepare('SELECT id FROM memory_l2_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance')
        .all(this.toBlob(vector), k) as Array<{ id: string }>;
      let ids = rows.map((row) => row.id);
      if (hasPostFilter && ids.length > 0) {
        const clauses: string[] = [];
        const params: unknown[] = [...ids];
        if (filter?.kind !== undefined) {
          clauses.push('kind = ?');
          params.push(filter.kind);
        }
        if (filter?.namespace !== undefined) {
          clauses.push('namespace = ?');
          params.push(filter.namespace);
        }
        const placeholders = ids.map(() => '?').join(',');
        const kept = new Set(
          (
            this.ctx.sqlite.db
              .prepare(`SELECT id FROM memory_l2 WHERE id IN (${placeholders}) AND ${clauses.join(' AND ')}`)
              .all(...params) as Array<{ id: string }>
          ).map((row) => row.id),
        );
        ids = ids.filter((id) => kept.has(id));
      }
      return ids.slice(0, limit).map((id, index) => ({ id, rank: index + 1 }));
    } catch (error) {
      this.logEmbedFailure(error);
      return [];
    }
  }

  /** 索引健康统计（记忆页/排障用：覆盖率一眼可见，防"向量全灭"静默）。 */
  indexStats(): { l2Total: number; ftsRows: number; vecRows: number; vectorEnabled: boolean; segmenterEnabled: boolean } {
    const db = this.ctx.sqlite.db;
    const count = (sql: string): number => (db.prepare(sql).get() as { n: number }).n;
    return {
      l2Total: count('SELECT COUNT(*) AS n FROM memory_l2'),
      ftsRows: count('SELECT COUNT(*) AS n FROM memory_l2_fts'),
      vecRows: count('SELECT COUNT(*) AS n FROM memory_l2_vec_rowids'),
      vectorEnabled: this.vectorEnabled,
      segmenterEnabled: this.segmenterEnabled,
    };
  }

  private upsertVector(id: string, vector: Float32Array): void {
    const db = this.ctx.sqlite.db;
    if (this.currentVecDim() !== vector.length) this.ensureVecDim(vector.length);
    db.prepare('DELETE FROM memory_l2_vec WHERE id = ?').run(id);
    db.prepare('INSERT INTO memory_l2_vec (id, embedding) VALUES (?, ?)').run(id, this.toBlob(vector));
  }

  /** Float32Array → sqlite-vec BLOB（float32 LE 原始字节）。 */
  private toBlob(vector: Float32Array): Buffer {
    return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
  }

  private logEmbedFailure(error: unknown): void {
    if (this.embedFailureLogged) return;
    this.embedFailureLogged = true;
    this.ctx.logger?.warn?.('search vector lane degraded (FTS-only): %s', String(error));
  }

  /** SQL 外内存版 RRF：score = Σ 1/(k + rank)。 */
  private rrfFuse(rankings: RankedId[][]): Array<{ id: string; score: number }> {
    const rrfK = this.config.rrfK;
    const scores = new Map<string, number>();
    for (const ranking of rankings) {
      for (const item of ranking) {
        scores.set(item.id, (scores.get(item.id) ?? 0) + 1 / (rrfK + item.rank));
      }
    }
    return [...scores.entries()]
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score);
  }
}

/** admin-server 用的工厂：从 SearchCenter 实例创建 gateway（与 createAsrGateway 同模式）。 */
export function createSearchEmbeddingGateway(
  search: import('cordis').Context['search'] | undefined,
): import('@cpmo/protocol').SearchEmbeddingGateway | undefined {
  if (search === undefined) return undefined;
  return (search as SearchCenter).embeddingGateway;
}

export const name = 'search';
export const inject = ['sqlite', 'configCenter', 'configRegistry'];

export function apply(ctx: Context, config: SearchConfig = {}): void {
  ctx.provide('search', new SearchCenter(ctx, config));
}
