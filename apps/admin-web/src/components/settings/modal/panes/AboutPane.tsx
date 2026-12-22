/**
 * 设置 › 关于与更新：AboutPanel（版本 / 更新 / 在浏览器中打开），版本卡正下方一行「重新运行安装引导」
 * （IA 1015 · 08-09 从页面最底部上移；跳 /onboarding?restart=1；说明进右侧解释面板）。
 * 10-16（08-09）：构建信息（提交 / 构建时间 / Node / 渠道 / 平台）搬到「开发者 › 构建信息」，数据目录 / 配置文件 / 导出配置搬到「数据与隐私」。
 */
import { RedoOutlined } from '@ant-design/icons';
import { Button } from 'antd';
import { useNavigate } from 'react-router-dom';
import { useMessages } from '../../../../i18n/messages';
import { closeSettings } from '../../../../store/settingsModal';
import { AboutPanel } from '../../AboutPanel';
import { SettingRow } from '../../compact';
import { ONBOARDING_RESTART_PATH } from '../../settingsSections';
import { useSectionHelpFallback } from '../useSectionHelp';
import type { PaneProps } from './paneProps';

/** 「重新运行安装引导」行的 data-key。 */
export const RERUN_GUIDE_KEY = 'rerun-guide';

export function AboutPane({ section }: PaneProps) {
  const m = useMessages();
  const t = m.settings.modal.about;
  const navigate = useNavigate();
  useSectionHelpFallback(section);
  const rerun = (): void => {
    closeSettings();
    void navigate(ONBOARDING_RESTART_PATH);
  };
  const rerunRow = (
    <section className="cpm-settings-about-extras cpm-card cpm-cfg-rows">
      <SettingRow
        data-key={RERUN_GUIDE_KEY}
        label={t.rerunGuide}
        help={t.rerunGuideHint}
        control={
          <Button size="small" icon={<RedoOutlined />} onClick={rerun}>
            {m.setup.checklist.runGuide}
          </Button>
        }
      />
    </section>
  );
  return <AboutPanel afterVersion={rerunRow} />;
}
