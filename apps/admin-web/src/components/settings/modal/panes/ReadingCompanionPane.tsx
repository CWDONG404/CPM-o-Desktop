/**
 * 设置 › 浏览器伴读（12-04 单独成组；用户反馈「没看到伴读插件在哪设置」）：reading-companion 面一组 =
 * 标题行（「浏览器伴读」+ 高级设置 ›：端口 / 令牌 / 翻页等待）+ 伴读面板（ReadingCompanionPanel：「启用浏览器伴读」一个开关同时写插件总开关与
 * 前台伴读工具开关、半开提示与一键补全、连接状态 + 导出扩展、装扩展三步、后台三项可选开关）+ 页脚「逐个工具的开关在「能力」页 ›」。
 * 插件总开关 enabled 由面板自绘（exclude），深链 ?ns=reading-companion&field=enabled 由面板高亮「启用」那一行，其余字段在二级弹窗定位。
 * 分组说明（settings.sections.browser）进右侧解释面板；组标题行悬停 = 分组说明 + 附注（改了端口 / 令牌要重新导出扩展）。
 * 版式对照「桌宠」组（PetPane）。
 */
import { Alert } from 'antd';
import { useMessages } from '../../../../i18n/messages';
import { ReadingCompanionPanel, ReadingCompanionToolsLink } from '../../../capabilities/readingCompanion/ReadingCompanionPanel';
import { COMPANION_MASTER_KEY } from '../../../capabilities/readingCompanion/readingCompanionModel';
import { READING_COMPANION_NAMESPACE } from '../../capabilityHomes';
import { NamespaceGroupPane } from '../NamespaceGroupPane';
import { useSectionHelpFallback } from '../useSectionHelp';
import type { PaneProps } from './paneProps';

/** 面板自绘、不交给通用紧凑行的字段（分组 exclude 与二级弹窗同口径）。 */
export const READING_COMPANION_OWN_FIELDS: readonly string[] = [COMPANION_MASTER_KEY.key];

export function ReadingCompanionPane({ section, focus }: PaneProps) {
  const m = useMessages();
  useSectionHelpFallback(section);
  const field = focus?.namespace === READING_COMPANION_NAMESPACE ? focus.field : undefined;
  // 注册表里没有 reading-companion 面（旧服务端 / 插件没装上）
  if (!section.available.includes(READING_COMPANION_NAMESPACE)) return <Alert type="info" showIcon message={m.readingCompanion.status.unavailable} />;
  return (
    <NamespaceGroupPane
      groups={[
        {
          namespace: READING_COMPANION_NAMESPACE,
          exclude: READING_COMPANION_OWN_FIELDS,
          description: section.description,
          note: m.readingCompanion.advancedNote,
          lead: <ReadingCompanionPanel variant="settings" {...(field !== undefined ? { focusField: field } : {})} />,
          tail: <ReadingCompanionToolsLink />,
          // 常用档只有 enabled（面板自绘），其余在「高级设置」：通用行一条不出，也不出「没有匹配的设置项」
          hideEmptyRows: true,
        },
      ]}
      {...(focus !== undefined ? { focus } : {})}
    />
  );
}
