/**
 * 设置 › 外观：两块叠放——界面风格（AppearanceRows：风格 / 透明度 / 配色各一行，长说明进右侧解释面板；深链 ?ns=appearance&field=… 由它按 data-key 定位）
 * / 语言（LanguagePanel：显示语言一行）。桌宠已独立成组（PetPane）。
 */
import { useMessages } from '../../../../i18n/messages';
import { AppearanceRows } from '../../AppearancePanel';
import { LanguagePanel } from '../../LanguagePanel';
import { PaneBlock } from '../PaneBlock';
import { useSectionHelpFallback } from '../useSectionHelp';
import type { PaneProps } from './paneProps';

const APPEARANCE = 'appearance';

export function AppearancePane({ section, focus }: PaneProps) {
  const m = useMessages();
  const t = m.settings.modal.appearance;
  useSectionHelpFallback(section);
  const field = focus?.namespace === APPEARANCE ? focus.field : undefined;
  return (
    <>
      <PaneBlock anchor="style" title={t.style} description={m.settings.special.appearance.description}>
        <AppearanceRows {...(field !== undefined ? { focusField: field } : {})} />
      </PaneBlock>
      <PaneBlock anchor="language" title={t.language} description={m.settings.special.language.description}>
        <LanguagePanel />
      </PaneBlock>
    </>
  );
}
