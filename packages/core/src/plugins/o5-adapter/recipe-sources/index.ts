/**
 * 原生配方多来源：来源列表 → 拉目录 + 逐字段预览 → 重拉比对指纹后按组写入。
 *
 * 适配器按 type 注册（registry.ts；registerRecipeSourceAdapter 可扩展）；公共代码内置 url / deployment /
 * builtin（随包内置目录，不联网、永远可用，排在清单最后当兜底），
 * 配置中心一类的来源由本发行自带的适配器注册进来（见下面的 loadExtraAdapters）。
 * 没有注册适配器的来源**照样留在列表里**，只是 ready=false、失败码 source-unknown（「该来源不可用」）——
 * 存量配置里装过又卸掉的来源不能凭空消失，更不能让 zod 把整组配置拒掉。
 * 拉取与写入都不抛错：失败落 ok=false + failure（哪个来源、哪一步、下一步怎么办）。
 */
import type {
  O5RecipeApplyRequest,
  O5RecipeApplyResult,
  O5RecipePullRequest,
  O5RecipePullResult,
  O5RecipeSourceConfig,
  O5RecipeSourcesResult,
} from '@cpmo/protocol';
import { HOMEPAGE_RECIPE_CATALOG_URL, recipeFailure } from './failures';
import { executeRecipeWrite, planRecipeWrite, previewRecipe, type RecipeConfigDeps } from './preview';
import { recipeSourceAdapter } from './registry';
import type { RecipeSourceContext } from './types';

export * from './bounded-http';
export * from './builtin';
export * from './catalog';
export * from './config-migration';
export * from './defaults';
export * from './failures';
export * from './preview';
export * from './registry';
export type { RecipeSourceAdapter, RecipeSourceContext, RecipeSourceFetchOutcome } from './types';
export { DEPLOYMENT_RECIPE_ID } from './deployment';

/**
 * 本发行自带的附加适配器：模块名是运行期字符串，不走静态解析——没有这份文件（公开版）就跳过，
 * 有就让它在 o5ConfigSpec 建好之前把自己注册进来（含它自带的缺省来源条目）。
 * 注意：走 CommonJS require，**只在编译产物（dist）里生效**；vitest 直接跑 TS 源码时解析不到，
 * 所以测试里要用某个自带适配器，请显式 registerRecipeSourceAdapter(...)。
 */
const EXTRA_ADAPTERS_MODULE = ['.', 'extra-adapters'].join('/');

function loadExtraAdapters(): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require(EXTRA_ADAPTERS_MODULE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // 没有这份文件 = 本发行不带附加来源，属正常形态；其它错误（适配器自己坏了）要说出来，但不拦启动
    if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND') {
      // eslint-disable-next-line no-console
      console.warn(`[o5-recipe] 附加配方来源适配器加载失败（已跳过，只影响这些来源）：${String(error instanceof Error ? error.message : error)}`);
    }
  }
}

loadExtraAdapters();

export interface RecipeServiceDeps extends RecipeConfigDeps {
  /** 当前 o5-adapter.recipeSources。 */
  sources: () => readonly O5RecipeSourceConfig[];
  /** 读取上下文（每次拉取现取：配置热生效）。 */
  context: (urlOverride?: string) => RecipeSourceContext;
  now?: () => number;
}

/**
 * 启用的来源（重复编号只认第一个）。**不按有没有适配器过滤**：没装适配器的来源也要出现在列表里，
 * 由 listRecipeSources 标成 ready=false / source-unknown，拉取时给「该来源不可用」的失败。
 */
function activeSources(deps: RecipeServiceDeps): O5RecipeSourceConfig[] {
  const seen = new Set<string>();
  return deps.sources().filter((source) => {
    if (!source.enabled || seen.has(source.id)) return false;
    seen.add(source.id);
    return true;
  });
}

