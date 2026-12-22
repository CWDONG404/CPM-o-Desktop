/**
 * EmbeddingClient —— OpenAI 兼容的 /embeddings 客户端（端点由使用方配置，
 * 典型形态：自建 TEI + bge-m3，1024 维）。
 *
 * - endpoint/model/apiKey 每次调用现取（配置中心热生效，同 brain 的 LlmClient 模式）；
 * - API key 优先配置中心 search.embeddingApiKey，回退环境变量 EMBEDDING_API_KEY
 *   （能页面配置的不进环境变量；env 仅兜底）；
 * - 批量分片：单请求不超过服务端 MAX_CLIENT_BATCH_SIZE（64），默认 32 保守值；
 * - 返回 Float32Array（sqlite-vec BLOB 直写格式）。
 */

/** 单请求批大小（服务端 MAX_CLIENT_BATCH_SIZE=64，取半保守）。 */
export const EMBEDDING_BATCH_SIZE = 32;

/** 单请求超时（ms）：batch32 长文本实测 ~2s，留 10 倍余量。 */
export const EMBEDDING_TIMEOUT_MS = 30_000;

export interface EmbeddingSettings {
  /** OpenAI-compatible 基地址（含 /v1）。 */
  endpoint: string;
  model: string;
  /** 期望维度（返回不符即报错，防换模型忘迁移向量表）。 */
  dim: number;
}

export interface EmbeddingClient {
  /** 文本批量向量化（内部自动分片）。 */
  embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]>;
}

interface EmbeddingsResponse {
  data?: Array<{ index: number; embedding: number[] }>;
  error?: { message?: string };
  message?: string;
}

export class OpenAiEmbeddingClient implements EmbeddingClient {
  constructor(
    private readonly settings: () => EmbeddingSettings,
    private readonly apiKey: () => string,
  ) {}

  async embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    const out: Float32Array[] = [];
    for (let offset = 0; offset < texts.length; offset += EMBEDDING_BATCH_SIZE) {
      signal?.throwIfAborted();
      out.push(...(await this.embedBatch(texts.slice(offset, offset + EMBEDDING_BATCH_SIZE), signal)));
    }
    return out;
  }

  private async embedBatch(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> {
    const { endpoint, model, dim } = this.settings();
    const base = endpoint.replace(/\/$/, '');
    const response = await fetch(`${base}/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey()}`,
      },
      body: JSON.stringify({ input: texts, model }),
      signal: AbortSignal.any([AbortSignal.timeout(EMBEDDING_TIMEOUT_MS), ...(signal ? [signal] : [])]),
    });
    const body = (await response.json().catch(() => null)) as EmbeddingsResponse | null;
    if (!response.ok || body === null || !Array.isArray(body.data)) {
      throw new Error(
        `embedding http ${response.status}: ${body?.error?.message ?? body?.message ?? 'bad response'}`,
      );
    }
    // 服务端保证 index 对齐，仍按 index 排序防御
    const sorted = [...body.data].sort((a, b) => a.index - b.index);
    if (sorted.length !== texts.length || sorted.some((item, index) => item.index !== index)) {
      throw new Error('embedding response indices do not match input');
    }
    return sorted.map((item) => {
      if (item.embedding.length !== dim) {
        throw new Error(`embedding dim mismatch: got ${item.embedding.length}, want ${dim}（换模型需迁移向量表）`);
      }
      return Float32Array.from(item.embedding);
    });
  }
}
