/**
 * 默认提示词收敛（ConfigurablePlugin 注册期调用：每次启动都跑、按条件幂等、不占 user_version 迁移号；异常吞掉不拦启动）。
 *
 * seedDefaults 只补缺失键、从不覆盖已有行，sqlite v26 / v27 / v28 又都是一次性迁移——之后再改默认提示词，库里存着旧默认原文的
 * 安装就一直停在旧版（2026-10-10 实测：装着 0.2.14 的机器，brain.systemPrompt 还是 0.2.10 的默认文本）。这里每次启动替它跟上：
 * - 只换「整段就是历史上某个默认文本」的值（@cpmo/protocol isHistoricalDefault：按字段比、空白归一后逐字相同；与就绪体检 /
 *   v28 同一份规则，不另抄）；不论 version 是几（设置页「恢复默认」写下的也是默认文本，不算自定义）；
 * - 不动：自定义过的值（哪怕是在旧默认上改了一个字）；已是当前默认的；不是字符串的脏值；配置文件写了该键的（文件优先，库里那行
 *   被遮住；文件里的旧默认由体检提醒、去文件里改）；用户从历史里退回过的旧默认（见 wentBack）；
 * - 换法 = ConfigService.migrateValue：旧值没在历史里就按原版本号补记，再写当前默认（version +1、记历史、广播）——设置页「历史」
 *   能恢复；每换一键打一行 info 日志（键、版本号、原因，不打印提示词原文）。
 * 改默认提示词时只需把被换掉那版的指纹加进 HISTORICAL_DEFAULT_FINGERPRINTS（core 的 prompt-freshness 测试会提示），不用再写迁移。
 */
import { isHistoricalDefault, normalizePromptText, PROMPT_DEFAULT_FIELDS, promptFingerprint } from '@cpmo/protocol';
import type { ConfigService } from './config';

type Log = (message: string) => void;

// eslint-disable-next-line no-console
const defaultLog: Log = (message) => console.info(message);

/** 空白归一后是否同一段文本。 */
function sameText(a: string, b: string): boolean {
  return normalizePromptText(a) === normalizePromptText(b);
}

/** 是不是某版默认文本（当前默认或历史默认）。 */
function isDefaultText(value: unknown, fresh: string, field: string): value is string {
  return typeof value === 'string' && (sameText(value, fresh) || isHistoricalDefault(value, field));
}

/**
 * 用户亲手退回过这段旧默认：配置历史里它在更低的版本出现过、紧接着的下一版换成了另一段默认文本（本收敛 / v28 / 「恢复默认」换过），
 * 现在又回到了它——只能是从「历史」恢复或手贴回来的。尊重用户、不再换，否则每次启动都会把用户的选择冲掉。
 */
function wentBack(service: ConfigService, namespace: string, key: string, value: string, fresh: string, field: string): boolean {
  const version = service.dbVersion(namespace, key);
  const entries = service
    .history(namespace)
    .filter((entry) => entry.key === key)
    .sort((a, b) => a.version - b.version || a.id - b.id);
  return entries.some((entry, index) => {
    if (entry.version >= version || typeof entry.value !== 'string' || !sameText(entry.value, value)) return false;
    const next = entries[index + 1];
    return next !== undefined && isDefaultText(next.value, fresh, field) && !sameText(next.value, value);
  });
}

/**
 * 把本配置面里「还是旧版默认原文」的提示词换成当前默认值（defaults = 配置面的默认值，即「恢复默认」写的那份）。
 * 只看 PROMPT_DEFAULT_FIELDS（体检那几段 + 全部开放编辑的段）里属于本 namespace 的键；返回本次实际换了的键（空数组 = 什么都没动）。
 */
export function convergePromptDefaults(namespace: string, defaults: Record<string, unknown>, service: ConfigService, log: Log = defaultLog): string[] {
  const converged: string[] = [];
  for (const item of PROMPT_DEFAULT_FIELDS) {
    if (item.namespace !== namespace) continue;
    const { key } = item;
    const field = `${namespace}.${key}`;
    try {
      const fresh = defaults[key];
      // 当前默认本身在历史清单里 = 指纹表维护错了：别在两版之间来回换
      if (typeof fresh !== 'string' || isHistoricalDefault(fresh, field)) continue;
      if (service.hasFile(namespace, key) || !service.hasDb(namespace, key)) continue;
      const value = service.getDb(namespace, key);
      if (typeof value !== 'string' || !isHistoricalDefault(value, field)) continue;
      if (wentBack(service, namespace, key, value, fresh, field)) continue;
      const from = service.dbVersion(namespace, key);
      const to = service.migrateValue(namespace, key, fresh);
      converged.push(key);
      log(
        `[config] ${field}：库里是旧版默认原文（指纹 ${promptFingerprint(value)}），换成当前默认` +
          `（版本 ${from} → ${to}；旧值留在配置历史，设置页「历史」可恢复）`,
      );
    } catch (error) {
      log(`[config] ${field} 默认提示词收敛失败（已跳过，不影响启动）：${String(error instanceof Error ? error.message : error)}`);
    }
  }
  return converged;
}
