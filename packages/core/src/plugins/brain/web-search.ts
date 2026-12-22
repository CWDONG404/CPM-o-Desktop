/**
 * WebSearchChain —— web_search 工具的多服务商自动降级搜索链。
 *
 * KUI v0.2.1 搜索模块（features/search/providers|autoSearch）的 CPM-o Desktop 重写（代码零拷贝），
 * 并采纳其分析文档的收紧建议：
 * - 结果规范化（trim、去空 URL、按规范化 URL 去重、条数钳制）；
 * - 指定服务商时空结果也进免 key 兜底（KUI 原版只有报错才兜底，口径改为一致）；
 * - 按 query 语种探测 locale 传给 AnySearch（KUI 固定 en，中文召回差）；
 * - 全链总时限（KUI 串行 4 家最坏 4×30s 无上限）；
 * - 诊断 attempts 只随 payload 返回给调用侧做「无结果」说明，不喂完整错误给模型。
 *
 * 链序固定：Tavily → Serper → Brave →（免 key）AnySearch Free。
 * auto 模式只把已配 key 的服务商放进链，空结果/报错/限流（429/402）都继续下一家，
 * 第一家非空即停；指定服务商缺 key 回退 auto。
 * key/endpoint/模式全走 resolver 按次现取（配置中心/环境变量热生效），模型不接触密钥。
 */
import {
  ANYSEARCH_ENDPOINT,
  BRAVE_ENDPOINT,
  SERPER_ENDPOINT,
  WEB_SEARCH_PROVIDER_TIMEOUT_MS,
  WEB_SEARCH_TOTAL_BUDGET_MS,
} from '../../constants';

/** 统一结果项（各服务商字段映射后的最小公倍形状）。 */
export interface WebSearchResult {
  title: string;
  url: string;
  content: string;
}

/** 需要 key 的服务商（降级链固定顺序）。 */
export const WEB_SEARCH_KEYED_PROVIDERS = ['tavily', 'serper', 'brave'] as const;

export type WebSearchProviderId = (typeof WEB_SEARCH_KEYED_PROVIDERS)[number] | 'anysearch_free';

/** 服务商模式（配置中心 brain-tools.webSearchProvider）。 */
export type WebSearchMode = 'auto' | WebSearchProviderId;

/** 单服务商一次尝试的裁决（诊断用；不整段喂给模型）。 */
export interface WebSearchAttempt {
  provider: WebSearchProviderId;
  status: 'ok' | 'empty' | 'error';
  resultCount?: number;
  error?: string;
}

/** 一次搜索的全量产物：命中服务商 + 规范化结果 + 尝试台账。 */
export interface WebSearchPayload {
  query: string;
  provider: WebSearchProviderId | 'none';
  results: WebSearchResult[];
  attempts: WebSearchAttempt[];
}

/** 429/402 归类为限流：跳过该家继续链路（与普通报错同走下一家，但错误语义可辨）。 */
export class WebSearchRateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebSearchRateLimitError';
  }
}

/** resolver 注入面：key/endpoint/模式按次现取（页面改完即热生效）；fetchImpl 供测试注入。 */
export interface WebSearchChainOptions {
  provider: () => WebSearchMode;
  tavilyApiKey: () => string | undefined;
  tavilyEndpoint: () => string;
  serperApiKey: () => string | undefined;
  braveApiKey: () => string | undefined;
  fetchImpl?: typeof fetch;
}

/** query 语种探测 → AnySearch 的 language 参数（汉字→zh-CN、假名→ja、谚文→ko，其余 en）。 */
export function detectSearchLanguage(query: string): 'zh-CN' | 'ja' | 'ko' | 'en' {
  if (/[぀-ヿ]/.test(query)) return 'ja';
  if (/[가-힣]/.test(query)) return 'ko';
  if (/[一-鿿]/.test(query)) return 'zh-CN';
  return 'en';
}

/** URL 规范化（去重键）：小写协议与主机、去 hash、去尾斜杠。解析失败原样返回。 */
function normalizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    let out = parsed.toString();
    if (out.endsWith('/')) out = out.slice(0, -1);
    return out.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

