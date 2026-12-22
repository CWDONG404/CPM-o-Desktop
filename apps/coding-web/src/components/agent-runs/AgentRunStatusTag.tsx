/**
 * 子智能体运行状态徽章：七态（@cpmo/protocol AgentRunStatus）→ 共享 ToolCallBadge 八态色义（queued→已检测蓝、running→执行中、
 * succeeded→成功、failed / timeout→失败红、cancelled→已停止灰、interrupted→被打断灰），文案走 i18n chat.agentRuns.status。
 * 任务详情页「子智能体」区块的行首 / 抽屉用；任务卡子行用紫色状态点不用徽章（安静克制）。
 */
import type { AgentRunStatus } from '@cpmo/protocol';
import { ToolCallBadge } from '../ToolCallBadge';
import { useMessages } from '../../i18n/messages';
import { agentRunBadgeStatus } from './agentRunText';

export function AgentRunStatusTag({ status }: { status: AgentRunStatus }) {
  const words = useMessages().chat.agentRuns;
  return <ToolCallBadge status={agentRunBadgeStatus(status)} label={words.status[status]} />;
}
