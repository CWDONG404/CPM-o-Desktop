/**
 * 左栏 agent 会话：一级 = 工作区（可折叠；组头有「当前」标记、在等你的数、悬停出「在这里新建」与「…」菜单），
 * 二级 = 该工作区里的会话（需要你 → 进行中 → 其余按更新时间倒序）。临时目录 / 已删工作区的会话各成一组。
 * 行：agent 的标（右下角叠状态点）+ 标题 + 相对时间；第二行在等你的事 / 最新进度 / 上一轮摘要（worktree 前缀分支）。
 * 会话里有 2 个以上 Agent 会话时，行下挂子行（一个 Agent 会话一行，按建立先后；当前的高亮、在跑的带状态点）：
 * 缺省展开，行尾小箭头收起 / 展开（记在 uiLayout）；多于 4 个时较早的折进「更早的 N 个」。点子行 = 打开抽屉并聚焦到它。
 * 已关闭的会话默认不出，底部一个开关统一显示。点行进 /coding/:id（中间语音区不动，右侧开抽屉）。
 */
import { BranchesOutlined, DownOutlined, FolderOutlined, MoreOutlined, PlusOutlined, RightOutlined, SettingOutlined } from '@ant-design/icons';
import { Dropdown, Tooltip, Typography, message } from 'antd';
import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { CodingAgentSession, CodingSession } from '@cpmo/protocol';
import { setCurrentCodingWorkspace } from '../../api/coding';
import { intlTag, useLocale } from '../../i18n/locale';
import { useMessages } from '../../i18n/messages';
import { codingSessionPath, groupByWorkspace, SCRATCH_GROUP, useCoding, type CodingWorkspaceGroup } from '../../store/coding';
import { useUiLayout } from '../../store/uiLayout';
import { MiniIconButton } from '../sidebar/sidebarShared';
import { AgentMark, AgentStack } from './AgentMark';
import { CODING_STATUS_COLOR, relativeTime, sessionLine } from './codingText';

/** 子行最多直接列几个，再多的折进「更早的」。 */
const AGENT_ROWS_VISIBLE = 4;
import './coding.css';

/** 会话用过的 agent（当前的在前）与展示名（停用 / 删掉的档位用会话里记的名字或档位名）。 */
function useSessionAgents(session: CodingSession): Array<{ profile: string; label: string }> {
  const profiles = useCoding((state) => state.front?.profiles);
  const names = session.agents.length > 0 ? session.agents : [session.profile];
  return names.map((name) => ({ profile: name, label: profiles?.find((item) => item.name === name)?.label ?? (name === session.profile ? session.profileLabel : name) }));
}

/** 会话下的一个 Agent 会话。 */
function AgentSessionRow({ agent, current, active, onOpen }: { agent: CodingAgentSession; current: boolean; active: boolean; onOpen(): void }) {
  const words = useMessages().coding;
  const live = agent.status === 'working' || agent.status === 'needs_you';
  const tone = agent.status === 'needs_you' ? 'warn' : agent.status === 'failed' ? 'error' : agent.status === 'working' ? 'busy' : undefined;
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`${agent.label} · ${words.status[agent.status]}`}
      aria-current={active ? 'true' : undefined}
      data-status={agent.status}
      className={['cpm-agent-row', current ? 'is-current' : '', active ? 'is-active' : ''].filter((item) => item !== '').join(' ')}
      title={agent.lastSummary}
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      <AgentMark profile={agent.profile} label={agent.label} size={16} {...(live || agent.status === 'failed' ? { statusColor: CODING_STATUS_COLOR[agent.status], pulse: live } : {})} />
      <span className="cpm-agent-row-label">{agent.label}</span>
      {current && <span className="cpm-agent-row-tag">{words.sidebar.currentAgent}</span>}
      <span className="cpm-agent-row-meta" data-tone={tone}>
        {live || agent.status === 'failed' ? words.status[agent.status] : words.sidebar.agentTurns(agent.turnCount)}
      </span>
    </div>
  );
}

