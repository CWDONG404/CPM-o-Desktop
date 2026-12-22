/**
 * 委派任务气泡（工作台右栏）：后台任务进度以气泡展示（§11.5.5）。
 * 状态徽章复用共享 ToolCallBadge（七态色义全站唯一），气泡文案保留
 * 用户侧词汇（排队中/处理中/正在停止…/已完成/失败/已停止——label 走 i18n 覆盖，色标语义不变）。
 * 进行中的任务带"停止"按钮（Popconfirm 二次确认）：POST /delegations/:id/stop，
 * 任务先进 cancelling（徽章「正在停止…」、按钮禁用），落 cancelled 后经 delegation.update 回推更新气泡；
 * 有停止原因 / 前台已不再等待时徽章旁出副文案（TaskStopParts）。
 * v2：气泡展开区（MessageOutlined 切换）= 中间消息流 + 追加指令输入框
 * （DelegationMessagesPanel，与任务中心展开行 / Dock 委派条目共用）。
 */
import { useState, type CSSProperties } from 'react';
import { MessageOutlined, StopOutlined } from '@ant-design/icons';
import { Button, Empty, Popconfirm, Tooltip, Typography } from 'antd';
import type { DelegationUpdateMessage, DelegationUpdateStatus } from '@cpmo/protocol';
import { DelegationMessagesPanel } from './DelegationMessagesPanel';
import { StoppingButton, TaskStopNote } from './TaskStopParts';
import { ToolCallBadge, type ToolCallStatus } from '../ToolCallBadge';
import { useMessages } from '../../i18n/messages';
import { useCancellingSlow, useStopDelegation } from '../../hooks/useTaskStop';
import { isStoppableDelegation } from '../../store/taskStop';
import { BORDER_SUBTLE, FONT_UTILITY } from '../../theme/tokens';

/**
 * 委派状态 → 工具调用徽章色义（queued 对应"已检测未执行"的蓝，cancelling 沿用 running 的处理中样式、
 * cancelled 对应「已停止」灰，与会话详情里被停下的工具调用同源；会话 Dock 复用）。文案走 i18n chat.taskCard.status。
 */
export const DELEGATION_BADGE_STATUS: Record<DelegationUpdateStatus, ToolCallStatus> = {
  queued: 'detected',
  running: 'running',
  cancelling: 'running',
  done: 'success',
  failed: 'failed',
  cancelled: 'stopped',
};

/** 委派状态徽章（用户侧词汇：排队中 / 处理中 / 正在停止… / 已完成 / 失败 / 已停止）。 */
export function DelegationStatusBadge({ status }: { status: DelegationUpdateStatus }) {
  const words = useMessages().chat.taskCard.status;
  return <ToolCallBadge status={DELEGATION_BADGE_STATUS[status]} label={words[status]} />;
}

/**
 * 委派停止区（工作台气泡 / 全局 Dock 共用）：queued/running → 停止按钮（Popconfirm 二次确认）；
 * cancelling → 禁用态「正在停止…」（已在停止中，不可再停）；终态不渲染。
 * 已结束的任务服务端回 404——提示"任务已结束"并回写真实状态，而不是报「停止失败」（useStopDelegation）。
 */
export function DelegationStopButton({ delegationId, status, size = 'small' }: { delegationId: string; status: DelegationUpdateStatus; size?: 'small' | 'middle' }) {
  const words = useMessages().chat.taskStop;
  const stopMutation = useStopDelegation();
  if (status === 'cancelling') return <StoppingButton size={size} compact />;
  if (!isStoppableDelegation(status)) return null;
  return (
    <Popconfirm
      title={words.confirmTitle}
      description={words.confirmDetail}
      okText={words.stop}
      okButtonProps={{ danger: true }}
      onConfirm={() => stopMutation.mutate(delegationId)}
    >
      <Tooltip title={words.stopTask}>
        <Button
          size={size}
          type="text"
          danger
          loading={stopMutation.isPending}
          icon={<StopOutlined />}
          aria-label={words.stopTaskAria(delegationId)}
        />
      </Tooltip>
    </Popconfirm>
  );
}

/** 委派项的停止副文案（停止原因 / 前台已不再等待 / cancelling 超 10 秒）；无可说时不渲染。 */
export function DelegationStopNote({ item, style }: { item: DelegationUpdateMessage; style?: CSSProperties }) {
  const slow = useCancellingSlow(item.delegationId, item.status === 'cancelling');
  return <TaskStopNote cancelReason={item.cancelReason} frontDetached={item.frontDetached} slow={slow} {...(style !== undefined ? { style } : {})} />;
}

/**
 * 中间消息展开切换按钮（气泡 / Dock 条目共用）：MessageOutlined 小按钮，
 * open 时高亮为 primary 文本色。
 */
export function DelegationMessagesToggle({
  delegationId,
  open,
  onToggle,
  size = 'small',
}: {
  delegationId: string;
  open: boolean;
  onToggle: () => void;
  size?: 'small' | 'middle';
}) {
  return (
    <Tooltip title={open ? '收起中间消息' : '中间消息 · 追加指令'}>
      <Button
        size={size}
        type={open ? 'primary' : 'text'}
        ghost={open}
        icon={<MessageOutlined />}
        aria-label={`${open ? '收起' : '展开'}后台任务 ${delegationId} 的中间消息`}
        onClick={onToggle}
      />
    </Tooltip>
  );
}

/** 单个委派气泡（自持展开态：中间消息流 + 追加指令输入框）。 */
function DelegationBubble({ item }: { item: DelegationUpdateMessage }) {
  const [messagesOpen, setMessagesOpen] = useState(false);
  // 追加指令 / 消息轮询只对仍可停止的任务开（cancelling 不再接受追加）
  const active = isStoppableDelegation(item.status);
  return (
    <div style={{ border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 8, padding: '8px 12px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <DelegationStatusBadge status={item.status} />
        <DelegationStopNote item={item} />
        <Typography.Text type="secondary" style={{ fontSize: 11, fontFamily: FONT_UTILITY, marginLeft: 'auto' }}>
          {new Date(item.ts).toLocaleTimeString()}
        </Typography.Text>
        <DelegationMessagesToggle
          delegationId={item.delegationId}
          open={messagesOpen}
          onToggle={() => setMessagesOpen((prev) => !prev)}
        />
        <DelegationStopButton delegationId={item.delegationId} status={item.status} />
      </div>
      <Typography.Paragraph style={{ margin: '6px 0 0', fontSize: 13 }}>{item.summary}</Typography.Paragraph>
      {messagesOpen && (
        <div style={{ marginTop: 8 }}>
          <DelegationMessagesPanel delegationId={item.delegationId} active={active} />
        </div>
      )}
    </div>
  );
}

export function DelegationBubbles({ delegations }: { delegations: DelegationUpdateMessage[] }) {
  if (delegations.length === 0) {
    return (
      <Empty
        description="还没有后台任务——对话中让助手办点事，进度会以气泡出现在这里"
        image={Empty.PRESENTED_IMAGE_SIMPLE}
      />
    );
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {delegations.map((item) => (
        <DelegationBubble key={item.delegationId} item={item} />
      ))}
    </div>
  );
}
