/**
 * 功能页的「设置」抽屉（评审 X2「一个功能只有一个主页，其参数放在该页内」；页内家契约见 ../pageHomes.ts）：
 * 记忆 / 自动化 / 能力 / 画布页各挂一个，open / focus 由 useFeatureSettings 从地址 ?settings=<ns>[&settingsField=<key>] 读出，
 * 关闭（× / Esc / 蒙层 / 浏览器后退）一律走 onClose（replace 去掉参数）。
 *
 * - antd Drawer，右侧，宽 min(960px, 100vw)，body 零内边距，关闭即销毁内容；内容见 FeatureSettingsBody（左 分组行 | 右 解释面板）；
 * - 关闭 / 卸载时收拾共享的设置外壳状态（releaseSettingsChrome）：解释面板的悬停条目与兜底清空、二级「高级设置」弹窗关掉——
 *   关抽屉时正悬停的行收不到 mouseleave，不清会残留到下一次打开的设置弹窗里；设置弹窗同时开着时这些状态归它，不动。
 */
import { useEffect } from 'react';
import { CloseOutlined, SettingOutlined } from '@ant-design/icons';
import { Drawer, Tooltip } from 'antd';
import { useMessages } from '../../../i18n/messages';
import { useAdvancedSettings } from '../../../store/advancedSettings';
import { useSettingsHelp } from '../../../store/settingsHelp';
import { useSettingsModal } from '../../../store/settingsModal';
import type { SettingsFeature } from '../pageHomes';
import { FeatureSettingsBody } from './FeatureSettingsBody';
import type { FeatureSettingsFocus } from './featureSettingsUrl';

export const FEATURE_SETTINGS_DRAWER_WIDTH = 'min(960px, 100vw)';
/** body 零内边距、不滚动（两栏各自滚动）；写成 styles 内联，免得和 antd 的 CSS-in-JS 拼选择器优先级。 */
const DRAWER_BODY_STYLE = { padding: 0, overflow: 'hidden', display: 'flex', minHeight: 0 } as const;

export interface FeatureSettingsDrawerProps {
  feature: SettingsFeature;
  open: boolean;
  onClose: () => void;
  focus?: FeatureSettingsFocus;
  title: string;
  description: string;
}

/** 抽屉关闭 / 卸载时清掉解释面板与二级弹窗的共享状态（设置弹窗开着时不动，归它管）。 */
export function releaseSettingsChrome(): void {
  if (useSettingsModal.getState().open) return;
  const help = useSettingsHelp.getState();
  help.clear();
  help.setFallback(null);
  useAdvancedSettings.getState().close();
}

export function FeatureSettingsDrawer({ feature, open, onClose, focus, title, description }: FeatureSettingsDrawerProps) {
  const t = useMessages().pageSettings;
  useEffect(() => {
    if (!open) return undefined;
    // 打开时先清掉别处残留的悬停条目（右栏从本页兜底说明开始）
    useSettingsHelp.getState().clear();
    return releaseSettingsChrome;
  }, [open]);
  return (
    <Drawer
      open={open}
      onClose={onClose}
      width={FEATURE_SETTINGS_DRAWER_WIDTH}
      destroyOnHidden
      rootClassName="cpm-feature-settings-root"
      styles={{ body: DRAWER_BODY_STYLE }}
      closable={{
        placement: 'end',
        'aria-label': t.close,
        closeIcon: (
          <Tooltip title={t.close}>
            <CloseOutlined />
          </Tooltip>
        ),
      }}
      title={
        <span className="cpm-feature-settings-title">
          <span className="cpm-feature-settings-title-icon" aria-hidden>
            <SettingOutlined />
          </span>
          {title}
        </span>
      }
    >
      <FeatureSettingsBody feature={feature} title={title} description={description} {...(focus !== undefined ? { focus } : {})} />
    </Drawer>
  );
}