/** 结果规范化：trim 各字段、丢空 URL 项、按规范化 URL 去重、截到 maxResults。 */
export function normalizeSearchResults(results: WebSearchResult[], maxResults: number): WebSearchResult[] {
  const seen = new Set<string>();
  const out: WebSearchResult[] = [];
  for (const item of results) {
    const url = item.url.trim();
    if (url === '') continue;
    const key = normalizeUrl(url);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ title: item.title.trim(), url, content: item.content.trim() });
    if (out.length >= maxResults) break;
  }
  return out;
}

export class WebSearchChain {
  constructor(private readonly options: WebSearchChainOptions) {}

  /** 已配 key 的收费/注册型服务商（降级链固定顺序；availability 展示用）。 */
  configuredProviders(): WebSearchProviderId[] {
    const keys: Record<(typeof WEB_SEARCH_KEYED_PROVIDERS)[number], string | undefined> = {
      tavily: this.options.tavilyApiKey(),
      serper: this.options.serperApiKey(),
      brave: this.options.braveApiKey(),
    };
    return WEB_SEARCH_KEYED_PROVIDERS.filter((id) => {
      const key = keys[id]?.trim();
      return key !== undefined && key !== '';
    });
  }

  /** 可用性一句话（工具管理页展示）。 */
  describe(): string {
    const configured = this.configuredProviders();
    return configured.length > 0
      ? `降级链已配 key：${configured.join('、')} · AnySearch 免 key 兜底`
      : '未配任何搜索 key · 仅 AnySearch 免 key 兜底（可配 Tavily/Serper/Brave 提升质量）';
  }

  /**
   * 主入口：按模式跑降级链，返回规范化结果 + 尝试台账（本身不抛错——
   * 各家失败都折进 attempts，全军覆没时 provider='none' 且 results 空）。
   * 唯一例外：signal 触发（任务停止 / 前台放弃）时立即中断在途请求、不再降级，抛出取消原因。
   */
  async search(query: string, maxResults: number, signal?: AbortSignal): Promise<WebSearchPayload> {
    const mode = this.options.provider();
    if (mode === 'auto') return this.searchAuto(query, maxResults, signal);

    // 指定服务商缺 key → 回退 auto（与 KUI 同口径）
    if (mode !== 'anysearch_free' && !this.configuredProviders().includes(mode)) {
      return this.searchAuto(query, maxResults, signal);
    }
    // 指定服务商：报错或空结果都进免 key 兜底（KUI 空结果不兜底——采纳文档 P2 建议改为一致）
    const chain: WebSearchProviderId[] = mode === 'anysearch_free' ? [mode] : [mode, 'anysearch_free'];
    return this.runChain(query, maxResults, chain, signal);
  }

  private searchAuto(query: string, maxResults: number, signal?: AbortSignal): Promise<WebSearchPayload> {
    return this.runChain(query, maxResults, [...this.configuredProviders(), 'anysearch_free'], signal);
  }

