/**
 * 「字段归某个分组专属区块」的表（纯数据 + 纯函数；settingsSections 的深链落点、promptFields 的通用行隐藏、搜索的分组归属共用）。
 *
 * 2026-10-18 用户：「音色不要放在端点里，你要不单独提供一个音色的一级菜单呢？」——o5-adapter.voice 归新的一级分组「音色」（VoicePane）：
 * - 深链 ?ns=o5-adapter&field=voice（服务端 errorField / 体检 action / 搜索结果都发这个）一律落到该分组、滚到区块锚点并闪一下；
 * - 「模型与端点 › 前台语音模型 › 高级设置」二级弹窗与紧凑行不再显示这个字段（只在音色分组里选，避免两处可改）；
 * - 搜索里这一条的分组名记成「音色」，另带分组的搜索关键词（声音 / voice…）。
 * o5-adapter 这个配置面本身仍归「模型与端点」组（不改认领关系）。
 * 只 import 类型，不引入运行时依赖（settingsSections / promptFields 都 import 它，避免循环）。
 */
import type { SettingsAnchor, SettingsSectionKey } from './settingsSections';

export interface FieldHome {
  section: SettingsSectionKey;
  /** 分组里要滚到并闪一下的区块（data-anchor）。 */
  anchor?: SettingsAnchor;
}

/** `命名空间.键` → 它的专属分组与区块。 */
export const FIELD_HOMES: Readonly<Record<string, FieldHome>> = {
  'o5-adapter.voice': { section: 'voice', anchor: 'voices' },
};

export function fieldHomeOf(namespace: string | undefined | null, field: string | undefined | null): FieldHome | undefined {
  if (namespace === undefined || namespace === null || field === undefined || field === null || field === '') return undefined;
  return FIELD_HOMES[`${namespace}.${field}`];
}

/** 某配置面里归专属区块的字段（通用紧凑行 / 二级弹窗不出它们）。 */
export function homedFieldsOf(namespace: string): string[] {
  const prefix = `${namespace}.`;
  return Object.keys(FIELD_HOMES)
    .filter((id) => id.startsWith(prefix))
    .map((id) => id.slice(prefix.length));
}
