/**
 * 任务页（原型屏 3）：左侧输出流（中间消息实时追加 + 追加指令输入）；右侧概要 /
 * 时间拆分 / 步骤（委派 trace 段）/ 子任务（run_subtask 派出的，状态 + 链接）/ 子智能体（run_agent 派出的三方 CLI 运行：
 * 状态、用时、正在哪个工具、工具调用数；管理 WS agent_run.event 实时失效重拉，进行中每 3s 兜底）/ 产出（memory_l2 artifact/note by taskId）。
 * 子任务自己的详情页在概要里指回「所属父任务」。不挂会话的任务来源写「自动化 / 对外接口」，定时任务到点发起的
 * （origin.kind='cron'）写「定时任务 <编号>」、发起那行写「定时任务提示词」。
 * 数据：GET /tasks/:id · /tasks · /delegations/:id/messages · /metrics/delegations · /memory · /agent-runner/runs?taskId=。
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { LeftOutlined, ReloadOutlined, SendOutlined, StopOutlined } from '@ant-design/icons';
import { Button, Input, Popconfirm, Tag, Typography, message } from 'antd';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useInteractionSessionStore } from '../store/interactionSession';
import type { BrainTaskMessage } from '@cpmo/protocol';
import { fetchAgentRuns, fetchDelegationMessages, fetchMemory, sendDelegationMessage, stopSubtask } from '../api/admin';
import { fetchAllDelegationMessages } from '../api/history';
import { apiGet } from '../api/http';
import { formatClock, formatDurationShort, sessionDisplayName } from '../api/sessions';
import type { TaskStatus, TaskSummary } from '../types/api';
import { mergeDelegationMessages } from '../components/workspace/delegationMessages';
import { SegmentBar, SegmentLegend } from '../components/metrics/SegmentBar';
import { useDelegationTraces } from '../hooks/useMetrics';
import { storedTaskQueries, useSessionList, useTaskList } from '../hooks/useSessions';
import { subtasksByParent } from '../store/taskGroups';
import { PageFrame } from '../layout/PageFrame';
import { LoadError, PageLoading } from '../components/LoadState';
import { CollapsibleText } from '../components/CollapsibleText';
import { TaskEventBody, TaskEventKindPill } from '../components/workspace/TaskEventView';
import { AgentRunRow } from '../components/agent-runs/AgentRunRow';
import { AgentRunDrawer } from '../components/agent-runs/AgentRunDrawer';
import { agentRunCounts, sortAgentRuns } from '../components/agent-runs/agentRunText';
import { PromptCard } from '../components/prompts/PromptCard';
import { usePrompts } from '../store/prompts';
import { StoppingButton, TaskStopNote } from '../components/workspace/TaskStopParts';
import { SubtaskList, runningSubtaskCount, settledSubtaskCount } from '../components/workspace/SubtaskList';
import { useCancellingSlow, useStopDelegation } from '../hooks/useTaskStop';
import { useMessages } from '../i18n/messages';
import { BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, STATUS_CRITICAL, STATUS_OK, STATUS_WARNING, SURFACE_SUBTLE, TEXT_SECONDARY, statusTint } from '../theme/tokens';

const ACTIVE: readonly TaskStatus[] = ['pending', 'running', 'waiting_tool', 'paused'];
const POLL_MS = 3_000;
/** 输出流保留上界：服务端有库回落后一个任务的历史可以远超内存环形的 128 条，任务页要看全。 */
const OUTPUT_MESSAGES_MAX = 5_000;
/** 状态标签（cancelling 走 i18n chat.taskStop.cancelling，见页头）。 */
const STATUS_TAG: Record<Exclude<TaskStatus, 'cancelling'>, { text: string; color?: string }> = {
  pending: { text: '排队中' },
  running: { text: '推理中', color: 'gold' },
  waiting_tool: { text: '工具执行中', color: 'gold' },
  paused: { text: '已暂停', color: 'gold' },
  done: { text: '已完成', color: 'green' },
  failed: { text: '失败', color: 'red' },
  cancelled: { text: '已停止' },
  destroyed: { text: '已销毁' },
};