  private async runChain(
    query: string,
    maxResults: number,
    chain: WebSearchProviderId[],
    signal?: AbortSignal,
  ): Promise<WebSearchPayload> {
    const startedAt = Date.now();
    const attempts: WebSearchAttempt[] = [];
    for (const provider of chain) {
      // 已取消：不再发起任何请求（降级链到此为止）
      signal?.throwIfAborted();
      // 全链总时限：超预算不再发起新请求（首家不受限——预算只裁剪降级深度）
      if (attempts.length > 0 && Date.now() - startedAt >= WEB_SEARCH_TOTAL_BUDGET_MS) {
        attempts.push({ provider, status: 'error', error: '链路总时限已用尽，跳过' });
        continue;
      }
      try {
        const raw = await this.request(provider, query, maxResults, signal);
        const results = normalizeSearchResults(raw, maxResults);
        if (results.length === 0) {
          attempts.push({ provider, status: 'empty' });
          continue;
        }
        attempts.push({ provider, status: 'ok', resultCount: results.length });
        return { query, provider, results, attempts };
      } catch (error) {
        // 被取消打断的请求不是「这家服务商出错」：直接上抛，不降级到下一家
        if (signal?.aborted === true) throw error;
        attempts.push({ provider, status: 'error', error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { query, provider: 'none', results: [], attempts };
  }

  // ─── 各服务商请求（统一：独立超时、429/402 限流分类、字段映射） ───

  private request(
    provider: WebSearchProviderId,
    query: string,
    maxResults: number,
    signal?: AbortSignal,
  ): Promise<WebSearchResult[]> {
    switch (provider) {
      case 'tavily':
        return this.requestTavily(query, maxResults, signal);
      case 'serper':
        return this.requestSerper(query, maxResults, signal);
      case 'brave':
        return this.requestBrave(query, maxResults, signal);
      case 'anysearch_free':
        return this.requestAnySearch(query, maxResults, signal);
    }
  }

  /**
   * fetch 按次现取（测试 vi.stubGlobal('fetch') 可命中；fetchImpl 注入优先）。
   * 单家超时与调用方取消信号合流：任务停止 / 前台放弃时在途请求立即中断（不等各家 15s 超时）。
   */
  private doFetch(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const impl = this.options.fetchImpl ?? globalThis.fetch;
    const timeout = AbortSignal.timeout(WEB_SEARCH_PROVIDER_TIMEOUT_MS);
    return impl(url, { ...init, signal: signal !== undefined ? AbortSignal.any([timeout, signal]) : timeout });
  }

  private static ensureOk(response: Response, provider: string): void {
    if (response.status === 429 || response.status === 402) {
      throw new WebSearchRateLimitError(`${provider} http ${response.status}（限流/欠费）`);
    }
    if (!response.ok) throw new Error(`${provider} http ${response.status}`);
  }

  private async requestTavily(query: string, maxResults: number, signal?: AbortSignal): Promise<WebSearchResult[]> {
    const response = await this.doFetch(this.options.tavilyEndpoint(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.options.tavilyApiKey()?.trim() ?? ''}`,
      },
      body: JSON.stringify({ query, max_results: Math.min(maxResults, 20), search_depth: 'basic' }),
    }, signal);
    WebSearchChain.ensureOk(response, 'tavily');
    const body = (await response.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
    return (body.results ?? []).map((item) => ({
      title: item.title ?? '',
      url: item.url ?? '',
      content: item.content ?? '',
    }));
  }

  private async requestSerper(query: string, maxResults: number, signal?: AbortSignal): Promise<WebSearchResult[]> {
    const response = await this.doFetch(SERPER_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-KEY': this.options.serperApiKey()?.trim() ?? '',
      },
      body: JSON.stringify({ q: query, num: maxResults }),
    }, signal);
    WebSearchChain.ensureOk(response, 'serper');
    const body = (await response.json()) as { organic?: Array<{ title?: string; link?: string; snippet?: string }> };
    return (body.organic ?? []).slice(0, maxResults).map((item) => ({
      title: item.title ?? '',
      url: item.link ?? '',
      content: item.snippet ?? '',
    }));
  }

  private async requestBrave(query: string, maxResults: number, signal?: AbortSignal): Promise<WebSearchResult[]> {
    const params = new URLSearchParams({ q: query, count: String(maxResults) });
    const response = await this.doFetch(`${BRAVE_ENDPOINT}?${params}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Subscription-Token': this.options.braveApiKey()?.trim() ?? '',
      },
    }, signal);
    WebSearchChain.ensureOk(response, 'brave');
    const body = (await response.json()) as {
      web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
    };
    return (body.web?.results ?? []).slice(0, maxResults).map((item) => ({
      title: item.title ?? '',
      url: item.url ?? '',
      content: item.description ?? '',
    }));
  }

  private async requestAnySearch(query: string, maxResults: number, signal?: AbortSignal): Promise<WebSearchResult[]> {
    const response = await this.doFetch(ANYSEARCH_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query,
        max_results: Math.min(maxResults, 100),
        language: detectSearchLanguage(query),
      }),
    }, signal);
    WebSearchChain.ensureOk(response, 'anysearch_free');
    const body = (await response.json()) as {
      code?: number;
      message?: string;
      data?: { results?: unknown[] };
      results?: unknown[];
    };
    // 信封错误：HTTP 200 但业务 code 非 0
    if (typeof body === 'object' && body !== null && body.code !== undefined && body.code !== 0) {
      throw new Error(`anysearch_free：${typeof body.message === 'string' ? body.message : `code ${body.code}`}`);
    }
    const rawResults = Array.isArray(body.data?.results) ? body.data.results : Array.isArray(body.results) ? body.results : [];
    return rawResults.slice(0, maxResults).map((entry) => {
      const item = (entry ?? {}) as { title?: string; url?: string; content?: string; description?: string; snippet?: string };
      return {
        title: item.title ?? '',
        url: item.url ?? '',
        content: item.content ?? item.description ?? item.snippet ?? '',
      };
    });
  }
}
