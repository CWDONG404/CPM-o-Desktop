/**
 * brain 配置默认值换新的老库迁移（BrainCenter 构造时、读配置之前调用；每次启动都跑、按条件幂等；异常吞掉不拦启动）。
 *
 * 2026-10 后台任务预算默认值整体放宽（用户要求「后台任务默认 100 轮、别那么快判超时」——glm 级模型生成一张大画布
 * 第 2 轮就撞上 60s 单轮超时被判「后台响应超时」）：maxRounds 8 → 100、timeoutMs 60s → 10 分钟、
 * totalTimeoutMs 10 分钟 → 2 小时、subtaskMaxRounds 6 → 20。
 *
 * seedDefaults 只补缺失键、从不覆盖已有行：老库里按旧默认种下的行（version=1）不会自己跟上新默认，这里替它换——
 * - 只换「从没改过的种子行」：配置中心（DB）里该键 version=1 **且**值等于旧默认，两个条件缺一不可
 *   （version>1 = 设置页 / API 写过；version=1 但值不是旧默认 = 插件装载前被脚本 / 沙盒启动器写入，同样算用户的值）；
 * - 配置文件写了该键的不动（文件优先于 DB，库里那行被遮住；文件值由文件自己管）；
 * - 换法 = ConfigService.migrateValue：旧值按原版本号补记进配置历史，再写新值（version 2、记历史、广播）——
 *   设置页「历史」两条都看得到，想退回在设置页改回去即可；
 * - 之后用户改回旧值（version 3）、或新库按新默认种下的行（version 1 但值已是新默认），都不再满足条件，不会重复动。
 */
import { BRAIN_MAX_ROUNDS, BRAIN_TIMEOUT_MS, BRAIN_TOTAL_TIMEOUT_MS } from '@cpmo/protocol';
import { BRAIN_SUBTASK_MAX_ROUNDS, CONFIG_INITIAL_VERSION } from '../../constants';
import type { ConfigService } from '../../services/config';

const BRAIN_NAMESPACE = 'brain';

/** 参与迁移的预算键。 */
export type BrainBudgetKey = 'maxRounds' | 'timeoutMs' | 'totalTimeoutMs' | 'subtaskMaxRounds';
export const BRAIN_BUDGET_KEYS: readonly BrainBudgetKey[] = ['maxRounds', 'timeoutMs', 'totalTimeoutMs', 'subtaskMaxRounds'];

/** 放宽前的旧默认值（迁移只认等于这些值的 version=1 种子行；下次再改默认值时把「上一版默认」补进来）。 */
export const LEGACY_BRAIN_BUDGET_DEFAULTS: Readonly<Record<BrainBudgetKey, number>> = {
  maxRounds: 8,
  timeoutMs: 60_000,
  totalTimeoutMs: 600_000,
  subtaskMaxRounds: 6,
};

/** 当前默认值（与 brainConfigSpec.defaults 同源常量；不直接 import spec，避免与 index.ts 循环依赖）。 */
export const FRESH_BRAIN_BUDGET_DEFAULTS: Readonly<Record<BrainBudgetKey, number>> = {
  maxRounds: BRAIN_MAX_ROUNDS,
  timeoutMs: BRAIN_TIMEOUT_MS,
  totalTimeoutMs: BRAIN_TOTAL_TIMEOUT_MS,
  subtaskMaxRounds: BRAIN_SUBTASK_MAX_ROUNDS,
};

type Log = (message: string) => void;

/** 预算值的人话（日志用）：轮数直说，时长按整小时 / 整分钟 / 秒换算。 */
function describeBudget(key: BrainBudgetKey, value: number): string {
  if (key === 'maxRounds' || key === 'subtaskMaxRounds') return `${value} 轮`;
  if (value % 3_600_000 === 0) return `${value}ms（${value / 3_600_000} 小时）`;
  if (value % 60_000 === 0) return `${value}ms（${value / 60_000} 分钟）`;
  return `${value}ms（${Math.round(value / 1000)} 秒）`;
}

/**
 * 把从没改过的旧默认种子行换成新默认值。返回本次实际换了的键（空数组 = 什么都没动）。
 * 每换一键打一行 info 日志；任何异常吞掉只打一行日志，不拦启动。
 */
export function migrateBrainBudgetDefaults(service: ConfigService, log: Log): BrainBudgetKey[] {
  const migrated: BrainBudgetKey[] = [];
  try {
    for (const key of BRAIN_BUDGET_KEYS) {
      const legacy = LEGACY_BRAIN_BUDGET_DEFAULTS[key];
      const fresh = FRESH_BRAIN_BUDGET_DEFAULTS[key];
      if (legacy === fresh) continue;
      if (service.hasFile(BRAIN_NAMESPACE, key)) continue;
      if (service.dbVersion(BRAIN_NAMESPACE, key) !== CONFIG_INITIAL_VERSION) continue;
      if (service.getDb(BRAIN_NAMESPACE, key) !== legacy) continue;
      const version = service.migrateValue(BRAIN_NAMESPACE, key, fresh);
      migrated.push(key);
      log(
        `[config] brain.${key}：从没改过的旧默认 ${describeBudget(key, legacy)} 按新默认改为 ${describeBudget(key, fresh)}` +
          `（版本 ${CONFIG_INITIAL_VERSION} → ${version}；旧值留在配置历史，设置页可改回）`,
      );
    }
  } catch (error) {
    log(`[config] brain 任务预算默认值迁移失败（已跳过，不影响启动）：${String(error instanceof Error ? error.message : error)}`);
  }
  return migrated;
}
