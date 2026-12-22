/**
 * 会话活动流（对话页主区 / 回放页对话区，对话气泡形态）：按时间穿插——
 * - 话语气泡按 spoken turn 切分（规则 store/turns.ts）：助手居左、用户（我）居右，不写角色名（左右对齐已表意，
 *   读屏用 aria-label）；▶ 回放钮收进悬停才显的元信息行（不标来源）；进行中的 turn 尾部打字光标；
 * - 用户语音段气泡（未被话语条目认领的录音段）：有 ASR 转写时只显文案，▶ · 时长收进悬停弹层；
 *   无转写（ASR 关着 / 失败 / 未回填）时播放条常显 + 「未转写」浅色徽标；
 * - 过程组（Codex 式收纳，store/processGroups.ts + ProcessGroupView）：模型思考 / 「已转入后台任务」/
 *   后台中间消息 / 「后台已返回」四合一——进行中且在流尾自动展开，终态折叠成一行结论；
 * - 前台委派动作标记（DelegationActionChip，store/delegationActions.ts）：补充 / 回答 / 取消 / 查进度 / 没转后台 / 没去查进度，
 *   各落在发生的时刻（不收进过程组），相邻同类合并成「×N」；新建任务由过程组组头表示；
 * - 系统提示行；卡片 / 大段内容 / 画布 / 照片（前台 take_photo）内联；时间分隔线（相邻条目隔 ≥5 分钟，store/activity.ts insertTimeGaps）。
 * 逐条时间戳隐式化：行右侧 <time>，悬停 / 聚焦才显（ActivityParts.ActivityRow）。打断不再在流内成行
 * （气泡上的「已打断」小标签与五轨时间轴的红刻痕已表意）。
 * 合并排序在纯函数层 store/activity.ts（可单测）；渲染件在 ActivityParts / ProcessGroupView / TaskEventView（与回放页共用）。
 *
 * 两种用法：
 * - 对话页（缺省）：自动贴底 + 用户上滚即停；录音段经 useReplayUtterances 自取（实时 / 刷新回灌会话）；
 *   过程组展开体直接用 store 里的中间消息（不再另起 REST 轮询）；存在进行中的过程组时每秒刷新耗时；
 * - 回放页（传 replay）：从头读、不截尾（全量）、分批渲染（大会话不一次铺满 DOM）、录音段由页面给、
 *   过程组展开体换成页面给的任务过程；focusTs 定位到最近的条目（时间轴点格）。
 *
 * ▶ 口播回放走独立 HTMLAudioElement（hooks/useUtterancePlayback）：不进上行链路、不碰实时播放队列、
 * 不发 WS 帧；实时口播中回放侧让位。
 */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Button, Empty, Spin, Tooltip } from 'antd';
import type { BrainTaskMessage, CardUpdateMessage, ContentBlockMessage, DelegationActionMessage, DelegationCardMessage, DelegationUpdateMessage, PhotoInfo, UtteranceItem } from '@cpmo/protocol';
import type { TranscriptEntry } from '../../hooks/useInteractionSession';
import { useReplaySessionId, useReplayUtterances } from '../../hooks/useReplayUtterances';
import { useUtterancePlayback } from '../../hooks/useUtterancePlayback';
import { useMessages } from '../../i18n/messages';
import { buildActivityFeed, delegationTitleOf, insertTimeGaps, type ActivitySource, type ActivityUtterance } from '../../store/activity';
import { groupProcess, type FeedEntry } from '../../store/processGroups';
import { mergeActionRuns } from '../../store/delegationActions';
import { useInteractionSessionStore } from '../../store/interactionSession';
import { mergeUtterances, planEntryPlayback } from '../../store/utteranceMerge';
import { prefersReducedMotion } from '../../utils/audio';
import { CardRenderer } from './CardRenderer';
import { ContentBlockRenderer } from './ContentBlockRenderer';
import { CanvasInline } from '../canvas/CanvasInline';
import { PhotoInline } from '../photos/PhotoInline';
import { ActivityBubble, ActivityRow, NoticeLine, PlayButton, SmallTag, TranscribedVoice, VoiceSegmentBar } from './ActivityParts';
import { ProcessGroupView } from './ProcessGroupView';
import { DelegationActionChip } from './DelegationActionChip';
import { TimeGapLine } from './TimeGapLine';
import { InterruptedTag } from './InterruptedTag';
import { TEXT_SECONDARY } from '../../theme/tokens';

