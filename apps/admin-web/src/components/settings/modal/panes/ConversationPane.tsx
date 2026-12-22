/**
 * 设置 › 对话（10-16 · 08-02「对话只留用户能感知到的项」）：会话接入 / 会话切换与记忆两组紧凑行（会话切换「记忆方案」用文案包的选项显示名）。
 * 唤醒与人脸检测（perception）挪到「自动化」页 › 设置，声纹锁（speakerLock）挪到「权限与安全」——不加指引行，去向写在分组描述里（解释面板兜底）。
 * interaction 面的提示词字段（任务提示词 / 委派纪律中英两套 / 自定义语种）归「系统提示词」组：紧凑行与二级弹窗由 promptFields.rowHiddenFieldsOf 统一排除。
 */
import { useMessages } from '../../../../i18n/messages';
import { NamespaceGroupPane, type NamespaceGroupDef } from '../NamespaceGroupPane';
import { useSectionHelpFallback } from '../useSectionHelp';
import type { PaneProps } from './paneProps';

/** 会话切换与记忆：strategy 下拉的显示名来自 rotation 文案域（text=整理成文本记忆 / recent=只带最近原话）。 */
const ROTATION = 'rotation';

export function ConversationPane({ section, focus }: PaneProps) {
  const m = useMessages();
  useSectionHelpFallback(section);
  const groups: NamespaceGroupDef[] = section.available.map((namespace): NamespaceGroupDef => (namespace === ROTATION ? { namespace, enumLabels: { strategy: m.rotation.strategy } } : { namespace }));
  return <NamespaceGroupPane groups={groups} {...(focus !== undefined ? { focus } : {})} />;
}
