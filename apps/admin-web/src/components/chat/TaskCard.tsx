/**
 * 对话页右栏「后台任务」卡（原型屏 1 右栏）：默认折叠成一行（状态点 + 标题 + 耗时 + 展开钮），
 * 点展开钮才出下面的完整内容；展开态按 delegationId 记在 store/taskCardExpanded（本机持久化，
 * 同一会话内刷新不会又收回去）。展开后：步骤时间线（中间消息
 * 折成一行一步：工具 / 追加指令 / 其余按任务事件词表——进度、调用工具、后台回复、思考…）；时间线之后是子智能体子行
 * （run_agent 派出的三方 CLI，一行一个运行：谁、第几轮委派、状态用时、正在哪个工具、工具调用数；带 tool.runId 的 subagent
 * 步骤折进子行不再单独成行，见 components/agent-runs）；完成后出委派逐段拆分条；进行中出追加指令输入；
 * 若队列里有该任务的授权 / 提问卡，内嵌同款 PromptCard——这是待处理动作，折叠态也不藏（对话页是 SessionDock
 * 弹卡的唯一出口，它在 /chat 自行隐藏，见 SessionDock.tsx 顶部注释）。安静克制：无大徽章、无灰底大块。
 * 停止：queued/running 出停止钮；cancelling（已决定停止、等后台退出）计时继续但停止钮换成禁用态
 * 「正在停止…」，超 10 秒未落终态附「后台进程可能仍在退出」；停止原因 / 前台已不再等待走副文案。
 * 会话结束后交互 WS 不再推 delegation.update：状态由管理 WS delegation.event 推送（App 级 useTaskStatusSync），
 * 会话结束 / 管理 WS 重连时 GET /tasks 对账兜底（规则见 store/delegationSync.ts）；会话结束后才落终态的标「未口播」。
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { Button, Input, Popconfirm, Tooltip, Typography, message } from 'antd';
import { DownOutlined, LoadingOutlined, RightOutlined, SendOutlined, StopOutlined, UpOutlined } from '@ant-design/icons';
import type { BrainTaskMessage, DelegationUpdateMessage } from '@cpmo/protocol';
import { fetchDelegationMessages, sendDelegationMessage } from '../../api/admin';
import { mergeDelegationMessages } from '../workspace/delegationMessages';
import { taskStepOf } from '../workspace/taskEvents';
import { RUNNING_HALO, STATUS_DOT, STEP_DOT } from '../workspace/statusDot';
import { DelegationResult } from '../workspace/DelegationResult';
import { useDelegationTraces } from '../../hooks/useMetrics';
import { SegmentBar, SegmentLegend } from '../metrics/SegmentBar';
import { PromptCard } from '../prompts/PromptCard';
import { usePrompts } from '../../store/prompts';
import { useInteractionSessionStore } from '../../store/interactionSession';
import { useTaskCardExpanded, useTaskCardIsExpanded } from '../../store/taskCardExpanded';
import { delegationTitleOf } from '../../store/activity';
import { intlTag, useLocale } from '../../i18n/locale';
import { useMessages } from '../../i18n/messages';
import { StoppingButton, TaskStopNote } from '../workspace/TaskStopParts';
import { AgentRunRows } from '../agent-runs/AgentRunRows';
import { foldAgentRunSteps } from '../agent-runs/agentRunText';
import { useCancellingSlow, useStopDelegation } from '../../hooks/useTaskStop';
import { isLiveDelegation, isStoppableDelegation } from '../../store/taskStop';
import { BG_LAYOUT, BORDER_SUBTLE, FONT_UTILITY, STATUS_CRITICAL, STATUS_WARNING_FILL, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';

const POLL_MS = 3_000;
const MAX_STEPS = 8;

function formatElapsed(ms: number): string {
  if (ms < 1_000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

export function TaskCard({ item }: { item: DelegationUpdateMessage }) {
  const navigate = useNavigate();
  const messages = useMessages();
  const t = messages.chat.taskCard;
  const stopWords = messages.chat.taskStop;
  const locale = useLocale();
  // live=未落终态（计时 / 拉中间消息继续，含 cancelling）；active=仍可停止、可追加（queued/running）
  const live = isLiveDelegation(item.status);
  const active = isStoppableDelegation(item.status);
  const cancelling = item.status === 'cancelling';
  const slow = useCancellingSlow(item.delegationId, cancelling);
  const prompt = usePrompts((state) => state.queue.find((entry) => entry.taskId === item.delegationId));
  const total = usePrompts((state) => state.queue.length);
  const index = usePrompts((state) => state.queue.findIndex((entry) => entry.taskId === item.delegationId) + 1);
  const traces = useDelegationTraces(50);
  const trace = (traces.data ?? []).find((entry) => entry.delegationId === item.delegationId);
  const sessionEnded = useInteractionSessionStore((state) => state.status === 'idle');
  /** 会话结束后才落终态（结论没口播）。 */
  const settledAfterEnd = useInteractionSessionStore((state) => state.settledAfterEnd[item.delegationId] === true);
  /** 标题恒为任务原话（原型屏 1：做完的卡片标题仍是任务名）；结论在下方「查看结论」。 */
  const title = useInteractionSessionStore((state) => delegationTitleOf(state.delegationEvents, item.delegationId)) ?? item.summary;
  // 默认折叠成一行；按 delegationId 记展开态，同一会话内刷新不收回去（没点过按折叠算）
  const expanded = useTaskCardIsExpanded(item.delegationId);
  const toggleExpanded = useTaskCardExpanded((state) => state.toggle);

  const [steps, setSteps] = useState<BrainTaskMessage[]>([]);
  const [draft, setDraft] = useState('');
  const nextRef = useRef(0);
  const deadRef = useRef(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [live]);

  useEffect(() => {
    let stopped = false;
    deadRef.current = false;
    const pull = async (): Promise<void> => {
      if (deadRef.current) return;
      try {
        const page = await fetchDelegationMessages(item.delegationId, nextRef.current);
        if (stopped) return;
        nextRef.current = page.next;
        if (page.messages.length > 0) setSteps((prev) => mergeDelegationMessages(prev, page.messages));
      } catch {
        deadRef.current = true; // 不入台账（重启后旧任务）：静默，不出说明大段
      }
    };
    void pull();
    if (!live) return () => void (stopped = true);
    const timer = window.setInterval(() => void pull(), POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [item.delegationId, live]);

  const sendMutation = useMutation({
    mutationFn: (text: string) => sendDelegationMessage(item.delegationId, text),
    onSuccess: () => {
      setDraft('');
      void message.success(t.appended);
    },
    onError: (error) => void message.warning(t.sendFailed(error instanceof Error ? error.message : String(error))),
  });
  // 停止：200 乐观「正在停止…」；404 = 任务已结束（提示 + 回写真实状态），不报「停止失败」
  const stopMutation = useStopDelegation();

  const elapsed = trace?.totalMs ?? (live ? now - item.ts : undefined);
  // 带 tool.runId 的子智能体进度已折进下方子行，步骤时间线里不再单独出现
  const visibleSteps = foldAgentRunSteps(steps).slice(-MAX_STEPS);

  return (
    <div className="cpm-task-card" style={{ border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 12, background: BG_LAYOUT, padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <span aria-hidden style={{ width: 8, height: 8, borderRadius: '50%', background: STATUS_DOT[item.status], flex: 'none', boxShadow: item.status === 'running' || cancelling ? `0 0 0 3px ${RUNNING_HALO}` : undefined }} />
        <Typography.Text strong ellipsis style={{ fontSize: 13, flex: 1, minWidth: 0 }} title={title}>
          {title}
        </Typography.Text>
        <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY, flex: 'none' }}>
          {item.status === 'queued' ? t.queuedShort : elapsed !== undefined ? formatElapsed(elapsed) : t.status[item.status]}
        </span>
        <Tooltip title={expanded ? t.collapse : t.expand}>
          <Button
            size="small"
            type="text"
            icon={expanded ? <UpOutlined style={{ fontSize: 11 }} /> : <DownOutlined style={{ fontSize: 11 }} />}
            aria-label={expanded ? t.collapse : t.expand}
            aria-expanded={expanded}
            onClick={() => toggleExpanded(item.delegationId)}
            style={{ padding: '0 4px', color: TEXT_SECONDARY, flex: 'none' }}
          />
        </Tooltip>
      </div>

      {prompt !== undefined && <PromptCard prompt={prompt} index={index} total={total} />}

      {expanded && (
        <>
          {(visibleSteps.length > 0 || item.status !== 'queued') && (
            <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
              {visibleSteps.map((step) => {
                const info = taskStepOf(step, t.step, messages.activity.taskKinds);
                return (
                  <li key={step.seq} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12.5, color: TEXT_SECONDARY, lineHeight: '20px' }}>
                    <span aria-hidden style={{ width: 8, height: 8, borderRadius: '50%', marginTop: 6, flex: 'none', background: STEP_DOT[info.kind] }} />
                    <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={info.detail}>
                      <b style={{ color: TEXT_PRIMARY, fontWeight: 500 }}>{info.label}</b>
                      {info.detail !== '' && <span> · {info.detail}</span>}
                    </span>
                    <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, flex: 'none' }}>{new Date(step.ts).toLocaleTimeString(intlTag(locale), { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}</span>
                  </li>
                );
              })}
              {item.status === 'running' && (
                <li style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12.5, color: TEXT_SECONDARY, lineHeight: '20px' }}>
                  <span aria-hidden style={{ width: 8, height: 8, borderRadius: '50%', background: STATUS_WARNING_FILL, boxShadow: `0 0 0 3px ${RUNNING_HALO}`, flex: 'none' }} />
                  <span>{steps.length === 0 ? t.processing : t.continuing}</span>
                </li>
              )}
              {cancelling && (
                <li style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12.5, color: TEXT_SECONDARY, lineHeight: '20px' }}>
                  <LoadingOutlined aria-hidden style={{ fontSize: 10, color: STATUS_WARNING_FILL, flex: 'none' }} />
                  <span>{t.status.cancelling}</span>
                </li>
              )}
              {(item.status === 'done' || item.status === 'failed' || item.status === 'cancelled') && (
                <li style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12.5, color: item.status === 'failed' ? STATUS_CRITICAL : TEXT_SECONDARY, lineHeight: '20px' }}>
                  <span aria-hidden style={{ width: 8, height: 8, borderRadius: '50%', background: STATUS_DOT[item.status], flex: 'none' }} />
                  <span>{item.status === 'done' ? (settledAfterEnd ? t.doneAfterEnd : t.handedBack) : t.status[item.status]}</span>
                </li>
              )}
            </ul>
          )}

          {/* 子智能体子行：run_agent 派出的三方 CLI 运行（没有时不渲染） */}
          <AgentRunRows taskId={item.delegationId} />

          {/* 停止原因 / 前台已不再等待 / 停得太久（无可说时不渲染） */}
          <TaskStopNote cancelReason={item.cancelReason} frontDetached={item.frontDetached} slow={slow} style={{ display: 'block' }} />

          {/* 结论 / 失败原因：折叠，点开按需取全文（Markdown） */}
          {(item.status === 'done' || item.status === 'failed' || item.status === 'cancelled') && (
            <DelegationResult delegationId={item.delegationId} summary={item.summary} status={item.status} fontSize={12.5} />
          )}

          {trace !== undefined && trace.segments.length > 0 && (
            <div>
              <SegmentBar segments={trace.segments} totalMs={trace.totalMs} />
              <div style={{ marginTop: 4 }}>
                <SegmentLegend />
              </div>
            </div>
          )}

          {active && !deadRef.current && (
            <div style={{ display: 'flex', gap: 6 }}>
              <Input
                size="small"
                placeholder={t.appendPlaceholder}
                value={draft}
                maxLength={2000}
                onChange={(event) => setDraft(event.target.value)}
                onPressEnter={() => draft.trim() !== '' && sendMutation.mutate(draft.trim())}
              />
              <Button size="small" icon={<SendOutlined />} aria-label={t.appendAria} disabled={draft.trim() === ''} loading={sendMutation.isPending} onClick={() => sendMutation.mutate(draft.trim())} />
            </div>
          )}

          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <Button size="small" type="text" style={{ paddingInline: 6, color: TEXT_SECONDARY }} onClick={() => navigate(`/tasks/${item.delegationId}?from=chat`)}>
              {t.viewTrace} <RightOutlined style={{ fontSize: 10 }} />
            </Button>
            <span style={{ flex: 1 }} />
            {active && (
              <Popconfirm title={stopWords.confirmTitle} description={sessionEnded ? stopWords.confirmDetailEnded : stopWords.confirmDetail} okText={stopWords.stop} okButtonProps={{ danger: true }} onConfirm={() => stopMutation.mutate(item.delegationId)}>
                <Tooltip title={stopWords.stopTask}>
                  <Button size="small" type="text" danger icon={<StopOutlined />} loading={stopMutation.isPending} aria-label={stopWords.stopTask} />
                </Tooltip>
              </Popconfirm>
            )}
            {cancelling && <StoppingButton />}
          </div>
        </>
      )}
    </div>
  );
}
