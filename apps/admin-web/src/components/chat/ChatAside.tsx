/**
 * 对话页右栏（从 pages/ChatPage 拆出）：后台任务 / 画布两个 tab（tab 头带计数）+ 底部链路一行。
 * - 后台任务 tab：本会话的任务卡；末尾一行「全部任务在「任务」页」直达任务页（本会话之外的任务、历史都在那里）；
 * - 画布 tab：本会话的画布实例（components/canvas/CanvasDock）；
 * - 链路一行：真实链路状态 + 端点小字（出问题时点色变告警，详情在主区状态条）；× 本次会话不再提示。
 * 右栏默认展开、收起 / 拖宽由页面管。
 */
import { useState } from 'react';
import { Button, Tooltip, Typography } from 'antd';
import { RightOutlined } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import { useInteractionSessionStore } from '../../store/interactionSession';
import { sessionCanvases, useCanvases } from '../../store/canvases';
import { useMessages } from '../../i18n/messages';
import { useVoiceLink, voiceLinkDotColor, voiceLinkLabel } from '../../hooks/useVoiceLink';
import { TaskCard } from './TaskCard';
import { CanvasDock } from '../canvas/CanvasDock';
import { BORDER_SUBTLE, FONT_UTILITY, SURFACE_SUBTLE, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';

/** 右栏底部链路一行：真实链路状态 + 端点小字（出问题时点色变告警，详情在主区状态条）；× 本次会话不再提示。 */
function LinkNoticeLine({ connected, onDismiss }: { connected: boolean; onDismiss(): void }) {
  const m = useMessages();
  const link = useVoiceLink();
  if (link.state === 'loading') return null;
  const label = `${voiceLinkLabel(link)}${connected && link.state === 'connected' ? ` · ${m.chat.aside.sessionInProgress}` : ''}`;
  return (
    <div style={{ borderTop: `1px solid ${BORDER_SUBTLE}`, padding: '8px 14px', display: 'flex', alignItems: 'center', gap: 8, fontSize: 11, color: TEXT_SECONDARY, minWidth: 0 }}>
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: voiceLinkDotColor(link.state), flex: 'none' }} />
      {/* 排队时措辞带位置 / 人数 / 预计，可能比窄右栏还长：先让端点小字让位，仍放不下才省略（悬停看全文） */}
      <span title={label} style={{ flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
      <Tooltip title={link.target}>
        <span style={{ fontFamily: FONT_UTILITY, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{link.endpointConfigured ? link.target : m.chat.aside.endpointUnconfigured}</span>
      </Tooltip>
      <Button type="text" size="small" aria-label={m.chat.aside.dismissNotice} title={m.chat.aside.dismissNoticeTitle} onClick={onDismiss} style={{ color: TEXT_SECONDARY, padding: '0 4px', height: 20 }}>
        ×
      </Button>
    </div>
  );
}

export function ChatAside({ sessionId, showLinkNotice, onDismissLinkNotice, connected }: { sessionId?: string; showLinkNotice: boolean; onDismissLinkNotice(): void; connected: boolean }) {
  const m = useMessages();
  const delegations = useInteractionSessionStore((state) => state.delegations);
  const awaitingHydrate = useInteractionSessionStore((state) => state.awaitingHydrate);
  const allCanvases = useCanvases((state) => state.canvases);
  const canvasCount = sessionCanvases(allCanvases, sessionId).length;
  const [tab, setTab] = useState<'tasks' | 'cards'>('tasks');
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div style={{ height: 52, display: 'flex', alignItems: 'center', gap: 2, padding: '0 14px', borderBottom: `1px solid ${BORDER_SUBTLE}`, flex: 'none' }}>
        {(
          [
            { key: 'tasks', label: m.chat.aside.tabTasks, count: delegations.length },
            { key: 'cards', label: m.chat.aside.tabCanvases, count: canvasCount },
          ] as const
        ).map((item) => {
          const on = tab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              aria-pressed={on}
              className="cpm-seg-btn"
              onClick={() => setTab(item.key)}
              style={{ border: 0, cursor: 'pointer', padding: '5px 10px', borderRadius: 8, fontSize: 12.5, fontWeight: on ? 500 : 400, color: on ? TEXT_PRIMARY : TEXT_SECONDARY, background: on ? SURFACE_SUBTLE : 'transparent', display: 'inline-flex', gap: 6, alignItems: 'center', fontFamily: 'inherit' }}
            >
              {item.label}
              {item.count > 0 && <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY }}>{item.count}</span>}
            </button>
          );
        })}
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
        {tab === 'tasks' ? (
          // 视图在等回灌来填：先不说「还没有后台任务」（马上就有）
          awaitingHydrate ? null : (
            <>
              {delegations.length === 0 ? (
                <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                  {m.chat.aside.noTasks}
                </Typography.Text>
              ) : (
                delegations.map((item) => <TaskCard key={item.delegationId} item={item} />)
              )}
              {/* 右栏只看这次会话；别的会话的任务与历史在「任务」页 */}
              <Link className="cpm-chat-aside-all-tasks" to="/tasks" style={{ fontSize: 12, color: TEXT_SECONDARY, display: 'inline-flex', alignItems: 'center', gap: 4, alignSelf: 'flex-start' }}>
                {m.chat.aside.allTasksHint}
                <RightOutlined style={{ fontSize: 10 }} />
              </Link>
            </>
          )
        ) : (
          <CanvasDock sessionId={sessionId} />
        )}
      </div>
      {/* 链路提示：一行小字（不是 Alert 大块），可关；下次会话再出 */}
      {showLinkNotice && <LinkNoticeLine connected={connected} onDismiss={onDismissLinkNotice} />}
    </div>
  );
}