/** 子行：按建立先后；多于 AGENT_ROWS_VISIBLE 个时只直接列最近动过的几个（当前的、在跑的总在里面），其余折进「更早的」。 */
function AgentSessionRows({ session, focusedId, onOpen }: { session: CodingSession; focusedId: string | undefined; onOpen(agentSessionId: string): void }) {
  const words = useMessages().coding;
  const [showOlder, setShowOlder] = useState(false);
  const list = session.agentSessionList;
  const pinned = (item: CodingAgentSession): boolean => item.id === session.currentAgentSessionId || item.status === 'working' || item.status === 'needs_you';
  const recent = new Set(
    [...list]
      .sort((a, b) => Number(pinned(b)) - Number(pinned(a)) || b.updatedAt - a.updatedAt)
      .slice(0, AGENT_ROWS_VISIBLE)
      .map((item) => item.id),
  );
  const older = list.filter((item) => !recent.has(item.id));
  const shown = showOlder ? list : list.filter((item) => recent.has(item.id));
  return (
    <div className="cpm-agent-rows" role="group" aria-label={session.title}>
      {older.length > 0 && (
        <button type="button" className="cpm-agent-rows-older" onClick={() => setShowOlder(!showOlder)} aria-expanded={showOlder}>
          {showOlder ? words.sidebar.hideOlderAgents : words.sidebar.olderAgents(older.length)}
        </button>
      )}
      {shown.map((agent) => (
        <AgentSessionRow key={agent.id} agent={agent} current={agent.id === session.currentAgentSessionId} active={agent.id === focusedId} onOpen={() => onOpen(agent.id)} />
      ))}
    </div>
  );
}

function CodingSessionRow({
  session,
  active,
  onOpen,
  focusedAgentId,
  onOpenAgent,
}: {
  session: CodingSession;
  active: boolean;
  onOpen(): void;
  focusedAgentId: string | undefined;
  onOpenAgent(agentSessionId: string): void;
}) {
  const words = useMessages().coding;
  const agentRows = useUiLayout((state) => state.codingAgentRows);
  const setLayout = useUiLayout((state) => state.set);
  const multi = session.agentSessionList.length >= 2;
  const expanded = multi && (agentRows[session.id] ?? true);
  const toggleAgents = (): void => setLayout('codingAgentRows', { ...agentRows, [session.id]: !expanded });
  const locale = useLocale();
  const needsYou = session.status === 'needs_you';
  const line = sessionLine(session) ?? (session.status === 'working' ? words.sidebar.workingLine : undefined);
  const branch = session.isolation === 'worktree' && session.branch !== undefined && session.branch !== '' ? session.branch : undefined;
  const agents = useSessionAgents(session);
  return (
    <>
      <div
        role="button"
        tabIndex={0}
        aria-label={`${agents.map((agent) => agent.label).join('、')} · ${session.title}`}
        aria-current={active ? 'page' : undefined}
        data-status={session.status}
        className={['cpm-side-row', 'cpm-coding-row', active ? 'is-active' : ''].filter((item) => item !== '').join(' ')}
        onClick={onOpen}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            onOpen();
          }
        }}
      >
        <AgentStack
          agents={agents}
          size={22}
          statusColor={CODING_STATUS_COLOR[session.status]}
          pulse={session.status === 'working' || needsYou}
          title={`${agents.map((agent) => agent.label).join('、')} · ${words.status[session.status]}`}
        />
        <span className="cpm-coding-row-main">
          <span className="cpm-coding-row-top">
            <span className="cpm-coding-row-title">{session.title}</span>
            <span className="cpm-coding-row-time">{relativeTime(session.updatedAt, intlTag(locale), words.time.justNow)}</span>
            {multi && (
              <button
                type="button"
                className="cpm-coding-row-expand"
                aria-expanded={expanded}
                title={words.sidebar.toggleAgents(expanded, session.agentSessionList.length)}
                aria-label={words.sidebar.toggleAgents(expanded, session.agentSessionList.length)}
                onClick={(event) => {
                  event.stopPropagation();
                  toggleAgents();
                }}
              >
                {expanded ? <DownOutlined /> : <RightOutlined />}
              </button>
            )}
          </span>
          {(line !== undefined && line !== '') || branch !== undefined ? (
            <span className="cpm-coding-row-line" data-tone={needsYou ? 'warn' : session.status === 'failed' ? 'error' : session.status === 'working' ? 'busy' : undefined} title={line}>
              {branch !== undefined && (
                <span className="cpm-coding-row-branch">
                  <BranchesOutlined /> {branch}
                </span>
              )}
              {line}
            </span>
          ) : null}
        </span>
      </div>
      {expanded && <AgentSessionRows session={session} focusedId={active ? focusedAgentId : undefined} onOpen={onOpenAgent} />}
    </>
  );
}

