/**
 * 后台任务停止的共用小件（右栏任务卡 / 工作台气泡 / 会话舱 / 任务页 / 任务详情页）：
 * - TaskStopNote：状态旁的副文案（停止原因 / 前台已不再等待此结果 / 后台进程可能仍在退出）；
 * - StoppingButton：cancelling 时代替停止按钮的禁用态「正在停止…」（已在停止中，不可再停）。
 * 文案走 i18n chat.taskStop；片段拼接规则在纯函数层 store/taskStop.ts（stopNoteParts）。
 */
import type { CSSProperties } from 'react';
import { LoadingOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';
import type { CancelReason } from '@cpmo/protocol';
import { useMessages } from '../../i18n/messages';
import { stopNoteParts } from '../../store/taskStop';
import { TEXT_SECONDARY } from '../../theme/tokens';

export function TaskStopNote({
  cancelReason,
  frontDetached,
  slow,
  style,
}: {
  cancelReason?: CancelReason | undefined;
  frontDetached?: boolean | undefined;
  /** 进入 cancelling 超过 10 秒仍未落终态（useCancellingSlow）。 */
  slow?: boolean;
  style?: CSSProperties;
}) {
  const words = useMessages().chat.taskStop;
  const parts = stopNoteParts(words, {
    ...(cancelReason !== undefined ? { cancelReason } : {}),
    ...(frontDetached !== undefined ? { frontDetached } : {}),
    ...(slow !== undefined ? { slow } : {}),
  });
  if (parts.length === 0) return null;
  return (
    <span className="cpm-task-stop-note" style={{ fontSize: 11, color: TEXT_SECONDARY, lineHeight: '16px', ...style }}>
      {parts.join(' · ')}
    </span>
  );
}

/** cancelling 时的禁用态停止按钮（compact=只出转圈图标，文案进 Tooltip / aria-label——工作台气泡与会话舱行内用）。 */
export function StoppingButton({
  size = 'small',
  type = 'text',
  compact = false,
}: {
  size?: 'small' | 'middle';
  type?: 'text' | 'default';
  compact?: boolean;
}) {
  const words = useMessages().chat.taskStop;
  return (
    <Tooltip title={words.cancelling}>
      <Button size={size} type={type} disabled icon={<LoadingOutlined />} aria-label={words.cancelling}>
        {compact ? null : words.cancelling}
      </Button>
    </Tooltip>
  );
}