const STREAM_MAX_HEIGHT = 320;
/** 距底多少像素内算"仍在底部"（在此窗口内新条目才自动贴底）。 */
const STICK_BOTTOM_SLACK = 32;
/** 回放页分批渲染：每批条数。 */
export const REPLAY_RENDER_BATCH = 200;
/** 存在进行中的过程组时组头耗时的刷新间隔。 */
const LIVE_TICK_MS = 1_000;

/** 活动流里的话语条目（store 实时转写 / 回放页 transcript 接口重建；回放条目带来源）。 */
export type ActivityTranscriptEntry = Omit<TranscriptEntry, 'id'> & { id: number | string; source?: ActivitySource };

/** 回放页专用选项（传了即进入回放形态）。 */
export interface ActivityReplayOptions {
  /** 本会话录音段（▶ 回放与语音段气泡的数据源）。 */
  utterances: UtteranceItem[];
  /** 过程组展开体：该任务的过程（页面已取好的 task-events）。 */
  renderTaskPanel(delegationId: string): ReactNode;
  /** 定位到 ts 最近的条目（时间轴点格；变化即滚动）。 */
  focusTs?: number;
  /** 空态文案。 */
  emptyText?: string;
  /** 每批渲染条数（缺省 REPLAY_RENDER_BATCH）。 */
  batchSize?: number;
}

/** 回放形态：ts 落点 → 条目下标（第一条结束时刻 ≥ 目标的实体条目——落在过程组内也命中该组；都更早则取最后一条；分隔线不算）。 */
export function feedIndexAt(entries: ReadonlyArray<{ kind: string; ts: number; endTs?: number }>, ts: number): number {
  let last = -1;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.kind === 'timegap') continue;
    if ((entry.endTs ?? entry.ts) >= ts) return index;
    last = index;
  }
  return last;
}

