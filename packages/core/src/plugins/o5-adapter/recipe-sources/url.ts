/**
 * 自定义 URL 来源：GET 一个配方目录 JSON（{"version":1,"recipes":[…]}），不带任何凭据。
 * 首页静态目录（HOMEPAGE_RECIPE_CATALOG_URL）是推荐备选；任何能直接下载 JSON 的地址都行（对象存储、静态站）。
 */
import { failureFromHttpError, failureFromStatus, hostOfUrl, outcomeFromCatalogJson, parseJsonBody } from './common';
import { recipeFailure } from './failures';
import type { RecipeSourceAdapter, RecipeSourceFetchOutcome } from './types';

const HTTP_OK = 200;

function effectiveUrl(sourceUrl: string | undefined, override: string | undefined): string {
  const fromOverride = override?.trim() ?? '';
  return fromOverride !== '' ? fromOverride : (sourceUrl ?? '').trim();
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export const urlRecipeSource: RecipeSourceAdapter = {
  type: 'url',
  readiness(source, context) {
    const url = effectiveUrl(source.url, context.urlOverride);
    if (url === '') return 'missing-url';
    return isHttpUrl(url) ? undefined : 'invalid-config';
  },
  async fetch(source, context): Promise<RecipeSourceFetchOutcome> {
    const base = { sourceLabel: source.label, sourceType: source.type };
    const url = effectiveUrl(source.url, context.urlOverride);
    if (url === '') return { ok: false, location: '', failure: recipeFailure({ ...base, code: 'missing-url', step: 'prepare' }) };
    if (!isHttpUrl(url)) {
      return { ok: false, location: url, failure: recipeFailure({ ...base, code: 'invalid-config', step: 'prepare', params: { url } }) };
    }
    let response;
    try {
      response = await context.httpGet(url, {});
    } catch (error) {
      return { ok: false, location: url, failure: failureFromHttpError(source, url, error) };
    }
    if (response.status !== HTTP_OK) return { ok: false, location: response.url, failure: failureFromStatus(source, response.url, response.status) };
    const parsed = parseJsonBody(response.body);
    if (parsed === undefined) {
      return { ok: false, location: response.url, failure: recipeFailure({ ...base, code: 'not-json', step: 'read', params: { host: hostOfUrl(response.url), url: response.url } }) };
    }
    const json = parsed.json;
    if (typeof json !== 'object' || json === null || !('recipes' in json)) {
      return {
        ok: false,
        location: response.url,
        failure: recipeFailure({ ...base, code: 'bad-response', step: 'validate', params: { url: response.url, detail: '缺少 recipes 列表' } }),
      };
    }
    return outcomeFromCatalogJson(source, response.url, json);
  },
};
