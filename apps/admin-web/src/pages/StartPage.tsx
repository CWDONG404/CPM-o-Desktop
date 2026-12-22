/**
 * 开始页（无活跃会话时的首页，原型屏 2）。首屏只留核心，从上到下：
 * - 问候 + 上次聊到（+「让后台做完」的任务在问候下方提醒一行，components/session/BackgroundRecapLine）；
 * - 开始按钮（标准档 = 圆形麦克风；液态玻璃档 = 玻璃胶囊 · 通透光环，声波 + 文案包里的「开始说话 / 正在连接…」，
 *   样式在 theme/glass-a2.css 第 10 节）+ 右侧「音频设备」按钮（components/audio；外放回声风险时带橙点）+ 其后桌宠开关
 *   （components/start/StartPetToggle：同款圆形图标按钮，只在桌面客户端里出现，点一下开 / 关桌宠）；
 * - （装了账户提供方并登录后才有）开始按钮下方两个紧凑下拉：前台 / 后台模型（ext/account 的 StartPickers 挂点）；
 *   会话正在开时禁用。没装提供方 / 未登录时不出，开始页与之前一模一样；
 * - 一行会话摘要「本次会话：文本 + 语音 · 工具调用 · 共同记忆 · 放手档[ · 指定的语种][ · 选的音色]」（语种跟随界面语言时不出；音色跟随模型设置 / 当前协议用不上时不出）+（用户建过分组时）「📁 分组 ▾」下拉 + 末尾「会话选项」——
 *   整行不折行：摘要文字放不下时省略号截断，悬停看全文；
 *   分组下拉（components/start/StartGroupSelect）读写 store/newSessionGroup，开始说话时随 session.start.groupId 带上；
 *   记的分组被删了就回默认分组。「会话选项」点开才出选项面板
 *   （components/start/StartOptionsPanel：通道 / 记忆空间 / 权限 / 视频来源 / 两个勾选 / mode=… 请求小字），展开态记在 store/startOptions；
 *   当前前台是 GPT-Live（o5-adapter.dialect=gpt-live）时摘要里语音写成「语音（GPT-Live）」，视频不支持：勾了也按纯语音开（不起采集、
 *   connect 不带 video，偏好本身不改，切回 MiniCPM-o 5.5 照旧），选项面板里视频胶囊置灰 + 提示；
 * - 提示区（只在有事时出现）：必需项（语音模型 / 任务模型）没就绪一行 +「去设置」深链到对应字段（行尾还可能有账户提供方
 *   补的一段，见 ext/account 的 StartNotice 挂点）；语音链路出错（LinkStatusBar 紧凑形态）；
 *   外放回声不在这里单独占一行：「音频设备」按钮上的橙点与设备面板里的提示已经说了；
 * - 页面下方：「后台还在跑」（有任务才出）。不再列「最近」会话（左侧栏就是完整列表）；「上次聊到」留在问候下方。
 * 首页只有一个主操作「开始说话」（侧栏「新会话」在首页也不用主色）。
 * 完整就绪清单不在首页：在设置 › 模型组顶部（components/setup/SetupChecklist）。
 * .cpm-mic-row 包住开始按钮，摘要行 .cpm-mic-summary 在它后面（中间可能隔着模型下拉 .cpm-start-models；玻璃档「连接中藏摘要行」的
 * 选择器按通用兄弟 ~ 写，见 theme/glass-a2.css 第 10 节）。
 * 会话已激活时直接跳转对话页（单 MiniCPM-o 5.5 通道：同一时刻只有一个语音会话）；
 * 首次启动（没完成过引导 + 体检已到 + 必需项缺失）自动进引导向导。
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CloseCircleFilled, DownOutlined, ExclamationCircleFilled, UpOutlined } from '@ant-design/icons';
import { Button, Tooltip, Typography, message } from 'antd';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { fetchMemory } from '../api/admin';
import { formatClock, formatDurationShort } from '../api/sessions';
import { useInteractionSessionStore } from '../store/interactionSession';
import { shouldAutoStartOnboarding, useOnboardingState } from '../store/onboarding';
import { SHARED_MEMORY_NAMESPACE, usePermissionTiers, useSessionPrefs } from '../store/sessionPrefs';
import { useNewSessionGroup } from '../store/newSessionGroup';
import { useStartOptions } from '../store/startOptions';
import { useMessages, type Messages } from '../i18n/messages';
import { usePermissionTier } from '../hooks/usePermissionTier';
import { useSessionGroups, useTaskList } from '../hooks/useSessions';
import { useBackgroundRecap } from '../hooks/useBackgroundRecap';
import { useSetupChecklist } from '../hooks/useSetupChecklist';
import { useVoiceDialect } from '../hooks/useVoiceDialect';
import { usePromptLanguages } from '../hooks/usePromptLanguages';
import { startLanguageSummary } from '../components/start/startLanguage';
import { startVoiceSummary } from '../components/start/startVoice';
import { useVoiceSelection } from '../hooks/useVoices';
import { isGptLiveDialect } from '../components/settings/models/voiceProviders';
import { blockingSetupRows } from '../components/setup/setupModel';
import { LinkStatusBar } from '../components/workspace/LinkStatusBar';
import { StartMicButton } from '../components/start/StartMicButton';
import { START_OPTIONS_PANEL_ID, StartOptionsPanel } from '../components/start/StartOptionsPanel';
import { StartGroupSelect } from '../components/start/StartGroupSelect';
import { effectiveStartGroupId, startConnectOptions } from '../components/start/startSession';
import { BackgroundRecapLine } from '../components/session/BackgroundRecapLine';
import { AudioDeviceButton } from '../components/audio/AudioDeviceButton';
import { StartPetToggle } from '../components/start/StartPetToggle';
import { AccountStartNotice, AccountStartPickers, useAccountKeyBlock, useAccountSession } from '../ext/account';
import { useGlass } from '../theme/appearance';
import { useCapsuleLens } from '../theme/GlassLayer';
import { ACCENT_HOVER, BORDER_SUBTLE, FONT_DISPLAY, FONT_UTILITY, STATUS_CRITICAL, STATUS_WARNING, STATUS_WARNING_FILL, TEXT_PRIMARY, TEXT_SECONDARY } from '../theme/tokens';
import { topLevelTasks } from '../store/taskGroups';
import { sharedMemoryCount } from '../utils/sharedMemoryCount';

const ACTIVE: readonly string[] = ['pending', 'running', 'waiting_tool', 'paused'];
/** 摘要里前台 GPT-Live 的称呼（产品名，不随语言变）。 */
const GPT_LIVE_LABEL = 'GPT-Live';

