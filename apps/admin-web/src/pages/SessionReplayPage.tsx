/**
 * 会话回放页（原型屏 9）：对话结束后看完整回放——
 * - 头部：时段 / 时长 / 拍数（「拍」带释义）/ 后台任务数（为 0 的计数不写）；收尾状态只有本窗口正连着的才算「进行中」，没收口的僵尸会话
 *   显示「已中断」、时长按最后一次活动算（不再算到当前时刻）；已归档的标题旁一个「已归档」小标签；
 *   已保留的同样一个「已保留」小标签；操作区（components/replay/ReplayHeaderActions）：外面只有「导出」与「⋯」，
 *   保留 / 归档·取消归档 / 推送到外部库（装了推送目标且它说能推才出，见 ext/session-push）/ 删除会话都在「⋯」里（进行中的会话不能归档、删除）；
 * - 全程时间轴（翻页取全量，不再只看尾部 300 拍；同色合并成段渲染）：点格定位对话；
 * - 对话：transcript 接口（打字 / 语音转写 / 口播 / 思考折叠 / 系统提示）+ 后台任务芯片（展开看过程）+
 *   卡片 / 大段内容 / 照片 / 打断——与对话页活动流同一组件（回放形态：从头读、全量、分批渲染）；会话结束后才落终态 /
 *   被重启中断的任务，返回标记换「会话已结束，未口播」（与对话页同口径）；
 *   老会话接口为空时回落 wire 台账重建（任务过程按任务判断要不要拿台账补）；
 * - 右栏（可拖宽）：本会话后台任务（按任务分组的过程：进度 / 工具调用 / 结果 / 卡片 / 思考 / 子 Agent / 提问回答）
 *   / 这次表现 / 工具调用。
 * - 空会话（没有 unit、对话 / 录音、任务与任何产物，且不在进行中）：整页只给一个空状态（components/replay/ReplayEmptyState：
 *   原因 + 下一步；连接报错写成一句人话并给「去设置」，原文收在「详情」里）。
 * 取数在 hooks/useSessionReplay，拼装规则在 store/replayData（均可单测）。
 */
import { useEffect, useMemo, useState } from 'react';
import { LeftOutlined } from '@ant-design/icons';
import { Spin, Tag, Tooltip, Typography } from 'antd';
import { useNavigate, useParams } from 'react-router-dom';
import { formatClock, formatDurationShort, sessionDayLabel, sessionDisplayName } from '../api/sessions';
import { useConfig } from '../hooks/useConfig';
import { useDragResize } from '../hooks/useDragResize';
import { useSessionReplay } from '../hooks/useSessionReplay';
import { useSessionPhotos } from '../hooks/usePhotos';
import { useMessages } from '../i18n/messages';
import { PageFrame } from '../layout/PageFrame';
import { ResizeHandle } from '../layout/ResizeHandle';
import { LoadError, PageLoading } from '../components/LoadState';
import { SessionTitle } from '../components/SessionTitle';
import { TraceIdLine } from '../components/TraceIdLine';
import { ActivityStream, type ActivityReplayOptions } from '../components/workspace/ActivityStream';
import type { TimelineMode } from '../components/workspace/UnitTimeline';
import { ReplayAside } from '../components/replay/ReplayAside';
import { ReplayEmptyState } from '../components/replay/ReplayEmptyState';
import { ReplayHeaderActions } from '../components/replay/ReplayHeaderActions';
import { ReplayTimelineCard } from '../components/replay/ReplayTimelineCard';
import { RotationRecordsCard } from '../components/replay/RotationRecordsCard';
import { TaskProcess } from '../components/replay/TaskProcess';
import { noticeKindOf } from '../components/workspace/ActivityParts';
import { BeatTerm } from '../components/workspace/UnitTimelineParts';
import { sessionCanvases, useCanvases } from '../store/canvases';
import { useInteractionSessionStore } from '../store/interactionSession';
import { lastActivityOf, replayLiveness, settledAfterEndOf } from '../store/replayData';
import { ASIDE_WIDTH, useUiLayout } from '../store/uiLayout';
import type { WorkspaceUnit } from '../store/unitTracks';
import { BG_CONTAINER, BORDER_SUBTLE, TEXT_SECONDARY } from '../theme/tokens';

