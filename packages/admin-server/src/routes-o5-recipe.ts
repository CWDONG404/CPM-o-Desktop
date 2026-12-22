/**
 * 语音模型（MiniCPM-o 5.5）原生配方 API（设置页「拉取原生配方」的数据源）：
 * - POST /o5/native-recipe     按当前 o5-adapter 生效配置拉部署 defaults 自报面（旧接口，只读探测，保留兼容）
 * - GET  /o5/recipe-sources    来源列表（o5-adapter.recipeSources 里启用的项 + 是否就绪；默认选中第一个）
 * - POST /o5/recipes/pull      {sourceId, url?} → 拉目录 + 逐字段预览（只读；拉不到落 ok=false + failure，不抛错）
 * - POST /o5/recipes/apply     {sourceId, recipeId, url?, groups, fingerprint} → 重拉、比对指纹后按组写入
 *                              （配置文件锁定 / 不合法的字段跳过；写入走配置网关，版本历史可回滚）
 * 请求体不合法 → 400；网关未注入 → 503。
 */
import type { Request, Response, Router } from 'express';
import {
  API_CODE,
  fail,
  ok,
  type O5RecipeApplyRequest,
  type O5RecipeGateway,
  type O5RecipeGroup,
  type O5RecipePullRequest,
} from '@cpmo/protocol';
import { HTTP_BAD_REQUEST, HTTP_SERVICE_UNAVAILABLE, MSG_O5_RECIPE_NOT_WIRED } from './constants';

const RECIPE_GROUPS: readonly O5RecipeGroup[] = ['o5', 'prompts', 'router'];
/** 编号 / 指纹 / 地址的长度上限（防止异常请求体）。 */
const MAX_ID_LENGTH = 64;
const MAX_FINGERPRINT_LENGTH = 128;
const MAX_URL_LENGTH = 2_048;

function badRequest(res: Response, message: string): void {
  res.status(HTTP_BAD_REQUEST).json(fail(message, API_CODE.BAD_REQUEST));
}

function stringField(body: Record<string, unknown>, key: string, maxLength: number, required: boolean): string | undefined | Error {
  const value = body[key];
  if (value === undefined || value === null) return required ? new Error(`${key} 必填`) : undefined;
  if (typeof value !== 'string' || (required && value.trim() === '')) return new Error(`${key} 必须是非空字符串`);
  if (value.length > maxLength) return new Error(`${key} 太长（最多 ${maxLength} 字符）`);
  return value;
}

function bodyOf(req: Request): Record<string, unknown> {
  return typeof req.body === 'object' && req.body !== null && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};
}

export function parsePullRequest(body: Record<string, unknown>): O5RecipePullRequest | Error {
  const sourceId = stringField(body, 'sourceId', MAX_ID_LENGTH, true);
  if (sourceId instanceof Error) return sourceId;
  const url = stringField(body, 'url', MAX_URL_LENGTH, false);
  if (url instanceof Error) return url;
  return { sourceId: sourceId!, ...(url !== undefined ? { url } : {}) };
}

export function parseApplyRequest(body: Record<string, unknown>): O5RecipeApplyRequest | Error {
  const pull = parsePullRequest(body);
  if (pull instanceof Error) return pull;
  const recipeId = stringField(body, 'recipeId', MAX_ID_LENGTH, true);
  if (recipeId instanceof Error) return recipeId;
  const fingerprint = stringField(body, 'fingerprint', MAX_FINGERPRINT_LENGTH, true);
  if (fingerprint instanceof Error) return fingerprint;
  const groups = body.groups;
  if (!Array.isArray(groups) || groups.length === 0) return new Error('groups 必须是非空数组（o5 / prompts / router）');
  const unknown = groups.filter((group) => !RECIPE_GROUPS.includes(group as O5RecipeGroup));
  if (unknown.length > 0) return new Error(`groups 只能取 o5 / prompts / router：${unknown.map(String).join(', ')}`);
  return { ...pull, recipeId: recipeId!, fingerprint: fingerprint!, groups: [...new Set(groups as O5RecipeGroup[])] };
}

export function registerO5RecipeRoutes(router: Router, gateway?: O5RecipeGateway): void {
  const requireGateway = (res: Response): O5RecipeGateway | undefined => {
    if (!gateway) {
      res.status(HTTP_SERVICE_UNAVAILABLE).json(fail(MSG_O5_RECIPE_NOT_WIRED, API_CODE.INTERNAL));
      return undefined;
    }
    return gateway;
  };
  const sendError = (res: Response, error: unknown): void => {
    res.status(500).json(fail(String(error instanceof Error ? error.message : error), API_CODE.INTERNAL));
  };

  router.post('/o5/native-recipe', (_req, res) => {
    const recipes = requireGateway(res);
    if (!recipes) return;
    recipes
      .fetchNativeRecipe()
      .then((result) => res.json(ok(result)))
      .catch((error: unknown) => sendError(res, error));
  });

  router.get('/o5/recipe-sources', (_req, res) => {
    const recipes = requireGateway(res);
    if (!recipes) return;
    try {
      res.json(ok(recipes.listRecipeSources()));
    } catch (error) {
      sendError(res, error);
    }
  });

  router.post('/o5/recipes/pull', (req, res) => {
    const recipes = requireGateway(res);
    if (!recipes) return;
    const request = parsePullRequest(bodyOf(req));
    if (request instanceof Error) {
      badRequest(res, request.message);
      return;
    }
    recipes
      .pullRecipes(request)
      .then((result) => res.json(ok(result)))
      .catch((error: unknown) => sendError(res, error));
  });

  router.post('/o5/recipes/apply', (req, res) => {
    const recipes = requireGateway(res);
    if (!recipes) return;
    const request = parseApplyRequest(bodyOf(req));
    if (request instanceof Error) {
      badRequest(res, request.message);
      return;
    }
    recipes
      .applyRecipe(request)
      .then((result) => res.json(ok(result)))
      .catch((error: unknown) => sendError(res, error));
  });
}