function greeting(words: Messages['start']['greeting']): string {
  const hour = new Date().getHours();
  if (hour < 6) return words.night;
  if (hour < 12) return words.morning;
  if (hour < 18) return words.afternoon;
  return words.evening;
}

/** 页面下方区块的小标题（「后台还在跑」）。 */
const SECTION_TITLE: CSSProperties = { fontSize: 12, fontWeight: 600, color: TEXT_SECONDARY, marginBottom: 6 };

/** 提示区的一行：状态图标 + 一句话 + 文字链接动作（替代原来的大块 Alert / 就绪清单卡）；extra = 行尾再跟的一段（账户提供方补的链接）。 */
function StartNotice({ tone, className, text, action, onAction, extra }: { tone: 'critical' | 'warning'; className: string; text: string; action: string; onAction(): void; extra?: ReactNode }) {
  return (
    <div role="status" className={`cpm-start-notice ${className}`} data-tone={tone} style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap', justifyContent: 'center', fontSize: 12.5, lineHeight: 1.6, color: tone === 'critical' ? TEXT_PRIMARY : TEXT_SECONDARY }}>
      <span aria-hidden style={{ color: tone === 'critical' ? STATUS_CRITICAL : STATUS_WARNING, fontSize: 12 }}>{tone === 'critical' ? <CloseCircleFilled /> : <ExclamationCircleFilled />}</span>
      <span>{text}</span>
      <a role="button" tabIndex={0} onClick={onAction} onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && onAction()} style={{ color: ACCENT_HOVER, whiteSpace: 'nowrap' }}>
        {action}
      </a>
      {extra}
    </div>
  );
}

const BRIEF_MAX_CHARS = 80;
function clipBrief(text: string | undefined): string | undefined {
  const value = text?.replace(/\s+/g, ' ').trim();
  if (value === undefined || value === '') return undefined;
  return value.length > BRIEF_MAX_CHARS ? `${value.slice(0, BRIEF_MAX_CHARS)}…` : value;
}

