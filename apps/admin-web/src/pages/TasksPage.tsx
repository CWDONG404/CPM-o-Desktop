/**
 * 任务页（原型屏 4）：后台任务按语音会话归组（当前会话 / 会话已结束·后台继续 / 已结束 /
 * 不属于任何会话），行点开进任务页；待办与定时沿用原实现（Todo/Cron 表）。
 * 子任务（run_subtask 派出）默认折叠在父任务那一行下（「子任务 k/N」标签点开）；父任务被筛掉时单独成行、打「子任务」标签。
 * 子智能体（run_agent 派出的三方 CLI）：行上紫色徽标「子智能体 n 在跑 / N」（GET /agent-runner/runs/by-task 一次聚合，
 * 管理 WS agent_run.event 收帧失效重拉），点它直达任务详情 #agent-runs。
 * 列表 = 内存任务列表（GET /tasks）∪ 底部「加载更早的任务」按需翻库并入的老任务（store/earlierTasks.ts）；
 * 分组 / 筛选 / 计数只算已加载的，库翻到底之前计数写「已加载 N 个任务」。
 */
import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { DownOutlined, RightOutlined, StopOutlined } from '@ant-design/icons';
import { Button, Popconfirm, Segmented, Tag, Tooltip, Typography } from 'antd';
import { useNavigate } from 'react-router-dom';
import { fetchAgentRunCounts } from '../api/admin';
import { formatClock, formatDurationShort, sessionDayLabel, sessionDisplayName } from '../api/sessions';
import type { AgentRunTaskCounts } from '@cpmo/protocol';
import type { TaskStatus, TaskSummary } from '../types/api';
import { useInteractionSessionStore } from '../store/interactionSession';
import { useSessionList, useTaskList } from '../hooks/useSessions';
import { ACTIVE_TASK_STATUSES as ACTIVE, SETTLED_TASK_STATUSES as SETTLED, groupTasks, isSubtask, subtasksByParent, topLevelTasks, type TaskGroup as Group } from '../store/taskGroups';
import { holdEarlierTasks, mergeEarlierTasks, useEarlierTasks } from '../store/earlierTasks';
import { PageFrame } from '../layout/PageFrame';
import { LoadError, PageLoading } from '../components/LoadState';
import { TodoTable, CronTable } from './TaskTables';
import { formatProgress } from '../components/workspace/delegationMessages';
import { StoppingButton, TaskStopNote } from '../components/workspace/TaskStopParts';
import { useCancellingSlow, useStopDelegation } from '../hooks/useTaskStop';
import { useMessages } from '../i18n/messages';
import { ACCENT, ACCENT_HOVER, ACCENT_SOFT_BG, BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, LINE_STRONG, STATUS_CRITICAL, STATUS_CRITICAL_FILL, STATUS_WARNING_FILL, SURFACE_SUBTLE, TEXT_SECONDARY, statusTint } from '../theme/tokens';

const STATUS_DOT: Record<TaskStatus, string> = {
  pending: '#8a8a8a',
  running: STATUS_WARNING_FILL,
  waiting_tool: STATUS_WARNING_FILL,
  paused: STATUS_WARNING_FILL,
  // 正在停止：仍在跑（等推理与进程退出），沿用琥珀点
  cancelling: STATUS_WARNING_FILL,
  done: '#0072b2',
  failed: STATUS_CRITICAL_FILL,
  cancelled: '#8a8a8a',
  destroyed: '#8a8a8a',
};
/** 子智能体计数刷新节奏（与 hooks/useSessions 的任务列表同为 5s）。 */
const AGENT_RUN_COUNTS_REFRESH_MS = 5_000;

interface TaskRowProps {
  task: TaskSummary;
  onStop(id: string): void;
  stopping: boolean;
  /** 本任务派出的子任务（父任务行显示「子任务 k/N」，点开展开）。 */
  subtasks?: TaskSummary[];
  expanded?: boolean;
  onToggleSubtasks?(): void;
  /** 折叠在父任务下的子任务行（多缩进一级）。 */
  nested?: boolean;
  /** 本任务名下的子智能体运行计数（没有时不出徽标）。 */
  agentRuns?: AgentRunTaskCounts;
}

