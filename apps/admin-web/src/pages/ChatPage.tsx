/**
 * 对话页（主工作区，原型屏 1）：头部（标题 + 通道/记忆/权限/档位芯片 +「⋯」更多：查看会话详情 / 导出会话）
 * + 活动流（撑满）+ 视频小窗（可拖）+ 底部语音栏（时间轴可拖高）+ 右栏（components/chat/ChatAside：后台任务 / 画布，
 * 可拖宽、可收起）。会话本体在 store，路由切换不断流。
 * 无活跃会话时：展示上一会话回灌视图，流首一行「上一会话 · 起止」；「新会话」在开始页。
 * 别的窗口（桌宠）持有会话时：视图实时跟随它（store.followed，hooks/useInteractionLive），顶部提示「会话在桌宠中进行 · 实时跟随」，
 * 「新会话」禁用（单 MiniCPM-o 5.5 通道）；挂载时的回灌 hydrateFromServer 自己会先问服务端归属再决定跟随还是回灌。
 * 头部提示区另有一行「让后台做完」的提醒：上次会话结束后才在后台做完的任务（components/session/BackgroundRecapLine）；
 * 以及音色核对（components/chat/SessionVoiceNotice）：模型服务没用选的音色 / 没确认时一条可关的提示。
 */
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Tag, Tooltip } from 'antd';
import { DatabaseOutlined, FlagOutlined, LeftOutlined, RightOutlined, VideoCameraOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { selectFollowingElsewhere, useInteractionSessionStore } from '../store/interactionSession';
import { useThinkStream } from '../store/thinking';
import { useSessionPrefs, describeChannels, describeRequest, usePermissionTiers, SHARED_MEMORY_NAMESPACE } from '../store/sessionPrefs';
import { useMessages } from '../i18n/messages';
import { ASIDE_WIDTH, useUiLayout } from '../store/uiLayout';
import { useDragResize } from '../hooks/useDragResize';
import { useVoiceLink, voiceLinkLabel, voiceLinkTag } from '../hooks/useVoiceLink';
import { usePermissionTier } from '../hooks/usePermissionTier';
import { useSessionList } from '../hooks/useSessions';
import { shouldDiscardIdleView } from '../store/hydrate';
import { effectiveDelegationActions } from '../store/delegationActions';
import { ResizeHandle } from '../layout/ResizeHandle';
import { ActivityStream } from '../components/workspace/ActivityStream';
import { LinkStatusBar } from '../components/workspace/LinkStatusBar';
import { SessionVoiceNotice } from '../components/chat/SessionVoiceNotice';
import { SessionTitle } from '../components/SessionTitle';
import { TraceIdLine } from '../components/TraceIdLine';
import { useUiLayout as useUiLayoutStore } from '../store/uiLayout';
import { VideoWindow } from '../components/chat/VideoWindow';
import { VideoPresentOverlay } from '../components/chat/VideoPresentOverlay';
import { VoiceBar } from '../components/chat/VoiceBar';
import { EndSessionModal, runningDelegations } from '../components/chat/EndSessionModal';
import { RotationBlockingSpin, RotationGenerationChip } from '../components/chat/RotationOverlay';
import { BackgroundRecapLine } from '../components/session/BackgroundRecapLine';
import { useBackgroundRecap } from '../hooks/useBackgroundRecap';
import { useSessionPhotos } from '../hooks/usePhotos';
import { ChatAside } from '../components/chat/ChatAside';
import { ChatHeaderMore } from '../components/chat/ChatHeaderMore';
import { chatCanvasSessionId, sessionCanvases, useCanvases } from '../store/canvases';
import { formatClock, liveSessionName, sessionDayLabel } from '../api/sessions';
import { useDragRegionProps } from '../theme/appearance';
import { ACCENT_HOVER, ACCENT_SOFT_BG, BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, TEXT_SECONDARY } from '../theme/tokens';

function HeaderChip({ icon, children, title }: { icon?: React.ReactNode; children: React.ReactNode; title?: string }) {
  return (
    <Tag style={{ marginInlineEnd: 0, borderRadius: 999, fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 5 }} title={title}>
      {icon}
      {children}
    </Tag>
  );
}

export default function ChatPage() {
  const navigate = useNavigate();
  const m = useMessages();
  const tiers = usePermissionTiers();
  const status = useInteractionSessionStore((state) => state.status);
  const error = useInteractionSessionStore((state) => state.error);
  const session = useInteractionSessionStore((state) => state.session);
  const transcript = useInteractionSessionStore((state) => state.transcript);
  const delegations = useInteractionSessionStore((state) => state.delegations);
  const delegationEvents = useInteractionSessionStore((state) => state.delegationEvents);
  const settledAfterEnd = useInteractionSessionStore((state) => state.settledAfterEnd);
  const delegationMessages = useInteractionSessionStore((state) => state.delegationMessages);
  const delegationCards = useInteractionSessionStore((state) => state.delegationCards);
  const delegationActions = useInteractionSessionStore((state) => state.delegationActions);
  // 前台委派动作标记：新服务端每次调用都有一帧；老会话（一帧都没有）按「追加：」状态帧与任务过程留痕重建
  const feedActions = useMemo(() => effectiveDelegationActions(delegationActions, delegationEvents, delegationMessages), [delegationActions, delegationEvents, delegationMessages]);
  const contentBlocks = useInteractionSessionStore((state) => state.contentBlocks);
  const interactiveCards = useInteractionSessionStore((state) => state.interactiveCards);
  const allCanvases = useCanvases((state) => state.canvases);
  const interrupts = useInteractionSessionStore((state) => state.interrupts);
  const thinks = useThinkStream((state) => state.entries);
  const hydrated = useInteractionSessionStore((state) => state.hydrated);
  // 跟随态：别的窗口（桌宠）持有会话，这里是它的实时镜像（只看不说，不能开新会话）。只取一个布尔——别整体订阅 followed
  const following = useInteractionSessionStore(selectFollowingElsewhere);
  const hydrateFromServer = useInteractionSessionStore((state) => state.hydrateFromServer);
  const awaitingHydrate = useInteractionSessionStore((state) => state.awaitingHydrate);
  const disconnect = useInteractionSessionStore((state) => state.disconnect);
  const prefs = useSessionPrefs();
  const link = useVoiceLink();
  const linkTag = voiceLinkTag(link.state, link);
  const [ending, setEnding] = useState(false);
  const mainRef = useRef<HTMLDivElement>(null);
  const backgroundRecap = useBackgroundRecap();

  const asideWidth = useUiLayout((state) => state.asideWidth);
  const asideCollapsed = useUiLayout((state) => state.asideCollapsed);
  // 全屏放大演示：对话区与右栏整块收起来（display:none 保住各自的状态与滚动位置，退出即原样回来）
  const presentFullscreen = useUiLayout((state) => state.videoPresentFullscreen);
  const setLayout = useUiLayout((state) => state.set);
  const resize = useDragResize({
    value: asideWidth,
    min: ASIDE_WIDTH.min,
    max: ASIDE_WIDTH.max,
    axis: 'x',
    invert: true,
    onChange: (next) => setLayout('asideWidth', next),
    onDoubleClick: () => setLayout('asideWidth', ASIDE_WIDTH.initial),
  });

  // 与侧栏 / 「让后台做完」提醒共用一份会话列表缓存（侧栏常驻，切回对话页时已有数据）
  const sessionList = useSessionList();
  // 挂载即回灌（时机同原先；回灌内部先 GET /interaction/live——别的窗口正持有会话就转为跟随它，不回灌成「已结束」快照）。
  // 视图里留着的若不是最近一个会话（别的窗口 / 客户端后来又开过），先清掉再回灌：
  // layout effect 在浏览器绘制前跑，切回对话页时上一会话的内容一帧都不露。是同一个会话就照常显示、照常回灌
  useLayoutEffect(() => {
    const state = useInteractionSessionStore.getState();
    const viewSessionId = state.hydrated?.coreSessionId ?? state.session?.sessionId;
    void hydrateFromServer({ discardCurrent: shouldDiscardIdleView(viewSessionId, sessionList.data) });
    // 只在挂载时判一次：会话列表之后的轮询更新不触发重回灌
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrateFromServer]);
  // 会话结束后委派的真实状态：App 级 useTaskStatusSync（管理 WS delegation.event 推送）+ 会话结束 / 重连时各对账一次，这里不轮询

  const connected = status === 'connected';
  const active = status !== 'idle';
  const running = runningDelegations(delegations);
  // 画布的会话归属：活跃会话优先；空闲时用回灌的上一会话 core 号；连接中身份未到 → 没有画布（不再给全量，见 chatCanvasSessionId）
  const canvasSessionId = chatCanvasSessionId({ status, session, hydrated });
  // 画布内联条目（会话切片；实况渲染 CanvasInline 自取，这里只递身份+时刻）
  const feedCanvases = useMemo(
    () => sessionCanvases(allCanvases, canvasSessionId).map((canvas) => ({ canvasId: canvas.canvasId, title: canvas.title, createdAt: canvas.createdAt })),
    [allCanvases, canvasSessionId],
  );
  // 照片内联（前台 take_photo）：与画布同一会话归属；拍好时 photo.taken 失效查询即刷新，刷新 / 回灌后照样按会话号取回
  const feedPhotos = useSessionPhotos(canvasSessionId);
  const textChannel = session?.textChannel ?? true;
  const memoryNs = session?.memoryNamespace ?? prefs.memoryNamespace;
  const permission = usePermissionTier();
  const tier = tiers.find((item) => item.value === permission.tier);
  // 与侧栏「当前会话」行、会话舱同一口径（liveSessionName）：有标题用标题，否则「14:05 起的会话」
  const title = liveSessionName(session, m) ?? (hydrated !== null ? (hydrated.title ?? m.chat.header.previousSessionEnded) : m.chat.header.defaultTitle);
  // 空闲回灌态：流首一行居中「上一会话 · 今天 14:00–14:20」（头部已有「新会话」按钮，不再另起说明句）
  const previousSessionLead = hydrated !== null && status === 'idle' && !following ? m.activity.time.previousSession(`${sessionDayLabel(hydrated.firstAt)} ${formatClock(hydrated.firstAt)}–${formatClock(hydrated.lastAt)}`) : undefined;
  const linkNoticeDismissed = useUiLayoutStore((state) => state.linkNoticeDismissedFor);
  const showLinkNotice = active && linkNoticeDismissed !== (session?.sessionId ?? session?.startedAt ?? 'live');
  const dragRegion = useDragRegionProps();

  return (
    // position:relative 是放大演示层的定位基准：它 inset:0 盖住「对话区 + 右栏」这一整块，左侧会话列表在外壳里不受影响
    <div style={{ display: 'flex', height: '100%', minHeight: 0, position: 'relative' }}>
      <div ref={mainRef} className="cpm-chat-main" style={{ flex: 1, minWidth: 0, display: presentFullscreen ? 'none' : 'flex', flexDirection: 'column', minHeight: 0, position: 'relative' }}>
        <header className="cpm-chat-header" {...dragRegion} style={{ display: 'flex', flexDirection: 'column', borderBottom: `1px solid ${BORDER_SUBTLE}`, flex: 'none' }}>
          <div style={{ minHeight: 52, display: 'flex', alignItems: 'center', gap: 8, padding: '6px 20px' }}>
            <span style={{ flex: '0 1 auto', minWidth: 0, maxWidth: 360, overflow: 'hidden' }}>
              <SessionTitle sessionId={active ? session?.sessionId : undefined} title={title} />
            </span>
            <HeaderChip icon={prefs.video || session?.mediaMode === 'video' ? <VideoCameraOutlined /> : undefined} title={describeRequest({ video: session?.mediaMode === 'video', fc: session?.fcEnabled ?? prefs.fc })}>
              {describeChannels({ text: prefs.text, video: session?.mediaMode === 'video', fc: session?.fcEnabled ?? prefs.fc })}
            </HeaderChip>
            <HeaderChip icon={<DatabaseOutlined />}>{memoryNs === SHARED_MEMORY_NAMESPACE ? m.chat.header.sharedMemory : m.chat.header.memorySpace(memoryNs)}</HeaderChip>
            <HeaderChip icon={<FlagOutlined />}>{m.common.permissionTiers.tierSuffix(tier?.label ?? m.common.permissionTiers.standard.label)}</HeaderChip>
            {active && (
              <Tag color={linkTag.color} title={link.reason ?? voiceLinkLabel(link)} style={linkTag.color !== undefined ? { marginInlineEnd: 0, borderRadius: 999, fontSize: 11 } : { marginInlineEnd: 0, borderRadius: 999, fontSize: 11, color: ACCENT_HOVER, background: ACCENT_SOFT_BG, borderColor: 'transparent' }}>
                {linkTag.text}
                {session?.startedAt !== undefined && <span style={{ fontFamily: FONT_UTILITY, marginLeft: 4 }}>{formatClock(session.startedAt)}</span>}
              </Tag>
            )}
            {/* 记忆延续：会话已接到第 N 条连接时标「第 N 段」（第 1 段不出） */}
            <RotationGenerationChip />
            <span style={{ flex: 1 }} />
            {!active && (
              <Tooltip title={following ? m.chat.header.newSessionHeldElsewhere : undefined}>
                <Button type="primary" size="small" disabled={following} onClick={() => navigate('/')}>
                  {m.chat.header.newSession}
                </Button>
              </Tooltip>
            )}
            <ChatHeaderMore sessionId={canvasSessionId} traceId={session?.traceId} />
            <Tooltip title={asideCollapsed ? m.chat.header.expandAside : m.chat.header.collapseAside}>
              <Button type="text" size="small" aria-label={asideCollapsed ? m.chat.header.expandAside : m.chat.header.collapseAside} icon={asideCollapsed ? <LeftOutlined /> : <RightOutlined />} onClick={() => setLayout('asideCollapsed', !asideCollapsed)} />
            </Tooltip>
          </div>
          {session?.traceId !== undefined && session.traceId !== '' && (
            <div style={{ padding: '0 20px 6px' }}>
              <TraceIdLine traceId={session.traceId} />
            </div>
          )}
        </header>
        <div style={{ padding: '8px 20px 0', flex: 'none', display: 'flex', flexDirection: 'column', gap: 8 }}>
          {error !== null && <Alert type="error" showIcon message={m.chat.notice.connectionErrorTitle} description={m.chat.notice.connectionErrorHint(error)} />}
          {(active || following) && <LinkStatusBar problemsOnly />}
          {/* 音色核对：模型服务没用选的音色 / 没确认（跟随窗口也看得到，可关闭） */}
          <SessionVoiceNotice />
          {following && (
            <div role="status" style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 8, padding: '6px 12px', fontSize: 12, color: TEXT_SECONDARY }}>
              {m.chat.notice.followingPet}
              {session?.startedAt !== undefined && <> · <span style={{ fontFamily: FONT_UTILITY }}>{formatClock(session.startedAt)}</span></>} · {m.chat.notice.followingHint}
            </div>
          )}
          {backgroundRecap.recap !== null && (
            <BackgroundRecapLine
              recap={backgroundRecap.recap}
              words={m.start.backgroundRecap}
              variant="bar"
              onView={() => {
                backgroundRecap.acknowledge();
                navigate(backgroundRecap.target);
              }}
              onDismiss={backgroundRecap.acknowledge}
            />
          )}
        </div>
        <div style={{ flex: 1, minHeight: 0, maxWidth: 900, width: '100%', margin: '0 auto' }}>
          {/* 记忆延续的局部遮罩（切到新连接 / 强制整理等待时才转，不用 Modal）：只罩活动流，头部与语音栏照常 */}
          <RotationBlockingSpin>
            <ActivityStream transcript={transcript} thinks={thinks} delegationEvents={delegationEvents} settledAfterEnd={settledAfterEnd} delegationMessages={delegationMessages} delegationCards={delegationCards} delegationActions={feedActions} contentBlocks={contentBlocks} interactiveCards={interactiveCards} canvases={feedCanvases} photos={feedPhotos} delegations={delegations} interrupts={interrupts} loading={awaitingHydrate} {...(previousSessionLead !== undefined ? { lead: previousSessionLead } : {})} fill />
          </RotationBlockingSpin>
        </div>
        <VoiceBar
          onEndSession={() => {
            // 没有未完成的后台任务：直接结束，不弹窗；有则二选一（让后台做完 / 停止）
            if (running.length === 0) disconnect();
            else setEnding(true);
          }}
          textChannel={textChannel}
        />
        <VideoWindow containerRef={mainRef} />
      </div>
      {!asideCollapsed && (
        <>
          <ResizeHandle axis="x" dragging={resize.dragging} label={m.chat.header.resizeAside} onMouseDown={resize.handleProps.onMouseDown} onDoubleClick={resize.handleProps.onDoubleClick} {...(presentFullscreen ? { style: { display: 'none' } } : {})} />
          <aside className="cpm-chat-aside" style={{ width: resize.size, flex: 'none', borderLeft: `1px solid ${BORDER_SUBTLE}`, background: BG_CONTAINER, minWidth: 0, ...(presentFullscreen ? { display: 'none' } : {}) }}>
            <ChatAside
              sessionId={canvasSessionId}
              connected={connected}
              showLinkNotice={showLinkNotice}
              onDismissLinkNotice={() => setLayout('linkNoticeDismissedFor', session?.sessionId ?? session?.startedAt ?? 'live')}
            />
          </aside>
        </>
      )}
      {/* 放大演示层：铺满对话区 + 右栏（左侧会话列表照常可见可用），Esc / 头部按钮退出 */}
      <VideoPresentOverlay />
      <EndSessionModal
        open={ending}
        running={running}
        onCancel={() => setEnding(false)}
        onEnd={(options) => {
          setEnding(false);
          disconnect(options);
        }}
      />
    </div>
  );
}
