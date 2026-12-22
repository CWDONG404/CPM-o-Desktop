/**
 * 设置 › 权限与安全（10-16 · 08-04）：三组——
 * - 权限档位：标题行 + 档位一行（PermissionPanel：Segmented 三档，档位说明进右侧解释面板）+ 其余常用字段的紧凑行（排除档位字段；
 *   高风险工具前缀只在「高级设置」里，见 settingsSections.ADVANCED_ONLY_FIELDS）。分组说明（special.permission）进解释面板；
 * - 命令执行（executor，原「任务与工具 › 执行器」）：允许清单 / 阻断正则 / 超时直接在这里改——原来那行「命令允许清单 › 去配允许清单」跳转删掉；
 * - 声纹锁（speakerLock，原「对话」组）：标题行与配置行之间挂默认模型卡（SpeakerLockModelCard），「工作模式」用文案包的选项显示名。
 */
import { useMessages } from '../../../../i18n/messages';
import { PermissionPanel } from '../../PermissionPanel';
import { SpeakerLockModelCard } from '../../SpeakerLockModelCard';
import { NamespaceGroupPane, type NamespaceGroupDef } from '../NamespaceGroupPane';
import { useSectionHelpFallback } from '../useSectionHelp';
import type { PaneProps } from './paneProps';

export const PERMISSION_NAMESPACE = 'permission';
/** 档位行已经承载的字段，不在紧凑行里重复。 */
export const PERMISSION_TIER_FIELDS: readonly string[] = ['tier'];
const SPEAKER_LOCK = 'speakerLock';

export function PermissionPane({ section, focus }: PaneProps) {
  const m = useMessages();
  useSectionHelpFallback(section);
  const field = focus?.namespace === PERMISSION_NAMESPACE ? focus.field : undefined;
  const lead = <PermissionPanel {...(field !== undefined ? { focusField: field } : {})} />;
  const groups: NamespaceGroupDef[] = section.available.map((namespace): NamespaceGroupDef => {
    if (namespace === PERMISSION_NAMESPACE) return { namespace, exclude: PERMISSION_TIER_FIELDS, description: m.settings.special.permission.description, lead };
    if (namespace === SPEAKER_LOCK) return { namespace, enumLabels: { mode: m.settings.speakerLock.mode }, lead: <SpeakerLockModelCard /> };
    return { namespace };
  });
  // 注册表里没有 permission 面（旧服务端）：档位行照样给，放在最前
  const tierOnly = !section.available.includes(PERMISSION_NAMESPACE);
  return (
    <>
      {tierOnly && lead}
      {groups.length > 0 && <NamespaceGroupPane groups={groups} {...(focus !== undefined ? { focus } : {})} />}
    </>
  );
}
