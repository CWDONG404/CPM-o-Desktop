/**
 * 「拉取原生配方」弹窗的预选（纯函数，无 React）：一键「应用推荐配方」时按条目的协议 / 地址挑一份配方先选上，
 * 用户仍可在下拉里换；没传偏好（标题行按钮、安装引导）时行为不变——选默认来源、默认配方（目录里排第一）。
 *
 * 挑选顺序（只在配方协议与目标协议一致的里面挑，一份都没有就回落整体默认，界面另给一句「没有该协议的配方」）：
 * ① 配方说明（description / notes）里写着条目的 WS 地址（去查询串比较）；
 * ② v4 地址 `/e/<端点名>/v1/realtime` 的端点名出现在配方 id 里（如 `/e/foo/v1/realtime` → 配方 id `foo-zh-v4`）；
 * ③ 训练 / 推理平台 job 地址 `/job/<号>/` 的 job 号出现在配方说明里（按数字边界匹配）；
 * ④ 该协议的默认配方；⑤ 该协议的第一份。
 * 配方协议 = 配方里 `o5-adapter.dialect` 的值；没写按 core 默认 semantic-v3（旧配方都是 v3）。
 */
import type { O5RecipeGroup, O5RecipePreview, O5RecipeSourceType } from '../../types/api';

/** 配方没写协议时按 core 默认（o5-adapter.dialect 的默认值）。 */
export const DEFAULT_RECIPE_DIALECT = 'semantic-v3';
const DIALECT_PATH = 'o5-adapter.dialect';

export interface RecipePreference {
  /** 优先选这一类来源；不传 = 用来源目录里的默认来源（调用方一般不钉死来源类型）。没有这类来源时也回落默认来源。 */
  sourceType?: O5RecipeSourceType;
  /** 目标协议（条目「使用」写进去的协议）。 */
  dialect?: string;
  /** 条目的 WS 地址（按地址 / 端点名 / job 号精确匹配配方）。 */
  backendWsUrl?: string;
  /** 条目名（弹窗顶部「已按『…』预选」用）。 */
  label?: string;
}

/** 配方声明的协议（o5-adapter.dialect 的配方值；没写 / 不是字符串 → semantic-v3）。 */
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

/** 按偏好挑预选的配方（没有配方 → undefined；没传协议 → 目录里的第一份 = 默认配方，与改造前一致）。 */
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

/** 偏好了协议、来源里却一份该协议的配方都没有（界面提示「下拉里是其它协议的」）。 */
export function preferenceMissed(recipes: readonly O5RecipePreview[], preference?: RecipePreference): boolean {
  const dialect = preference?.dialect?.trim();
  if (dialect === undefined || dialect === '' || recipes.length === 0) return false;
  return !recipes.some((recipe) => recipeDialectOf(recipe) === dialect);
}

/**
 * 「同时记到条目」能不能勾（调用方另要给 rememberLabel）：勾了 MiniCPM-o 5.5 配方组（配方项都在这一组），
 * 且所选配方的协议与偏好协议一致（换选了别的协议的配方，记到条目上下次「使用」会配错）。
 */
export function canRememberRecipe(recipe: Pick<O5RecipePreview, 'fields'> | undefined, groups: readonly O5RecipeGroup[], prefer: RecipePreference | undefined): boolean {
  if (recipe === undefined || !groups.includes('o5')) return false;
  const dialect = prefer?.dialect?.trim();
  return dialect === undefined || dialect === '' || recipeDialectOf(recipe) === dialect;
}