/** 库里标 active 时每隔这么久重算一次收尾状态 / 时长（直播时长走表、僵尸判定随时间成立）。 */
const LIVE_TICK_MS = 5_000;

export default function SessionReplayPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const m = useMessages();
  const words = m.replay;
  const { detail, replay, wireLoading } = useSessionReplay(id);
  const liveHere = useInteractionSessionStore((state) => state.status !== 'idle' && state.session?.sessionId === id);
  const allCanvases = useCanvases((state) => state.canvases);
  const [cursor, setCursor] = useState<{ ts: number; index: number } | null>(null);
  const [mode, setMode] = useState<TimelineMode>('single');
  const [now, setNow] = useState(() => Date.now());
  const asideWidth = useUiLayout((state) => state.asideWidth);
  const setLayout = useUiLayout((state) => state.set);
  const resize = useDragResize({ value: asideWidth, min: ASIDE_WIDTH.min, max: ASIDE_WIDTH.max, axis: 'x', invert: true, onChange: (next) => setLayout('asideWidth', next), onDoubleClick: () => setLayout('asideWidth', ASIDE_WIDTH.initial) });

  const sessionStatus = detail.data?.session.status;
  useEffect(() => {
    if (sessionStatus !== 'active' && !liveHere) return;
    const timer = window.setInterval(() => setNow(Date.now()), LIVE_TICK_MS);
    return () => window.clearInterval(timer);
  }, [sessionStatus, liveHere]);

  // 时间轴：wire 台账重建（含五轨）优先；台账已清理时回落 units 表（只有泳道）
  const events = detail.data?.events;
  const fromWire = replay.wireUnits !== undefined && replay.wireUnits.length > 0;
  const units = useMemo<WorkspaceUnit[]>(
    () =>
      fromWire
        ? (replay.wireUnits as WorkspaceUnit[])
        : (events ?? []).map((event, index) => ({ type: 'unit.tick', unitIndex: index, lane: event.stage as WorkspaceUnit['lane'], ts: event.ts, ...(event.payload.includes('打断') ? { interrupted: true } : {}) })),
    [fromWire, replay.wireUnits, events],
  );
  const interrupts = useMemo(() => units.filter((unit) => unit.interrupted === true).map((unit) => ({ unitIndex: unit.unitIndex, ts: unit.ts })), [units]);
  const photos = useSessionPhotos(id !== '' ? id : undefined);
  const canvases = useMemo(() => sessionCanvases(allCanvases, id).map((canvas) => ({ canvasId: canvas.canvasId, title: canvas.title, createdAt: canvas.createdAt })), [allCanvases, id]);
  const tasksById = useMemo(() => new Map(replay.tasks.map((task) => [task.id, task])), [replay.tasks]);
  const focusTs = cursor?.ts;
  const replayOptions = useMemo<ActivityReplayOptions>(
    () => ({
      utterances: replay.utterances,
      renderTaskPanel: (delegationId) => {
        const task = tasksById.get(delegationId);
        return task !== undefined ? (
          <div style={{ border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 8, padding: '0 10px' }}>
            <TaskProcess task={task} maxHeight={320} />
          </div>
        ) : (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {words.tasks.processEmpty}
          </Typography.Text>
        );
      },
      ...(focusTs !== undefined ? { focusTs } : {}),
      emptyText: words.conversation.empty,
    }),
    [replay.utterances, tasksById, focusTs, words],
  );

  // 收尾状态：返回标记的「未口播」判定也要用结束时刻，所以先于下面的提前返回算（hook 顺序固定）
  const { conversation } = replay;
  const sessionRow = detail.data?.session;
  const lastActivityAt = lastActivityOf(units, conversation.transcript, conversation.thinks, conversation.notices, replay.utterances.map((utterance) => ({ ts: utterance.startedAt + utterance.durationMs })), ...Object.values(replay.eventsByTask));
  const liveness =
    sessionRow !== undefined
      ? replayLiveness({ status: sessionRow.status, ...(sessionRow.endReason !== undefined ? { endReason: sessionRow.endReason } : {}), startedAt: sessionRow.startedAt, ...(sessionRow.endedAt !== undefined ? { endedAt: sessionRow.endedAt } : {}), ...(lastActivityAt !== undefined ? { lastActivityAt } : {}), liveHere, now })
      : undefined;
  // 会话结束后才落终态 / 被重启中断的顶层任务：返回标记换「未口播」（会话还在进行时不按时刻标）
  const settleEndAt = liveness !== undefined && liveness.state !== 'live' ? liveness.endAt : undefined;
  const settledAfterEnd = useMemo(() => settledAfterEndOf(replay.tasks, replay.chipEvents, settleEndAt), [replay.tasks, replay.chipEvents, settleEndAt]);

  if (detail.isLoading) return <PageLoading />;
  if (detail.error || detail.data === undefined || liveness === undefined) {
    return (
      <PageFrame title={words.pageTitle} crumb={<a onClick={() => navigate('/')}><LeftOutlined /> {words.back}</a>}>
        <LoadError title={words.pageTitle} error={detail.error} onRetry={() => void detail.refetch()} />
      </PageFrame>
    );
  }
  const { session, toolCalls } = detail.data;
  const live = liveness.state === 'live';
  const stillRunning = replay.tasks.filter((task) => task.active).length;
  const firstTs = units[0]?.ts ?? session.startedAt;
  const lastTs = units[units.length - 1]?.ts ?? liveness.endAt ?? session.startedAt;
  const statusLabel = <span style={{ color: TEXT_SECONDARY }}>{words.status[liveness.state]}</span>;
  // 空会话（01-04）：没有 unit、没有对话 / 录音、没有任务和任何产物——整页只给一个空状态（原因 + 下一步）。
  // 进行中 / 还在取数时不算空；系统提示只有链路报错（授权 / 提问留痕说明有过任务，不算空）
  const empty =
    !live &&
    !replay.loading &&
    !wireLoading &&
    units.length === 0 &&
    conversation.transcript.length + conversation.thinks.length + replay.utterances.length === 0 &&
    replay.tasks.length + toolCalls.length + replay.delegationCards.length + replay.delegationActions.length + replay.contentBlocks.length + canvases.length + photos.length === 0 &&
    conversation.notices.every((notice) => noticeKindOf(notice.text) !== 'prompt');
  // 头部一句话摘要：时段 · 时长 · N 拍（带「拍」的释义）· N 个后台任务；为 0 的计数不写（时间轴卡 / 右栏 / 空状态已说）
  const description = [
    `${sessionDayLabel(session.startedAt)} ${formatClock(session.startedAt)}${liveness.endAt !== undefined ? `–${formatClock(liveness.endAt)}` : ''}`,
    formatDurationShort(liveness.durationMs),
    ...(session.unitCount > 0 ? [<BeatTerm key="beats">{words.summary.units(session.unitCount)}</BeatTerm>] : []),
    ...(replay.tasks.length > 0 ? [`${words.summary.tasks(replay.tasks.length)}${stillRunning > 0 ? words.summary.stillRunning(stillRunning) : ''}`] : []),
  ].flatMap((part, index) => (index === 0 ? [part] : [' · ', part]));

  return (
    <PageFrame
      fixed
      crumb={
        liveness.state === 'interrupted' ? (
          <Tooltip title={words.interruptedHint}>
            <Tag color="gold" style={{ marginInlineEnd: 0 }}>
              {words.status.interrupted}
            </Tag>
          </Tooltip>
        ) : (
          statusLabel
        )
      }
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0, maxWidth: '100%' }}>
          <SessionTitle sessionId={session.sessionId} title={sessionDisplayName(session)} size={24} />
          {/* 保留 / 归档的状态在标题旁表达（动作本身收进页头「⋯」菜单） */}
          {session.pinned && (
            <Tooltip title={words.actions.pinDesc}>
              <Tag className="cpm-replay-pinned-tag" style={{ marginInlineEnd: 0, fontFamily: 'inherit', fontWeight: 400 }}>
                {words.actions.pinned}
              </Tag>
            </Tooltip>
          )}
          {session.archived === true && (
            <Tooltip title={words.archivedHint}>
              <Tag className="cpm-replay-archived-tag" style={{ marginInlineEnd: 0, fontFamily: 'inherit', fontWeight: 400 }}>
                {words.archivedTag}
              </Tag>
            </Tooltip>
          )}
        </span>
      }
      titleExtra={session.traceId !== undefined && session.traceId !== '' ? <TraceIdLine traceId={session.traceId} /> : undefined}
      description={<span className="cpm-replay-summary">{description}</span>}
      actions={
        <ReplayHeaderActions
          sessionId={id}
          session={{ pinned: session.pinned, archived: session.archived === true }}
          live={live}
          words={words}
          onContinue={() => navigate(`/?continue=${encodeURIComponent(id)}`)}
        />
      }
    >
      {empty ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, flex: 1, minHeight: 0, overflowY: 'auto' }}>
          <ReplayEmptyState notices={conversation.notices} />
          {/* 切换记录真有才出（空会话一般没有；有就照常给，不丢信息） */}
          <RotationRecordsCard sessionId={id} hideWhenEmpty />
        </div>
      ) : (
        <div style={{ display: 'flex', gap: 18, flex: 1, minHeight: 0 }}>
          <div style={{ flex: 1.4, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 14, minHeight: 0 }}>
            <ReplayTimelineCard
              units={units}
              laneOnly={!fromWire && !wireLoading}
              mode={mode}
              onModeChange={setMode}
              {...(cursor !== null ? { cursorIndex: cursor.index } : {})}
              onPick={(unit, index) => setCursor({ ts: unit.ts, index })}
              startTs={firstTs}
              endTs={lastTs}
            />
            <div className="cpm-card" style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '12px 12px 4px 16px', flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ fontSize: 13, fontWeight: 600, flex: 'none' }}>
                {words.conversation.title} <span style={{ fontWeight: 400, color: TEXT_SECONDARY, fontSize: 11 }}>{words.conversation.hint}</span>
                {replay.conversationFromLedger && <div style={{ fontWeight: 400, color: TEXT_SECONDARY, fontSize: 11, marginTop: 2 }}>{words.conversation.fromLedger}</div>}
              </div>
              <div style={{ flex: 1, minHeight: 0 }}>
                {replay.loading ? (
                  <Spin tip={words.conversation.loading} style={{ display: 'block', margin: '40px auto' }}>
                    <div style={{ height: 40 }} />
                  </Spin>
                ) : (
                  <ActivityStream
                    transcript={conversation.transcript}
                    thinks={conversation.thinks}
                    notices={conversation.notices}
                    delegationEvents={replay.chipEvents}
                    settledAfterEnd={settledAfterEnd}
                    delegationMessages={NO_BACKSTAGE}
                    delegationCards={replay.delegationCards}
                    delegationActions={replay.delegationActions}
                    contentBlocks={replay.contentBlocks}
                    interactiveCards={replay.interactiveCards}
                    canvases={canvases}
                    photos={photos}
                    delegations={replay.delegations}
                    interrupts={interrupts}
                    replay={replayOptions}
                  />
                )}
              </div>
            </div>
          </div>
          <ResizeHandle axis="x" dragging={resize.dragging} label={words.resizeAside} onMouseDown={resize.handleProps.onMouseDown} onDoubleClick={resize.handleProps.onDoubleClick} />
          <ReplayAside width={resize.size} tasks={replay.tasks} taskEventsFromLedger={replay.taskEventsFromLedger} session={session} toolCalls={toolCalls} interrupts={interrupts.length} live={live} />
        </div>
      )}
    </PageFrame>
  );
}

/** 回放对话流不逐条穿插后台中间消息（过程按任务分组在芯片展开区 / 右栏看）。 */
const NO_BACKSTAGE = {};
