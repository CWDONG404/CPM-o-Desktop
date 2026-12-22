/**
 * Coding 前台（/、/coding/:sessionId）：中间 = 语音会话（大语音球 + 你 ↔ MiniCPM-o 5.5 转写 + 待回应卡片 + 语音栏），
 * 右侧 = 选中的 agent 会话抽屉（可拖宽、可关；窄屏盖在语音区上）。左栏在外壳里（layout/Shell）。
 *
 * - 点球：空闲 → 开始会话（session.start 带 surface='coding'：本会话的委派交给本机 coding agent）；进行中 → 结束
 *   （有后台任务时弹「让后台做完 / 停止」）；连接中 → 取消；别的窗口持有会话时只看不说。
 * - 挂载时回灌上一会话 / 转为跟随。
 * - 焦点会话 = 右侧开着的会话，没开时是刚新建、选中但没展开的会话（store.selectedSessionId）：报给服务端（POST /coding/focus），
 *   没点名工作区的语音委派就在这个会话里接着做；页面关掉报 null。打开 / 关上抽屉都清掉「选中」。
 * - 有焦点会话、语音没在进行时，中间不回显最近一段语音对话，改显示「这个会话的上次通话」（会话的 lastVoiceSessionId 的转写，
 *   连同它接续的更早几通：GET /coding/calls/:id/chain；没有就空着）。这时开口 = 接着那一通（session.start.continueCall）：
 *   服务端把这几通里 MiniCPM-o 5.5 的完整原文拼进新连接，界面把它们留在上面（淡），下面是本通。
 * - 没开抽屉时，本次通话的活落到哪个会话，左栏就选中哪个（store.lastVoiceTurn）：之后没点名的话接着交给它。
 * - 缺语音模型 / 没有启用的 coding agent：球下出一条横幅，「去设置」在新标签页打开管理界面。
 * - 画面（VisionButton，开始前的选项行与语音栏各一个）：通话前开了摄像头 / 屏幕共享就以视频模式连接，MiniCPM-o 5.5 看得到；
 *   通话中打开会换一代视频连接（见 VisionButton）。开着时中间区右上角有预览小窗（VideoPreview）。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { WarningFilled } from '@ant-design/icons';
import type { CodingFrontState } from '@cpmo/protocol';
import { Alert, message } from 'antd';
import { useNavigate, useParams } from 'react-router-dom';
import { fetchSessionUtterances, formatClock, sessionDayLabel } from '../api/sessions';
import { clearCodingFocusOnUnload, fetchCallChain, setCodingFocus } from '../api/coding';
import { selectFollowingElsewhere, useInteractionSessionStore, type TranscriptEntry } from '../store/interactionSession';
import { SHARED_MEMORY_NAMESPACE, useSessionPrefs } from '../store/sessionPrefs';
import { usePrompts } from '../store/prompts';
import { useCoding } from '../store/coding';
import { CODING_DRAWER_WIDTH, useUiLayout } from '../store/uiLayout';
import { useMessages, type Messages } from '../i18n/messages';
import { useDragResize } from '../hooks/useDragResize';
import { useReadiness } from '../hooks/useReadiness';
import { AudioDeviceButton } from '../components/audio/AudioDeviceButton';
import { VoiceBar } from '../components/VoiceBar';
import { EndSessionModal, runningDelegations } from '../components/chat/EndSessionModal';
import { PromptCard } from '../components/prompts/PromptCard';
import { ResizeHandle } from '../layout/ResizeHandle';
import { VoiceOrb, deriveVoiceOrbState } from '../components/coding/VoiceOrb';
import { voiceStateText } from '../components/coding/voiceOrbText';
import { VoiceTranscript, type EarlierCall } from '../components/coding/VoiceTranscript';
import { CodingSessionDrawer } from '../components/coding/CodingSessionDrawer';
import { VisionButton } from '../components/coding/VisionButton';
import { VideoPreview } from '../components/coding/VideoPreview';
import { utterancesToTranscript } from '../components/coding/codingText';
import { useDragRegionProps } from '../theme/appearance';
import { STATUS_CRITICAL } from '../theme/tokens';
import { openAdmin } from '../adminLink';
import '../components/coding/coding.css';

const ORB_IDLE = 260;
const ORB_ACTIVE = 190;

export default function FrontDoorPage() {
  const m = useMessages();
  const words = m.coding;
  const navigate = useNavigate();
  const { sessionId } = useParams();

  const status = useInteractionSessionStore((state) => state.status);
  const error = useInteractionSessionStore((state) => state.error);
  const session = useInteractionSessionStore((state) => state.session);
  const transcript = useInteractionSessionStore((state) => state.transcript);
  const delegations = useInteractionSessionStore((state) => state.delegations);
  const delegationEvents = useInteractionSessionStore((state) => state.delegationEvents);
  const foregroundTools = useInteractionSessionStore((state) => state.foregroundTools);
  const hydrated = useInteractionSessionStore((state) => state.hydrated);
  const lane = useInteractionSessionStore((state) => state.units.at(-1)?.lane);
  const speaking = useInteractionSessionStore((state) => state.speaking);
  const muted = useInteractionSessionStore((state) => state.muted);
  const micLevel = useInteractionSessionStore((state) => state.micLevel);
  const following = useInteractionSessionStore(selectFollowingElsewhere);
  const hydrateFromServer = useInteractionSessionStore((state) => state.hydrateFromServer);
  const connect = useInteractionSessionStore((state) => state.connect);
  const disconnect = useInteractionSessionStore((state) => state.disconnect);

  const prefs = useSessionPrefs();
  const readiness = useReadiness();
  const promptQueue = usePrompts((state) => state.queue);
  const selectedSessionId = useCoding((state) => state.selectedSessionId);
  const selectSession = useCoding((state) => state.selectSession);
  const focusId = sessionId ?? selectedSessionId;
  const drawerSession = useCoding((state) => (sessionId !== undefined ? state.sessions.find((item) => item.id === sessionId) : undefined));
  const focusSession = useCoding((state) => (focusId !== undefined ? state.sessions.find((item) => item.id === focusId) : undefined));
  const codingFront = useCoding((state) => state.front);

  const [starting, setStarting] = useState(false);
  const active = status !== 'idle';
  const [ending, setEnding] = useState(false);
  const mainRef = useRef<HTMLDivElement>(null);
  const dragRegion = useDragRegionProps();

  const drawerWidth = useUiLayout((state) => state.codingDrawerWidth);
  const setLayout = useUiLayout((state) => state.set);
  const resize = useDragResize({
    value: drawerWidth,
    min: CODING_DRAWER_WIDTH.min,
    max: CODING_DRAWER_WIDTH.max,
    axis: 'x',
    invert: true,
    onChange: (next) => setLayout('codingDrawerWidth', next),
    onDoubleClick: () => setLayout('codingDrawerWidth', CODING_DRAWER_WIDTH.initial),
  });

  // 挂载即回灌 / 转跟随：只认 coding 前台发起的会话；视图里留着的不是要回灌的那个，回灌里先清掉
  useLayoutEffect(() => {
    void hydrateFromServer();
  }, [hydrateFromServer]);

  // 没开抽屉：本次通话的活落到哪个会话，左栏就选中哪个（之后没点名的话接着交给它）
  const lastVoiceTurn = useCoding((state) => state.lastVoiceTurn);
  const liveVoiceId = session?.sessionId;
  useEffect(() => {
    if (lastVoiceTurn === undefined || sessionId !== undefined || liveVoiceId !== lastVoiceTurn.voiceSessionId) return;
    selectSession(lastVoiceTurn.sessionId);
  }, [lastVoiceTurn, sessionId, liveVoiceId, selectSession]);
  // 打开了某个会话的抽屉：「选中但没展开」作废（关上抽屉也不再回到它）
  useEffect(() => {
    if (sessionId !== undefined) selectSession(undefined);
  }, [sessionId, selectSession]);
  // 焦点会话 → 服务端（语音委派没点名工作区时交给它）
  const focusRef = useRef<string | null>(null);
  useEffect(() => {
    focusRef.current = focusId ?? null;
    void setCodingFocus(focusId ?? null).catch(() => undefined);
  }, [focusId]);
  useEffect(() => {
    const onHide = (): void => clearCodingFocusOnUnload();
    const onShow = (event: PageTransitionEvent): void => {
      if (event.persisted) void setCodingFocus(focusRef.current).catch(() => undefined);
    };
    window.addEventListener('pagehide', onHide);
    window.addEventListener('pageshow', onShow);
    return () => {
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('pageshow', onShow);
    };
  }, []);

  // 选中的会话的上次通话（中间显示的那段），连同它接续的更早几通：开口时接着它（服务端把这些通话里 MiniCPM-o 5.5 的原文拼进新连接）
  const idleFocused = focusId !== undefined && status === 'idle' && !following;
  // 老会话没记 lastVoiceSessionId：退回发起它的那次通话
  const sessionCallId = idleFocused ? (focusSession?.lastVoiceSessionId ?? focusSession?.originVoiceSessionId) : undefined;
  const chain = useQuery({ queryKey: ['coding', 'call-chain', sessionCallId], queryFn: () => fetchCallChain(sessionCallId!), enabled: sessionCallId !== undefined, staleTime: 30_000, retry: false });
  // 接续链还没到 / 拿不到（老服务端）：先只显示这一通
  const chainIds = sessionCallId === undefined ? [] : (chain.data?.calls ?? [sessionCallId]);
  const callQueries = useQueries({
    queries: chainIds.map((id) => ({ queryKey: ['coding', 'session-call', id], queryFn: () => fetchSessionUtterances(id), staleTime: 30_000 })),
  });
  const callSegments = chainIds
    .map((id, index) => ({ id, transcript: utterancesToTranscript(callQueries[index]?.data ?? []) }))
    .filter((call) => call.transcript.length > 0);
  // 接着上次通话开的这一通：开口那一刻的那几通（通话结束清掉）
  const [inherited, setInherited] = useState<EarlierCall[] | undefined>(undefined);
  useEffect(() => {
    if (status === 'idle' && !starting) setInherited(undefined);
  }, [status, starting]);

  const start = async (): Promise<void> => {
    setStarting(true);
    // 开口前再报一次（服务端重启过就丢了：focus 只在内存里）
    void setCodingFocus(focusRef.current).catch(() => undefined);
    const continueCall = sessionCallId !== undefined && focusId !== undefined ? { voiceSessionId: sessionCallId, codingSessionId: focusId } : undefined;
    if (continueCall !== undefined) {
      setInherited(
        callSegments.map((call, index) => ({
          key: call.id,
          lead: (index === callSegments.length - 1 ? words.voice.sessionCall : words.voice.earlierCall)(transcriptRange(call.transcript)),
          transcript: call.transcript,
        })),
      );
    }
    try {
      await connect({
        ...(continueCall !== undefined ? { continueCall } : {}),
        muteOnConnect: prefs.muteOnConnect,
        // 通话前开了摄像头 / 屏幕共享：直接以视频模式连接（MiniCPM-o 5.5 每个单元收一帧画面）
        video: useInteractionSessionStore.getState().videoSource !== null,
        fc: true,
        shareFullTextWithBackground: prefs.shareFullTextWithBackground,
        ...(prefs.memoryNamespace !== SHARED_MEMORY_NAMESPACE ? { memoryNamespace: prefs.memoryNamespace } : {}),
      });
    } catch (cause) {
      void message.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStarting(false);
    }
  };

  const running = runningDelegations(delegations);
  const end = (): void => {
    if (running.length === 0) disconnect();
    else setEnding(true);
  };
  const orb = deriveVoiceOrbState({
    connection: starting && status === 'idle' ? 'connecting' : status,
    connectionError: error,
    session,
    speaking,
    liveDelegations: running.length,
    ...(lane !== undefined ? { lane } : {}),
    muted,
    micLevel,
    following,
  });
  const onOrb = (): void => {
    if (following || starting) return;
    if (status === 'idle') void start();
    else if (status === 'connecting') disconnect();
    else end();
  };
  const orbLabel = following ? words.voice.heldElsewhere : active ? words.voice.endHint : words.voice.startHint;

  const hidePrevious = idleFocused;
  const blocking = readiness.blocking;
  const summary = [prefs.text ? words.voice.channelText : null, words.voice.channelVoice].filter(Boolean).join(' + ');
  // 有焦点会话、语音没在进行（chainIds / callSegments 在上面）：显示这个会话的上次通话，连同它接续的更早几通；
  // 接着上次通话开口后：那几通留在上面（淡），下面是本通
  const lastCall = callSegments[callSegments.length - 1];
  const callTranscript = lastCall?.transcript ?? [];
  const continuing = active && inherited !== undefined && inherited.length > 0;
  const earlier: EarlierCall[] = hidePrevious
    ? callSegments.slice(0, -1).map((call) => ({ key: call.id, lead: words.voice.earlierCall(transcriptRange(call.transcript)), transcript: call.transcript }))
    : continuing
      ? inherited
      : [];
  const shownTranscript = hidePrevious ? callTranscript : transcript;
  const callLead = lastCall !== undefined ? words.voice.sessionCall(transcriptRange(lastCall.transcript)) : undefined;
  const lead = hidePrevious
    ? callLead
    : continuing
      ? words.voice.continuedCall
      : hydrated !== null && status === 'idle' && !following
        ? words.voice.previousSession(`${sessionDayLabel(hydrated.firstAt)} ${formatClock(hydrated.firstAt)}–${formatClock(hydrated.lastAt)}`)
        : undefined;
  // 抽屉里就地出了的那张卡，中间不再重复
  const inlinePromptId = drawerSession?.waiting?.promptId;
  const centerPrompts = promptQueue.filter((prompt) => prompt.id !== inlinePromptId);
  const orbSize = active || shownTranscript.length > 0 ? ORB_ACTIVE : ORB_IDLE;
  // 没开会话、也没有上一段对话：球 + 状态 + 选项整组垂直居中，下面放几句示例话术
  const idleEmpty = !active && !following && shownTranscript.length === 0 && lead === undefined;
  const suggestions = suggestionLines(codingFront, words.voice, focusSession?.workspaceId);
  const closeDrawer = (): void => void navigate('/');

  return (
    <div style={{ display: 'flex', height: '100%', minHeight: 0, position: 'relative' }}>
      <div ref={mainRef} className={`cpm-front-center${active ? ' has-voicebar' : ''}`} style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <div {...dragRegion} style={{ flex: 'none', minHeight: 36 }} />
        <VideoPreview />
        {error !== null && (
          <div style={{ flex: 'none', padding: '0 20px 8px' }}>
            <Alert type="error" showIcon message={words.voice.connectionErrorTitle} description={words.voice.connectionErrorHint(error)} />
          </div>
        )}
        <div className="cpm-front-body" data-empty={idleEmpty ? 'true' : undefined}>
          <div className="cpm-front-stage">
            <VoiceOrb state={orb.state} size={orbSize} label={orbLabel} disabled={following} onClick={onOrb} />
            {/* 连接中：有细分（排队 / 模型准备中 / 上下文处理中）就如实说，不再一律「正在连接…」 */}
            <div className="cpm-voice-state" data-state={orb.state} data-phase={orb.connecting?.phase} role="status" aria-live="polite">
              {voiceStateText(orb.state, orb.connecting, m)}
            </div>
            {orb.errorText !== undefined && (
              <div className="cpm-voice-sub" style={{ color: STATUS_CRITICAL }}>
                {orb.errorText}
              </div>
            )}
            {!active && !following && (
              <>
                <div className="cpm-front-options">
                  <span className="cpm-front-options-text">{words.voice.thisSession(summary, prefs.memoryNamespace === SHARED_MEMORY_NAMESPACE ? words.voice.sharedMemory : prefs.memoryNamespace)}</span>
                  <AudioDeviceButton variant="voicebar" />
                  <VisionButton variant="start" />
                </div>
                {blocking.length > 0 && (
                  <div className="cpm-front-blocked" role="status">
                    <WarningFilled aria-hidden />
                    <span>{words.readiness.blocked(blocking.map((row) => row.title))}</span>
                    <a onClick={() => openAdmin(blocking[0]!.href)}>{words.readiness.goSettings}</a>
                  </div>
                )}
              </>
            )}
          </div>
          {idleEmpty ? (
            <div className="cpm-front-suggest">
              <div className="cpm-front-suggest-title">{words.voice.suggestTitle}</div>
              <ul>
                {suggestions.map((line) => (
                  <li key={line}>“{line}”</li>
                ))}
              </ul>
              <div className="cpm-front-suggest-foot">{focusSession !== undefined ? words.voice.focusHint(focusSession.workspaceName !== undefined ? `${focusSession.workspaceName} · ${focusSession.title}` : focusSession.title) : words.voice.emptyTranscript}</div>
            </div>
          ) : (
            <VoiceTranscript
              transcript={shownTranscript}
              delegationEvents={hidePrevious ? NO_EVENTS : delegationEvents}
              toolEvents={hidePrevious ? NO_TOOLS : foregroundTools}
              earlier={earlier}
              {...(lead !== undefined ? { lead } : {})}
              emptyText={words.voice.emptyTranscript}
            />
          )}
        </div>
        <div className="cpm-front-bottom">
          {centerPrompts[0] !== undefined && (
            <PromptCard prompt={centerPrompts[0]} more={centerPrompts.length - 1} />
          )}
        </div>
        {active && <VoiceBar onEndSession={end} textChannel={session?.textChannel ?? true} />}
      </div>
      {sessionId !== undefined && (
        <aside
          className="cpm-coding-aside"
          style={{
            width: resize.size,
            // 从窗口顶边铺满（盖过 titlebar 让出区），内容仍从让出区下沿开始——与左侧栏齐平，不留顶部空条
            marginTop: 'calc(var(--cpm-titlebar-inset, 0px) * -1)',
            paddingTop: 'var(--cpm-titlebar-inset, 0px)',
            boxSizing: 'border-box',
          }}
        >
          <ResizeHandle axis="x" dragging={resize.dragging} label={words.drawer.resize} onMouseDown={resize.handleProps.onMouseDown} onDoubleClick={resize.handleProps.onDoubleClick} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <CodingSessionDrawer sessionId={sessionId} onClose={closeDrawer} />
          </div>
        </aside>
      )}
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

