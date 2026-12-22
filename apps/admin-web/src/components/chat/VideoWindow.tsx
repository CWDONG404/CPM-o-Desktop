/**
 * 视频小窗（对话页右上角，mode=video 会话 / 本地视频采集中出现）：可拖动移位、
 * 右下角拖拽改宽（等比），双击放大/还原；底部条：摄像头 / 屏幕共享 / 屏幕+摄像头切换、关闭画面
 * （video 模式下 store 自动送黑帧占住视频槽）。预览绑流沿用 store getVideoStream()。
 * 纯音频会话里采集着画面 → 角标「画面不送入」+「切换到视频会话」按钮（经会话切换换一代连接，进行中置灰）。
 * 摄像头来源时默认镜像（scaleX(-1)），底栏提供翻转按钮切换（镜像位存 uiLayout，与放大演示共用）；屏幕来源不镜像。
 * 底栏还有「放大演示」：切到铺满对话区 + 右栏的演示层（components/chat/VideoPresentOverlay），小窗自己收起来。
 */
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { CloseOutlined, DesktopOutlined, ExpandOutlined, RetweetOutlined, VideoCameraOutlined } from '@ant-design/icons';
import { Button, Tooltip, Typography } from 'antd';
import { getVideoStream, useInteractionSessionStore } from '../../store/interactionSession';
import { rotationMediaSwitchPending } from '../../store/rotation';
import { shouldHoldVideoSlot } from '../../store/videoSlot';
import { canPresentVideo, presentEntryHint } from '../../store/videoPresent';
import { windowShell } from '../../desktop/windowShell';
import { VIDEO_WINDOW, useUiLayout, type Point } from '../../store/uiLayout';
import { useDragMove, useDragResize } from '../../hooks/useDragResize';
import { useMessages } from '../../i18n/messages';
import { ScreenCameraIcon } from '../video/ScreenCameraIcon';
import { Z_VIDEO_WINDOW } from '../../theme/layers';
import { FONT_UTILITY, STATUS_CRITICAL_BADGE, VIDEO_BG, VIDEO_WELL, neutralBadgeRgba, shadowRgba } from '../../theme/tokens';

const ASPECT = 16 / 9;
const BAR_HEIGHT = 38;
/** 默认位距右边 / 顶上的留白。 */
const EDGE_GAP = 18;
const TOP_GAP = 62;
/** 画面左上 / 右上两枚角标的共同形状（位置、字号、圆角、内边距一致，两枚并排时等高）。 */
const CORNER_BADGE: CSSProperties = { position: 'absolute', top: 26, fontFamily: FONT_UTILITY, fontSize: 10, lineHeight: '16px', borderRadius: 4, padding: '1px 6px', whiteSpace: 'nowrap' };
/** 来源角标的底：画面上的覆盖层恒用深色半透明（同顶部拖动条渐变），配白字与轻微模糊。 */
const SOURCE_BADGE: CSSProperties = {
  color: 'rgba(255,255,255,.92)',
  background: 'rgba(0,0,0,.6)',
  backdropFilter: 'blur(6px)',
  WebkitBackdropFilter: 'blur(6px)',
  boxShadow: 'inset 0 0 0 1px rgba(255,255,255,.12)',
};

/**
 * 小窗默认位（用户没拖过时）：主区右上角。主区量不出盒子时退到视口右上角——
 * 刚挂载还没量到，或放大演示期间整块主区被 display:none 收起来（量出来是 0×0），
 * 照着算会得到 x = 0 − 宽 − 18 这种屏幕外的坐标，退出演示后小窗就"不见了"。
 */
export function videoWindowFallback(rect: { right: number; top: number; width: number } | undefined, viewportWidth: number, width: number): Point {
  const measured = rect !== undefined && rect.width > 0;
  const right = measured ? rect.right : viewportWidth;
  const top = measured ? rect.top : 0;
  return { x: Math.max(EDGE_GAP, right - width - EDGE_GAP), y: top + TOP_GAP };
}

