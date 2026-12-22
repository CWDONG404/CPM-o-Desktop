/**
 * 「音频设备」按钮（耳机图标；开始页麦克风旁、对话页语音栏里各一个）：点开弹出 AudioDevicePanel（看 / 切输入输出、看输入电平）。
 * 外放回声风险（内置麦克风 + 内置扬声器）时按钮带警示色小圆点，悬停说明「建议戴耳机」——醒目但不弹窗、不打断。
 * 开关可受控（开始页的回声提示条点「选择设备」要能打开它），不传则自管。
 */
import { useState } from 'react';
import { CustomerServiceOutlined } from '@ant-design/icons';
import { Badge, Button, Popover, Tooltip } from 'antd';
import { useAudioDeviceSummary } from '../../hooks/useAudioDevices';
import { useMessages } from '../../i18n/messages';
import { STATUS_WARNING } from '../../theme/tokens';
import { AudioDevicePanel } from './AudioDevicePanel';

export interface AudioDeviceButtonProps {
  /** start = 开始页（圆形、弹层朝下）；voicebar = 语音栏（与旁边按钮同款、弹层朝上）。 */
  variant: 'start' | 'voicebar';
  open?: boolean;
  onOpenChange?(open: boolean): void;
}

export function AudioDeviceButton({ variant, open, onOpenChange }: AudioDeviceButtonProps) {
  const words = useMessages().audio;
  const [innerOpen, setInnerOpen] = useState(false);
  const isOpen = open ?? innerOpen;
  const setOpen = onOpenChange ?? setInnerOpen;
  const summary = useAudioDeviceSummary({ panelOpen: isOpen });
  return (
    <Popover
      trigger="click"
      open={isOpen}
      onOpenChange={setOpen}
      placement={variant === 'start' ? 'bottom' : 'topLeft'}
      title={words.title}
      content={<AudioDevicePanel open={isOpen} summary={summary} />}
      destroyOnHidden
    >
      <span className="cpm-audio-device-trigger" style={{ display: 'inline-flex' }}>
        <Tooltip title={isOpen ? undefined : summary.echoRisk ? words.echo.badge : words.button}>
          <Badge dot={summary.echoRisk} color={STATUS_WARNING} offset={[-3, 3]}>
            <Button
              aria-label={words.button}
              aria-haspopup="dialog"
              aria-expanded={isOpen}
              icon={<CustomerServiceOutlined />}
              shape={variant === 'start' ? 'circle' : undefined}
              size={variant === 'start' ? 'large' : undefined}
            />
          </Badge>
        </Tooltip>
      </span>
    </Popover>
  );
}
