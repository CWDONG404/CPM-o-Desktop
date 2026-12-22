/**
 * o5-adapter.recipeSources 的老库迁移（O5Adapter 构造时、读配置之前调用；每次启动都跑、按条件幂等；异常吞掉不拦启动）。
 *
 * 2026-12 新增「随包内置示例配方」这条兜底来源（见 ./builtin）。seedDefaults 只补缺失键、从不覆盖已有行：
 * 老库里按旧默认种下的那一行 version=1 不会自己跟上新默认，于是存量用户的来源列表里永远没有这一条——
 * 而「拉取原生配方」拉不动、自定义 URL 是个填不出地址的空框，正是存量用户报的那个问题。这里替它换：
 *
 * - 只换「从没改过的种子行」：配置中心（DB）里 recipeSources 是 version=1 **且**值恰好等于「本发行的旧缺省清单」
 *   （= 当前缺省清单去掉内置目录那一条，所以内部 / 公开两棵树各自算各自的，不写死某一棵的数组），
 *   两个条件缺一不可（version>1 = 设置页 / API 改过；version=1 但值不是旧缺省 = 插件装载前被脚本 / 沙盒启动器写入，同样算用户的值）；
 * - 配置文件写了这个键的不动（文件优先于 DB，库里那行被遮住；文件值由文件自己管）；
 * - 换法 = ConfigService.migrateValue：旧值按原版本号补记进配置历史，再写新值（记历史、广播）——
 *   设置页「历史」两条都看得到，不想要这条来源在列表里关掉即可；
 * - 之后用户改过列表（version 2+）、或新库按新缺省种下的行（version 1 但值已含内置目录），都不再满足条件，不会重复动。
 */
import { CONFIG_INITIAL_VERSION } from '../../../constants';
import type { ConfigService } from '../../../services/config';
import { BUILTIN_RECIPE_SOURCE_IDS, DEFAULT_RECIPE_SOURCES } from './defaults';

const O5_NAMESPACE = 'o5-adapter';
const RECIPE_SOURCES_KEY = 'recipeSources';

type Log = (message: string) => void;

/** 键序无关的比较（DB 里存的是 JSON.stringify 的结果，键序与代码里的字面量未必一致）。 */
function sameSources(left: unknown, right: unknown): boolean {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  const normalize = (item: unknown): string => {
    if (typeof item !== 'object' || item === null) return JSON.stringify(item) ?? 'null';
    const record = item as Record<string, unknown>;
    return JSON.stringify(
      Object.keys(record)
        .sort()
        .map((key) => [key, record[key]]),
    );
  };
  return left.every((item, index) => normalize(item) === normalize(right[index]));
}

/**
 * 把从没改过的旧缺省来源清单换成含「随包内置示例配方」的新缺省。
 * 返回 true = 本次确实换了（false = 不满足条件，什么都没动）。
 */
export function migrateRecipeSourceDefaults(service: ConfigService, log: Log): boolean {
  try {
    const fresh = DEFAULT_RECIPE_SOURCES;
    // 当前缺省里没有内置目录那一条（适配器没注册 / 被改过）：没有要补的东西
    if (!fresh.some((source) => source.id === BUILTIN_RECIPE_SOURCE_IDS.builtin)) return false;
    if (service.hasFile(O5_NAMESPACE, RECIPE_SOURCES_KEY)) return false;
    if (service.dbVersion(O5_NAMESPACE, RECIPE_SOURCES_KEY) !== CONFIG_INITIAL_VERSION) return false;
    const legacy = fresh.filter((source) => source.id !== BUILTIN_RECIPE_SOURCE_IDS.builtin);
    if (!sameSources(service.getDb(O5_NAMESPACE, RECIPE_SOURCES_KEY), legacy)) return false;
    const version = service.migrateValue(O5_NAMESPACE, RECIPE_SOURCES_KEY, fresh.map((source) => ({ ...source })));
    log(
      `[config] ${O5_NAMESPACE}.${RECIPE_SOURCES_KEY}：从没改过的旧缺省来源清单（${legacy.length} 条）补上「随包内置示例配方」` +
        `（版本 ${CONFIG_INITIAL_VERSION} → ${version}；旧值留在配置历史，不想要可在设置页关掉这条来源）`,
    );
    return true;
  } catch (error) {
    log(`[config] ${O5_NAMESPACE}.${RECIPE_SOURCES_KEY} 缺省来源迁移失败（已跳过，不影响启动）：${String(error instanceof Error ? error.message : error)}`);
    return false;
  }
}
