import { deriveDefaultsBaseUrl } from './native-recipe';
import { boundedGet, type RecipeHttpGet } from './recipe-sources/bounded-http';
import { V4_INFO_PATH } from './recipe-sources/deployment-v4';

export interface ContextLimits {
  contextTokens?: number;
  maxSessionSec?: number;
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function contextCount(value: unknown, positive = false): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= (positive ? 1 : 0) ? value : undefined;
}

export function validatedContextUsage(value: unknown): { llm_position?: number; llm_cache_len?: number } {
  const usage = record(value);
  const llm_position = contextCount(usage.llm_position);
  const llm_cache_len = contextCount(usage.llm_cache_len, true);
  if (llm_position !== undefined && llm_cache_len !== undefined && llm_position > llm_cache_len) return {};
  return { ...(llm_position !== undefined ? { llm_position } : {}), ...(llm_cache_len !== undefined ? { llm_cache_len } : {}) };
}

function minimum(values: unknown[]): number | undefined {
  const valid = values.map((value) => contextCount(value, true)).filter((value): value is number => value !== undefined);
  return valid.length ? Math.min(...valid) : undefined;
}

export function mergeContextLimits(...limits: ContextLimits[]): ContextLimits {
  const contextTokens = minimum(limits.map((limit) => limit.contextTokens));
  const maxSessionSec = minimum(limits.map((limit) => limit.maxSessionSec));
  return { ...(contextTokens !== undefined ? { contextTokens } : {}), ...(maxSessionSec !== undefined ? { maxSessionSec } : {}) };
}

/** Only explicit numeric metadata is a limit; endpoint/profile/checkpoint names are not. */
function metadataLimits(value: unknown): ContextLimits {
  const root = record(value);
  const model = record(root.model);
  const usage = validatedContextUsage(root.context_usage);
  const cache = record(model.llm_static_cache ?? root.llm_static_cache);
  const defaults = record(model.session_defaults ?? root.session_defaults);
  const contextTokens = minimum([usage.llm_cache_len, model.llm_static_cache, root.llm_static_cache,
    cache.llm_cache_len, model.llm_cache_len, root.llm_cache_len, model.llm_context_limit, root.llm_context_limit]);
  const maxSessionSec = minimum([root.max_session_sec, root.max_session_seconds, model.max_session_sec, model.max_session_seconds,
    cache.max_session_sec, cache.max_session_seconds, defaults.max_session_sec, defaults.max_session_seconds]);
  return { ...(contextTokens !== undefined ? { contextTokens } : {}), ...(maxSessionSec !== undefined ? { maxSessionSec } : {}) };
}

export function createdContextLimits(raw: unknown): ContextLimits { return metadataLimits(raw); }

/** A mixed-worker endpoint is only as wide as its smallest advertised positive cache. */
export function infoContextLimits(raw: unknown): ContextLimits {
  const root = record(raw);
  const models = Array.isArray(root.models) ? root.models : [];
  return mergeContextLimits(metadataLimits(root), ...models.map(metadataLimits));
}

export const CONTEXT_INFO_TIMEOUT_MS = 2_000;
export const CONTEXT_INFO_MAX_BYTES = 256 * 1024;

/**
 * 上下文上限探测：读 <端点>/v1/info（v3 读 /info）。`headers` 必须带上会话用的那把 Token 的
 * `Authorization: Bearer`（调用方走 buildAuthHeaders）——MiniCPM-o 5.5 网关的渠道池按渠道回答 /v1/info，
 * 不带 Key = 通用渠道、探渠道池一律 404，上限就只能靠本地估。探不到一律当「没探到」，不影响会话。
 */
export async function fetchContextLimits(options: {
  backendWsUrl: string;
  dialect: string;
  headers: Record<string, string>;
  tlsInsecureSkipVerify: boolean;
}, get: RecipeHttpGet = boundedGet): Promise<ContextLimits> {
  try {
    // 非 O5 部署（GPT-Live / 第三方实时语音 provider）没有 /info：不探
    if (['gpt-live', 'gemini-live', 'qwen-omni-realtime'].includes(options.dialect)) return {};
    const base = deriveDefaultsBaseUrl(options.backendWsUrl);
    const url = `${base}${['semantic-v4', 'semantic-v5'].includes(options.dialect) ? V4_INFO_PATH : '/info'}`;
    const response = await get(url, { headers: options.headers, tlsInsecureSkipVerify: options.tlsInsecureSkipVerify,
      timeoutMs: CONTEXT_INFO_TIMEOUT_MS, maxBytes: CONTEXT_INFO_MAX_BYTES });
    return response.status === 200 ? infoContextLimits(JSON.parse(response.body)) : {};
  } catch { return {}; }
}
