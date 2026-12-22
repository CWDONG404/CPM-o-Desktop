/**
 * 「麦克风权限被拒」的通用指路块（设置 › 音色「录一段」弹窗、设置 › 声纹锁「我的声纹」卡、以及 MicTroubleNotice 共用）：
 * 一句「去哪儿开」+ 桌面客户端（macOS / Windows）一键打开的按钮；Linux 桌面客户端 / 浏览器里退化成纯文字指引。
 * 与 CameraTroubleNotice 同口径：只有权限被拒这一类才有系统设置这个出路，按钮走 openMicrophoneSettings。
 */
import { Button, Typography, message } from 'antd';
import { SettingOutlined } from '@ant-design/icons';
import { openMicrophoneSettings } from '../../api/system';
import { desktopActionReason, hostOsOf, microphoneSettingsOsOf, type HostOs, type MicrophoneSettingsOs } from '../../desktop/platform';
import { useAppInfo } from '../../desktop/useAppInfo';
import { useMessages, type Messages } from '../../i18n/messages';
import { TEXT_SECONDARY } from '../../theme/tokens';

type Words = Messages['chat']['micTrouble'];

export interface MicDeniedActionViewProps {
  words: Words;
  guide: HostOs | 'browser';
  settingsOs: MicrophoneSettingsOs | null;
  onOpenSettings(): void;
}

/** 纯视图（静态渲染可断言）：去哪儿开 + 能给按钮就给按钮。 */
export function MicDeniedActionView({ words, guide, settingsOs, onOpenSettings }: MicDeniedActionViewProps) {
  return (
    <div className="cpm-mic-denied-action" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <Typography.Text style={{ fontSize: 12, lineHeight: 1.6, color: TEXT_SECONDARY }}>{words.where[guide]}</Typography.Text>
      {settingsOs !== null && (
        <Button size="small" type="primary" icon={<SettingOutlined />} autoInsertSpace={false} data-action="open-mic-settings" onClick={onOpenSettings} style={{ alignSelf: 'flex-start' }}>
          {words.openSettings[settingsOs]}
        </Button>
      )}
    </div>
  );
}

/** 按当前环境（桌面客户端所在系统 / 浏览器）给一行人话 + 按钮。 */
export function MicDeniedAction() {
  const m = useMessages();
  const words = m.chat.micTrouble;
  const info = useAppInfo().data;
  const desktopOs: HostOs | null = info?.desktop === true ? hostOsOf(info.platform) : null;
  const guide: HostOs | 'browser' = desktopOs ?? 'browser';
  const settingsOs = desktopOs !== null ? microphoneSettingsOsOf(desktopOs) : null;
  return (
    <MicDeniedActionView
      words={words}
      guide={guide}
      settingsOs={settingsOs}
      onOpenSettings={() => {
        openMicrophoneSettings().catch((cause: unknown) => void message.error(words.openFailed(desktopActionReason(cause, m.desktop.errors))));
      }}
    />
  );
}
