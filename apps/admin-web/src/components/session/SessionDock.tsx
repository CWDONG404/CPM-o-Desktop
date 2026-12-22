/**
 * 全局会话 Dock（会话激活时全站右下角常驻，借鉴桌宠 TaskPanel 思路）。
 *
 * 设计留痕（UI 规范 §8）：
 * - 主题=离开工作台后口袋里的迷你会话舱；受众=一边翻管理页一边保持通话的人；
 *   唯一任务=「确认还在录音 + 不回工作台也能完成全部会话操作」。
 * - 签名元素（唯一）=unit 心跳灯：lane 色点随每个 unit.tick 跳一拍——把
 *   「音频时钟每秒一拍」的题材直接戴在手腕上；其余按钮全部安静克制。
 * - 「录音中」红点走状态保留色（STATUS_CRITICAL_FILL），必须带文字并示（§6.2 不许
 *   只靠颜色）；静音=灰点+「已静音（时钟保持）」——静音≠停止的音频时钟语义。
 *   VU 微条是数据不是装饰（复用工作台同款 VuMeter，色义 LANE_COLORS.listen）。
 * - 反模板自查：不做暗底荧光浮窗、不做大数字；预览是小圆角画面不是全宽 hero；
 *   色点语义沿用全站唯一的 LANE_COLORS，链路状态标签（已连接 / 连接中 / 连接失败 / 未配置）与对话页头同款词。
 * - 否决过的方向：迷你波形（装饰性>信息量）；拖拽定位（复杂度不值——固定右下）；
 *   常驻条只留红点不配文案（状态保留色必须带文字）。
 * - 摄像头/屏幕共享/断开逻辑全在 store（自工作台提升，一处实现两处复用）；
 *   工作台页自身隐藏（页面已有全量视图，不重复）；可折叠为小圆点。
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  AudioMutedOutlined,
  AudioOutlined,
  DesktopOutlined,
  DownOutlined,
  MinusOutlined,
  PoweroffOutlined,
  StopOutlined,
  UpOutlined,
  VideoCameraOutlined,
} from '@ant-design/icons';
import { Button, Empty, Popconfirm, Tag, Tooltip, Typography } from 'antd';
import { useLocation, useNavigate } from 'react-router-dom';
import type { DelegationUpdateMessage } from '@cpmo/protocol';
import { getVideoStream, useInteractionSessionStore } from '../../store/interactionSession';
import { rotationMediaSwitchPending } from '../../store/rotation';
import { shouldHoldVideoSlot } from '../../store/videoSlot';
import { ScreenCameraIcon } from '../video/ScreenCameraIcon';
import { useMessages } from '../../i18n/messages';
import { liveSessionName } from '../../api/sessions';
import { useVoiceLink, voiceLinkLabel, voiceLinkTag } from '../../hooks/useVoiceLink';
import { useDragMove } from '../../hooks/useDragResize';
import { DOCK_WIDTH, useUiLayout } from '../../store/uiLayout';
import { usePrompts } from '../../store/prompts';
import { PromptCard, promptPreview } from '../prompts/PromptCard';
import { prefersReducedMotion } from '../../utils/audio';
import { DelegationMessagesToggle, DelegationStatusBadge, DelegationStopButton, DelegationStopNote } from '../workspace/DelegationBubbles';
import { isLiveDelegation, isStoppableDelegation } from '../../store/taskStop';
import { DelegationMessagesPanel } from '../workspace/DelegationMessagesPanel';
import { InterruptedTag } from '../workspace/InterruptedTag';
import { EndSessionModal, runningDelegations } from '../chat/EndSessionModal';
import { QueueDockLine } from './QueueDockLine';
import { RotationDockLine } from './RotationDockLine';
import { VuMeter } from '../VuMeter';
import { LinkStatusBar } from '../workspace/LinkStatusBar';
import { useRefraction } from '../../theme/GlassLayer';
import {
  ACCENT,
  BORDER_SUBTLE,
  FONT_UTILITY,
  LANE_COLORS,
  LANE_LABELS,
  STATUS_CRITICAL_FILL,
  SURFACE_RAISED,
  SURFACE_SUBTLE,
  TEXT_SECONDARY,
  VIDEO_WELL,
  shadowRgba,
} from '../../theme/tokens';

/** Dock 层级（antd Drawer 默认 1000，Dock 压在其上但让出 message/notification）。 */
const DOCK_Z_INDEX = 1009;
const DOCK_OFFSET = 24;
/** 展开浮窗里最近转写条数与委派条数（口袋视图，只给最新的一把）。 */
const PANEL_TRANSCRIPT_MAX = 3;
const PANEL_DELEGATIONS_MAX = 5;
/** 心跳灯尺寸。 */
const BEAT_DOT_SIZE = 10;
/** 录音红点尺寸。 */
const REC_DOT_SIZE = 8;
/** 录音脉冲扩散环向外扩出的最大宽度（红点 8px → 环最大 18px，与原先 box-shadow 0 → 5px 的扩散同尺寸）。 */
const REC_PULSE_SPREAD = 5;
/** 展开态视频预览宽（需求 120–160px）与高。 */
const PREVIEW_WIDTH = 160;
const PREVIEW_HEIGHT = 100;
/** 常驻条 VU 微条宽。 */
const VU_MICRO_WIDTH = 36;
/** 顶部条右上角窗口按钮（展开浮窗 / 折叠成小圆点）的边长：比会话按钮（24px 圆钮）小一号，读作窗口装饰而不是会话操作。 */
const DOCK_WINDOW_BUTTON = 22;
/** 窗口按钮往右上角收的距离（舱的左右内边距 14px，按钮离右边框 14 − 8 = 6px，贴角但不压圆角）。 */
const DOCK_WINDOW_INSET = 8;
/** 浮窗 / 弹卡离视口上下边的最小距离。 */
const DOCK_EDGE_GAP = 8;
const DOCK_WINDOW_BUTTON_STYLE: CSSProperties = { width: DOCK_WINDOW_BUTTON, height: DOCK_WINDOW_BUTTON, minWidth: DOCK_WINDOW_BUTTON, padding: 0, fontSize: 11, color: TEXT_SECONDARY };

