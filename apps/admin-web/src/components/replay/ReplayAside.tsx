/**
 * 回放页右栏：这次会话的后台任务（每个可展开看过程）/ 这次表现 / 切换记录 / 工具调用。右栏宽度由页面拖拽把手管。
 * 没有数据的卡片不占大块位置（01-04）：后台任务为 0 → 标题 + 一句「没有交给后台的活」一行；这次表现四项都没有 → 不出；
 * 切换记录没有 / 读不到 → 一行（RotationRecordsCard）；工具调用为 0 → 不出。
 * 「这次表现」不再列「时钟 N 拍」：与页头摘要的「N 拍」是同一个数（sessions.unit_count）。
 */
import { Tag, Typography } from 'antd';
import type { SessionDetailPayload } from '@cpmo/protocol';
import { useMessages } from '../../i18n/messages';
import type { ReplayTask } from '../../store/replayData';
import { ToolCallBadge, type ToolCallStatus } from '../ToolCallBadge';
import { ReplayTaskList } from './TaskProcess';
import { RotationRecordsCard } from './RotationRecordsCard';
import { BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, TEXT_SECONDARY } from '../../theme/tokens';

const cardStyle: React.CSSProperties = { background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '14px 16px' };
/** 没有数据时收成一行的卡片（标题 + 一句说明，同一行）。 */
const lineCardStyle: React.CSSProperties = { ...cardStyle, padding: '10px 16px' };
const noteStyle: React.CSSProperties = { fontWeight: 400, color: TEXT_SECONDARY, fontSize: 11 };

export function ReplayAside({
  width,
  tasks,
  taskEventsFromLedger,
  session,
  toolCalls,
  interrupts,
  live,
}: {
  width: number;
  tasks: ReplayTask[];
  taskEventsFromLedger: boolean;
  session: SessionDetailPayload['session'];
  toolCalls: SessionDetailPayload['toolCalls'];
  interrupts: number;
  live: boolean;
}) {
  const words = useMessages().replay;
  const hasStats = session.firstReplyMs > 0 || session.toolCallCount > 0 || interrupts > 0;
  return (
    <div style={{ width, flex: 'none', display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto', minHeight: 0 }}>
      {tasks.length === 0 ? (
        <div className="cpm-card cpm-replay-tasks-empty" style={lineCardStyle}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>{words.tasks.title}</span> <span style={noteStyle}>{words.tasks.empty}</span>
        </div>
      ) : (
        <div className="cpm-card" style={cardStyle}>
          <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>
            {words.tasks.title} <span style={noteStyle}>{words.tasks.count(tasks.length)}</span>
          </div>
          {taskEventsFromLedger && (
            <Typography.Text type="secondary" style={{ fontSize: 11, display: 'block', marginBottom: 6 }}>
              {words.tasks.fromLedger}
            </Typography.Text>
          )}
          <ReplayTaskList tasks={tasks} />
        </div>
      )}
      {hasStats && (
        <div className="cpm-card cpm-replay-stats" style={cardStyle}>
          <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>{words.stats.title}</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: '8px 12px', fontSize: 12.5 }}>
            <span style={{ color: TEXT_SECONDARY }}>{words.stats.firstReply}</span>
            <span style={{ fontFamily: FONT_UTILITY }}>{session.firstReplyMs > 0 ? `${(session.firstReplyMs / 1000).toFixed(1)} s` : '—'}</span>
            <span style={{ color: TEXT_SECONDARY }}>{words.stats.toolCalls}</span>
            <span style={{ fontFamily: FONT_UTILITY }}>{words.stats.toolCallsValue(session.toolCallCount)}</span>
            <span style={{ color: TEXT_SECONDARY }}>{words.stats.interrupts}</span>
            <span style={{ fontFamily: FONT_UTILITY }}>{words.stats.interruptsValue(interrupts)}</span>
          </div>
        </div>
      )}
      {/* 记忆延续：这次会话接到新连接的记录（时间 / 第 N → N+1 段 / 方案 / 触发 / 用时 / 记忆字数，可展开看记忆全文）；没有就一行 */}
      <RotationRecordsCard sessionId={session.sessionId} />
      {toolCalls.length > 0 && (
        <div className="cpm-card" style={cardStyle}>
          <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>{words.toolCallsTitle}</div>
          {toolCalls.map((call) => (
            <div key={call.id} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '5px 0', borderTop: `1px solid ${BORDER_SUBTLE}`, fontSize: 12 }}>
              <ToolCallBadge status={call.status as ToolCallStatus} durationMs={call.durationMs} />
              <span style={{ fontFamily: FONT_UTILITY, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{call.toolName}</span>
            </div>
          ))}
        </div>
      )}
      {live && <Tag color="gold">{words.liveTag}</Tag>}
    </div>
  );
}