function TaskRow({ task, onStop, stopping, subtasks = [], expanded = false, onToggleSubtasks, nested = false, agentRuns }: TaskRowProps) {
  const navigate = useNavigate();
  const allMessages = useMessages();
  const messages = allMessages.chat;
  const words = allMessages.tasks;
  // 任务状态词与「N 步」与回放页任务卡同一套（i18n replay.tasks）
  const taskWords = allMessages.replay.tasks;
  const stopWords = messages.taskStop;
  const subtaskWords = messages.subtasks;
  const agentRunWords = messages.agentRuns;
  const settledSubtasks = subtasks.filter((item) => SETTLED.includes(item.status)).length;
  const active = ACTIVE.includes(task.status);
  // cancelling=已决定停止、等后台退出：仍算进行中（计时继续），但不可再停（按钮禁用「正在停止…」）
  const cancelling = task.status === 'cancelling';
  const live = active || cancelling;
  const slow = useCancellingSlow(task.id, cancelling, task.updatedAt);
  const duration = task.updatedAt !== undefined && !live ? formatDurationShort(Math.max(task.updatedAt - task.createdAt, 0)) : live ? formatDurationShort(Date.now() - task.createdAt) : '—';
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => navigate(`/tasks/${task.id}`)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') navigate(`/tasks/${task.id}`);
      }}
      style={{ display: 'grid', gridTemplateColumns: '10px 1fr 60px 80px 70px 70px', gap: 12, alignItems: 'center', padding: `10px 12px 10px ${nested ? 52 : 28}px`, borderTop: `1px solid ${BORDER_SUBTLE}`, fontSize: 12.5, cursor: 'pointer', background: live ? ACCENT_SOFT_BG : 'transparent' }}
    >
      <span style={{ width: 8, height: 8, borderRadius: '50%', background: STATUS_DOT[task.status] }} />
      <div style={{ minWidth: 0 }}>
        <div style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{task.request}</div>
        <div style={{ fontSize: 11, color: task.status === 'failed' ? STATUS_CRITICAL : TEXT_SECONDARY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {task.status === 'cancelling' ? stopWords.cancelling : taskWords.status[task.status]}
          {isSubtask(task) && <Tag color="cyan" style={{ marginInlineStart: 6, marginInlineEnd: 0, fontSize: 10, lineHeight: '16px' }}>{subtaskWords.tag}</Tag>}
          {subtasks.length > 0 && (
            <Tag
              color="blue"
              role="button"
              aria-expanded={expanded}
              aria-label={expanded ? subtaskWords.collapse : subtaskWords.expand(subtasks.length)}
              title={expanded ? subtaskWords.collapse : subtaskWords.expand(subtasks.length)}
              icon={expanded ? <DownOutlined /> : <RightOutlined />}
              style={{ marginInlineStart: 6, marginInlineEnd: 0, fontSize: 10, lineHeight: '16px', cursor: 'pointer' }}
              onClick={(event) => {
                event.stopPropagation();
                onToggleSubtasks?.();
              }}
            >
              {subtaskWords.count(settledSubtasks, subtasks.length)}
            </Tag>
          )}
          {agentRuns !== undefined && agentRuns.total > 0 && (
            <Tag
              color="purple"
              role="link"
              title={agentRunWords.title}
              style={{ marginInlineStart: 6, marginInlineEnd: 0, fontSize: 10, lineHeight: '16px', cursor: 'pointer' }}
              onClick={(event) => {
                event.stopPropagation();
                navigate(`/tasks/${encodeURIComponent(task.id)}#agent-runs`);
              }}
            >
              {agentRunWords.runningBadge(agentRuns.active, agentRuns.total)}
            </Tag>
          )}
          {(task.pendingSends ?? 0) > 0 && <Tag color="gold" style={{ marginInlineStart: 6, marginInlineEnd: 0, fontSize: 10, lineHeight: '16px' }}>{words.row.pendingSends(task.pendingSends ?? 0)}</Tag>}
          {(task.openPipes ?? 0) > 1 && <Tag color="purple" style={{ marginInlineStart: 6, marginInlineEnd: 0, fontSize: 10, lineHeight: '16px' }}>{words.row.openPipes(task.openPipes ?? 0)}</Tag>}
          {task.error !== undefined
            ? ` · ${task.error}`
            : task.result !== undefined
              ? ` · ${task.result.slice(0, 80)}`
              : active && task.lastProgress !== undefined
                ? ` · ${formatProgress(task.lastProgress, allMessages.activity)}${task.lastProgress.ts !== undefined ? words.row.ago(Math.max(0, Math.round((Date.now() - task.lastProgress.ts) / 1000))) : ''}`
                : active && task.lastMessage !== undefined
                  ? ` · ${task.lastMessage.slice(0, 80)}${task.lastMessageAt !== undefined ? words.row.ago(Math.max(0, Math.round((Date.now() - task.lastMessageAt) / 1000))) : ''}`
                  : active
                    ? ` · ${subtaskWords.awaitingProgress}`
                    : ''}
        </div>
        <TaskStopNote cancelReason={task.cancelReason} frontDetached={task.frontDetached} slow={slow} style={{ display: 'block' }} />
      </div>
      <span style={{ fontFamily: FONT_UTILITY, fontSize: 12, color: TEXT_SECONDARY, textAlign: 'right' }}>{taskWords.steps(task.rounds)}</span>
      <span style={{ fontFamily: FONT_UTILITY, fontSize: 12, color: TEXT_SECONDARY, textAlign: 'right' }}>{duration}</span>
      <span style={{ fontFamily: FONT_UTILITY, fontSize: 12, color: TEXT_SECONDARY, textAlign: 'right' }}>{formatClock(task.createdAt)}</span>
      <span style={{ display: 'flex', justifyContent: 'flex-end' }} onClick={(event) => event.stopPropagation()}>
        {active ? (
          <Popconfirm title={stopWords.confirmTitle} description={stopWords.confirmDetail} okText={stopWords.stop} okButtonProps={{ danger: true }} onConfirm={() => onStop(task.id)}>
            <Button size="small" danger icon={<StopOutlined />} loading={stopping}>
              {stopWords.stop}
            </Button>
          </Popconfirm>
        ) : cancelling ? (
          // 操作列只有 70px：只出转圈图标（文案进 Tooltip），状态行已写明「正在停止…」
          <StoppingButton type="default" compact />
        ) : (
          <RightOutlined style={{ color: TEXT_SECONDARY, fontSize: 12 }} />
        )}
      </span>
    </div>
  );
}

