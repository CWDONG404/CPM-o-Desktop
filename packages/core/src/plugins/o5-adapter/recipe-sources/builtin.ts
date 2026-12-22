/**
 * 随包内置配方来源：读应用自带的那份配方目录（assets/builtin-recipes.catalog.json），不联网、不带凭据。
 *
 * 它是兜底来源——外部来源（部署自报 / 自定义 URL / 本发行自带的配置中心来源）能用时仍然优先外部，
 * 一个外部来源都不就绪时界面默认选中这一条，所以「拉取原生配方」在任何网络环境下都有东西可选，
 * 不会停在一个填不出地址的空输入框上（见 ./index 的 listRecipeSources 默认选中规则）。
 *
 * 目录内容是**数据**（与其它来源的目录一样不做本地化）：一条端点、凭据、部署专属值都没有，
 * 所以同一份文件对每个发行版都成立，不必按发行分叉。要换成自己的一份，直接改这个 JSON 即可。
 */
import fs from 'node:fs';
import path from 'node:path';
import { outcomeFromCatalogJson, parseJsonBody } from './common';
import { recipeFailure } from './failures';
import type { RecipeSourceAdapter, RecipeSourceFetchOutcome } from './types';

/** 来源类型标识（界面按它出类型标签；与来源编号 BUILTIN_RECIPE_SOURCE_IDS.builtin 同名是巧合，两者含义不同）。 */
export const BUILTIN_RECIPE_SOURCE_TYPE = 'builtin';
/** 随包配方目录的文件名（随 assets/ 一起被 package.json 的 build 拷进 dist）。 */
export const BUILTIN_RECIPE_CATALOG_FILE = 'builtin-recipes.catalog.json';

/**
 * 随包配方目录的路径：运行期 dist/plugins/o5-adapter/assets、测试期 src 下同名目录
 * （与 init-audio.ts 的随包音频同一个目录、同一套解析方式）。
 */
export function builtinRecipeCatalogPath(): string {
  return path.join(__dirname, '..', 'assets', BUILTIN_RECIPE_CATALOG_FILE);
}

/**
 * 随包目录读不到 / 不是 JSON：这不是「地址写错了」，而是安装不完整（文件本该随包），
 * 所以通用文案（检查地址拼写、换个公开可读的地址）全都不适用，这里自带 what / nextStep。
 */
function brokenAsset(
  source: Parameters<RecipeSourceAdapter['fetch']>[0],
  code: 'not-found' | 'not-json',
  detail: string,
) {
  return recipeFailure({
    sourceLabel: source.label,
    sourceType: source.type,
    code,
    step: code === 'not-found' ? 'prepare' : 'read',
    what: code === 'not-found' ? '随应用带的那份配方目录不在（安装可能不完整）' : '随应用带的那份配方目录不是合法 JSON（安装可能已损坏）',
    nextStep: '重新安装 CPM-o Desktop；在那之前请改选其它配方来源（部署自报 / 自定义 URL）',
    params: { detail },
  });
}

export const builtinRecipeSource: RecipeSourceAdapter = {
  type: BUILTIN_RECIPE_SOURCE_TYPE,
  /**
   * 不发请求，所以只要文件在就算就绪——这条来源没有地址、没有密钥、没有前置设置要填。
   * 文件不在（打包漏了 / 安装损坏）如实报 not-found，不假装就绪。
   */
  readiness() {
    return fs.existsSync(builtinRecipeCatalogPath()) ? undefined : 'not-found';
  },
  async fetch(source): Promise<RecipeSourceFetchOutcome> {
    // 读取位置直接给文件路径：用户一眼看出这份目录是随包的、不是从网上拉的
    const location = builtinRecipeCatalogPath();
    let raw: string;
    try {
      raw = fs.readFileSync(location, 'utf8');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, location, failure: brokenAsset(source, 'not-found', detail) };
    }
    const parsed = parseJsonBody(raw);
    if (parsed === undefined) return { ok: false, location, failure: brokenAsset(source, 'not-json', location) };
    return outcomeFromCatalogJson(source, location, parsed.json);
  },
};