function WorkspaceGroup({
  group,
  collapsed,
  showClosed,
  isActive,
  onToggle,
  onOpen,
  focusedAgentId,
  onOpenAgent,
}: {
  group: CodingWorkspaceGroup;
  collapsed: boolean;
  showClosed: boolean;
  isActive(id: string): boolean;
  onToggle(): void;
  onOpen(id: string): void;
  focusedAgentId(sessionId: string): string | undefined;
  onOpenAgent(sessionId: string, agentSessionId: string): void;
}) {
  const words = useMessages().coding;
  const setFront = useCoding((state) => state.setFront);
  const openNew = useCoding((state) => state.setNewSessionOpen);
  const setWorkspacesOpen = useCoding((state) => state.setWorkspacesOpen);
  const workspace = group.workspace;
  const rows = showClosed ? [...group.sessions, ...group.closed] : group.sessions;
  const missing = workspace?.missing === true;
  const setCurrent = async (): Promise<void> => {
    if (workspace === undefined) return;
    try {
      setFront(await setCurrentCodingWorkspace(workspace.id));
    } catch (error) {
      void message.error(words.workspaces.failed(error instanceof Error ? error.message : String(error)));
    }
  };
  const menuItems = [
    ...(workspace !== undefined && !group.current ? [{ key: 'current', label: words.sidebar.setCurrent }] : []),
    { key: 'manage', label: words.sidebar.manageWorkspaces },
  ];
  return (
    <section className="cpm-ws-group" data-current={group.current ? 'true' : undefined} data-key={group.key}>
      <div className="cpm-ws-head">
        <button type="button" className="cpm-ws-toggle" aria-expanded={!collapsed} onClick={onToggle} title={workspace?.path}>
          <span className="cpm-ws-chevron" aria-hidden>
            {collapsed ? <RightOutlined /> : <DownOutlined />}
          </span>
          <FolderOutlined className="cpm-ws-icon" aria-hidden />
          <span className="cpm-ws-name">{group.name}</span>
          {group.current && (
            <Tooltip title={words.sidebar.currentHint} placement="top" mouseEnterDelay={0.3}>
              <span className="cpm-ws-tag is-current">{words.sidebar.currentTag}</span>
            </Tooltip>
          )}
          {missing && <span className="cpm-ws-tag is-missing">{words.sidebar.missingTag}</span>}
          {group.needsYou > 0 ? (
            <span className="cpm-ws-count is-warn" title={words.sidebar.needsYouBadge(group.needsYou)}>
              {group.needsYou}
            </span>
          ) : collapsed && group.sessions.length > 0 ? (
            <span className="cpm-ws-count">{group.sessions.length}</span>
          ) : null}
        </button>
        <span className="cpm-ws-actions">
          {group.key !== SCRATCH_GROUP && workspace !== undefined && (
            <Tooltip title={words.sidebar.newIn(group.name)} placement="top" mouseEnterDelay={0.3}>
              <MiniIconButton label={words.sidebar.newIn(group.name)} onClick={() => openNew(true, workspace.id)}>
                <PlusOutlined />
              </MiniIconButton>
            </Tooltip>
          )}
          {workspace !== undefined && (
            <Dropdown
              trigger={['click']}
              placement="bottomRight"
              menu={{
                items: menuItems,
                onClick: ({ key }) => {
                  if (key === 'current') void setCurrent();
                  else setWorkspacesOpen(true);
                },
              }}
            >
              <MiniIconButton label={words.sidebar.groupMenu}>
                <MoreOutlined />
              </MiniIconButton>
            </Dropdown>
          )}
        </span>
      </div>
      {!collapsed && (
        <div className="cpm-ws-body">
          {rows.length === 0 ? (
            workspace !== undefined ? (
              <button type="button" className="cpm-ws-empty" onClick={() => openNew(true, workspace.id)}>
                <PlusOutlined /> {words.sidebar.emptyGroup}
              </button>
            ) : null
          ) : (
            rows.map((session) => (
              <CodingSessionRow
                key={session.id}
                session={session}
                active={isActive(session.id)}
                onOpen={() => onOpen(session.id)}
                focusedAgentId={focusedAgentId(session.id)}
                onOpenAgent={(agentSessionId) => onOpenAgent(session.id, agentSessionId)}
              />
            ))
          )}
        </div>
      )}
    </section>
  );
}

export interface CodingSessionListProps {
  /** compact = 收起态弹层（定宽、限高）。 */
  variant?: 'full' | 'compact';
  onNavigate?: () => void;
}