export function listRecipeSources(deps: RecipeServiceDeps): O5RecipeSourcesResult {
  const context = deps.context();
  const sources = activeSources(deps).map((source) => {
    const adapter = recipeSourceAdapter(source.type);
    // 没装适配器：条目保留、标不可用（不是「找不到这条来源」，是「这台机器上没有读它的适配器」）
    const notReadyCode = adapter === undefined ? ('source-unknown' as const) : adapter.readiness(source, context);
    return {
      ...source,
      ready: notReadyCode === undefined,
      ...(notReadyCode !== undefined ? { notReadyCode } : {}),
      // 没有内置推荐目录时不出 suggestedUrls（留空的推荐地址不该当成一条建议发给界面）
      ...(source.type === 'url' && HOMEPAGE_RECIPE_CATALOG_URL !== '' ? { suggestedUrls: [HOMEPAGE_RECIPE_CATALOG_URL] } : {}),
    };
  });
  /*
   * 默认选中：第一个**就绪**的来源 → 退而求其次第一个「装得了的」→ 再退第一条。
   *
   * 按列表顺序取第一个就绪的，等于「外部来源能用就用外部，都不就绪才落到随包内置目录」——
   * 内置目录排在清单最后且永远就绪（见 defaults.ts），所以它是兜底而不是首选：
   * 配了模型端点就仍默认「部署自报」，装了自带来源适配器（它把自己排到最前）就仍默认那一条。
   * 这一步也是「没填端点、也没有可填的目录地址」时不再停在空输入框上的那一下——
   * 以前默认选中的是第一个装得了的来源（必然是部署自报），没填端点就是个死路。
   */
  const ready = sources.find((source) => source.ready);
  const usable = sources.find((source) => recipeSourceAdapter(source.type) !== undefined);
  return { sources, defaultSourceId: (ready ?? usable ?? sources[0])?.id ?? '' };
}

function unknownSource(request: { sourceId: string }, fetchedAt: number): O5RecipePullResult {
  return {
    ok: false,
    sourceId: request.sourceId,
    sourceLabel: request.sourceId,
    sourceType: 'url',
    location: '',
    fetchedAt,
    failure: recipeFailure({ code: 'source-unknown', step: 'prepare', sourceLabel: request.sourceId, sourceType: 'url' }),
    recipes: [],
    warnings: [],
  };
}

export async function pullRecipes(deps: RecipeServiceDeps, request: O5RecipePullRequest): Promise<O5RecipePullResult> {
  const fetchedAt = (deps.now ?? Date.now)();
  const source = activeSources(deps).find((item) => item.id === request.sourceId);
  if (source === undefined) return unknownSource(request, fetchedAt);
  const adapter = recipeSourceAdapter(source.type);
  if (adapter === undefined) {
    return {
      ok: false,
      sourceId: source.id,
      sourceLabel: source.label,
      sourceType: source.type,
      location: '',
      fetchedAt,
      failure: recipeFailure({ code: 'source-unknown', step: 'prepare', sourceLabel: source.label, sourceType: source.type }),
      recipes: [],
      warnings: [],
    };
  }
  const outcome = await adapter.fetch(source, deps.context(request.url));
  const base = {
    sourceId: source.id,
    sourceLabel: source.label,
    sourceType: source.type,
    location: outcome.location,
    fetchedAt,
    ...(outcome.deployment !== undefined ? { deployment: outcome.deployment } : {}),
  };
  if (!outcome.ok) return { ...base, ok: false, failure: outcome.failure, recipes: [], warnings: [] };
  return { ...base, ok: true, recipes: outcome.catalog.recipes.map((entry) => previewRecipe(entry, deps)), warnings: outcome.warnings };
}

export async function applyRecipeFromSource(deps: RecipeServiceDeps, request: O5RecipeApplyRequest): Promise<O5RecipeApplyResult> {
  const empty = { written: [], skipped: [], versions: {} };
  const pulled = await pullRecipes(deps, { sourceId: request.sourceId, ...(request.url !== undefined ? { url: request.url } : {}) });
  if (!pulled.ok) return { ok: false, ...(pulled.failure !== undefined ? { failure: pulled.failure } : {}), ...empty };
  const base = { sourceLabel: pulled.sourceLabel, sourceType: pulled.sourceType };
  const preview = pulled.recipes.find((recipe) => recipe.id === request.recipeId);
  if (preview === undefined) {
    return { ok: false, failure: recipeFailure({ ...base, code: 'recipe-not-found', step: 'apply', params: { detail: request.recipeId } }), ...empty };
  }
  if (preview.fingerprint !== request.fingerprint) {
    return { ok: false, failure: recipeFailure({ ...base, code: 'changed', step: 'apply' }), ...empty };
  }
  const plan = planRecipeWrite(preview, request.groups);
  if (plan.writes.size === 0) {
    return { ok: false, failure: recipeFailure({ ...base, code: 'nothing-to-write', step: 'apply' }), written: [], skipped: plan.skipped, versions: {} };
  }
  try {
    const versions = executeRecipeWrite(plan, deps);
    const written = [...plan.writes].flatMap(([namespace, values]) => Object.keys(values).map((key) => `${namespace}.${key}`));
    return { ok: true, written, skipped: plan.skipped, versions };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, failure: recipeFailure({ ...base, code: 'write-failed', step: 'apply', params: { detail } }), written: [], skipped: plan.skipped, versions: {} };
  }
}
