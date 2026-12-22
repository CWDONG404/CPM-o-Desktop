/**
 * 配方来源适配器接口（可扩展：按 O5RecipeSourceType 注册，新增来源类型只要实现这一接口）。
 *
 * 适配器只负责「从来源拿到一份目录」：失败一律回 ok=false + O5RecipeFailure（说清哪个来源、哪一步、
 * 下一步怎么办），绝不抛错；逐字段能否写入由 preview.ts 统一判定，适配器不碰配置。
 */
import type {
  ConfigFieldUiHint,
  O5RecipeCatalog,
  O5RecipeDeploymentInfo,
  O5RecipeFailure,
  O5RecipeFailureCode,
  O5RecipeSourceConfig,
  O5RecipeSourceType,
} from '@cpmo/protocol';
import type { z } from 'zod';
import type { DefaultsGetter } from '../native-recipe';
import type { RecipeHttpGet } from './bounded-http';

/** 适配器读取时可用的上下文（全部是值或纯函数，测试直接构造）。 */
export interface RecipeSourceContext {
  /**
   * 当前 o5-adapter 生效配置里部署来源要用的几项。dialect=semantic-v4 时部署来源读 v4 /v1/info；
   * 缺省只凭地址形状（/e/<端点名>/v1/realtime）判断。
   */
  o5: { backendWsUrl: string; backendToken: string; tlsInsecureSkipVerify: boolean; dialect?: string };
  /**
   * 读适配器**自己贡献的**那个密钥配置项（见 RecipeSourceConfigField）：传配置键名，
   * 按「配置文件 > 设置页 > 环境变量」取值；没配为 undefined → 适配器不带密钥读取。
   * 公共代码不知道有哪些键，所以这里是按名字取，不是写死某一个键。
   */
  secretOf: (configKey: string) => string | undefined;
  /** HTTP 读取（缺省 boundedGet；测试注入桩）。 */
  httpGet: RecipeHttpGet;
  /** 部署来源的 defaults 读取（缺省走 native-recipe 的 node http 实现；测试注入桩）。 */
  deploymentGetter?: DefaultsGetter;
  /** url 来源本次使用的地址（界面临时填写；缺省用来源配置里的 url）。 */
  urlOverride?: string;
}

export type RecipeSourceFetchOutcome =
  | { ok: true; location: string; catalog: O5RecipeCatalog; warnings: string[]; deployment?: O5RecipeDeploymentInfo }
  | { ok: false; location: string; failure: O5RecipeFailure; deployment?: O5RecipeDeploymentInfo };

/**
 * 适配器贡献的一个 o5-adapter 配置项（注册时并进 o5 的配置 schema / 默认值 / uiHints）。
 *
 * 为什么要这个扩展点：只服务于某一个来源的配置键（典型是它自己的只读访问密钥）**不该声明在公共代码里**——
 * 公共代码连这个来源存在都不该知道。装上适配器就多这一项（设置页自动出现、配置文档自动收录），
 * 卸掉（文件不在）就自然没有，键名一个字都不用改。
 */
export interface RecipeSourceConfigField {
  /** 配置键名（o5-adapter 命名空间下，和既有键不得重名）。 */
  readonly key: string;
  /** 该键的 zod 形状（通常 z.string()）。 */
  readonly schema: z.ZodTypeAny;
  /** 代码默认值（密钥一律空串——公共代码里不内置任何凭据）。 */
  readonly defaultValue: unknown;
  /** 设置页展示（label / help / tier / secret）。 */
  readonly uiHint: ConfigFieldUiHint;
  /** 留空时回退的环境变量名（可选）。 */
  readonly envName?: string;
}

export interface RecipeSourceAdapter {
  /** 来源类型标识（开放字符串；同一个 type 再注册一次即替换）。 */
  readonly type: O5RecipeSourceType;
  /**
   * 适配器自带的缺省来源条目：注册时并进 DEFAULT_RECIPE_SOURCES（按 id 去重，已有同 id 的不动）。
   * 装上适配器就自动多出这一项，卸掉（文件不在）就自然没有——两边同一套公共代码。
   */
  readonly defaultSource?: O5RecipeSourceConfig;
  /** 自带缺省条目是否排在内置两项之前（界面默认选中第一个可用来源）。 */
  readonly defaultSourceFirst?: boolean;
  /** 适配器自带的配置项（注册时并进 o5-adapter 的配置面；见 RecipeSourceConfigField）。 */
  readonly configFields?: readonly RecipeSourceConfigField[];
  /** 不发请求的就绪检查（缺地址 / 缺端点 / 设置不合法）：返回失败码，就绪返回 undefined。 */
  readiness(source: O5RecipeSourceConfig, context: Pick<RecipeSourceContext, 'o5' | 'secretOf' | 'urlOverride'>): O5RecipeFailureCode | undefined;
  fetch(source: O5RecipeSourceConfig, context: RecipeSourceContext): Promise<RecipeSourceFetchOutcome>;
}