function Panel({ title, hint, extra, children }: { title: string; hint?: string; extra?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="cpm-card" style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '14px 16px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10, fontSize: 13, fontWeight: 600 }}>
        {title}
        {hint !== undefined && <span style={{ fontWeight: 400, color: TEXT_SECONDARY, fontSize: 11 }}>{hint}</span>}
        <span style={{ flex: 1 }} />
        {extra}
      </div>
      {children}
    </div>
  );
}

export default function TaskDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const liveSessionId = useInteractionSessionStore((state) => (state.status !== 'idle' ? state.session?.sessionId : undefined));
  const task = useQuery({ queryKey: ['task', id], queryFn: () => apiGet<TaskSummary>(`/tasks/${encodeURIComponent(id)}`), refetchInterval: POLL_MS, retry: false, enabled: id !== '' });
  const sessions = useSessionList();
  const allTasks = useTaskList();
  // 子任务面板 / 所属父任务默认取内存任务列表；任务已移出内存台账（终态淘汰 / 重启回灌之外）时列表里没有它们，改从库查
  // （父子任务整棵一起移出：本任务不在列表 ⇒ 它的子任务也不在）。列表还没回来时先不查
  const listed = (taskId: string): boolean => allTasks.data === undefined || allTasks.data.some((item) => item.id === taskId);
  const storedChildren = useQuery({ ...storedTaskQueries.children(id), enabled: id !== '' && !listed(id) });
  const parentId = task.data?.parentTaskId;
  const storedParent = useQuery({ ...storedTaskQueries.task(parentId ?? ''), enabled: parentId !== undefined && !listed(parentId) });
  const traces = useDelegationTraces(100);
  const memory = useQuery({ queryKey: ['memory'], queryFn: fetchMemory, retry: false });
  const [items, setItems] = useState<BrainTaskMessage[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [draft, setDraft] = useState('');
  const nextRef = useRef(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const prompt = usePrompts((state) => state.queue.find((entry) => entry.taskId === id));
  const promptIndex = usePrompts((state) => state.queue.findIndex((entry) => entry.taskId === id) + 1);
  const promptTotal = usePrompts((state) => state.queue.length);

  const active = task.data !== undefined && ACTIVE.includes(task.data.status);
  const chatWords = useMessages().chat;
  const stopWords = chatWords.taskStop;
  const subtaskWords = chatWords.subtasks;
  const agentRunWords = chatWords.agentRuns;
  // 子智能体运行（含子任务里派出的）：管理 WS 帧让它失效重拉；任务进行中每 3s 兜底
  const agentRuns = useQuery({ queryKey: ['agentRuns', id], queryFn: () => fetchAgentRuns({ taskId: id, limit: 50 }), retry: false, enabled: id !== '', refetchInterval: active ? POLL_MS : false });
  const runs = sortAgentRuns([...(agentRuns.data?.active ?? []), ...(agentRuns.data?.recent ?? [])]);
  const runCounts = agentRunCounts(runs);
  // 点开某次运行的抽屉（状态 / 用时 / 委派回合 / 进度 / 结果 / 停止）
  const [openRunId, setOpenRunId] = useState<string | undefined>(undefined);
  // 从任务卡 / 任务列表徽标带 #agent-runs 进来：区块出现后滚到它（只滚一次）
  const agentRunsAnchor = useRef<HTMLDivElement | null>(null);
  const [anchored, setAnchored] = useState(false);
  useEffect(() => {
    if (anchored || runs.length === 0 || window.location.hash !== '#agent-runs') return;
    agentRunsAnchor.current?.scrollIntoView({ block: 'start' });
    setAnchored(true);
  }, [anchored, runs.length]);
  // cancelling=已决定停止、等后台退出：标签「正在停止…」+ 停止钮禁用；超 10 秒附「后台进程可能仍在退出」
  const cancelling = task.data?.status === 'cancelling';
  const slow = useCancellingSlow(id, cancelling, task.data?.updatedAt);

  useEffect(() => {
    let stopped = false;
    nextRef.current = 0;
    setItems([]);
    setUnavailable(false);
    // 首屏翻到底（库回落的历史可能分多页）；进行中任务之后每拍只取增量一页
    const pull = async (drain: boolean): Promise<void> => {
      try {
        const page = drain ? await fetchAllDelegationMessages(id, nextRef.current) : await fetchDelegationMessages(id, nextRef.current);
        if (stopped) return;
        nextRef.current = page.next;
        if (page.messages.length > 0) setItems((prev) => mergeDelegationMessages(prev, page.messages, OUTPUT_MESSAGES_MAX));
      } catch {
        if (!stopped) setUnavailable(true);
      }
    };
    void pull(true);
    const timer = window.setInterval(() => {
      if (active) void pull(false);
    }, POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [id, active]);

  useEffect(() => {
    const el = listRef.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [items.length]);

  const sendMutation = useMutation({
    mutationFn: (text: string) => sendDelegationMessage(id, text),
    onSuccess: () => {
      void message.success('已追加给后台，下一步推理前生效');
      setDraft('');
    },
    onError: (error) => void message.warning(`发送失败：${error instanceof Error ? error.message : String(error)}`),
  });
  // 停止：200 乐观「正在停止…」并刷新；404 = 任务已结束（提示 + 刷新），不报「停止失败」
  const stopMutation = useStopDelegation();
  // 停止单个子任务：走 parentage 守卫的单停端点（只停这一个，父任务与兄弟子任务继续），复用同一套乐观 / 404 处理
  const stopSubtaskMutation = useStopDelegation((childId) => stopSubtask(id, childId));

  if (task.isLoading) return <PageLoading />;
  if (task.error || task.data === undefined) {
    return (
      <PageFrame title="任务" crumb={<a onClick={() => navigate('/tasks')}><LeftOutlined /> 任务</a>}>
        <LoadError
          title="任务"
          hint="这个任务不在当前服务的台账里：多半是任务在服务重启前就没落库。开发模式（pnpm dev）改代码会自动重启服务；重启前未完成的任务会被标为「中断」，需要重新发起。"
          error={task.error}
          onRetry={() => void task.refetch()}
        />
      </PageFrame>
    );
  }
  const data = task.data;
  const session = (sessions.data ?? []).find((item) => item.sessionId === data.sessionId);
  // 定时任务到点发起的（不挂会话）：来源写定时任务编号，不混进「自动化 / 对外接口」
  const cronJobId = data.origin?.kind === 'cron' ? data.origin.jobId : undefined;
  const sourceLabel = cronJobId !== undefined ? `定时任务 ${cronJobId}` : undefined;
  // 从对话页进来、或任务属于当前进行中的会话 → 返回对话；否则返回任务列表
  const backToChat = params.get('from') === 'chat' || (liveSessionId !== undefined && data.sessionId === liveSessionId);
  const back = backToChat ? { to: '/chat', label: '对话' } : { to: '/tasks', label: '任务' };
  const trace = (traces.data ?? []).find((item) => item.delegationId === id);
  const elapsed = data.updatedAt !== undefined && !active ? Math.max(data.updatedAt - data.createdAt, 0) : Date.now() - data.createdAt;
  const outputs = (memory.data?.l2 ?? []).filter((entry) => entry.taskId === id);
  const statusTag = data.status === 'cancelling' ? { text: stopWords.cancelling, color: 'gold' } : STATUS_TAG[data.status];
  // 子任务（本任务派出的）与所属父任务（本任务是子任务时）
  const children = subtasksByParent(listed(id) ? (allTasks.data ?? []) : (storedChildren.data ?? [])).get(id) ?? [];
  const parentTask = data.parentTaskId !== undefined ? ((allTasks.data ?? []).find((item) => item.id === data.parentTaskId) ?? storedParent.data) : undefined;

  return (
    <PageFrame
      fixed
      crumb={
        <>
          <a onClick={() => navigate(back.to)} style={{ color: TEXT_SECONDARY }}>
            <LeftOutlined /> {back.label}
          </a>
          <span style={{ color: TEXT_SECONDARY }}>›</span>
          <span style={{ color: TEXT_SECONDARY }}>{session !== undefined ? sessionDisplayName(session) : data.sessionId !== undefined ? `会话 ${data.sessionId.slice(0, 8)}` : sourceLabel ?? '自动化 / 对外接口触发'}</span>
          {data.parentTaskId !== undefined && (
            <>
              <span style={{ color: TEXT_SECONDARY }}>›</span>
              <a onClick={() => navigate(`/tasks/${encodeURIComponent(data.parentTaskId!)}`)} style={{ color: TEXT_SECONDARY }}>
                {subtaskWords.parent}
              </a>
            </>
          )}
        </>
      }
      title={data.request}
      description={`${formatClock(data.createdAt)} 发起 · 第 ${data.rounds} 步 · ${active ? '已跑' : '用时'} ${formatDurationShort(elapsed)}`}
      actions={
        <>
          {backToChat && (
            <Button icon={<LeftOutlined />} onClick={() => navigate('/chat')}>
              返回对话
            </Button>
          )}
          <Tag color={statusTag.color} style={{ marginInlineEnd: 0 }}>
            {statusTag.text}
          </Tag>
          <TaskStopNote cancelReason={data.cancelReason} frontDetached={data.frontDetached} slow={slow} style={{ fontSize: 12 }} />
          {active ? (
            <Popconfirm title={stopWords.confirmTitle} description={stopWords.confirmDetail} okText={stopWords.stop} okButtonProps={{ danger: true }} onConfirm={() => stopMutation.mutate(id)}>
              <Button danger icon={<StopOutlined />} loading={stopMutation.isPending}>
                {stopWords.stop}
              </Button>
            </Popconfirm>
          ) : cancelling ? (
            <StoppingButton size="middle" type="default" />
          ) : (
            <Button icon={<ReloadOutlined />} onClick={() => void message.info('「再跑一次」将带着这条上下文重新发起（对外接口 POST /brain/tasks），下轮接线')}>
              再跑一次
            </Button>
          )}
        </>
      }
    >
      <div style={{ display: 'flex', gap: 18, flex: 1, minHeight: 0 }}>
        <div className="cpm-card" style={{ flex: 1.5, minWidth: 0, background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          <div style={{ padding: '12px 16px 10px', borderBottom: `1px solid ${BORDER_SUBTLE}`, fontSize: 13, fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
            输出 <span style={{ fontWeight: 400, color: TEXT_SECONDARY, fontSize: 11 }}>后台每一步的思考、工具调用与结果，实时追加</span>
            <span style={{ flex: 1 }} />
            {active && <Tag style={{ marginInlineEnd: 0 }}>跟随最新</Tag>}
          </div>
          <div ref={listRef} role="log" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13 }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
              <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY, width: 60, flex: 'none', paddingTop: 2 }}>{new Date(data.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>
              <span style={{ fontSize: 11, padding: '1px 7px', borderRadius: 999, background: SURFACE_SUBTLE, color: TEXT_SECONDARY, flex: 'none' }}>发起</span>
              <div style={{ flex: 1, minWidth: 0 }}>
                {data.sessionId !== undefined ? '语音模型转述：' : cronJobId !== undefined ? '定时任务提示词：' : '请求：'}「{data.request}」
              </div>
            </div>
            {prompt !== undefined && <PromptCard prompt={prompt} index={promptIndex} total={promptTotal} />}
            {unavailable ? (
              <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                该任务没有中间消息通道——任务不在任务模型台账里（多半是服务重启前的旧任务）。
              </Typography.Text>
            ) : (
              items.map((item) => (
                <div key={item.seq} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', lineHeight: 1.5 }}>
                  <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY, width: 60, flex: 'none', paddingTop: 2 }}>{new Date(item.ts).toLocaleTimeString('zh-CN', { hour12: false })}</span>
                  <span style={{ marginTop: 1, display: 'inline-flex' }}>
                    <TaskEventKindPill kind={item.kind} />
                  </span>
                  {/* 类别口径（思考折叠 / 工具原样 / 其余 Markdown / 自带卡片）与活动流、回放页同一渲染件 */}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <TaskEventBody event={item} lines={6} chars={320} fadeTo={BG_CONTAINER} />
                  </div>
                </div>
              ))
            )}
            {data.result !== undefined && (
              <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY, width: 60, flex: 'none', paddingTop: 2 }}>{data.updatedAt !== undefined ? new Date(data.updatedAt).toLocaleTimeString('zh-CN', { hour12: false }) : ''}</span>
                <span style={{ fontSize: 11, padding: '1px 7px', borderRadius: 999, background: statusTint('ok', '#EAF6EE'), color: STATUS_OK, flex: 'none' }}>结论</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <CollapsibleText text={data.result} lines={8} chars={420} fadeTo={BG_CONTAINER} />
                </div>
              </div>
            )}
            {data.error !== undefined && (
              <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                <span style={{ width: 60, flex: 'none' }} />
                <span style={{ fontSize: 11, padding: '1px 7px', borderRadius: 999, background: statusTint('critical', '#FCECEC'), color: STATUS_CRITICAL, flex: 'none' }}>失败</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <CollapsibleText text={data.error} markdown={false} lines={5} chars={300} fadeTo={BG_CONTAINER} />
                </div>
              </div>
            )}
          </div>
          <div style={{ borderTop: `1px solid ${BORDER_SUBTLE}`, padding: '10px 16px 6px', display: 'flex', gap: 8, alignItems: 'flex-end' }}>
            <Input.TextArea
              autoSize={{ minRows: 1, maxRows: 4 }}
              placeholder={active ? chatWords.taskCard.appendPlaceholder : chatWords.taskCard.appendClosed}
              disabled={!active || unavailable}
              value={draft}
              maxLength={2000}
              onChange={(event) => setDraft(event.target.value)}
              onPressEnter={(event) => {
                if (!event.shiftKey) {
                  event.preventDefault();
                  if (draft.trim() !== '') sendMutation.mutate(draft.trim());
                }
              }}
            />
            <Button type="primary" icon={<SendOutlined />} disabled={!active || unavailable || draft.trim() === ''} loading={sendMutation.isPending} onClick={() => sendMutation.mutate(draft.trim())}>
              {chatWords.taskCard.appendSubmit}
            </Button>
          </div>
          <Typography.Text type="secondary" style={{ fontSize: 11, padding: '0 16px 10px' }}>
            下一步推理前生效，不打断语音；已结束的任务这里变成「再跑一次」。
          </Typography.Text>
        </div>
        <div style={{ flex: '0 0 320px', display: 'flex', flexDirection: 'column', gap: 14, overflowY: 'auto', minHeight: 0 }}>
          <Panel title="概要">
            <div style={{ display: 'grid', gridTemplateColumns: '72px 1fr', gap: '8px 12px', fontSize: 12.5 }}>
              <span style={{ color: TEXT_SECONDARY }}>{data.sessionId === undefined && cronJobId !== undefined ? '来源' : '来自会话'}</span>
              <span>
                {session !== undefined ? <a onClick={() => navigate(`/sessions/${session.sessionId}`)}>{sessionDisplayName(session)}</a> : data.sessionId ?? sourceLabel ?? '自动化 / 对外接口'}
                {session !== undefined && session.status !== 'active' && active && <Tag color="gold" style={{ marginLeft: 6, fontSize: 11 }}>已结束 · 后台继续</Tag>}
              </span>
              <span style={{ color: TEXT_SECONDARY }}>模式</span>
              <span style={{ fontFamily: FONT_UTILITY }}>
                {data.mode}
                {data.parentTaskId !== undefined && <Tag color="cyan" style={{ marginLeft: 6, fontSize: 11 }}>{subtaskWords.tag}</Tag>}
              </span>
              {data.parentTaskId !== undefined && (
                <>
                  <span style={{ color: TEXT_SECONDARY }}>{subtaskWords.parent}</span>
                  <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    <a onClick={() => navigate(`/tasks/${encodeURIComponent(data.parentTaskId!)}`)} title={parentTask?.request ?? data.parentTaskId}>
                      {parentTask?.request ?? data.parentTaskId}
                    </a>
                    {parentTask === undefined && !storedParent.isLoading && <span style={{ color: TEXT_SECONDARY, fontSize: 11, marginLeft: 6 }}>{subtaskWords.parentMissing}</span>}
                  </span>
                </>
              )}
              <span style={{ color: TEXT_SECONDARY }}>任务 ID</span>
              <span style={{ fontFamily: FONT_UTILITY, fontSize: 11.5 }}>{data.id}</span>
              {((data.pendingSends ?? 0) > 0 || (data.openPipes ?? 0) > 0) && (
                <>
                  <span style={{ color: TEXT_SECONDARY }}>控制面</span>
                  <span>
                    {(data.pendingSends ?? 0) > 0 && <Tag color="gold" style={{ fontSize: 11 }}>待消费追加 {data.pendingSends}</Tag>}
                    {(data.openPipes ?? 0) > 0 && (
                      <Tag color={(data.openPipes ?? 0) > 1 ? 'purple' : undefined} style={{ fontSize: 11 }}>
                        前台管道 {data.openPipes}
                      </Tag>
                    )}
                  </span>
                </>
              )}
              {data.memoryNamespace !== undefined && (
                <>
                  <span style={{ color: TEXT_SECONDARY }}>记忆域</span>
                  <span style={{ fontFamily: FONT_UTILITY, fontSize: 11.5 }}>{data.memoryNamespace}</span>
                </>
              )}
            </div>
          </Panel>
          <Panel title="时间去哪了" extra={<Tag style={{ marginInlineEnd: 0, fontFamily: FONT_UTILITY }}>{formatDurationShort(elapsed)}</Tag>}>
            {trace !== undefined ? (
              <>
                <SegmentBar segments={trace.segments} totalMs={trace.totalMs} />
                <div style={{ marginTop: 6 }}>
                  <SegmentLegend />
                </div>
              </>
            ) : (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                逐段拆分随委派 trace 落库后出现（进行中任务收尾后可见）。
              </Typography.Text>
            )}
          </Panel>
          <Panel title="步骤" hint={`${data.rounds} 轮推理`}>
            {trace !== undefined && trace.segments.length > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12.5 }}>
                {trace.segments.map((segment, index) => (
                  <div key={`${segment.kind}-${index}`} style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#0072b2', flex: 'none' }} />
                    <span style={{ flex: 1 }}>{segment.kind.replace('delegation_', '').replace('_ms', '')}</span>
                    <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY }}>{formatDurationShort(segment.value)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                步骤耗时随 trace 出现。
              </Typography.Text>
            )}
          </Panel>
          {children.length > 0 && (
            <Panel
              title={subtaskWords.title}
              hint={subtaskWords.hint}
              extra={
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  {runningSubtaskCount(children) > 0 && (
                    <Tag color="gold" style={{ marginInlineEnd: 0 }}>
                      {subtaskWords.live(runningSubtaskCount(children))}
                    </Tag>
                  )}
                  <Tag style={{ marginInlineEnd: 0, fontFamily: FONT_UTILITY }}>{subtaskWords.count(settledSubtaskCount(children), children.length)}</Tag>
                </span>
              }
            >
              <SubtaskList
                subtasks={children}
                onOpen={(childId) => navigate(`/tasks/${encodeURIComponent(childId)}`)}
                onStop={(childId) => stopSubtaskMutation.mutate(childId)}
                stoppingId={stopSubtaskMutation.isPending ? stopSubtaskMutation.variables : undefined}
              />
            </Panel>
          )}
          {runs.length > 0 && (
            <div id="agent-runs" ref={agentRunsAnchor}>
              <Panel title={agentRunWords.title} hint={agentRunWords.hint} extra={<Tag color="purple" style={{ marginInlineEnd: 0, fontFamily: FONT_UTILITY }}>{agentRunWords.count(runCounts.done, runCounts.total)}</Tag>}>
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  {runs.map((run) => (
                    <AgentRunRow key={run.runId} run={run} variant="panel" now={agentRuns.dataUpdatedAt || Date.now()} onOpen={() => setOpenRunId(run.runId)} />
                  ))}
                </div>
              </Panel>
              <AgentRunDrawer runId={openRunId} onClose={() => setOpenRunId(undefined)} />
            </div>
          )}
          <Panel title="产出" hint="到目前为止">
            {outputs.length === 0 ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                还没有产出。大结果与笔记会落到这里，并进「成果」页。
              </Typography.Text>
            ) : (
              outputs.map((entry) => (
                <div key={entry.id} role="button" tabIndex={0} onClick={() => navigate(`/artifacts?focus=${entry.id}`)} style={{ padding: '6px 0', borderTop: `1px solid ${BORDER_SUBTLE}`, cursor: 'pointer' }}>
                  <div style={{ fontSize: 12.5, fontWeight: 500 }}>{entry.title}</div>
                  <div style={{ fontSize: 11, color: TEXT_SECONDARY }}>
                    {entry.kind} · {formatClock(entry.createdAt)}
                  </div>
                </div>
              ))
            )}
          </Panel>
        </div>
      </div>
    </PageFrame>
  );
}