/**
 * 会话舱常驻动画只动 transform / opacity——交给合成器，主线程不逐帧重算样式、不逐帧重绘：
 * - 心跳灯（.cpm-dock-heartbeat.is-beating）：点本身 scale 跳一拍；
 * - 录音脉冲（.cpm-dock-rec-dot.is-pulsing::after）：红点挂一个扩散环，按最大尺寸画好（红点两侧各外扩 REC_PULSE_SPREAD），
 *   从红点大小 scale 放开并淡出，与原先逐帧动画 box-shadow（0 → 5px、透明度 0.45 → 0、同一条 ease-out、70% 起不可见）逐帧同形。
 *   环色 = 红点自己的底色（background-color: inherit，即 STATUS_CRITICAL_FILL；暗色方案亮一档，环跟着亮），这里不写色值；
 *   环叠在红点上方，同色叠加看不出；70% 以后尺寸与透明度都不变，合成器没有新画面要出。
 *   原先动画 box-shadow 时每帧都要主线程重算样式 + 重绘红点：录音中 renderer 常驻约 15% 单核、主线程每 10s 约 0.9s。
 * - 处理中图标（antd .anticon-spin 的 rotate）本来就跑在合成器上，这里只补「减少动态效果」。
 * 玻璃档由 glass.css 第 8 节定格：红点改静态光圈（box-shadow，色 = 红点底色 16%，读红点上的 --cpm-rec-dot；静音 is-muted 不出光圈）、
 * 扩散环不生成、心跳灯与处理中图标不动。
 * 系统「减少动态效果」：组件渲染时就不挂 is-pulsing / is-beating（prefersReducedMotion），这里再用媒体查询兜一道
 * （设置中途切换也立即生效），会话舱里的处理中图标一并停转——什么都不动。
 */
export const DOCK_MOTION_CSS =
  '@keyframes cpm-dock-beat { 0% { transform: scale(1.6); } 100% { transform: scale(1); } }' +
  '.cpm-dock-heartbeat.is-beating { animation: cpm-dock-beat 0.5s ease-out; }' +
  '.cpm-dock-rec-dot { position: relative; }' +
  `.cpm-dock-rec-dot.is-pulsing::after { content: ''; position: absolute; inset: -${REC_PULSE_SPREAD}px; border-radius: 50%; ` +
  'background-color: inherit; opacity: 0; pointer-events: none; animation: cpm-dock-pulse 1.6s ease-out infinite; }' +
  `@keyframes cpm-dock-pulse { 0% { transform: scale(${+(REC_DOT_SIZE / (REC_DOT_SIZE + 2 * REC_PULSE_SPREAD)).toFixed(6)}); opacity: 0.45; } ` +
  '70%, 100% { transform: scale(1); opacity: 0; } }' +
  '@media (prefers-reduced-motion: reduce) { ' +
  '.cpm-dock-heartbeat, .cpm-dock-bar .anticon-spin, .cpm-dock-panel .anticon-spin, .cpm-dock-float .anticon-spin { animation: none !important; } ' +
  '.cpm-dock-rec-dot.is-pulsing::after { content: none; animation: none; } }';