export function CodingSessionList({ variant = 'full', onNavigate }: CodingSessionListProps) {
  const words = useMessages().coding;
  const navigate = useNavigate();
  const location = useLocation();
  const sessions = useCoding((state) => state.sessions);
  const front = useCoding((state) => state.front);
  const load = useCoding((state) => state.load);
  const setWorkspacesOpen = useCoding((state) => state.setWorkspacesOpen);
  const showClosed = useUiLayout((state) => state.codingShowClosed);
  const collapsedKeys = useUiLayout((state) => state.codingCollapsedWorkspaces);
  const setLayout = useUiLayout((state) => state.set);
  const workspaces = front?.workspaces ?? [];
  const groups = groupByWorkspace(sessions, workspaces, front?.currentWorkspaceId, words.sidebar.scratch);
  const closedCount = groups.reduce((sum, group) => sum + group.closed.length, 0);
  const compact = variant === 'compact';
  const open = (id: string): void => {
    void navigate(codingSessionPath(id));
    onNavigate?.();
  };
  const selectedSessionId = useCoding((state) => state.selectedSessionId);
  const agentFocus = useCoding((state) => state.agentFocus);
  const focusAgentSession = useCoding((state) => state.focusAgentSession);
  const openAgent = (id: string, agentSessionId: string): void => {
    focusAgentSession(id, agentSessionId);
    open(id);
  };
  const openSession = (id: string): void => {
    focusAgentSession(id);
    open(id);
  };
  const focusedAgentId = (id: string): string | undefined => (agentFocus?.sessionId === id ? agentFocus.agentSessionId : undefined);
  // 抽屉开着的会话；没开抽屉时是刚新建、选中但没展开的那个
  const isActive = (id: string): boolean => location.pathname === codingSessionPath(id) || (location.pathname === '/' && selectedSessionId === id);
  const toggle = (key: string): void =>
    setLayout('codingCollapsedWorkspaces', collapsedKeys.includes(key) ? collapsedKeys.filter((item) => item !== key) : [...collapsedKeys, key]);

  return (
    <div className={compact ? 'cpm-side-scroll cpm-coding-list is-compact' : 'cpm-side-scroll cpm-coding-list'}>
      <div className="cpm-ws-section-head">
        <span>{words.sidebar.workspacesTitle}</span>
        <span className="cpm-ws-section-actions">
          <Tooltip title={words.sidebar.addWorkspace} placement="top" mouseEnterDelay={0.3}>
            <MiniIconButton label={words.sidebar.addWorkspace} onClick={() => setWorkspacesOpen(true)}>
              <PlusOutlined />
            </MiniIconButton>
          </Tooltip>
          <Tooltip title={words.sidebar.manageWorkspaces} placement="top" mouseEnterDelay={0.3}>
            <MiniIconButton label={words.sidebar.manageWorkspaces} onClick={() => setWorkspacesOpen(true)}>
              <SettingOutlined />
            </MiniIconButton>
          </Tooltip>
        </span>
      </div>
      {load === 'unavailable' || load === 'error' ? (
        <Typography.Text type="secondary" className="cpm-coding-list-note">
          {load === 'unavailable' ? words.sidebar.unavailable : words.sidebar.loadFailed}
        </Typography.Text>
      ) : null}
      {load === 'ready' && workspaces.length === 0 && (
        <button type="button" className="cpm-ws-onboard" onClick={() => setWorkspacesOpen(true)}>
          <FolderOutlined />
          <span>
            <strong>{words.sidebar.addWorkspace}</strong>
            <span>{words.sidebar.noWorkspaceHint}</span>
          </span>
        </button>
      )}
      {groups.map((group) => (
        <WorkspaceGroup
          key={group.key}
          group={group}
          collapsed={collapsedKeys.includes(group.key)}
          showClosed={showClosed}
          isActive={isActive}
          onToggle={() => toggle(group.key)}
          onOpen={openSession}
          focusedAgentId={focusedAgentId}
          onOpenAgent={openAgent}
        />
      ))}
      {load === 'ready' && sessions.length === 0 && workspaces.length > 0 && <Typography.Text type="secondary" className="cpm-coding-list-note">{words.sidebar.empty}</Typography.Text>}
      {closedCount > 0 && (
        <button type="button" className="cpm-coding-closed-toggle" aria-pressed={showClosed} onClick={() => setLayout('codingShowClosed', !showClosed)}>
          {words.sidebar.toggleClosed(showClosed, closedCount)}
        </button>
      )}
    </div>
  );
}
