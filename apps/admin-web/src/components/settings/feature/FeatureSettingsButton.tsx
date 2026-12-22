/**
 * 功能页页头的「设置」按钮（齿轮图标 + 文案 pageSettings.button）：点了 = openSettings()（落本页第一个配置面）。
 * aria-haspopup / aria-expanded 标出它开的是抽屉、现在开没开（地址带 ?settings= 进页时就是 true，静态渲染可断言）。
 */
import { SettingOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';
import { useMessages } from '../../../i18n/messages';
import type { FeatureSettingsController } from './useFeatureSettings';

export interface FeatureSettingsButtonProps {
  settings: Pick<FeatureSettingsController, 'feature' | 'open' | 'openSettings'>;
  /** 抽屉标题（悬停提示里用）。 */
  title: string;
  size?: 'small' | 'middle';
}

export function FeatureSettingsButton({ settings, title, size }: FeatureSettingsButtonProps) {
  const t = useMessages().pageSettings;
  return (
    <Tooltip title={t.buttonHint(title)}>
      <Button
        icon={<SettingOutlined />}
        {...(size !== undefined ? { size } : {})}
        aria-haspopup="dialog"
        aria-expanded={settings.open}
        data-feature-settings-button={settings.feature}
        onClick={() => settings.openSettings()}
      >
        {t.button}
      </Button>
    </Tooltip>
  );
}
