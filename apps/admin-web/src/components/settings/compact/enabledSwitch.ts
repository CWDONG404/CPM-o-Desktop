/**
 * 插件级「启用」开关的行名与关闭确认（纯函数；CompactFieldRow 与单测共用）。IA 1015 · 08-02 / 08-03 / 08-04：
 *
 * - core 给每个 namespace 自动补的 enabled 开关（services/configurable.ts withEnabledField）标签只有「启用」，
 *   危险项（会话接入 / 数据分发 / 输入过滤与自动触发）是「启用（危险）」——一列行里看不出在开关什么。
 *   前端这一层补上对象名：「启用 + 组名」（组名 = 设置里的分组短名，没有短名用注册表 label），不改 core 注册表的 label；
 * - 识别「光秃秃」：键是 enabled 且标签就是通用标签。通用标签认三种形态——当前语言（config 覆盖层翻好的）、
 *   en（覆盖层缺项时的回落）与中文原文（覆盖层都没有时）；标签已经自带对象名的（「启用委派路由器」「显示桌宠」…）原样不动；
 * - 关闭确认（行内不写说明，后果在操作时说）：危险开关关闭前弹确认框，正文 = 注册表说明（就是后果；为空时用通用一句），
 *   与拓扑页「停用（演练）」的确认同一做法；权限面的开关另有专名「启用授权确认」，关闭前确认「所有工具都不再询问，等同放手档」。
 *   打开不确认。
 */
import { getMessages, type Messages } from '../../../i18n/messages';
import type { ConfigFieldDescriptor } from '../../../types/api';

/** 插件级开关的标准字段名（= core PLUGIN_ENABLED_KEY）。 */
export const ENABLED_KEY = 'enabled';
/** 开关有专名的 namespace（权限：关掉 = 不再询问任何工具）。 */
export const PERMISSION_NAMESPACE = 'permission';

type EnabledText = Messages['settings']['compact']['enabledSwitch'];

export interface ConfirmOff {
  title: string;
  description: string;
  okText: string;
}

export interface EnabledSwitch {
  /** 行名（替换注册表的通用标签）。 */
  label: string;
  /** 关闭前的确认框；undefined = 直接关。 */
  confirmOff?: ConfirmOff;
}

export type EnabledKind = 'bare' | 'danger';

/** 通用标签的三种形态：当前语言 / en 回落 / 中文原文。 */
function genericForms(text: EnabledText): ReadonlyArray<Pick<EnabledText, 'bare' | 'danger'>> {
  return [text, getMessages('en').settings.compact.enabledSwitch, getMessages('zh-CN').settings.compact.enabledSwitch];
}

/** 字段是不是光秃秃的插件级开关：bare =「启用」，danger =「启用（危险）」；其余（含标签自带对象名的）undefined。 */
export function enabledKindOf(field: Pick<ConfigFieldDescriptor, 'key' | 'uiHint'>, text: EnabledText): EnabledKind | undefined {
  if (field.key !== ENABLED_KEY) return undefined;
  const label = field.uiHint.label.trim();
  const forms = genericForms(text);
  if (forms.some((form) => form.bare === label)) return 'bare';
  if (forms.some((form) => form.danger === label)) return 'danger';
  return undefined;
}

/**
 * 行名与关闭确认（不是光秃秃的插件级开关 → undefined，调用方照用注册表标签）。
 * groupName 缺省（调用方拿不到分组名）时不改名，只保留危险确认。
 */
export function enabledSwitchOf(namespace: string, field: Pick<ConfigFieldDescriptor, 'key' | 'uiHint'>, groupName: string | undefined, m: Messages): EnabledSwitch | undefined {
  const text = m.settings.compact.enabledSwitch;
  const kind = enabledKindOf(field, text);
  if (kind === undefined) return undefined;
  if (namespace === PERMISSION_NAMESPACE) {
    return {
      label: text.permission.label,
      confirmOff: { title: text.permission.offTitle, description: text.permission.offDescription(m.common.permissionTiers.handsOff.label), okText: text.offOk },
    };
  }
  const name = groupName !== undefined && groupName.trim() !== '' ? groupName.trim() : undefined;
  if (kind === 'bare') return { label: name !== undefined ? text.named(name) : field.uiHint.label };
  const help = field.uiHint.help?.trim() ?? '';
  return {
    label: name !== undefined ? text.namedDanger(name) : field.uiHint.label,
    confirmOff: { title: text.offTitle(name ?? field.uiHint.label), description: help !== '' ? help : text.offFallback, okText: text.offOk },
  };
}
