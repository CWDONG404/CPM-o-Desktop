/** 来源适配器共用：HTTP 层失败 / 状态码 → 失败码，目录解析失败 → 失败码。 */
import type { O5RecipeFailure, O5RecipeSourceConfig } from '@cpmo/protocol';
import { RECIPE_FETCH_MAX_BYTES, RECIPE_FETCH_TIMEOUT_MS, RecipeHttpError } from './bounded-http';
import { parseRecipeCatalog } from './catalog';
import { recipeFailure } from './failures';
import type { RecipeSourceFetchOutcome } from './types';

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
/** 失败说明里最多带几条目录校验错误。 */
const MAX_DETAIL_ISSUES = 3;

export function hostOfUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** 没拿到完整响应（连不上 / 超时 / 超限 / 证书 / 重定向）。 */
export function failureFromHttpError(source: O5RecipeSourceConfig, url: string, error: unknown, target?: string): O5RecipeFailure {
  const base = { sourceLabel: source.label, sourceType: source.type, ...(target !== undefined ? { target } : {}) };
  const host = hostOfUrl(url);
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof RecipeHttpError) {
    switch (error.kind) {
      case 'timeout':
        return recipeFailure({ ...base, code: 'timeout', step: 'connect', params: { host, url, timeoutMs: RECIPE_FETCH_TIMEOUT_MS } });
      case 'too-large':
        return recipeFailure({ ...base, code: 'too-large', step: 'read', params: { host, url, maxBytes: RECIPE_FETCH_MAX_BYTES } });
      case 'tls':
        return recipeFailure({ ...base, code: 'tls', step: 'connect', params: { host, url, detail } });
      case 'redirect':
        return recipeFailure({ ...base, code: 'http-status', step: 'read', params: { host, url, detail } });
      case 'network':
        break;
    }
  }
  return recipeFailure({ ...base, code: 'unreachable', step: 'connect', params: { host, url, detail } });
}

/** 拿到了响应但状态码不是 200。 */
export function failureFromStatus(
  source: O5RecipeSourceConfig,
  url: string,
  status: number,
  options: { target?: string; detail?: string } = {},
): O5RecipeFailure {
  const code =
    status === HTTP_UNAUTHORIZED ? 'auth' : status === HTTP_FORBIDDEN ? 'forbidden' : status === HTTP_NOT_FOUND ? 'not-found' : 'http-status';
  return recipeFailure({
    sourceLabel: source.label,
    sourceType: source.type,
    code,
    step: 'read',
    ...(options.target !== undefined ? { target: options.target } : {}),
    params: { status, host: hostOfUrl(url), url, ...(options.detail !== undefined && options.detail !== '' ? { detail: options.detail } : {}) },
  });
}

/** 已解析出的 JSON → 目录（结构不对 / 空 → 失败）。 */
export function outcomeFromCatalogJson(source: O5RecipeSourceConfig, location: string, json: unknown): RecipeSourceFetchOutcome {
  const parsed = parseRecipeCatalog(json);
  if (parsed.ok) return { ok: true, location, catalog: parsed.catalog, warnings: parsed.warnings };
  const base = { sourceLabel: source.label, sourceType: source.type };
  if (parsed.empty) return { ok: false, location, failure: recipeFailure({ ...base, code: 'empty', step: 'validate' }) };
  return {
    ok: false,
    location,
    failure: recipeFailure({
      ...base,
      code: 'invalid-catalog',
      step: 'validate',
      params: { detail: parsed.errors.slice(0, MAX_DETAIL_ISSUES).join('；') },
    }),
  };
}

/** 响应体 → JSON（不是 JSON 回 undefined）。 */
export function parseJsonBody(body: string): { json: unknown } | undefined {
  try {
    return { json: JSON.parse(body) as unknown };
  } catch {
    return undefined;
  }
}