export default function StartPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const m = useMessages();
  const tiers = usePermissionTiers();
  const status = useInteractionSessionStore((state) => state.status);
  const connect = useInteractionSessionStore((state) => state.connect);
  const openCamera = useInteractionSessionStore((state) => state.openCamera);
  const openScreen = useInteractionSessionStore((state) => state.openScreen);
  const openScreenWithCamera = useInteractionSessionStore((state) => state.openScreenWithCamera);
  const videoSource = useInteractionSessionStore((state) => state.videoSource);
  const prefs = useSessionPrefs();
  // 前台是 GPT-Live：不支持视频（勾了也按纯语音开；偏好不改，切回 MiniCPM-o 5.5 照旧）
  const gptLive = isGptLiveDialect(useVoiceDialect());
  const video = prefs.video && !gptLive;
  const permission = usePermissionTier();
  const setup = useSetupChecklist();
  const onboardingDone = useOnboardingState((state) => state.done);
  const groups = useSessionGroups();
  const nextGroupId = useNewSessionGroup((state) => state.groupId);
  const setNextGroupId = useNewSessionGroup((state) => state.setGroupId);
  const resetNextGroup = useNewSessionGroup((state) => state.reset);
  const tasks = useTaskList();
  const memory = useQuery({ queryKey: ['memory'], queryFn: fetchMemory, retry: false });
  const backgroundRecap = useBackgroundRecap();
  // 语种列表：摘要行显示指定的语种；顺带预热缓存，开始会话时 store 据此判断存的自定义语种是否已被删
  const promptLanguages = usePromptLanguages();
  // 音色：摘要行显示选的音色名（与设置 › 音色、开始页下拉同一份全局设置 o5-adapter.voice）
  const voiceSelection = useVoiceSelection();
  const optionsOpen = useStartOptions((state) => state.open);
  const setOptionsOpen = useStartOptions((state) => state.setOpen);
  const [starting, setStarting] = useState(false);
  const continueSessionId = searchParams.get('continue')?.trim() || undefined;
  const glass = useGlass();
  // 账户提供方：登录了才在开始按钮下出前台 / 后台模型下拉（没装提供方 / 未登录时开始页不变）
  const account = useAccountSession();
  // 玻璃胶囊的凸面透镜（仅 Chromium + 玻璃档；其余什么都不做）
  const capsuleRef = useCapsuleLens();

  // 下一个会话的分组：记的分组被删了（分组列表里已没有）→ 显示默认分组，并在列表取数落定后把 store 回落默认分组
  // （列表正在重取时不回落：侧栏刚建的分组上点「新会话」可能先于列表刷新到达；那时照记的发，服务端对不存在的分组本就回落默认分组）
  const groupId = effectiveStartGroupId(nextGroupId, groups.data);
  const settledGroups = groups.isFetching ? undefined : groups.data;
  useEffect(() => {
    if (effectiveStartGroupId(nextGroupId, settledGroups) !== nextGroupId) resetNextGroup(nextGroupId);
  }, [nextGroupId, settledGroups, resetNextGroup]);
  const userGroups = groups.data ?? [];

  // 已有会话在跑：开始页不重复建（单 MiniCPM-o 5.5 通道）
  useEffect(() => {
    if (status !== 'idle') navigate('/chat', { replace: true });
  }, [status, navigate]);

  // 首次启动：没完成过引导 + 体检已到 + 必需项缺失 → 自动进引导（用配置文件配好的机器不会被拉进去；有会话在跑时不跳）
  useEffect(() => {
    if (status !== 'idle') return;
    if (shouldAutoStartOnboarding({ done: onboardingDone, precheckLoaded: setup.loaded, requiredMissing: !setup.readyToStart })) {
      navigate('/onboarding', { replace: true });
    }
  }, [status, onboardingDone, setup.loaded, setup.readyToStart, navigate]);

  // 「上次聊到」：最近一次任务收尾提炼的预览（旧版 L1 会话摘要已不再更新，只在还没有提炼记录时兜底）
  const brief = clipBrief(
    memory.data?.l2.find((entry) => entry.kind === 'distilled')?.preview
      ?? memory.data?.l1.find((entry) => entry.kind === 'last_session_brief')?.value,
  );
  // 子任务（run_subtask 派出）不单列：它们是父任务内部的事
  const running = topLevelTasks(tasks.data ?? []).filter((task) => ACTIVE.includes(task.status));
  const tier = tiers.find((item) => item.value === permission.tier) ?? tiers[1]!;

  const start = async (): Promise<void> => {
    setStarting(true);
    try {
      // 视频勾选：连接前先起本地采集（会话级视频槽 init 定死，必须先有流再连）
      if (video && videoSource === null) {
        if (prefs.videoSource === 'camera') await openCamera();
        else if (prefs.videoSource === 'screen_camera') await openScreenWithCamera();
        else await openScreen();
      }
      // 分组取此刻 store 里的（开视频采集期间也可能被侧栏改过），并按落定的分组列表校正；
      // 视频意图用 GPT-Live 校正过的 video（GPT-Live 不支持视频：勾了也按纯语音开，偏好本身不改）
      await connect({
        ...startConnectOptions({ ...prefs, video }, effectiveStartGroupId(useNewSessionGroup.getState().groupId, settledGroups)),
        ...(continueSessionId !== undefined ? { continueCall: { voiceSessionId: continueSessionId } } : {}),
      });
      navigate('/chat');
    } catch (cause) {
      void message.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStarting(false);
    }
  };

  const voiceChannel = gptLive ? m.start.channels.voiceWith(GPT_LIVE_LABEL) : m.start.channels.voice;
  const channels = [prefs.text ? m.start.channels.text : null, voiceChannel, video ? m.start.channels.video : null].filter(Boolean).join(' + ');
  const language = startLanguageSummary(prefs.promptLanguage, promptLanguages.languages, promptLanguages.known);
  // 选了具体音色且当前协议用得上才进摘要；跟随模型设置不出
  const voiceName = startVoiceSummary({ setting: voiceSelection.setting, voices: voiceSelection.voices, unavailable: voiceSelection.unavailable }, m.voices);
  const summary = `${channels}${prefs.fc ? ` · ${m.start.channels.toolCalls}` : ''} · ${prefs.memoryNamespace === SHARED_MEMORY_NAMESPACE ? m.start.mic.sharedMemory : prefs.memoryNamespace} · ${m.common.permissionTiers.tierSuffix(tier.label)}${language !== undefined ? ` · ${language}` : ''}${voiceName !== undefined ? ` · ${voiceName}` : ''}`;
  const summaryText = m.start.summary.thisSession(summary);
  // 会导致开始失败 / 不能委派的必需项（语音模型、任务模型）：体检到了且没就绪才出一行；推荐项（ASR / Embedding …）首页不提，去设置 › 模型看完整就绪清单
  const blocking = blockingSetupRows(setup);
  // 账户提供方要不要把这一行换成自己的说法（例：代管的后台模型还没填 Key）；只缺这一项时行尾动作直达它给的落点
  const keyBlock = useAccountKeyBlock(blocking);

  return (
    <div style={{ height: '100%', overflowY: 'auto', display: 'flex', justifyContent: 'center', padding: 'clamp(48px, 10vh, 112px) 40px 56px' }}>
      <div style={{ width: '100%', maxWidth: 640, display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center' }}>
        <Typography.Title style={{ fontFamily: FONT_DISPLAY, fontSize: 34, fontWeight: 500, margin: '0 0 10px' }}>{greeting(m.start.greeting)}</Typography.Title>
        <Typography.Paragraph type="secondary" style={{ fontSize: 13.5, maxWidth: 560, margin: backgroundRecap.recap !== null ? '0 0 12px' : '0 0 36px' }}>
          {brief !== undefined && brief !== '' ? m.start.brief.lastTime(brief) : m.start.brief.firstMeeting}
          <a style={{ color: ACCENT_HOVER, marginLeft: 6 }} onClick={() => navigate('/memory')}>
            {m.start.brief.seeMemory}
          </a>
        </Typography.Paragraph>
        {backgroundRecap.recap !== null && (
          <div style={{ margin: '0 0 32px' }}>
            <BackgroundRecapLine
              recap={backgroundRecap.recap}
              words={m.start.backgroundRecap}
              variant="start"
              onView={() => {
                backgroundRecap.acknowledge();
                navigate(backgroundRecap.target);
              }}
              onDismiss={backgroundRecap.acknowledge}
            />
          </div>
        )}

        <div className="cpm-mic-row" style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', maxWidth: '100%' }}>
          <StartMicButton glass={glass} starting={starting} words={m.start.mic} onStart={() => void start()} capsuleRef={capsuleRef} />
          {/* 开始按钮右侧的一组圆形图标按钮（绝对定位：开始按钮始终居中，桌宠开关出现 / 消失不挪动它）：音频设备 → 桌宠开关（桌面客户端才有） */}
          <span className="cpm-start-side" style={{ position: 'absolute', left: 'calc(100% + 32px)', top: '50%', transform: 'translateY(-50%)', display: 'inline-flex', alignItems: 'center', gap: 12 }}>
            <AudioDeviceButton variant="start" />
            <StartPetToggle />
          </span>
        </div>
        {/* 登录账户后：前台 / 后台模型下拉（开始按钮下、摘要行上；会话正在开时禁用） */}
        {account.loggedIn && <AccountStartPickers disabled={starting || status !== 'idle'} />}
        {/* 摘要行是 .cpm-mic-row 之后的兄弟（中间可能隔着模型下拉；玻璃档「连接中藏摘要行」的选择器 .cpm-mic-row:has(…) ~ .cpm-mic-summary 按通用兄弟写）；
            整行不折行：放不下时摘要文字省略号截断（悬停看全文），分组下拉与「会话选项」不缩 */}
        <div className="cpm-mic-summary" style={{ margin: '22px 0 0', maxWidth: '100%', fontSize: 14, fontWeight: 500, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, flexWrap: 'nowrap', whiteSpace: 'nowrap' }}>
          {starting ? (
            m.start.mic.connecting
          ) : (
            <>
              <Tooltip title={summaryText} mouseEnterDelay={0.5}>
                <span className="cpm-start-summary-text" style={{ minWidth: 0, flex: '0 1 auto', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {summaryText}
                </span>
              </Tooltip>
              {userGroups.length > 0 && <StartGroupSelect words={m.start.group} groups={userGroups} value={groupId} onChange={setNextGroupId} />}
              <Button
                type="link"
                size="small"
                className="cpm-start-options-toggle"
                aria-expanded={optionsOpen}
                aria-controls={START_OPTIONS_PANEL_ID}
                icon={optionsOpen ? <UpOutlined /> : <DownOutlined />}
                iconPosition="end"
                onClick={() => setOptionsOpen(!optionsOpen)}
                style={{ flex: 'none', padding: '0 2px', height: 'auto', fontSize: 13, color: ACCENT_HOVER }}
              >
                {optionsOpen ? m.start.summary.hideOptions : m.start.summary.showOptions}
              </Button>
            </>
          )}
        </div>

        {/* 提示区（全部只在有事时出现，都没有就什么也不占）：必需项没就绪 / 语音链路出错（外放回声见「音频设备」按钮上的橙点） */}
        <div className="cpm-start-notices" style={{ width: '100%', maxWidth: 560, marginTop: 12, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
          {blocking.length > 0 &&
            (keyBlock !== undefined && keyBlock.others.length === 0 ? (
              <StartNotice tone="critical" className="cpm-start-blocked is-account-key" text={keyBlock.text} action={keyBlock.action} onAction={keyBlock.open} />
            ) : (
              <StartNotice
                tone="critical"
                className="cpm-start-blocked"
                text={keyBlock?.text ?? m.setup.summary.blocked(blocking.map((row) => row.title))}
                action={m.common.goSettings}
                onAction={() => navigate((keyBlock?.others[0] ?? blocking[0]!).href)}
                extra={<AccountStartNotice />}
              />
            ))}
          {/* 语音模型端点没填那条由上面的必需项提示承接（hideUnconfigured 去重）；服务端指明出错字段的未配置（参考音频读不出来等）
              与连接失败态照旧在这里报，紧凑形态 */}
          <div style={{ width: '100%', textAlign: 'left' }}>
            <LinkStatusBar problemsOnly hideUnconfigured compact />
          </div>
        </div>

        {optionsOpen && (
          <div style={{ width: '100%', display: 'flex', justifyContent: 'center', marginTop: 16 }}>
            <StartOptionsPanel m={m} prefs={prefs} permission={permission} tiers={tiers} memoryCount={sharedMemoryCount(memory.data)} gptLive={gptLive} />
          </div>
        )}

        {running.length > 0 && (
          <section className="cpm-start-activity" style={{ width: '100%', maxWidth: 560, marginTop: 56, textAlign: 'left' }}>
            <div style={SECTION_TITLE}>
              {m.start.running.title} <span style={{ fontWeight: 400 }}>{m.start.running.count(running.length)}</span>
            </div>
            {running.slice(0, 3).map((task) => (
              <div key={task.id} role="button" tabIndex={0} onClick={() => navigate(`/tasks/${task.id}`)} style={{ display: 'grid', gridTemplateColumns: '8px 1fr auto', gap: 12, alignItems: 'center', padding: '8px 0', borderTop: `1px solid ${BORDER_SUBTLE}`, cursor: 'pointer' }}>
                <span style={{ width: 8, height: 8, borderRadius: '50%', background: STATUS_WARNING_FILL }} />
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{task.request}</div>
                  <div style={{ fontSize: 11, color: TEXT_SECONDARY }}>{m.start.running.startedAtStep(formatClock(task.createdAt), task.rounds)}</div>
                </div>
                <span style={{ fontFamily: FONT_UTILITY, fontSize: 12, color: TEXT_SECONDARY }}>{formatDurationShort(Date.now() - task.createdAt)}</span>
              </div>
            ))}
          </section>
        )}
      </div>
    </div>
  );
}