function GroupHeader({ group }: { group: Group }) {
  const navigate = useNavigate();
  const m = useMessages();
  const words = m.tasks.group;
  const dot = group.kind === 'current' ? STATUS_CRITICAL_FILL : group.kind === 'continuing' ? STATUS_WARNING_FILL : LINE_STRONG;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '10px 1fr auto auto', gap: 12, alignItems: 'center', padding: '10px 12px', background: SURFACE_SUBTLE, borderTop: `1px solid ${BORDER_SUBTLE}`, fontSize: 12.5 }}>
      <span style={{ width: 8, height: 8, borderRadius: '50%', background: dot, boxShadow: group.kind === 'current' ? `0 0 0 3px ${statusTint('critical', '#f4d3d3')}` : undefined }} />
      <div>
        <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 6 }}>
          {group.title}
          {group.kind === 'current' && <Tag style={{ marginInlineEnd: 0, fontSize: 11, color: ACCENT_HOVER, background: ACCENT_SOFT_BG, borderColor: 'transparent' }}>{words.currentTag}</Tag>}
          {group.kind === 'continuing' && <Tag color="gold" style={{ marginInlineEnd: 0, fontSize: 11 }}>{words.continuingTag}</Tag>}
        </div>
        <div style={{ fontSize: 11, color: TEXT_SECONDARY }}>{group.meta}</div>
      </div>
      <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY }}>{m.shell.sidebar.taskCount(group.tasks.length)}</span>
      {group.kind === 'current' ? (
        <Button size="small" onClick={() => navigate('/chat')}>
          {words.backToSession}
        </Button>
      ) : group.sessionId !== undefined ? (
        <Button size="small" type="text" onClick={() => navigate(`/sessions/${group.sessionId}`)}>
          {words.replay}
        </Button>
      ) : (
        <span />
      )}
    </div>
  );
}

/**
 * 列表底部「加载更早的任务」：内存台账之外的老任务按需翻库，按会话并入上面各组（口径见 store/earlierTasks.ts）。
 * listed = 此刻的内存任务列表（翻库按 id 与它去重）；failedOnly = 正在看「失败」，结果提示多说一句其中失败几个。
 */
