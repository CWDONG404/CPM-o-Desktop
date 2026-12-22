/**
 * 配方来源适配器注册表（独立成文件，避免 ./index 与自带来源的适配器互相 import 成环）。
 *
 * - 内置三种来源（url / deployment / builtin 随包内置目录）在本模块求值期注册；
 * - 自带来源的适配器用 registerRecipeSourceAdapter 注册，可以同时带上自己的缺省条目
 *   （并进 DEFAULT_RECIPE_SOURCES，按 id 去重），这样「装上适配器 = 多一个来源」，不需要公共代码知道它是谁；
 * - 适配器还可以带自己的配置项（configFields）：由 withRecipeSourceConfigFields 在插件装配时并进
 *   o5-adapter 的 schema / 默认值 / uiHints——只服务于某一个来源的键（典型是它自己的访问密钥）
 *   因此不必声明在公共代码里；
 * - 没注册的 type 不会让配置整组被拒：条目原样保留，由调用方标成「该来源不可用」（见 ./index）。
 */
import type { O5RecipeSourceType } from '@cpmo/protocol';
import type { AnyConfigSchema, ConfigSpec } from '../../../services/configurable';
import { builtinRecipeSource } from './builtin';
import { BUILTIN_RECIPE_SOURCES, DEFAULT_RECIPE_SOURCES } from './defaults';
import { deploymentRecipeSource } from './deployment';
import type { RecipeSourceAdapter, RecipeSourceConfigField } from './types';
import { urlRecipeSource } from './url';

const adapters = new Map<O5RecipeSourceType, RecipeSourceAdapter>();

/** 把适配器自带的缺省条目并进活动缺省清单（已有同 id 的不动；defaultSourceFirst 排到最前）。 */
function mergeDefaultSource(adapter: RecipeSourceAdapter): void {
  const extra = adapter.defaultSource;
  if (extra === undefined) return;
  if (DEFAULT_RECIPE_SOURCES.some((source) => source.id === extra.id)) return;
  if (adapter.defaultSourceFirst === true) DEFAULT_RECIPE_SOURCES.unshift({ ...extra });
  else DEFAULT_RECIPE_SOURCES.push({ ...extra });
}

/**
 * 注册（或替换）一种来源类型的适配器，并并入它自带的缺省条目。
 * **幂等**：同一个 type 再注册即替换（Map.set），自带缺省条目按 id 去重（已有同 id 的不再并入），
 * 所以重复装配 / 热重载不会把同一条来源并进去两次。
 */
export function registerRecipeSourceAdapter(adapter: RecipeSourceAdapter): void {
  adapters.set(adapter.type, adapter);
  mergeDefaultSource(adapter);
}

/** 取某种来源类型的适配器；没注册返回 undefined（调用方按「该来源不可用」处理，不要断言非空）。 */
export function recipeSourceAdapter(type: O5RecipeSourceType): RecipeSourceAdapter | undefined {
  return adapters.get(type);
}

/**
 * 当前已注册适配器贡献的全部配置项（按注册顺序；键重名时先到先得，后到的忽略并 warn——
 * 两个适配器抢同一个键名是装配错误，但不该因此拦住启动）。
 */
export function recipeSourceConfigFields(): RecipeSourceConfigField[] {
  const out: RecipeSourceConfigField[] = [];
  const seen = new Set<string>();
  for (const adapter of adapters.values()) {
    for (const field of adapter.configFields ?? []) {
      if (seen.has(field.key)) {
        // eslint-disable-next-line no-console
        console.warn(`[o5-recipe] 配方来源适配器 ${adapter.type} 贡献的配置键 ${field.key} 与已有键重名，已忽略`);
        continue;
      }
      seen.add(field.key);
      out.push(field);
    }
  }
  return out;
}

/**
 * 把已注册适配器贡献的配置项并进一份 spec（schema / defaults / uiHints 三处同时并）。
 *
 * 在**插件装配时**调用（不是模块求值期）：这样测试里先 registerRecipeSourceAdapter 再起插件也算数，
 * 不依赖 import 求值顺序。与既有键重名的贡献一律让位给既有键（公共代码的声明是权威）。
 */
export function withRecipeSourceConfigFields<S extends AnyConfigSchema>(spec: ConfigSpec<S>): ConfigSpec<S> {
  const extra = recipeSourceConfigFields().filter((field) => !(field.key in spec.schema.shape));
  if (extra.length === 0) return spec;
  return {
    ...spec,
    schema: spec.schema.extend(Object.fromEntries(extra.map((field) => [field.key, field.schema]))),
    defaults: { ...(spec.defaults as Record<string, unknown>), ...Object.fromEntries(extra.map((field) => [field.key, field.defaultValue])) },
    uiHints: { ...spec.uiHints, ...Object.fromEntries(extra.map((field) => [field.key, field.uiHint])) },
  } as unknown as ConfigSpec<S>;
}

/** 某个贡献键留空时回退的环境变量名（没登记返回 undefined）。 */
export function recipeSourceConfigEnvName(configKey: string): string | undefined {
  return recipeSourceConfigFields().find((field) => field.key === configKey)?.envName;
}

/** 这种来源类型有没有可用的适配器。 */
export function hasRecipeSourceAdapter(type: O5RecipeSourceType): boolean {
  return adapters.has(type);
}

/**
 * 复位成「只有内置两种来源」（**仅供测试**：用例要先断言「没装适配器时不可用」再注册，
 * 不复位就只能靠用例顺序）。就地改 DEFAULT_RECIPE_SOURCES，不换数组身份——o5ConfigSpec 持有它的引用。
 */
export function resetRecipeSourceAdapters(): void {
  adapters.clear();
  DEFAULT_RECIPE_SOURCES.splice(0, DEFAULT_RECIPE_SOURCES.length, ...BUILTIN_RECIPE_SOURCES.map((source) => ({ ...source })));
  registerBuiltins();
}

function registerBuiltins(): void {
  registerRecipeSourceAdapter(urlRecipeSource);
  registerRecipeSourceAdapter(deploymentRecipeSource);
  registerRecipeSourceAdapter(builtinRecipeSource);
}

// 内置三种来源：公共代码只有这三个
registerBuiltins();
