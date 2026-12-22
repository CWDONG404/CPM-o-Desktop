/**
 * 工具调用状态徽章（共享组件；七态色标沿用既有内部实现的口径
 * interaction-client ToolCallCard 的 statusMeta，语义全站唯一）。
 *
 * 使用方：会话管理页「工具调用」tab、工作台委派气泡（DelegationBubbles）。
 * 复用纪律（UI 规范 §7.3）：状态徽标一处实现全站复用，不许各页各写一套 Tag 映射。
 * 状态带图标+文字，不只靠颜色（UI 规范 §6.2）。
 */
import {
  CheckCircleOutlined,
  CloseCircleOutlined,
  ExclamationCircleOutlined,
  EyeOutlined,
  LoadingOutlined,
  StopOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import { Tag } from 'antd';

/**
 * 工具调用八态（detected→streaming→authorizing→running→success/failed/aborted/stopped）。
 * aborted=被打断（模型放弃 / 会话结束收口），stopped=已停止（会话中途被停下：停止按钮 / 口头取消 / 前台放弃）。
 */
export const TOOL_CALL_STATUSES = [
  'detected',
  'streaming',
  'authorizing',
  'running',
  'success',
  'failed',
  'aborted',
  'stopped',
] as const;
export type ToolCallStatus = (typeof TOOL_CALL_STATUSES)[number];

const STATUS_META: Record<ToolCallStatus, { color: string; label: string; icon: JSX.Element }> = {
  detected: { color: 'blue', label: '已检测', icon: <EyeOutlined /> },
  streaming: { color: 'blue', label: '参数生成中', icon: <LoadingOutlined /> },
  authorizing: { color: 'orange', label: '等待授权', icon: <ExclamationCircleOutlined /> },
  running: { color: 'processing', label: '执行中', icon: <SyncOutlined spin /> },
  success: { color: 'green', label: '成功', icon: <CheckCircleOutlined /> },
  failed: { color: 'red', label: '失败', icon: <CloseCircleOutlined /> },
  aborted: { color: 'default', label: '被打断', icon: <StopOutlined /> },
  // 被停下不是失败：与「被打断」同一中性灰，文案说清是停止
  stopped: { color: 'default', label: '已停止', icon: <StopOutlined /> },
};

export interface ToolCallBadgeProps {
  status: ToolCallStatus;
  /** 耗时（有则以 " · Nms" 追加在文字后）。 */
  durationMs?: number;
  /** 文案覆盖（如委派气泡用"排队中/处理中"等用户侧词汇；色标语义不变）。 */
  label?: string;
}

export function ToolCallBadge({ status, durationMs, label }: ToolCallBadgeProps) {
  const meta = STATUS_META[status];
  return (
    <Tag color={meta.color} icon={meta.icon} style={{ marginInlineEnd: 0 }}>
      {label ?? meta.label}
      {durationMs !== undefined ? ` · ${durationMs}ms` : ''}
    </Tag>
  );
}
