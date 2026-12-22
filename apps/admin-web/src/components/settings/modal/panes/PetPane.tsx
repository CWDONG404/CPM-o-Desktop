/**
 * 设置 › 桌宠（独立分组；用户反馈 10-10「外观和桌宠拆开来作为两个菜单」）：pet 面一组 =
 * 标题行（「桌宠」+ 高级设置 ›）+ 状态行（已开启但暂时隐藏时才出，一键「显示桌宠」；关着时只有「显示桌宠」开关一处）+ 角色一行（下拉；清单来自 GET /pet/role-packages/index.json）
 * + pet 常用档紧凑行（置顶方式 / 鼠标操作等枚举用文案包显示名）+ 页脚「在浏览器预览」一行。
 * 深链 ?ns=pet&field=role 由 PetPanel 自己高亮，其余字段由紧凑行高亮；分组说明（special.pet）进右侧解释面板。
 */
import { useMessages } from '../../../../i18n/messages';
import { PET_NAMESPACE, PET_OWN_FIELDS, PetPanel, PetPreviewRow } from '../../PetPanel';
import { NamespaceGroupPane } from '../NamespaceGroupPane';
import { useSectionHelpFallback } from '../useSectionHelp';
import type { PaneProps } from './paneProps';

export function PetPane({ section, focus }: PaneProps) {
  const m = useMessages();
  useSectionHelpFallback(section);
  const field = focus?.namespace === PET_NAMESPACE ? focus.field : undefined;
  // 注册表里没有 pet 面（旧服务端）：只给预览入口
  if (!section.available.includes(PET_NAMESPACE)) return <PetPreviewRow />;
  return (
    <NamespaceGroupPane
      groups={[
        {
          namespace: PET_NAMESPACE,
          exclude: PET_OWN_FIELDS,
          enumLabels: m.settings.pet.options,
          description: m.settings.special.pet.description,
          lead: <PetPanel {...(field !== undefined ? { focusField: field } : {})} />,
          tail: <PetPreviewRow />,
        },
      ]}
      {...(focus !== undefined ? { focus } : {})}
    />
  );
}