function EarlierTasksFooter({ listed, failedOnly }: { listed: readonly TaskSummary[]; failedOnly: boolean }) {
  const m = useMessages();
  const words = m.tasks.earlier;
  const { loaded, loading, exhausted, error, lastAdded, loadMore } = useEarlierTasks();
  const added = lastAdded?.length ?? 0;
  const addedFailed = (lastAdded ?? []).filter((id) => loaded.get(id)?.status === 'failed').length;
  const result =
    lastAdded === undefined
      ? undefined
      : added === 0
        ? words.noneNew
        : failedOnly
          ? words.addedWithFailed(added, addedFailed)
          : words.added(added);
  const note = exhausted
    ? added > 0 && result !== undefined
      ? words.note(result, words.exhausted)
      : words.exhausted
    : words.note(result ?? words.pending, words.scopeNote);
  return (
    <div className="cpm-tasks-earlier" style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 12px 10px 28px', borderTop: `1px solid ${BORDER_SUBTLE}`, fontSize: 12, color: TEXT_SECONDARY }}>
      {!exhausted && (
        <Button size="small" loading={loading} onClick={() => void loadMore(listed)}>
          {loading ? words.loading : error !== undefined ? m.common.retry : words.button}
        </Button>
      )}
      {error !== undefined && !loading ? (
        <Typography.Text type="danger" style={{ fontSize: 12 }}>
          {words.loadFailed(error)}
        </Typography.Text>
      ) : (
        <span>{note}</span>
      )}
    </div>
  );
}

