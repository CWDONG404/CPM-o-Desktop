/**
 * 设置 › 数据与隐私（10-16 · 08-05「本页只留录音、存档、推送、数据路径与导出」）：
 * ① 顶部一行指引：记忆参数在「记忆」页 › 设置（记忆中心 / 前台文本记忆两面搬去记忆页的设置抽屉，pageHomes.ts）→ 去记忆页；
 * ② 前台原始存档 / 对话录音 / 推送目标（ext/session-push，没装目标时这一组不出）各一组紧凑行（通信记录 wire 台账归「开发者」）；
 * ③ 数据位置：数据目录 / 配置文件 / 日志 / 家目录（从关于页搬来，桌面端可「在文件管理器中显示」——按系统措辞，见 DataLocationRows；浏览器里给「复制路径」）；
 * ④ 导出配置：当前配置（已脱敏）一行 +「下载」。
 */
import { DatabaseOutlined } from '@ant-design/icons';
import { useMessages } from '../../../../i18n/messages';
import { ConfigExportRow, DataLocationRows } from '../../DataLocationRows';
import { featureSettingsHref } from '../../pageHomes';
import { NamespaceGroupPane } from '../NamespaceGroupPane';
import { PaneBlock } from '../PaneBlock';
import { useSectionHelpFallback } from '../useSectionHelp';
import { GuideRow } from './GuideRow';
import type { PaneProps } from './paneProps';

/** 「记忆参数在记忆页」指引行的去处：记忆页并打开它的设置抽屉（/memory?settings=memory）。 */
export const MEMORY_SETTINGS_HREF = featureSettingsHref('memory');

export function DataPane({ section, focus }: PaneProps) {
  const m = useMessages();
  const t = m.settings.modal.data;
  useSectionHelpFallback(section);
  return (
    <>
      <GuideRow guide="memory-page" icon={<DatabaseOutlined />} text={t.memoryGuide} linkLabel={t.goMemory} href={MEMORY_SETTINGS_HREF} />
      {section.available.length > 0 && <NamespaceGroupPane groups={section.available.map((namespace) => ({ namespace }))} {...(focus !== undefined ? { focus } : {})} />}
      <PaneBlock anchor="locations" title={m.about.locations.title} description={m.about.locations.intro}>
        <DataLocationRows />
      </PaneBlock>
      <PaneBlock anchor="export" title={m.about.locations.exportTitle} description={m.about.locations.exportHint}>
        <ConfigExportRow />
      </PaneBlock>
    </>
  );
}
