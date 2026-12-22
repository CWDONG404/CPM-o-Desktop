/**
 * 体检项的呈现口径（纯函数，无 React 依赖；就绪中心抽屉、诊断体检 PrecheckPanel、单测共用）：
 * - 状态：off（配置关闭而非缺失）按「未开启」呈现，不当问题报；其余与服务端 status 同名；
 * - 标签：文案包按服务端 item.key 查（settings.precheck.labels），查不到用服务端 label；
 *   「已存提示词」一项有问题时换成「提示词可能已过期」（与就绪清单的提醒行同一个标题）。
 * 原先写在 PrecheckPanel 里，搬来给就绪中心复用（PrecheckPanel 原样再导出，旧引用不变）。
 */
import type { Messages } from '../../i18n/messages';
import type { HealthPrecheckItem } from '../../types/api';

export type PrecheckRowState = 'ok' | 'off' | 'warn' | 'fail';

export function rowState(item: Pick<HealthPrecheckItem, 'status' | 'off'>): PrecheckRowState {
  if (item.off === true) return 'off';
  return item.status;
}

/** 项目标签：labels 是固定键对象，这里按 string 索引。 */
export function itemLabel(m: Messages, item: HealthPrecheckItem): string {
  if (item.key === 'prompt-freshness' && item.status !== 'ok') return m.setup.essentials.promptFreshness.title;
  return (m.settings.precheck.labels as Record<string, string | undefined>)[item.key] ?? item.label;
}