function ActivityStreamView({
  transcript,
  thinks,
  notices,
  delegationEvents,
  settledAfterEnd,
  delegationMessages,
  delegationCards,
  delegationActions,
  contentBlocks,
  interactiveCards,
  canvases,
  photos,
  delegations,
  lead,
  fill = false,
  replay,
  loading = false,
}: {
  transcript: ActivityTranscriptEntry[];
  /** 思考条目（模型思考；open=仍在流式到达）。 */
  thinks?: Array<{ id: number | string; ts: number; text: string; open?: boolean }>;
  /** 系统提示（回放页）。 */
  notices?: Array<{ id: number | string; ts: number; text: string }>;
  delegationEvents: DelegationUpdateMessage[];
  /** 会话结束后才落终态的委派（缺省=无）：过程组组头标「未口播」。 */
  settledAfterEnd?: Record<string, true>;
  delegationMessages: Record<string, BrainTaskMessage[]>;
  /** 前台 show_card 转发的独立卡片（缺省=无；搜索自带的卡片挂在 delegationMessages[].card 上）。 */
  delegationCards?: DelegationCardMessage[];
  /** 前台委派动作（调用方已按 effectiveDelegationActions 补齐老会话；缺省=无）。 */
  delegationActions?: DelegationActionMessage[];
  /** 大段内容卡片（前台调 show_card + tool_call_id 承接；与六型卡片分开成行）。 */
  contentBlocks?: ContentBlockMessage[];
  /** 交互卡片实时态（cardId → 最新卡）：点选后 card.update 刷新对应交互卡。 */
  interactiveCards?: Record<string, CardUpdateMessage>;
  /** 画布条目（show_canvas 产出的会话切片；实况渲染由 CanvasInline 据 id 自取）。 */
  canvases?: Array<{ canvasId: string; title: string; createdAt: number }>;
  /** 照片（前台 take_photo；本会话 GET /photos?sessionId= 的结果，按拍摄时刻内联；缺省=无）。 */
  photos?: readonly PhotoInfo[];
  /** 每委派最新态（过程组状态判据）。 */
  delegations: DelegationUpdateMessage[];
  /** 打断（unit.tick interrupted）：流内不再成行（气泡「已打断」标签与时间轴红刻痕已表意），参数保留给调用方。 */
  interrupts?: Array<{ unitIndex: number; ts: number }>;
  /** 流首一行居中说明（空闲回灌态的「上一会话 · 起止」），与时间分隔线同形。 */
  lead?: string;
  /** 撑满父容器高度（对话页主区）；缺省为固定 maxHeight 的卡片内形态。 */
  fill?: boolean;
  replay?: ActivityReplayOptions;
  /** 视图在等回灌来填：空白时不说「还没有会话活动」，载入超过 300ms 才转圈。 */
  loading?: boolean;
}) {
  const m = useMessages();
  const words = m.activity;
  const listRef = useRef<HTMLDivElement | null>(null);
  /** 用户上滚即停跟随；回到底部恢复（ref 存判定，state 免了——滚动不触发渲染）。 */
  const stickRef = useRef(true);
  const batch = replay?.batchSize ?? REPLAY_RENDER_BATCH;
  const [visibleCount, setVisibleCount] = useState(batch);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // ── 录音段：回放页由页面给；对话页经 hooks 自取（实时 / 刷新回灌会话） ──
  const liveSessionId = useReplaySessionId();
  const liveUtterances = useReplayUtterances(replay === undefined ? liveSessionId : undefined);
  const rawUtterances = replay?.utterances ?? liveUtterances;
  // 显示时合并：老录音按 slot_eos 一拍一行，同一回合的助手段并成一条（回放钮按顺序连播组成段；用户段原样）
  const utterances = useMemo(() => mergeUtterances(rawUtterances), [rawUtterances]);
  /** 实时口播中（连接态 + 最新 unit 在 speak lane）：回放侧让位（回放页同样让位——不与实时输出混音）。 */
  const liveSpeaking = useInteractionSessionStore((state) => state.status === 'connected' && state.units[state.units.length - 1]?.lane === 'speak');
  const playback = useUtterancePlayback(liveSpeaking);

  const feed = useMemo(
    () =>
      buildActivityFeed({
        transcript,
        ...(thinks !== undefined ? { thinks } : {}),
        ...(notices !== undefined ? { notices } : {}),
        delegationEvents,
        ...(settledAfterEnd !== undefined ? { settledAfterEnd } : {}),
        messagesByDelegation: delegationMessages,
        ...(delegationCards !== undefined ? { cards: delegationCards } : {}),
        ...(delegationActions !== undefined ? { actions: delegationActions } : {}),
        ...(contentBlocks !== undefined ? { contentBlocks } : {}),
        ...(canvases !== undefined ? { canvases } : {}),
        ...(photos !== undefined ? { photos } : {}),
        interrupts: [],
        utterances,
        ...(replay !== undefined ? { max: Number.POSITIVE_INFINITY } : {}),
      }),
    [transcript, thinks, notices, delegationEvents, settledAfterEnd, delegationMessages, delegationCards, delegationActions, contentBlocks, canvases, photos, utterances, replay],
  );
  // 话语气泡 ▶ 放哪几段：对上的那一组；回放页一回合一条，插话切开的后半段没有自己的条目，归到本回合这条里连播
  const playbackPlan = useMemo(() => planEntryPlayback(feed.filter((item): item is ActivityUtterance => item.kind === 'utterance'), utterances), [feed, utterances]);
  const latestById = useMemo(() => new Map(delegations.map((item) => [item.delegationId, item])), [delegations]);
  const latestStatusById = useMemo(() => new Map([...latestById].map(([id, item]) => [id, item.status])), [latestById]);
  /** 任务原话：委派全历史的首个非终态帧摘要，再退回最新态摘要（过程组标题与委派动作标记的点名同口径）。 */
  const titleOf = useMemo(
    () =>
      (delegationId: string): string | undefined =>
        delegationTitleOf(delegationEvents, delegationId) ?? latestById.get(delegationId)?.summary,
    [delegationEvents, latestById],
  );
  // 截断之后：插时间分隔线 → 过程项收纳成组（缺芯片的组按委派全历史补任务原话）→ 相邻的同类委派动作合并
  const entries = useMemo<FeedEntry[]>(() => mergeActionRuns(groupProcess(insertTimeGaps(feed), latestStatusById, now, { titleOf })), [feed, latestStatusById, titleOf, now]);
  const hasLiveGroup = entries.some((entry) => entry.kind === 'process' && entry.live);
  // 只在存在进行中的过程组时每秒刷新（组头耗时）；回放页不走表
  useEffect(() => {
    if (!hasLiveGroup || replay !== undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), LIVE_TICK_MS);
    return () => window.clearInterval(timer);
  }, [hasLiveGroup, replay]);
  /** 交互卡实时态：卡片带 eventId 时，取 interactiveCards 里更新后的版本（点选后 card.update 刷新）。 */
  const liveCard = useMemo(
    () =>
      (raw: unknown): unknown => {
        const card = raw as { eventId?: string } | undefined;
        if (card?.eventId === undefined) return raw;
        const updated = interactiveCards?.[card.eventId];
        return updated !== undefined ? updated.card : raw;
      },
    [interactiveCards],
  );

  // 对话页：新条目自动贴底（用户上滚即停）
  useEffect(() => {
    const el = listRef.current;
    if (replay !== undefined || el === null || !stickRef.current) return;
    el.scrollTo({ top: el.scrollHeight, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }, [feed, replay]);

  // 回放页：时间轴点格 → 定位最近的条目（不在已渲染批次里就先放宽批次）；只在 focusTs 变化时动作，
  // 数据刷新 / 用户「再显示」不把视口拽回去
  const focusTs = replay?.focusTs;
  const handledFocusRef = useRef<number | undefined>(undefined);
  const pendingScrollRef = useRef<string | null>(null);
  useEffect(() => {
    if (focusTs === undefined || focusTs === handledFocusRef.current) return;
    const index = feedIndexAt(entries, focusTs);
    const target = entries[index];
    if (target === undefined) return;
    handledFocusRef.current = focusTs;
    setVisibleCount((count) => (index >= count ? Math.ceil((index + 1) / batch) * batch : count));
    setFocusedId(target.id);
    pendingScrollRef.current = target.id;
  }, [focusTs, entries, batch]);
  useEffect(() => {
    const id = pendingScrollRef.current;
    if (id === null) return;
    const el = listRef.current?.querySelector(`[data-activity-id="${CSS.escape(id)}"]`);
    if (el === null || el === undefined) return;
    pendingScrollRef.current = null;
    el.scrollIntoView({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  });

  if (entries.length === 0) {
    if (loading) {
      return (
        <div style={{ display: 'flex', justifyContent: 'center', padding: 32 }}>
          <Spin delay={300} />
        </div>
      );
    }
    return <Empty description={replay?.emptyText ?? words.empty} image={Empty.PRESENTED_IMAGE_SIMPLE} />;
  }

  const lastIndex = entries.length - 1;
  const renderItem = (item: FeedEntry, index: number): ReactNode => {
    const row = (children: ReactNode): ReactNode => (
      <ActivityRow key={item.id} id={item.id} ts={item.ts} highlighted={item.id === focusedId}>
        {children}
      </ActivityRow>
    );
    switch (item.kind) {
      case 'timegap':
        return <TimeGapLine key={item.id} ts={item.ts} dayChanged={item.dayChanged} />;
      case 'process': {
        const delegationId = item.delegationId;
        return row(
          <ProcessGroupView
            group={item}
            title={item.title}
            isTail={index === lastIndex}
            resolveCard={liveCard}
            {...(replay !== undefined && delegationId !== undefined ? { replayPanel: () => replay.renderTaskPanel(delegationId) } : {})}
            {...(delegationId !== undefined ? { traceHref: replay !== undefined ? `/tasks/${encodeURIComponent(delegationId)}` : `/tasks/${encodeURIComponent(delegationId)}?from=chat` } : {})}
          />,
        );
      }
      case 'utterance': {
        // 带录音段 id 的按 id 精确对上（两遍式每段一个气泡）；老服务端按时间窗匹配（规则在 planEntryPlayback）
        const entryPlayback = playbackPlan.get(item.id);
        const who = words.roles[item.role];
        return row(
          <ActivityBubble role={item.role} label={who}>
            <div
              className={item.partial === true ? 'cpm-utterance-text cpm-utterance-partial' : 'cpm-utterance-text'}
              data-partial={item.partial === true ? '1' : undefined}
              title={item.partial === true ? words.partialHint : undefined}
              style={{ fontSize: 13, lineHeight: 1.6, whiteSpace: 'pre-wrap', ...(item.partial === true ? { color: TEXT_SECONDARY, fontStyle: 'italic' } : {}) }}
            >
              {item.text}
              {/* 光标表示「还在说」：用户条目只在临时字阶段显示（定稿后条目可能仍未收口、等着并进相邻段，但人已经说完了） */}
              {(item.role === 'user' ? item.partial === true : item.open === true) && <span className="cpm-typing-caret" aria-hidden />}
              {item.interrupted === true && (
                <span style={{ marginLeft: 6, verticalAlign: 'middle' }}>
                  <InterruptedTag />
                </span>
              )}
              {/* 元信息只剩 ▶：跟在正文末尾、悬停才显，不占一行，不逐条重复角色名，也不标来源（打字的没有 ▶ 已能区分） */}
              {item.source !== 'typed' && (
                <span className="cpm-bubble-meta" style={{ display: 'inline-flex', alignItems: 'center', marginLeft: 8, verticalAlign: 'middle' }}>
                  <PlayButton uttId={entryPlayback?.anchor.id} hasAudio={(entryPlayback?.parts.length ?? 0) > 0} parts={entryPlayback?.parts} who={who} playback={playback} yielding={liveSpeaking} />
                </span>
              )}
            </div>
          </ActivityBubble>,
        );
      }
      case 'voice':
        // 有转写（ASR 回填了文字）：气泡里只有文案，▶ · 时长收进悬停弹层；
        // 没有文字（ASR 关着 / 失败 / 还没回填，服务端 text='' 且 text_source=none）：播放条 + 「未转写」照旧常显
        return row(
          <ActivityBubble role="user" label={words.roles.user}>
            {item.text !== '' ? (
              <TranscribedVoice
                text={item.text}
                uttId={item.uttId}
                hasAudio={item.hasAudio}
                durationMs={item.durationMs}
                playback={playback}
                yielding={liveSpeaking}
              />
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <VoiceSegmentBar uttId={item.uttId} hasAudio={item.hasAudio} durationMs={item.durationMs} playback={playback} yielding={liveSpeaking} />
                <Tooltip title={words.voice.untranscribedHint}>
                  <span>
                    <SmallTag>{words.voice.untranscribed}</SmallTag>
                  </span>
                </Tooltip>
              </div>
            )}
          </ActivityBubble>,
        );
      case 'notice':
        return row(<NoticeLine text={item.text} />);
      case 'action':
        // 前台委派动作：补充 / 回答 / 取消 / 查进度…落在发生的时刻
        return row(<DelegationActionChip item={item} titleOf={titleOf} />);
      case 'card':
        // show_card 转发（辅路）：小脑挑时机把一张卡推到流里
        return row(<CardRenderer card={liveCard(item.card)} />);
      case 'contentBlock':
        // 大段内容卡片（前台按编号呼出）：代码/改动/长文，与 show_card 通路并列
        return row(<ContentBlockRenderer block={item.block} />);
      case 'canvas':
        // 画布（后台 show_canvas）：内联实况渲染，头部可放大/收藏
        return row(<CanvasInline canvasId={item.canvasId} title={item.title} />);
      case 'photo':
        // 照片（前台 take_photo）：缩略图 + 点开看原图 + 保存
        return row(<PhotoInline photo={item.photo} />);
      case 'interrupt':
        return null;
    }
  };

  const leadLine = lead !== undefined && lead !== '' ? <TimeGapLine key="lead" ts={entries[0]!.ts} label={lead} /> : null;

  if (replay !== undefined) {
    const shown = entries.slice(0, visibleCount);
    const remaining = entries.length - shown.length;
    return (
      <div ref={listRef} role="log" aria-label={words.streamLabel} style={{ height: '100%', overflowY: 'auto', padding: '4px 4px 8px 0' }}>
        {leadLine}
        {shown.map(renderItem)}
        {remaining > 0 && (
          <div style={{ display: 'flex', justifyContent: 'center', padding: '6px 0 2px' }}>
            <Button size="small" onClick={() => setVisibleCount((count) => count + batch)}>
              {words.showMore(Math.min(batch, remaining), remaining)}
            </Button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      ref={listRef}
      role="log"
      aria-label={words.streamLabel}
      className={fill ? 'cpm-activity-fill' : undefined}
      onScroll={() => {
        const el = listRef.current;
        if (el === null) return;
        stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_BOTTOM_SLACK;
      }}
      style={fill ? { height: '100%', overflowY: 'auto', padding: '16px 28px 8px' } : { maxHeight: STREAM_MAX_HEIGHT, overflowY: 'auto', paddingRight: 4 }}
    >
      {leadLine}
      {entries.map(renderItem)}
    </div>
  );
}

/**
 * 浅比较 props 的活动流：对话页因会话头 / 链路状态 / 跟随态等与活动流无关的字段重渲染时（session.state 每帧换新对象），
 * 几百条气泡不跟着重渲染；流本身的数据（转写 / 委派 / 卡片…）换了引用才更新。
 */
export const ActivityStream = memo(ActivityStreamView);