/** 会话时长 mm:ss（超一小时 h:mm:ss）。 */
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const seconds = total % 60;
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  const mmss = `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  return hours > 0 ? `${hours}:${mmss}` : mmss;
}

/**
 * unit 心跳灯：最新 unit 的 lane 色点，每收到一拍跳一次（reduced-motion 时静止）。
 * 跳拍动画由 DOCK_MOTION_CSS 的 .cpm-dock-heartbeat.is-beating 画（只动 transform）。
 */
export function HeartbeatDot({ lane, beatKey }: { lane: string | undefined; beatKey: number | undefined }) {
  const color = lane !== undefined ? (LANE_COLORS[lane] ?? TEXT_SECONDARY) : TEXT_SECONDARY;
  const animate = beatKey !== undefined && !prefersReducedMotion();
  return (
    <Tooltip title={lane !== undefined ? `unit 心跳 · 当前 ${LANE_LABELS[lane] ?? lane}` : 'unit 心跳 · 等待首拍'}>
      <span
        // key 换一次=动画重放一次（每个 unit.tick 跳一拍）
        key={animate ? beatKey : 'still'}
        className={animate ? 'cpm-dock-heartbeat is-beating' : 'cpm-dock-heartbeat'}
        aria-label={`unit 心跳，当前 lane：${lane !== undefined ? (LANE_LABELS[lane] ?? lane) : '等待中'}`}
        style={{
          width: BEAT_DOT_SIZE,
          height: BEAT_DOT_SIZE,
          borderRadius: '50%',
          background: color,
          display: 'inline-block',
          flex: 'none',
        }}
      />
    </Tooltip>
  );
}

/**
 * 「录音中」指示：红点脉冲+文字（状态保留色必须带文字并示）；
 * 静音=灰点（静止）+「已静音（时钟保持）」；reduced-motion 时红点静止不脉冲。
 * 脉冲 = DOCK_MOTION_CSS 的 .cpm-dock-rec-dot.is-pulsing::after 扩散环（只动 transform / opacity）；
 * 红点底色 = STATUS_CRITICAL_FILL（暗色方案本身就是亮一档的红）；同一个值也写在 --cpm-rec-dot 上，给样式表装饰红点用
 * （玻璃档的静态光圈 = 它的 16%），扩散环则直接继承红点底色——两档的光圈都跟着红点走。
 * 静音挂 is-muted（灰点不带光圈：玻璃档据此不出光圈，标准档本来就不脉冲）。
 */
export function RecordingBadge({ muted }: { muted: boolean }) {
  const pulse = !muted && !prefersReducedMotion();
  const dot = muted ? TEXT_SECONDARY : STATUS_CRITICAL_FILL;
  const dotStyle = { width: REC_DOT_SIZE, height: REC_DOT_SIZE, borderRadius: '50%', background: dot, display: 'inline-block', '--cpm-rec-dot': dot } as CSSProperties;
  return (
    <span role="status" style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flex: 'none' }}>
      <span
        aria-hidden
        className={pulse ? 'cpm-dock-rec-dot is-pulsing' : muted ? 'cpm-dock-rec-dot is-muted' : 'cpm-dock-rec-dot'}
        style={dotStyle}
      />
      <span style={{ fontSize: 11, color: TEXT_SECONDARY, whiteSpace: 'nowrap' }}>
        {muted ? '已静音（时钟保持）' : '录音中'}
      </span>
    </span>
  );
}

/** 单个操作按钮：紧凑态=圆形图标+Tooltip；带文字态=小按钮带标签。 */
function ControlButton({
  withText,
  label,
  tooltip,
  icon,
  danger,
  type,
  onClick,
}: {
  withText: boolean;
  label: string;
  tooltip?: string;
  icon: React.ReactNode;
  danger?: boolean;
  type?: 'primary' | 'default' | 'text';
  onClick?: () => void;
}) {
  const button = (
    <Button
      size="small"
      shape={withText ? undefined : 'circle'}
      danger={danger}
      type={type}
      aria-label={label}
      icon={icon}
      onClick={onClick}
    >
      {withText ? label : undefined}
    </Button>
  );
  return withText ? button : <Tooltip title={tooltip ?? label}>{button}</Tooltip>;
}

/**
 * 会话操作按钮组（常驻条=紧凑圆形图标；展开态=带文字）。
 * 静音/打断/摄像头/屏幕共享/断开——逻辑全在 store，此处纯触发；断开时后台仍有任务在跑则走二选一弹窗（同对话页）。
 */
function DockControls({ withText }: { withText: boolean }) {
  const muted = useInteractionSessionStore((state) => state.muted);
  const videoSource = useInteractionSessionStore((state) => state.videoSource);
  const cameraDeviceId = useInteractionSessionStore((state) => state.cameraDeviceId);
  const setMuted = useInteractionSessionStore((state) => state.setMuted);
  const interrupt = useInteractionSessionStore((state) => state.interrupt);
  const openCamera = useInteractionSessionStore((state) => state.openCamera);
  const openScreen = useInteractionSessionStore((state) => state.openScreen);
  const openScreenWithCamera = useInteractionSessionStore((state) => state.openScreenWithCamera);
  const closeVideo = useInteractionSessionStore((state) => state.closeVideo);
  const disconnect = useInteractionSessionStore((state) => state.disconnect);
  // 进行中的后台任务（与对话页同口径）：selector 只取原数组，过滤放渲染里（v5 selector 返回新数组会无限重渲染）
  const delegations = useInteractionSessionStore((state) => state.delegations);
  const running = useMemo(() => runningDelegations(delegations), [delegations]);
  const hasRunning = running.length > 0;
  const [ending, setEnding] = useState(false);

  const cameraOn = videoSource === 'camera';
  const screenOn = videoSource === 'screen';
  const screenCameraOn = videoSource === 'screen_camera';

  return (
    <>
      <ControlButton
        withText={withText}
        label={muted ? '取消静音' : '静音'}
        tooltip={muted ? '取消静音' : '静音（时钟不停，发静音帧）'}
        icon={muted ? <AudioMutedOutlined /> : <AudioOutlined />}
        onClick={() => setMuted(!muted)}
      />
      <ControlButton
        withText={withText}
        label="打断"
        tooltip="打断助手当前口播"
        icon={<StopOutlined />}
        danger
        onClick={interrupt}
      />
      <ControlButton
        withText={withText}
        label={cameraOn ? '关摄像头' : '开摄像头'}
        tooltip={cameraOn ? '关闭摄像头' : '打开摄像头（与屏幕共享、屏幕+摄像头互斥）'}
        icon={<VideoCameraOutlined />}
        type={cameraOn ? 'primary' : undefined}
        onClick={() => {
          if (cameraOn) closeVideo();
          else void openCamera(cameraDeviceId);
        }}
      />
      <ControlButton
        withText={withText}
        label={screenOn ? '停止共享' : '共享屏幕'}
        tooltip={screenOn ? '停止屏幕共享' : '共享屏幕（与摄像头、屏幕+摄像头互斥）'}
        icon={<DesktopOutlined />}
        type={screenOn ? 'primary' : undefined}
        onClick={() => {
          if (screenOn) closeVideo();
          else void openScreen();
        }}
      />
      <ControlButton
        withText={withText}
        label={screenCameraOn ? '停止屏幕+摄像头' : '屏幕+摄像头'}
        tooltip={screenCameraOn ? '停止屏幕 + 摄像头' : '共享屏幕 + 摄像头（屏幕在左、摄像头在右侧，合成一帧送模型；建议共享具体窗口）'}
        icon={<ScreenCameraIcon />}
        type={screenCameraOn ? 'primary' : undefined}
        onClick={() => {
          if (screenCameraOn) closeVideo();
          else void openScreenWithCamera();
        }}
      />
      {/* 断开：没有进行中的后台任务 → 原确认气泡；有 → 气泡停用（disabled 时点按钮不弹气泡），
          按钮自己打开二选一弹窗（让后台做完 / 停止），与对话页结束会话同一个弹窗 */}
      <Popconfirm
        title="断开会话？"
        description="结束当前会话，并停止麦克风与视频采集。"
        okText="断开"
        okButtonProps={{ danger: true }}
        disabled={hasRunning}
        onConfirm={() => {
          // 气泡开着时后台刚接了新任务：同样改走二选一，不把新任务一声不吭地随会话取消
          if (hasRunning) setEnding(true);
          else disconnect();
        }}
      >
        <span>
          <ControlButton
            withText={withText}
            label="断开"
            tooltip="断开会话"
            icon={<PoweroffOutlined />}
            danger
            onClick={hasRunning ? () => setEnding(true) : undefined}
          />
        </span>
      </Popconfirm>
      {/* 舱的层级（DOCK_Z_INDEX）高于 antd Modal 默认 1000：弹窗要再高一层，否则舱会盖在遮罩与弹窗上 */}
      <EndSessionModal
        open={ending}
        running={running}
        zIndex={DOCK_Z_INDEX + 1}
        onCancel={() => setEnding(false)}
        onEnd={(options) => {
          setEnding(false);
          disconnect(options);
        }}
      />
    </>
  );
}

/**
 * 展开态顶部视频区（三态）：
 * - 本地视频在采集（且非 audio 模式错配）→ 小预览画面；
 * - audio 模式会话 → 「纯音频会话 · 画面不送入模型」+「切换到视频会话」（经会话切换换一代连接，进行中置灰）；
 * - video 模式会话本地视频已关 → 「视频槽保持中（黑帧）」；
 * - 其余（会话未建立等 mediaMode 未知且未开视频）→ 指路一句话。
 */
function PanelVideoArea() {
  const t = useMessages().chat.videoWindow;
  const status = useInteractionSessionStore((state) => state.status);
  const mediaMode = useInteractionSessionStore((state) => state.session?.mediaMode);
  const videoSource = useInteractionSessionStore((state) => state.videoSource);
  const videoStreamNonce = useInteractionSessionStore((state) => state.videoStreamNonce);
  const switchToVideo = useInteractionSessionStore((state) => state.switchToVideo);
  const switching = useInteractionSessionStore((state) => rotationMediaSwitchPending(state.rotation));
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const audioOnly = status === 'connected' && mediaMode === 'audio';
  const showPreview = videoSource !== null && !audioOnly;

  // 预览绑流：流附着/解除（nonce 变化）或预览出现即重绑 srcObject
  useEffect(() => {
    const el = videoRef.current;
    if (el === null) return;
    el.srcObject = getVideoStream();
    if (el.srcObject !== null) void el.play().catch(() => undefined);
  }, [videoStreamNonce, showPreview]);

  if (audioOnly) {
    return (
      <div
        role="status"
        style={{
          background: SURFACE_SUBTLE,
          borderRadius: 8,
          padding: '8px 10px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {t.audioOnlyPanel}
          </Typography.Text>

        </div>
        <Tooltip title={t.switchHint}>
          <Button size="small" type="primary" loading={switching} disabled={switching} style={{ flex: 'none' }} onClick={() => switchToVideo()}>
            {switching ? t.switching : t.switchToVideo}
          </Button>
        </Tooltip>
      </div>
    );
  }
  if (showPreview) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center' }}>
        <video
          ref={videoRef}
          muted
          playsInline
          aria-label={videoSource === 'screen' ? '屏幕共享预览' : videoSource === 'screen_camera' ? '屏幕+摄像头预览' : '摄像头预览'}
          style={{
            width: PREVIEW_WIDTH,
            height: PREVIEW_HEIGHT,
            objectFit: 'contain',
            background: '#1f2937',
            borderRadius: 8,
            border: `1px solid ${BORDER_SUBTLE}`,
            display: 'block',
          }}
        />
      </div>
    );
  }
  if (shouldHoldVideoSlot(status, mediaMode, false)) {
    return (
      <Tag color="default" style={{ fontSize: 11, marginInlineEnd: 0, whiteSpace: 'normal' }}>
        视频槽保持中（黑帧）——video 模式每 unit 必须带帧，已用 1×1 黑帧代发
      </Tag>
    );
  }
  return (
    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
      视频未开启——下方按钮可开摄像头或共享屏幕
    </Typography.Text>
  );
}

/**
 * Dock 委派条目（口袋视图）：徽章+摘要+消息切换+停止（cancelling 时禁用态「正在停止…」）；
 * 有停止原因 / 前台已不再等待时行下出副文案；展开=紧凑版中间消息面板
 * （与工作台气泡展开区同一 DelegationMessagesPanel，compact 密度）。
 */
function DockDelegationItem({ item }: { item: DelegationUpdateMessage }) {
  const [messagesOpen, setMessagesOpen] = useState(false);
  const active = isStoppableDelegation(item.status);
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <DelegationStatusBadge status={item.status} />
        <Typography.Text ellipsis style={{ fontSize: 12, flex: 1 }} title={item.summary}>
          {item.summary}
        </Typography.Text>
        <DelegationMessagesToggle
          delegationId={item.delegationId}
          open={messagesOpen}
          onToggle={() => setMessagesOpen((prev) => !prev)}
        />
        <DelegationStopButton delegationId={item.delegationId} status={item.status} />
      </div>
      <DelegationStopNote item={item} style={{ display: 'block', marginTop: 2 }} />
      {messagesOpen && (
        <div style={{ marginTop: 6 }}>
          <DelegationMessagesPanel delegationId={item.delegationId} active={active} compact />
        </div>
      )}
    </div>
  );
}

/** 展开浮窗：迷你会话舱（视频区 + VU + 最近转写 + 委派进度 + 带文字按钮行）。 */
function DockPanel() {
  const transcript = useInteractionSessionStore((state) => state.transcript);
  const delegations = useInteractionSessionStore((state) => state.delegations);
  const micLevel = useInteractionSessionStore((state) => state.micLevel);
  const recent = transcript.slice(-PANEL_TRANSCRIPT_MAX);

  return (
    <div
      className="cpm-dock-panel"
      style={{
        // 不定宽：由外侧那一摞（alignItems: stretch）撑到与常驻条、弹卡同宽——定宽 300 时右缘比上下两块缩进 16px
        // 顶到 440，小视口让位（浮窗别顶出屏幕——Dock 条+边距留 ~120px）
        maxHeight: 'min(440px, calc(100vh - 120px))',
        overflowY: 'auto',
        background: SURFACE_RAISED,
        border: `1px solid ${BORDER_SUBTLE}`,
        borderRadius: 10,
        boxShadow: '0 6px 24px rgba(15, 23, 42, 0.12)',
        padding: 12,
        marginBottom: 8,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <PanelVideoArea />
      {/* 麦克风 VU（数据不是装饰；静音说明由常驻条「已静音」徽标兼任） */}
      <VuMeter level={micLevel} mutedCaption={null} />

      <div>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          最近转写
        </Typography.Text>
        {recent.length === 0 ? (
          <Empty description="还没有口播内容" image={Empty.PRESENTED_IMAGE_SIMPLE} style={{ margin: '8px 0' }} />
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
            {recent.map((entry) => (
              <div key={entry.id} style={{ background: SURFACE_SUBTLE, borderRadius: 6, padding: '4px 8px' }}>
                <Typography.Text strong style={{ fontSize: 11, color: entry.role === 'assistant' ? ACCENT : undefined }}>
                  {entry.role === 'assistant' ? '助手' : '我'}
                </Typography.Text>
                {entry.interrupted === true && (
                  <span style={{ marginInlineStart: 6 }}>
                    <InterruptedTag />
                  </span>
                )}
                <div style={{ fontSize: 12, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>{entry.text}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          后台任务进度
        </Typography.Text>
        {delegations.length === 0 ? (
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '4px 0 0' }}>
            暂无后台任务——对话中让助手办点事，进度会出现在这里
          </Typography.Paragraph>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
            {delegations.slice(0, PANEL_DELEGATIONS_MAX).map((item) => (
              <DockDelegationItem key={item.delegationId} item={item} />
            ))}
          </div>
        )}
      </div>

      {/* 按钮行（带文字全量操作）：静音/打断/摄像头/屏幕共享/断开 */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, paddingTop: 2 }}>
        <DockControls withText />
      </div>
    </div>
  );
}

/** 会话舱视频提示行：视频会话 / 本地采集中 → 缩略画面 + 「视频开着 · 摄像头 1 fps」+ 看画面。 */
function DockVideoLine({ onOpen }: { onOpen(): void }) {
  const mediaMode = useInteractionSessionStore((state) => state.session?.mediaMode);
  const videoSource = useInteractionSessionStore((state) => state.videoSource);
  const videoStreamNonce = useInteractionSessionStore((state) => state.videoStreamNonce);
  const status = useInteractionSessionStore((state) => state.status);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const el = videoRef.current;
    if (el === null) return;
    el.srcObject = getVideoStream();
    if (el.srcObject !== null) void el.play().catch(() => undefined);
  }, [videoStreamNonce]);
  if (mediaMode !== 'video' && videoSource === null) return null;
  const holding = shouldHoldVideoSlot(status, mediaMode, videoSource !== null);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: TEXT_SECONDARY }}>
      <video ref={videoRef} muted playsInline style={{ width: 40, height: 26, borderRadius: 5, background: VIDEO_WELL, objectFit: 'cover', flex: 'none' }} />
      <span aria-hidden style={{ width: 6, height: 6, borderRadius: '50%', background: holding ? TEXT_SECONDARY : STATUS_CRITICAL_FILL, flex: 'none' }} />
      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {holding ? '视频槽保持中（黑帧）' : `视频开着 · ${videoSource === 'screen' ? '屏幕共享' : videoSource === 'screen_camera' ? '屏幕+摄像头' : '摄像头'}送入模型 1 fps`}
      </span>
      <a onClick={onOpen} style={{ color: ACCENT, whiteSpace: 'nowrap' }}>
        看画面
      </a>
    </div>
  );
}

/** 迷你脉搏条（最近 60 拍 lane 色点）。 */
function MiniTicks({ units }: { units: Array<{ lane: string; unitIndex: number }> }) {
  return (
    <div aria-hidden style={{ display: 'flex', gap: 1.5, height: 6 }}>
      {units.slice(-60).map((unit) => (
        <span key={unit.unitIndex} style={{ flex: 1, borderRadius: 1, background: LANE_COLORS[unit.lane] ?? SURFACE_SUBTLE }} />
      ))}
    </div>
  );
}

/** 常驻条的估计高度（默认落位 / 折叠小圆点的锚点用）：顶部条带窗口按钮后约 200px。 */
const DOCK_HEIGHT_ESTIMATE = 200;

export function SessionDock() {
  const location = useLocation();
  const navigate = useNavigate();
  const status = useInteractionSessionStore((state) => state.status);
  const session = useInteractionSessionStore((state) => state.session);
  const units = useInteractionSessionStore((state) => state.units);
  const muted = useInteractionSessionStore((state) => state.muted);
  const micLevel = useInteractionSessionStore((state) => state.micLevel);
  const transcript = useInteractionSessionStore((state) => state.transcript);
  const delegations = useInteractionSessionStore((state) => state.delegations);
  const link = useVoiceLink();
  const linkTag = voiceLinkTag(link.state, link);
  const promptQueue = usePrompts((state) => state.queue);
  const m = useMessages();

  const dockPos = useUiLayout((state) => state.dockPos);
  const dockWidth = useUiLayout((state) => state.dockWidth);
  const setLayout = useUiLayout((state) => state.set);
  const [expanded, setExpanded] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [nowTs, setNowTs] = useState(() => Date.now());
  const active = status !== 'idle';
  // 会话舱玻璃条的边缘折射（仅 Chromium + 玻璃模式）
  const barRef = useRefraction({ shape: 18, bezel: 9, scale: 12, frost: 12, lensBlur: 2.5 });
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNowTs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [active]);

  const fallback = { x: Math.max(8, window.innerWidth - dockWidth - DOCK_OFFSET), y: Math.max(8, window.innerHeight - DOCK_HEIGHT_ESTIMATE - DOCK_OFFSET) };
  const move = useDragMove({ position: dockPos, fallback, size: { width: dockWidth, height: DOCK_HEIGHT_ESTIMATE }, onChange: (next) => setLayout('dockPos', next) });
  // 浮窗 / 弹卡往哪边开：舱的中线在视口下半 → 往上（默认位在右下角，就是往上）；在上半 → 往下
  const stackOpensUp = move.position.y + DOCK_HEIGHT_ESTIMATE / 2 > window.innerHeight / 2;

  const lastUnit = units[units.length - 1];
  const duration = useMemo(
    () => (session?.startedAt !== undefined ? formatDuration(nowTs - session.startedAt) : '--:--'),
    [session?.startedAt, nowTs],
  );
  const lastLine = transcript[transcript.length - 1];
  const currentTask = delegations.find((item) => isLiveDelegation(item.status)) ?? delegations[0];
  const currentPrompt = promptQueue[0];

  // 对话页自身隐藏（页面已是全量视图，弹卡在右栏任务卡内）
  if (location.pathname === '/chat') return null;
  // 无会话但有待回应（会话已结束、后台继续的任务在问）：只出弹卡，落在舱的默认位
  if (!active) {
    if (currentPrompt === undefined) return null;
    return (
      <div className="cpm-dock-float" style={{ position: 'fixed', left: move.position.x, top: move.position.y, width: dockWidth, zIndex: DOCK_Z_INDEX, filter: `drop-shadow(0 8px 20px ${shadowRgba(0.16)})` }}>
        <PromptCard prompt={currentPrompt} index={1} total={promptQueue.length} nextPreview={promptQueue[1] !== undefined ? promptPreview(promptQueue[1]) : undefined} />
      </div>
    );
  }

  // 开始页正在把 status 从 idle 切过去时，StartPage 自己的 effect 要等下一拍才会把路由跳到 /chat
  // （见 StartPage.tsx）：这段空当里 active 已经 true、location 还停在 '/'，舱如果照常弹出来就会在
  // 开始页自己头上闪一下、和开始页内容叠在一起——开始页一旦看到会话非 idle 必定立刻跳走，这里没有
  // 需要常驻展示的场景，直接按开始页隐藏，等路由真正切到 /chat 再出（避免「新开会话闪一下」）。
  if (location.pathname === '/') return null;

  if (collapsed) {
    return (
      <button
        type="button"
        className="cpm-dock-dot"
        aria-label="展开会话舱（会话进行中）"
        onClick={() => setCollapsed(false)}
        style={{
          position: 'fixed',
          left: move.position.x + dockWidth - 20,
          top: move.position.y + DOCK_HEIGHT_ESTIMATE - 20,
          zIndex: DOCK_Z_INDEX,
          width: 20,
          height: 20,
          borderRadius: '50%',
          border: '2px solid #fff',
          background: lastUnit !== undefined ? (LANE_COLORS[lastUnit.lane] ?? ACCENT) : ACCENT,
          boxShadow: '0 2px 10px rgba(15, 23, 42, 0.25)',
          cursor: 'pointer',
          padding: 0,
        }}
      />
    );
  }

  return (
    <div style={{ position: 'fixed', left: move.position.x, top: move.position.y, width: dockWidth, zIndex: DOCK_Z_INDEX, display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
      <style>{DOCK_MOTION_CSS}</style>
      {/* 舱定位按顶边（top = position.y）：浮窗与弹卡都脱离文档流、成一摞挂在常驻条外侧，常驻条自己不被挤走——
          以前浮窗在流里排在条的上面，舱在默认位（右下角）一展开，条连同窗口按钮被推出屏幕下沿、收不回来；
          弹卡则总在条上方，舱拖到顶上时弹卡顶出屏幕上沿。
          现在按舱在视口哪一半决定整摞往哪边开：下半往上、上半往下。浮窗贴着条，弹卡在最外侧，箭头指向舱。
          整摞按那一侧剩下的空间封顶：弹卡不缩（要处理的事优先看全），浮窗自己可滚、空间不够时由它让（flex 子项 overflow:auto → 能缩到 0）。 */}
      {(currentPrompt !== undefined || expanded) && (
        <div
          className={stackOpensUp ? 'cpm-dock-above' : 'cpm-dock-below'}
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            ...(stackOpensUp
              ? { bottom: '100%', maxHeight: Math.max(0, move.position.y - DOCK_EDGE_GAP), flexDirection: 'column' as const }
              : { top: '100%', paddingTop: expanded ? 8 : 0, maxHeight: Math.max(0, window.innerHeight - move.position.y - DOCK_HEIGHT_ESTIMATE - DOCK_EDGE_GAP), flexDirection: 'column-reverse' as const }),
            display: 'flex',
            alignItems: 'stretch',
          }}
        >
          {/* 授权 / 提问弹卡：同一时刻只出一张（队首），带指向箭头，处理完再出下一张；往下开时用 column-reverse 让它仍在最外侧 */}
          {currentPrompt !== undefined && (
            <div className="cpm-dock-float" style={{ flex: 'none', ...(stackOpensUp ? { marginBottom: 12 } : { marginTop: expanded ? 4 : 12 }), filter: `drop-shadow(0 8px 20px ${shadowRgba(0.16)})` }}>
              <PromptCard
                prompt={currentPrompt}
                index={1}
                total={promptQueue.length}
                nextPreview={promptQueue[1] !== undefined ? promptPreview(promptQueue[1]) : undefined}
                floating
                arrowSide={stackOpensUp ? 'bottom' : 'top'}
              />
            </div>
          )}
          {expanded && <DockPanel />}
        </div>
      )}
      <div
        ref={barRef}
        role="region"
        aria-label="当前会话迷你舱，可在应用内任意拖动"
        className="cpm-dock-bar"
        style={{ background: SURFACE_RAISED, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, boxShadow: `0 10px 30px ${shadowRgba(0.14)}`, padding: '4px 14px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}
      >
        {/* 顶部条：整条可拖（useDragMove 自己跳过按钮上的按下），拖动点居中；右上角是窗口按钮（展开浮窗 / 折叠成小圆点）——
            它们原先挤在底部控制条里，和电平条、六个会话按钮、「回到会话」抢一行（舱宽 316px 放不下：电平条被压成 2px、链接溢出舱外） */}
        <div
          {...move.handleProps}
          className="cpm-dock-titlebar"
          title={m.shell.dock.dragHandle}
          style={{ display: 'grid', gridTemplateColumns: `1fr auto 1fr`, alignItems: 'center', cursor: move.dragging ? 'grabbing' : 'grab', minHeight: DOCK_WINDOW_BUTTON }}
        >
          <span aria-hidden />
          <span aria-hidden style={{ display: 'flex', gap: 3 }}>
            {[0, 1, 2, 3, 4].map((i) => (
              <i key={i} style={{ width: 3, height: 3, borderRadius: '50%', background: BORDER_SUBTLE, display: 'inline-block' }} />
            ))}
          </span>
          <span className="cpm-dock-window-buttons" style={{ display: 'flex', justifyContent: 'flex-end', gap: 2, marginInlineEnd: -DOCK_WINDOW_INSET }}>
            <Tooltip title={expanded ? m.shell.dock.panelClose : m.shell.dock.panelOpen}>
              <Button
                size="small"
                type="text"
                aria-label={expanded ? m.shell.dock.panelCloseAria : m.shell.dock.panelOpenAria}
                icon={expanded ? <DownOutlined /> : <UpOutlined />}
                style={DOCK_WINDOW_BUTTON_STYLE}
                onClick={() => setExpanded((prev) => !prev)}
              />
            </Tooltip>
            <Tooltip title={m.shell.dock.minimize}>
              <Button
                size="small"
                type="text"
                aria-label={m.shell.dock.minimizeAria}
                icon={<MinusOutlined />}
                style={DOCK_WINDOW_BUTTON_STYLE}
                onClick={() => {
                  setExpanded(false);
                  setCollapsed(true);
                }}
              />
            </Tooltip>
          </span>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <HeartbeatDot lane={lastUnit?.lane} beatKey={lastUnit?.ts} />
          <span
            role="button"
            tabIndex={0}
            aria-label={m.shell.dock.backToSessionAria}
            onClick={() => navigate('/chat')}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') navigate('/chat');
            }}
            style={{ fontSize: 13, fontWeight: 600, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'pointer' }}
          >
            {liveSessionName(session, m) ?? (session?.error !== undefined ? m.shell.sidebar.voiceModelNotConnected : m.shell.sidebar.connecting)}
          </span>
          <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY }}>{status === 'connecting' ? '…' : duration}</span>
          <Tag color={linkTag.color ?? 'cyan'} title={link.reason ?? voiceLinkLabel(link)} style={{ marginInlineEnd: 0, fontSize: 10, lineHeight: '16px' }}>
            {linkTag.text}
          </Tag>
          {!link.switching && <RecordingBadge muted={muted} />}
        </div>
        {link.switching && <LinkStatusBar compact problemsOnly />}
        {/* 网关排队：排队进度 +「取消排队」；不在排队时整行不出 */}
        <QueueDockLine link={link} />
        <DockVideoLine onOpen={() => navigate('/chat')} />
        {/* 记忆延续：后台整理记忆的轻提示 / 上下文用量环（设置可关）；没有内容时整行不出 */}
        <RotationDockLine />
        <MiniTicks units={units} />
        {lastLine !== undefined && (
          <div style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: 1.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {lastLine.role === 'assistant' ? '助手' : '我'}：{lastLine.text}
          </div>
        )}
        {currentTask !== undefined && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, background: SURFACE_SUBTLE, borderRadius: 8, padding: '6px 9px', minWidth: 0 }}>
            <DelegationStatusBadge status={currentTask.status} />
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{currentTask.summary}</span>
          </div>
        )}
        {/* 底部控制条：电平条（定宽，不让挤）+ 六个会话按钮，「回到会话」靠右（放不下时自己省略，绝不溢出舱外） */}
        <div className="cpm-dock-controls" style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <span style={{ display: 'inline-flex', flex: 'none' }}>
            <VuMeter level={micLevel} width={VU_MICRO_WIDTH} height={14} mutedCaption={null} restMarks />
          </span>
          <DockControls withText={false} />
          <a
            onClick={() => navigate('/chat')}
            aria-label={m.shell.dock.backToSessionAria}
            title={m.shell.dock.backToSessionAria}
            style={{ marginInlineStart: 'auto', flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', fontSize: 12, color: ACCENT, fontWeight: 500, whiteSpace: 'nowrap' }}
          >
            {m.shell.dock.backToSession}
          </a>
        </div>
      </div>
    </div>
  );
}