export function VideoWindow({ containerRef }: { containerRef: React.RefObject<HTMLDivElement> }) {
  const m = useMessages();
  const t = m.chat.videoWindow;
  const tPresent = m.chat.videoPresent;
  const status = useInteractionSessionStore((state) => state.status);
  const mediaMode = useInteractionSessionStore((state) => state.session?.mediaMode);
  const videoSource = useInteractionSessionStore((state) => state.videoSource);
  const videoStreamNonce = useInteractionSessionStore((state) => state.videoStreamNonce);
  const cameraDeviceId = useInteractionSessionStore((state) => state.cameraDeviceId);
  const openCamera = useInteractionSessionStore((state) => state.openCamera);
  const openScreen = useInteractionSessionStore((state) => state.openScreen);
  const openScreenWithCamera = useInteractionSessionStore((state) => state.openScreenWithCamera);
  const closeVideo = useInteractionSessionStore((state) => state.closeVideo);
  const switchToVideo = useInteractionSessionStore((state) => state.switchToVideo);
  const switching = useInteractionSessionStore((state) => rotationMediaSwitchPending(state.rotation));

  const pos = useUiLayout((state) => state.videoWindowPos);
  const width = useUiLayout((state) => state.videoWindowWidth);
  const presenting = useUiLayout((state) => state.videoPresenting);
  // 摄像头默认镜像（符合自拍习惯），用户可点击翻转按钮切换；屏幕来源不镜像。放大演示层读同一位，两处一致
  const cameraMirrored = useUiLayout((state) => state.cameraMirrored);
  const setLayout = useUiLayout((state) => state.set);
  const [enlarged, setEnlarged] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const presentButtonRef = useRef<HTMLButtonElement | null>(null);
  const wasPresenting = useRef(false);

  const effectiveWidth = enlarged ? Math.min(VIDEO_WINDOW.maxWidth, width * 2) : width;
  const height = Math.round(effectiveWidth / ASPECT) + BAR_HEIGHT;

  // 默认位：主区右上角（相对容器）
  const fallback = (): Point => videoWindowFallback(containerRef.current?.getBoundingClientRect(), typeof window === 'undefined' ? effectiveWidth : window.innerWidth, effectiveWidth);
  const move = useDragMove({ position: pos, fallback: fallback(), size: { width: effectiveWidth, height }, onChange: (next) => setLayout('videoWindowPos', next) });
  const resize = useDragResize({
    value: width,
    min: VIDEO_WINDOW.minWidth,
    max: VIDEO_WINDOW.maxWidth,
    axis: 'x',
    onChange: (next) => setLayout('videoWindowWidth', next),
    onDoubleClick: () => setLayout('videoWindowWidth', VIDEO_WINDOW.initial.width),
  });
  const liveWidth = enlarged ? effectiveWidth : resize.size;

  useEffect(() => {
    const el = videoRef.current;
    if (el === null) return;
    el.srcObject = getVideoStream();
    if (el.srcObject !== null) void el.play().catch(() => undefined);
  }, [videoStreamNonce, presenting]);

  // 退出演示后焦点回到「放大演示」按钮（演示层里焦点在「退出演示」上，退出后不能把键盘用户丢回 body）
  useEffect(() => {
    if (wasPresenting.current && !presenting) presentButtonRef.current?.focus();
    wasPresenting.current = presenting;
  }, [presenting]);

  const connected = status === 'connected';
  const videoSession = mediaMode === 'video';
  const holding = shouldHoldVideoSlot(status, mediaMode, videoSource !== null);
  const audioMismatch = connected && mediaMode === 'audio' && videoSource !== null;
  // 出现条件：视频会话 或 本地正在采集
  if (!videoSession && videoSource === null) return null;
  // 放大演示中：画面在演示层里，小窗收起来（退出演示即原样回来）
  if (presenting) return null;

  return (
    <div
      role="region"
      aria-label={t.region}
      className="cpm-video-window"
      style={{
        position: 'fixed',
        left: move.position.x,
        top: move.position.y,
        width: liveWidth,
        borderRadius: 12,
        overflow: 'hidden',
        background: VIDEO_BG,
        boxShadow: `0 10px 28px ${shadowRgba(0.28)}`,
        zIndex: Z_VIDEO_WINDOW,
        border: '1px solid rgba(255,255,255,.08)',
        userSelect: 'none',
      }}
      onDoubleClick={() => setEnlarged((prev) => !prev)}
    >
      <div
        {...move.handleProps}
        style={{ position: 'relative', height: Math.round(liveWidth / ASPECT), background: VIDEO_WELL, cursor: move.dragging ? 'grabbing' : 'grab' }}
      >
        {/* 屏幕 + 摄像头按原样显示（contain）：预览就是送给模型的那一帧（屏幕在左、摄像头在右侧栏），cover 会把右侧栏裁掉 */}
        {/* 摄像头来源默认 scaleX(-1) 镜像（符合自拍直觉），屏幕来源不镜像 */}
        <video
          ref={videoRef}
          muted
          playsInline
          style={{
            width: '100%',
            height: '100%',
            objectFit: videoSource === 'screen_camera' ? 'contain' : 'cover',
            display: 'block',
            transform: videoSource === 'camera' && cameraMirrored ? 'scaleX(-1)' : undefined,
          }}
        />
        <span aria-hidden style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 22, background: 'linear-gradient(rgba(0,0,0,.45),transparent)', display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 3 }}>
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <i key={i} style={{ width: 3, height: 3, borderRadius: '50%', background: 'rgba(255,255,255,.55)', display: 'inline-block' }} />
          ))}
        </span>
        <span style={{ ...CORNER_BADGE, left: 8, color: '#fff', background: audioMismatch ? 'rgba(180,83,9,.9)' : holding ? neutralBadgeRgba(0.9) : `${STATUS_CRITICAL_BADGE}e6` }}>
          {audioMismatch ? t.audioOnly : holding ? t.holding : videoSource !== null ? t.sending : t.notCapturing}
        </span>
        {/* 来源角标：与左侧状态角标同形的小签，底色是固定的深色半透明 + 模糊（叠在画面上，浅色画面里也读得出；不随主题换色） */}
        {videoSource !== null && (
          <span className="cpm-video-source-badge" style={{ ...CORNER_BADGE, ...SOURCE_BADGE, right: 8 }}>
            {videoSource === 'camera' ? t.camera : videoSource === 'screen_camera' ? t.screenWithCamera : t.screenShare}
          </span>
        )}
        {audioMismatch && (
          <Tooltip title={t.switchHint}>
            <Button
              size="small"
              type="primary"
              loading={switching}
              disabled={switching}
              style={{ position: 'absolute', left: '50%', bottom: 8, transform: 'translateX(-50%)', whiteSpace: 'nowrap' }}
              onClick={() => switchToVideo()}
            >
              {switching ? t.switching : t.switchToVideo}
            </Button>
          </Tooltip>
        )}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '6px 8px', height: BAR_HEIGHT, position: 'relative' }}>
        <Tooltip title={t.camera}>
          <Button size="small" type={videoSource === 'camera' ? 'primary' : 'text'} icon={<VideoCameraOutlined />} style={videoSource !== 'camera' ? { color: '#fff' } : undefined} onClick={() => void openCamera(cameraDeviceId)} aria-label={t.switchToCamera} />
        </Tooltip>
        <Tooltip title={t.screenShare}>
          <Button size="small" type={videoSource === 'screen' ? 'primary' : 'text'} icon={<DesktopOutlined />} style={videoSource !== 'screen' ? { color: '#fff' } : undefined} onClick={() => void openScreen()} aria-label={t.switchToScreen} />
        </Tooltip>
        <Tooltip title={t.screenWithCameraHint}>
          <Button
            size="small"
            type={videoSource === 'screen_camera' ? 'primary' : 'text'}
            icon={<ScreenCameraIcon />}
            style={videoSource !== 'screen_camera' ? { color: '#fff' } : undefined}
            onClick={() => void openScreenWithCamera()}
            aria-label={t.switchToScreenWithCamera}
          />
        </Tooltip>
        {videoSource === 'camera' && (
          <Tooltip title={cameraMirrored ? t.mirrorCameraOn : t.mirrorCameraOff}>
            <Button
              size="small"
              type={cameraMirrored ? 'primary' : 'text'}
              icon={<RetweetOutlined />}
              style={!cameraMirrored ? { color: '#fff' } : undefined}
              onClick={() => setLayout('cameraMirrored', !cameraMirrored)}
              aria-label={t.mirrorCamera}
            />
          </Tooltip>
        )}
        {/* 桌面客户端里这个按钮是「整窗进原生全屏」，浏览器里是「铺满对话区 + 右栏」——提示按实际走哪条路说 */}
        <Tooltip title={presentEntryHint(windowShell().native, tPresent)}>
          <Button
            ref={presentButtonRef}
            size="small"
            type="text"
            icon={<ExpandOutlined />}
            style={{ color: '#fff' }}
            disabled={!canPresentVideo(videoSource)}
            onClick={() => setLayout('videoPresenting', true)}
            aria-label={tPresent.enter}
          />
        </Tooltip>
        <Tooltip title={videoSession ? t.closeVideoHold : t.closeVideo}>
          <Button size="small" type="text" icon={<CloseOutlined />} style={{ color: '#fff' }} onClick={closeVideo} disabled={videoSource === null} aria-label={t.closeVideo} />
        </Tooltip>
        {/* 提示让位给按钮：窗口窄 / 文案长（英文等）时省略号截断，不许挤出条外压住右下角的缩放角 */}
        <Typography.Text title={enlarged ? t.dragHintRestore : t.dragHintEnlarge} style={{ marginLeft: 'auto', flex: '0 1 auto', minWidth: 0, paddingRight: 8, fontSize: 11, color: 'rgba(255,255,255,.7)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {enlarged ? t.dragHintRestore : t.dragHintEnlarge}
        </Typography.Text>
        {!enlarged && (
          <span
            role="separator"
            aria-label={t.resizeAria}
            title={t.resizeTitle}
            onMouseDown={resize.handleProps.onMouseDown}
            onDoubleClick={(event) => {
              event.stopPropagation();
              resize.handleProps.onDoubleClick?.();
            }}
            style={{ position: 'absolute', right: 0, bottom: 0, width: 14, height: 14, cursor: 'nwse-resize', background: 'linear-gradient(135deg, transparent 50%, rgba(255,255,255,.35) 50%)' }}
          />
        )}
      </div>
    </div>
  );
}
