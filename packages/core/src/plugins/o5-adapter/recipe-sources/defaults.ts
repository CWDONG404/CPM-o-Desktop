/**
 * o5-adapter.recipeSources 的 zod 形状与内置默认两项（语音模型部署自报 / 自定义 URL）。
 * 默认值只写读取位置、不含任何凭据，也不内置任何配方服务地址：要从自建的配置中心拉配方，
 * 用 registerRecipeSourceAdapter 注册一个适配器、再在这份列表里加一条即可（type 随适配器扩展）。
 * 适配器要用的只读访问密钥由适配器**自己贡献一个配置项**（RecipeSourceConfigField），
 * 不在公共代码里声明；取值走「配置文件 > 设置页 > 环境变量」，默认永远是空的。
 */
import { z } from 'zod';
import type { O5RecipeSourceConfig } from '@cpmo/protocol';
import { BUILTIN_RECIPE_SOURCE_TYPE } from './builtin';

/** 来源列表上限。 */
export const RECIPE_SOURCES_MAX = 20;
const SOURCE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SOURCE_TYPE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SOURCE_LABEL_MAX = 80;

/** 内置来源编号（界面按编号给内置来源出六语名字）。 */
export const BUILTIN_RECIPE_SOURCE_IDS = { deployment: 'deployment', customUrl: 'custom-url', builtin: 'builtin' } as const;

export const recipeSourceSchema = z.object({
  id: z.string().regex(SOURCE_ID_PATTERN, '来源编号只能用小写字母、数字和 . _ -'),
  label: z.string().trim().min(1).max(SOURCE_LABEL_MAX),
  /**
   * 来源类型是开放字符串（不是枚举）：装了对应适配器才解析得了，没装的条目照样留在配置里
   * （界面标成「该来源不可用」）。用枚举会让「装过某个来源适配器、后来没装」的存量配置整组被拒。
   */
  type: z.string().regex(SOURCE_TYPE_PATTERN, '来源类型只能用小写字母、数字和 . _ -'),
  enabled: z.boolean().default(true),
  server: z.string().optional(),
  app: z.string().optional(),
  env: z.string().optional(),
  namespace: z.string().optional(),
  url: z.string().optional(),
});

export const recipeSourcesSchema = z
  .array(recipeSourceSchema)
  .max(RECIPE_SOURCES_MAX)
  .refine((sources) => new Set(sources.map((source) => source.id)).size === sources.length, '来源编号不能重复');

/**
 * 内置三项（公共代码只有这三个来源；自带来源的适配器注册时并进下面那份活动清单）。
 * 顺序即界面默认选中的优先顺序（见 ./index 的 listRecipeSources：默认选中第一个**就绪**的来源）：
 * 随包内置目录排最后，所以它只在外部来源一个都不就绪时才被默认选中——它是兜底，不是首选。
 */
export const BUILTIN_RECIPE_SOURCES: readonly O5RecipeSourceConfig[] = Object.freeze([
  { id: BUILTIN_RECIPE_SOURCE_IDS.deployment, label: '语音模型部署自报', type: 'deployment', enabled: true },
  { id: BUILTIN_RECIPE_SOURCE_IDS.customUrl, label: '自定义 URL（JSON）', type: 'url', enabled: true, url: '' },
  { id: BUILTIN_RECIPE_SOURCE_IDS.builtin, label: '随包内置示例配方', type: BUILTIN_RECIPE_SOURCE_TYPE, enabled: true },
]);

/**
 * o5-adapter.recipeSources 的缺省清单（= 内置三项 + 已注册适配器自带的缺省条目）。
 * registerRecipeSourceAdapter 会就地并入自带条目，所以这份是活动数组、不是常量快照——
 * 注册发生在 o5ConfigSpec 建好之前（registry 在模块求值期注册内置项与附加适配器）。
 *
 * 存量库里这份清单早被 seedDefaults 落成了 version=1 的种子行，加一条内置来源不会自己跟上新默认：
 * 老库的补法见 ./config-migration（只换从没改过的种子行）。
 */
export const DEFAULT_RECIPE_SOURCES: O5RecipeSourceConfig[] = BUILTIN_RECIPE_SOURCES.map((source) => ({ ...source }));