const NO_EVENTS: never[] = [];
const NO_TOOLS: never[] = [];

/** 一段转写的起止（「今天 17:20–17:34」）。 */
function transcriptRange(transcript: readonly TranscriptEntry[]): string {
  const first = transcript[0];
  const last = transcript[transcript.length - 1];
  return first === undefined || last === undefined ? '' : `${sessionDayLabel(first.ts)} ${formatClock(first.ts)}–${formatClock(last.ts)}`;
}

/** 示例话术：用登记的工作区名与启用的 agent 拼（右侧开着会话时用它的工作区；没登记 / 只有一个 agent 时退回通用句）。 */
export function suggestionLines(front: CodingFrontState | null, words: Messages['coding']['voice'], focusWorkspaceId?: string): string[] {
  const workspace =
    front?.workspaces.find((item) => item.id === focusWorkspaceId) ?? front?.workspaces.find((item) => item.id === front.currentWorkspaceId) ?? front?.workspaces[0];
  const profiles = front?.profiles ?? [];
  const named = profiles.find((profile) => !profile.isDefault) ?? profiles[0];
  const lines: string[] = [];
  if (workspace !== undefined) lines.push(words.suggestFix(workspace.name));
  if (named !== undefined) lines.push(words.suggestNamed(named.label));
  if (workspace !== undefined) lines.push(words.suggestProgress(workspace.name));
  if (lines.length < 3) lines.push(words.suggestGeneric);
  return lines.slice(0, 3);
}
