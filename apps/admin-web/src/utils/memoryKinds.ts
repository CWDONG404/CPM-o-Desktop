/**
 * memory_l2 条目类别（kind）怎么显示：记忆页 L2「类别」列、成果页卡片标签 / 详情 / 筛选共用这一份（文案在 i18n memory.kinds）。
 * core 真实写入的类别：artifact（大结果落工件）、note（笔记）、distilled（任务提炼，core MEMORY_KIND_DISTILLED）；
 * 成果页另把后台命令输出算一类 run。旧数据 / 演示数据里的 distill 按 distilled 显示；不认识的类别原样显示。
 */
import type { Messages } from '../i18n/messages';

export type MemoryKindLabels = Messages['memory']['kinds'];

/** 同义别名 → 文案键。 */
const KIND_ALIASES: Readonly<Record<string, keyof MemoryKindLabels>> = { distill: 'distilled' };

/** 类别 → 显示名；文案表里没有的类别原样返回（只认自有键，不会撞上 toString 之类的原型属性）。 */
export function memoryKindLabel(labels: MemoryKindLabels, kind: string): string {
  const key = Object.prototype.hasOwnProperty.call(KIND_ALIASES, kind) ? KIND_ALIASES[kind] : kind;
  return key !== undefined && Object.prototype.hasOwnProperty.call(labels, key) ? labels[key as keyof MemoryKindLabels] : kind;
}