function BackgroundTasks() {
  const m = useMessages();
  const words = m.tasks;
  const tasks = useTaskList();
  const sessions = useSessionList();
  const activeSessionId = useInteractionSessionStore((state) => (state.status !== 'idle' ? state.session?.sessionId : undefined));
  const [filter, setFilter] = useState<'all' | 'active' | 'failed'>('all');
  // 停止：200 乐观「正在停止…」并刷新；404 = 任务已结束（提示 + 刷新），不报「停止失败」
  const stopMutation = useStopDelegation();
  // 已加载的更早任务：离开任务页超过 5 分钟才清（进任务详情再回来还在）；点过之后内存列表里落了终态的也收下
  const earlier = useEarlierTasks();
  useEffect(() => holdEarlierTasks(), []);
  useEffect(() => {
    if (tasks.data !== undefined) useEarlierTasks.getState().absorb(tasks.data);
  }, [tasks.data]);
  // 任务表 = 内存列表 ∪ 已加载的更早任务（内存列表优先）；以下分组 / 筛选 / 计数都只算这些
  const all = useMemo(() => mergeEarlierTasks(tasks.data ?? [], earlier.loaded), [tasks.data, earlier.loaded]);

  const filtered = useMemo(() => {
    // 「只看进行中」含 cancelling（正在停止的任务停稳前不从视图里消失）
    if (filter === 'active') return all.filter((task) => ACTIVE.includes(task.status) || task.status === 'cancelling');
    if (filter === 'failed') return all.filter((task) => task.status === 'failed');
    return all;
  }, [all, filter]);
  // m 进依赖：组名与组头副标题由 store/taskGroups 按当前界面语言拼，切语言要重算
  const groups = useMemo(() => groupTasks(filtered, sessions.data ?? [], activeSessionId), [filtered, sessions.data, activeSessionId, m]);
  // 子任务折叠在父任务下（默认收起）；计数与「需要你看一眼」只算顶层任务——子任务的失败由父任务汇总处理
  const subtasks = useMemo(() => subtasksByParent(all), [all]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const toggleSubtasks = (id: string): void =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const topLevel = topLevelTasks(all);
  // 子智能体计数：与 /tasks 同节奏刷新；收到 agent_run.event 时由 useAgentRunSync 失效重拉；网关缺席时静默无徽标
  const agentRunCounts = useQuery({ queryKey: ['agentRunCounts'], queryFn: fetchAgentRunCounts, refetchInterval: AGENT_RUN_COUNTS_REFRESH_MS, retry: false });
  const countsOf = (id: string): AgentRunTaskCounts | undefined => agentRunCounts.data?.counts[id];
  // 进行中的任务不会被移出内存台账，都在内存列表里：这个数是全的；失败数只算已加载的
  const activeCount = topLevel.filter((task) => ACTIVE.includes(task.status) || task.status === 'cancelling').length;
  const failedCount = topLevel.filter((task) => task.status === 'failed').length;
  // 「需要你看一眼」只提最近的失败（内存列表），不把翻出来的老失败再拎出来
  const attention = topLevelTasks(tasks.data ?? []).filter((task) => task.status === 'failed').slice(0, 1);

  if (tasks.isLoading) return <PageLoading />;
  if (tasks.error) return <LoadError title={words.listTitle} error={tasks.error} onRetry={() => void tasks.refetch()} />;

  return (
    <div style={{ display: 'flex', gap: 18, minHeight: 0, height: '100%' }}>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Segmented
          size="small"
          value={filter}
          onChange={(value) => setFilter(value as typeof filter)}
          options={[
            { value: 'all', label: words.filters.bySession },
            { value: 'active', label: words.filters.active(activeCount), title: words.filters.activeHint },
            {
              value: 'failed',
              label: words.filters.failed(failedCount),
              title: earlier.exhausted ? words.filters.failedHintAll : words.filters.failedHintPartial,
            },
          ]}
          style={{ alignSelf: 'flex-start' }}
        />
        {/* 列表在卡片里滚（页面整体是定高的 flex 布局，卡片原先 overflow:hidden，任务一多下面的行和底部「加载更早的任务」就够不着） */}
        <div className="cpm-card cpm-tasks-list" style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, overflowX: 'hidden', overflowY: 'auto', minHeight: 0 }}>
          {groups.length === 0 ? (
            <Typography.Text type="secondary" style={{ display: 'block', padding: 24, fontSize: 12.5 }}>
              {filter === 'active'
                ? words.empty.active
                : filter === 'failed'
                  ? earlier.exhausted
                    ? words.empty.failedAll
                    : words.empty.failedLoaded
                  : words.empty.none}
            </Typography.Text>
          ) : (
            groups.map((group) => (
              <div key={group.key}>
                <GroupHeader group={group} />
                {group.tasks.map((task) => {
                  const children = subtasks.get(task.id) ?? [];
                  const open = expanded.has(task.id);
                  return (
                    <div key={task.id}>
                      <TaskRow
                        task={task}
                        onStop={(id) => stopMutation.mutate(id)}
                        stopping={stopMutation.isPending && stopMutation.variables === task.id}
                        subtasks={children}
                        expanded={open}
                        onToggleSubtasks={() => toggleSubtasks(task.id)}
                        agentRuns={countsOf(task.id)}
                      />
                      {open &&
                        children.map((child) => (
                          <TaskRow key={child.id} task={child} nested onStop={(id) => stopMutation.mutate(id)} stopping={stopMutation.isPending && stopMutation.variables === child.id} agentRuns={countsOf(child.id)} />
                        ))}
                    </div>
                  );
                })}
              </div>
            ))
          )}
          {/* 只看进行中时不出：进行中的任务都在内存列表里，翻库翻不出新的 */}
          {filter !== 'active' && all.length > 0 && <EarlierTasksFooter listed={tasks.data ?? []} failedOnly={filter === 'failed'} />}
        </div>
      </div>
      <div style={{ flex: '0 0 300px', display: 'flex', flexDirection: 'column', gap: 14 }}>
        {attention.length > 0 && (
          <div className="cpm-card" style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '14px 16px' }}>
            <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 8 }}>{words.attention.title}</div>
            {attention.map((task) => (
              <div key={task.id} style={{ fontSize: 12.5, lineHeight: 1.6 }}>
                <b>{task.request}</b> {words.attention.failed(task.error ?? words.attention.unknownReason)}
              </div>
            ))}
          </div>
        )}
        {/* 「结束会话时后台还在跑」的说明不再常驻：结束会话弹窗里已写明两种选择（chat.endSession.continueDetail / stopDetail） */}
        <Tooltip title={words.ledger.hint}>
          <Typography.Text type="secondary" style={{ fontSize: 11, color: ACCENT }}>
            {earlier.exhausted ? words.ledger.total(topLevel.length) : words.ledger.loaded(topLevel.length)}
          </Typography.Text>
        </Tooltip>
      </div>
    </div>
  );
}

export default function TasksPage() {
  const m = useMessages();
  const [tab, setTab] = useState<'background' | 'todo' | 'cron'>('background');
  return (
    <PageFrame
      title={m.shell.nav.tasks}
      description={m.tasks.description}
      actions={
        <Segmented
          value={tab}
          onChange={(value) => setTab(value as typeof tab)}
          options={[
            { value: 'background', label: m.tasks.tabs.background },
            { value: 'todo', label: m.tasks.tabs.todo },
            { value: 'cron', label: m.tasks.tabs.cron },
          ]}
        />
      }
    >
      {tab === 'background' ? <BackgroundTasks /> : tab === 'todo' ? <TodoTable /> : <CronTable />}
    </PageFrame>
  );
}
