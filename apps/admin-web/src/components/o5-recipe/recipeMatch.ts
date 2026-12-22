/**
 * 用户仍可在下拉里换；没传偏好（标题行按钮、安装引导）时行为不变——选默认来源、默认配方（目录里排第一）。
 *
 * ① 配方说明（description / notes）里写着条目的 WS 地址（去查询串比较）；
 * ② v4 地址 `/e/<端点名>/v1/realtime` 的端点名出现在配方 id 里（如 `/e/foo/v1/realtime` → 配方 id `foo-zh-v4`）；
 * ③ 训练 / 推理平台 job 地址 `/job/<号>/` 的 job 号出现在配方说明里（按数字边界匹配）；
 */
import type { O5RecipeGroup, O5RecipePreview, O5RecipeSourceType } from '../../types/api';

export const DEFAULT_RECIPE_DIALECT = 'semantic-v3';
const DIALECT_PATH = 'o5-adapter.dialect';

export interface RecipePreference {
  /** 优先选这一类来源；不传 = 用来源目录里的默认来源（调用方一般不钉死来源类型）。没有这类来源时也回落默认来源。 */
  sourceType?: O5RecipeSourceType;
  dialect?: string;
  /** 条目的 WS 地址（按地址 / 端点名 / job 号精确匹配配方）。 */
  backendWsUrl?: string;
  /** 条目名（弹窗顶部「已按『…』预选」用）。 */
  label?: string;
}

export function recipeDialectOf(recipe: Pick<O5RecipePreview, 'fields'>): string {
  const value = recipe.fields.find((field) => field.path === DIALECT_PATH)?.next;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : DEFAULT_RECIPE_DIALECT;
}

/** WS 地址的比较形：去查询串 / 片段与末尾斜杠、小写（空 → 空串）。 */
export function comparableUrl(url: string | undefined): string {
  return (url ?? '').trim().split(/[?#]/)[0]!.replace(/\/+$/, '').toLowerCase();
}

/** v4 地址里的端点名（`/e/<端点名>/v1/realtime`；不是这个形状 → undefined）。 */
export function v4EndpointNameOf(url: string | undefined): string | undefined {
  const match = /\/e\/([^/?#]+)\/v1\/realtime(?:[/?#]|$)/i.exec((url ?? '').trim());
  return match?.[1];
}

/** 赛博坦 job 暴露地址里的 job 号（`/job/<数字>/`；没有 → undefined）。 */
export function jobIdOf(url: string | undefined): string | undefined {
  const match = /\/job\/(\d+)(?:[/?#]|$)/i.exec((url ?? '').trim());
  return match?.[1];
}

function recipeText(recipe: Pick<O5RecipePreview, 'description' | 'notes'>): string {
  return `${recipe.description ?? ''}\n${recipe.notes ?? ''}`.toLowerCase();
}

export function pickPreferredRecipe(recipes: readonly O5RecipePreview[], preference?: RecipePreference): O5RecipePreview | undefined {
  const fallback = recipes[0];
  const dialect = preference?.dialect?.trim();
  if (dialect === undefined || dialect === '') return fallback;
  const candidates = recipes.filter((recipe) => recipeDialectOf(recipe) === dialect);
  if (candidates.length === 0) return fallback;
  const url = comparableUrl(preference?.backendWsUrl);
  const byUrl = url !== '' ? candidates.find((recipe) => recipeText(recipe).includes(url)) : undefined;
  if (byUrl !== undefined) return byUrl;
  const endpoint = v4EndpointNameOf(preference?.backendWsUrl)?.toLowerCase();
  const byEndpoint = endpoint !== undefined ? candidates.find((recipe) => recipe.id.toLowerCase().includes(endpoint)) : undefined;
  if (byEndpoint !== undefined) return byEndpoint;
  const job = jobIdOf(preference?.backendWsUrl);
  const jobPattern = job !== undefined ? new RegExp(`(^|\\D)${job}(\\D|$)`) : undefined;
  const byJob = jobPattern !== undefined ? candidates.find((recipe) => jobPattern.test(recipeText(recipe))) : undefined;
  return byJob ?? candidates.find((recipe) => recipe.default) ?? candidates[0];
}

export function preferenceMissed(recipes: readonly O5RecipePreview[], preference?: RecipePreference): boolean {
  const dialect = preference?.dialect?.trim();
  if (dialect === undefined || dialect === '' || recipes.length === 0) return false;
  return !recipes.some((recipe) => recipeDialectOf(recipe) === dialect);
}

/**
 */
export function canRememberRecipe(recipe: Pick<O5RecipePreview, 'fields'> | undefined, groups: readonly O5RecipeGroup[], prefer: RecipePreference | undefined): boolean {
  if (recipe === undefined || !groups.includes('o5')) return false;
  const dialect = prefer?.dialect?.trim();
  return dialect === undefined || dialect === '' || recipeDialectOf(recipe) === dialect;
}
