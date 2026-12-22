/**
 * 放大演示层（对话页）：把摄像头 / 屏幕共享画面放到最大给人看。两条路——
 *
 * - **桌面客户端**：整窗进 macOS 原生全屏（独占一个 Space，desktop/windowShell → `plugin:window|set_fullscreen`，
 *   权限在 desktop/src-tauri/capabilities/remote.json）。三面界面壳全收起来（左侧会话列表、对话页头部与右栏，
 *   由 uiLayout.videoPresentFullscreen 驱动），窗口里只剩画面 + 黑边，右上角**只留一个**「退出演示 Esc」
 *   （不挂 tooltip：第二块说同一件事的浮层压在画面上，看起来就是两个出口）；画面四边不留内边距，
 *   留白只可能是比例不一致的黑边。
 * - **浏览器 / 壳没放行这两条权限的老版本**：退回页内演示层——盖住「对话区 + 右栏」（左侧列表照常可见可用），
 *   头部保留状态角标、来源切换与出口。两条路的说明文字不同，见 store/videoPresent.presentEntryHint。
 *
 * 共同的几件事：
 * - 入口在视频小窗底栏的「放大演示」按钮（见 VideoWindow）；演示态里小窗自己收起来，不重复两份画面；
 * - 层级取 theme/layers 的 Z_VIDEO_PRESENT：压住同段页内浮层（小窗 / 抽屉 / 把手），但低于任何弹窗——
 *   演示期间弹出的结束会话确认框、设置弹窗仍要能看见能点；
 * - 退出：Esc、右上角 /头部的「退出演示」按钮、**用户用系统方式退出全屏**（绿灯 / ⌃⌘F / 菜单——
 *   壳的全屏状态对账把演示态一起落下来）；画面源没了 / 换了会话也自动退（store/videoPresent 判定）；
 * - 画面按原始宽高比 object-fit:contain 居中，比例和屏幕不一致时左右或上下留黑边——不拉伸、不裁剪；
 *   容器尺寸变化（进出全屏、窗口缩放、收起右栏、拖侧栏）由 CSS 自己重排，不量像素。
 */
import { useEffect, useRef, useState } from 'react';
import { CompressOutlined, DesktopOutlined, RetweetOutlined, VideoCameraOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';
import { getVideoStream, useInteractionSessionStore } from '../../store/interactionSession';
import { canPresentVideo, reconcileFullscreen, sessionKeyOf, shouldExitPresent, type SessionKey } from '../../store/videoPresent';
import { useUiLayout } from '../../store/uiLayout';
import { windowShell } from '../../desktop/windowShell';
import { useMessages } from '../../i18n/messages';
import { ScreenCameraIcon } from '../video/ScreenCameraIcon';
import { CAMERA_TROUBLE_NOTICE_CLASS } from '../camera/CameraTroubleNotice';
import { MIC_TROUBLE_NOTICE_CLASS } from '../microphone/MicTroubleNotice';
import { Z_VIDEO_PRESENT } from '../../theme/layers';
import { FONT_UTILITY, STATUS_CRITICAL_BADGE, VIDEO_BG } from '../../theme/tokens';

/** 深色演示面上的半透明按钮（AntD 默认按钮在深底上是浅色块，这里统一成玻璃质感）。 */
const GLASS_BUTTON = { background: 'rgba(255,255,255,.14)', borderColor: 'rgba(255,255,255,.26)', color: '#fff' } as const;
/**
 * 全屏时出口直接浮在画面上，底色必须自带对比：画面可能是任何颜色（16:9 的源四边贴死时它下面就是画面本身），
 * 浅色玻璃底碰上亮画面会把白字糊掉——真机 16:9 走查实拍过（亮绿块上白字几乎看不清）。
 * **暗底必须挂在外层 span 上**：玻璃主题给 .ant-btn 的背景是带 !important 的（实测按钮上写
 * background 被改写成 rgba(255,255,255,.1) + 径向渐变），按钮自己的内联背景按不住。
 */
const EXIT_BACKDROP = 'rgba(0,0,0,.58)';
const BAR_LINE = '1px solid rgba(255,255,255,.1)';
/** 全屏演示的黑边：正黑，不跟主题走——投屏时任何暖色底都会被当成画面的一部分。 */
const LETTERBOX = '#000';
/** 全屏时右上角出口的常驻透明度（鼠标移上去 / 键盘聚焦时转满）：看得见，但不抢画面。 */
const EXIT_IDLE_OPACITY = 0.62;
/** 全屏状态兜底对账间隔：resize 事件已经覆盖进出全屏，这个只防事件漏掉。 */
const FULLSCREEN_POLL_MS = 1_000;

/**
 * 有弹窗 / 抽屉开着时这一下 Esc 归它（AntD 的 Esc 冒到 window，不让掉就会一下关两层：
 * 既关确认框又退出演示）。层级上演示层本就在弹窗之下，行为跟着层级走。
 */
function dialogAbove(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.querySelector('.ant-drawer-open') !== null) return true;
  for (const node of document.querySelectorAll('.ant-modal-wrap')) {
    if (node.getBoundingClientRect().width > 0) return true;
  }
  return false;
}

export function VideoPresentOverlay() {
  const m = useMessages();
  const t = m.chat.videoPresent;
  const tw = m.chat.videoWindow;
  const presenting = useUiLayout((state) => state.videoPresenting);
  const fullscreen = useUiLayout((state) => state.videoPresentFullscreen);
  const mirrored = useUiLayout((state) => state.cameraMirrored);
  const setLayout = useUiLayout((state) => state.set);
  const status = useInteractionSessionStore((state) => state.status);
  const session = useInteractionSessionStore((state) => state.session);
  const mediaMode = useInteractionSessionStore((state) => state.session?.mediaMode);
  const videoSource = useInteractionSessionStore((state) => state.videoSource);
  const videoStreamNonce = useInteractionSessionStore((state) => state.videoStreamNonce);
  const cameraDeviceId = useInteractionSessionStore((state) => state.cameraDeviceId);
  const openCamera = useInteractionSessionStore((state) => state.openCamera);
  const openScreen = useInteractionSessionStore((state) => state.openScreen);
  const openScreenWithCamera = useInteractionSessionStore((state) => state.openScreenWithCamera);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const exitRef = useRef<HTMLButtonElement | null>(null);
  // 进入演示那一刻的会话身份（换台判定用）；还没有会话时留 null，等会话建立再认领
  const enteredFor = useRef<SessionKey>(null);
  // 全屏是我们开的吗（进来前窗口就是全屏 = 不是，退出演示时别顺手把用户的全屏也退了）
  const weEnteredFullscreen = useRef(false);
  // 已经见过一次「真的进了全屏」：没确认过就不能把 is_fullscreen=false 当成「用户退出了全屏」（进全屏有动画）
  const confirmedFullscreen = useRef(false);
  // 问全屏状态的序号：回包不保证顺序，只认最新那次的答案
  const inflight = useRef(0);
  const [exitHot, setExitHot] = useState(false);
  const sessionKey = sessionKeyOf(session);
  const exit = (): void => setLayout('videoPresenting', false);

  // 自动退出：画面源没了 / 换了会话（判定是纯函数，见 store/videoPresent）
  useEffect(() => {
    if (!presenting) {
      enteredFor.current = null;
      return;
    }
    if (shouldExitPresent({ presenting, videoSource, sessionKey, enteredFor: enteredFor.current })) {
      exit();
      return;
    }
    enteredFor.current ??= sessionKey;
    // exit 取自 store 的稳定引用，不进依赖
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presenting, videoSource, sessionKey]);

  // 进 / 出原生全屏：壳里才走这条，问不到或被拒就留在页内演示层（浏览器同此）
  useEffect(() => {
    const shell = windowShell();
    if (!presenting) {
      const undo = weEnteredFullscreen.current;
      weEnteredFullscreen.current = false;
      confirmedFullscreen.current = false;
      if (undo) void shell.setFullscreen(false);
      setLayout('videoPresentFullscreen', false);
      return undefined;
    }
    if (!shell.native) return undefined;
    let cancelled = false;
    void (async () => {
      const before = await shell.isFullscreen();
      if (cancelled || before === null) return; // 老壳没放行这两条权限 → 降级，不报错
      // 进来前窗口就是全屏：不是我们开的，退出演示时别顺手把用户的全屏也退了
      if (before) return;
      if (!(await shell.setFullscreen(true))) return;
      // 命令来回的这几百毫秒里演示已经退了（画面没了 / 换了会话）：把刚开的全屏还回去，别剩一个空全屏窗口
      if (cancelled) void shell.setFullscreen(false);
      else weEnteredFullscreen.current = true;
    })();
    // 「真的进了全屏」只认下面那条对账里读到的 true：进全屏有动画，刚下完命令就当成已全屏会和动画期间的
    // resize 对账撞车（读到 false → 误判成用户退出了全屏 → 刚进去就被踢出来）
    return () => {
      cancelled = true;
    };
    // setLayout 是 store 的稳定引用
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presenting]);

  // 全屏状态对账：用户按绿灯 / ⌃⌘F / 菜单退出全屏时界面要跟着落回来（窗口尺寸变了就查一次，另加一道低频兜底）
  useEffect(() => {
    const shell = windowShell();
    if (!presenting || !shell.native) return undefined;
    let alive = true;
    const check = (): void => {
      // 回包不保证顺序：发问时记号，回来时只认最新那次（见 reconcileFullscreen 的 stale）
      const seq = (inflight.current += 1);
      void shell.isFullscreen().then((on) => {
        if (!alive || on === null) return;
        const next = reconcileFullscreen({ presenting: true, confirmed: confirmedFullscreen.current, fullscreen: on, stale: seq !== inflight.current });
        if (next === null) return;
        if (on) confirmedFullscreen.current = true;
        setLayout('videoPresentFullscreen', next.presentFullscreen);
        if (next.exitPresent) {
          weEnteredFullscreen.current = false; // 已经不在全屏了，别再发一次退出全屏
          exit();
        }
      });
    };
    check(); // 进来先问一次（窗口可能本来就是全屏）
    window.addEventListener('resize', check);
    const timer = window.setInterval(check, FULLSCREEN_POLL_MS);
    return () => {
      alive = false;
      window.removeEventListener('resize', check);
      window.clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presenting]);

  // 离开对话页即退出演示（回来时不该自己又铺满），顺手把我们开的全屏还回去
  useEffect(
    () => () => {
      if (weEnteredFullscreen.current) void windowShell().setFullscreen(false);
      useUiLayout.getState().set('videoPresentFullscreen', false);
      useUiLayout.getState().set('videoPresenting', false);
    },
    [],
  );

  // Esc 退出（与界面上的「退出演示」按钮是同一个出口）
  useEffect(() => {
    if (!presenting) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !dialogAbove()) exit();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presenting]);

  // 进来就把焦点挪到「退出演示」：键盘用户一进演示态就站在出口上，Tab 不会还留在身后的对话区里
  useEffect(() => {
    if (presenting) exitRef.current?.focus();
  }, [presenting, fullscreen]);

  useEffect(() => {
    const el = videoRef.current;
    if (el === null) return;
    el.srcObject = getVideoStream();
    if (el.srcObject !== null) void el.play().catch(() => undefined);
  }, [videoStreamNonce, presenting, fullscreen]);

  if (!presenting || !canPresentVideo(videoSource)) return null;

  const audioMismatch = status === 'connected' && mediaMode === 'audio';
  const sourceLabel = videoSource === 'camera' ? tw.camera : videoSource === 'screen_camera' ? tw.screenWithCamera : tw.screenShare;
  const exitControl = (
    <Button
      ref={exitRef}
      size="small"
      icon={<CompressOutlined />}
      aria-keyshortcuts="Escape"
      style={{ ...GLASS_BUTTON, flex: 'none' }}
      onClick={exit}
      onFocus={() => setExitHot(true)}
      onBlur={() => setExitHot(false)}
    >
      {t.exit}
      {/* 键名不翻译（和 ⌘ / Enter 一样是按键标识，不是文案） */}
      <kbd style={{ marginLeft: 6, padding: '0 4px', borderRadius: 3, fontFamily: FONT_UTILITY, fontSize: 10, lineHeight: '15px', color: 'rgba(255,255,255,.75)', background: 'rgba(0,0,0,.28)', border: '1px solid rgba(255,255,255,.22)' }}>Esc</kbd>
    </Button>
  );
  // 全屏态不挂 tooltip：按钮上已经写着「退出演示 Esc」，再浮一块「退出放大演示（Esc）」就是第二个
  // 长得像出口的东西压在画面右上角（0.2.52 线上实拍：两者还会重叠）。页内演示层那条工具栏里按钮挤在
  // 图标堆中间，tooltip 还有解释价值，保留。
  const exitButton = fullscreen ? exitControl : <Tooltip title={t.exitHint}>{exitControl}</Tooltip>;

  return (
    <div
      role="region"
      aria-label={t.region}
      className={fullscreen ? 'cpm-video-present is-fullscreen' : 'cpm-video-present'}
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: Z_VIDEO_PRESENT,
        background: fullscreen ? LETTERBOX : VIDEO_BG,
        display: 'flex',
        flexDirection: 'column',
        minWidth: 0,
        minHeight: 0,
      }}
    >
      {/* 全屏：窗口里只剩画面 + 黑边，右上角浮一个出口；页内演示层：保留状态 / 来源 / 出口这一条 */}
      {fullscreen ? (
        <>
          {/*
            产品口径（用户 2026-11-27 拍板）：
            全局通知（新版本提示 / 安装包善后，AntD notification 的层级 2050 在所有弹窗之上）投到屏幕上
            就是演示里的一块广告：全屏演示期间藏起来，退出即原样回来（通知自己还在，没被关掉）。
            只藏 notification，不动 message —— 「屏幕共享已停止」这类跟画面有关的提示演示时正该看见。
          */}
          {/*
            例外：「摄像头打不开」那条常驻通知照出（CAMERA_TROUBLE_NOTICE_CLASS）——它不是广告，是画面本身出了问题，
            而且正是演示现场最容易撞上的一种（权限被系统拒过一次就不再弹授权窗，只能照着它去系统设置里开）。
            同一时刻别的通知仍然藏着：只放行这一条，演示依旧清净。
          */}
          {/* 这条样式只在全屏演示期间存在（退出时随这段一起消失），所以不用再往下限定作用域 */}
          <style>
            {`.ant-notification { display: none !important; }
              .ant-notification:has(.${CAMERA_TROUBLE_NOTICE_CLASS}) { display: block !important; }
              .ant-notification:has(.${CAMERA_TROUBLE_NOTICE_CLASS}) .ant-notification-notice:not(.${CAMERA_TROUBLE_NOTICE_CLASS}) { display: none !important; }
              .ant-notification:has(.${MIC_TROUBLE_NOTICE_CLASS}) { display: block !important; }
              .ant-notification:has(.${MIC_TROUBLE_NOTICE_CLASS}) .ant-notification-notice:not(.${MIC_TROUBLE_NOTICE_CLASS}) { display: none !important; }`}
          </style>
          {/* 出口浮在画面上：暗底 + 常驻半透明（鼠标移上去 / 键盘聚焦转满），整块一起淡入淡出 */}
          <span
            className="cpm-video-present-exit"
            onMouseEnter={() => setExitHot(true)}
            onMouseLeave={() => setExitHot(false)}
            style={{
              position: 'absolute',
              top: 12,
              right: 12,
              zIndex: 1,
              display: 'inline-flex',
              padding: 2,
              borderRadius: 10,
              background: EXIT_BACKDROP,
              opacity: exitHot ? 1 : EXIT_IDLE_OPACITY,
              transition: 'opacity .15s',
            }}
          >
            {exitButton}
          </span>
        </>
      ) : (
        <div style={{ flex: 'none', display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', background: 'rgba(255,255,255,.04)', borderBottom: BAR_LINE }}>
          {/* 左边一组是说明文字：窄了先让它缩（省略号 + title），右边的控件一寸不让——出口不能被挤没 */}
          <span style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', alignItems: 'center', gap: 8, overflow: 'hidden' }}>
            <span
              title={audioMismatch ? tw.audioOnly : tw.sending}
              style={{ fontFamily: FONT_UTILITY, fontSize: 10, color: '#fff', background: audioMismatch ? 'rgba(180,83,9,.9)' : `${STATUS_CRITICAL_BADGE}e6`, borderRadius: 4, padding: '1px 6px', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
            >
              {audioMismatch ? tw.audioOnly : tw.sending}
            </span>
            <span title={sourceLabel} style={{ fontSize: 12.5, color: 'rgba(255,255,255,.82)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {sourceLabel}
            </span>
          </span>
          <span role="toolbar" aria-label={t.toolbar} style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flex: 'none' }}>
            <Tooltip title={tw.camera}>
              <Button size="small" type={videoSource === 'camera' ? 'primary' : 'text'} icon={<VideoCameraOutlined />} style={videoSource !== 'camera' ? { color: '#fff' } : undefined} onClick={() => void openCamera(cameraDeviceId)} aria-label={tw.switchToCamera} />
            </Tooltip>
            <Tooltip title={tw.screenShare}>
              <Button size="small" type={videoSource === 'screen' ? 'primary' : 'text'} icon={<DesktopOutlined />} style={videoSource !== 'screen' ? { color: '#fff' } : undefined} onClick={() => void openScreen()} aria-label={tw.switchToScreen} />
            </Tooltip>
            <Tooltip title={tw.screenWithCamera}>
              <Button size="small" type={videoSource === 'screen_camera' ? 'primary' : 'text'} icon={<ScreenCameraIcon />} style={videoSource !== 'screen_camera' ? { color: '#fff' } : undefined} onClick={() => void openScreenWithCamera()} aria-label={tw.switchToScreenWithCamera} />
            </Tooltip>
            {videoSource === 'camera' && (
              <Tooltip title={mirrored ? tw.mirrorCameraOn : tw.mirrorCameraOff}>
                <Button size="small" type={mirrored ? 'primary' : 'text'} icon={<RetweetOutlined />} style={!mirrored ? { color: '#fff' } : undefined} onClick={() => setLayout('cameraMirrored', !mirrored)} aria-label={tw.mirrorCamera} />
              </Tooltip>
            )}
          </span>
          {/* 来源切换与「退出演示」分成两组：中间一道细线，别让出口混在图标堆里 */}
          <span aria-hidden style={{ flex: 'none', width: 1, height: 18, background: 'rgba(255,255,255,.16)', margin: '0 4px' }} />
          {exitButton}
        </div>
      )}
      {/* 画面：contain 居中，不拉伸、不裁剪；全屏时四边贴死（只留黑边），页内演示层留一点呼吸 */}
      <div style={{ flex: '1 1 0', minHeight: 0, minWidth: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: fullscreen ? 0 : 12 }}>
        <video
          ref={videoRef}
          muted
          playsInline
          aria-label={sourceLabel}
          style={{
            width: '100%',
            height: '100%',
            objectFit: 'contain',
            display: 'block',
            transform: videoSource === 'camera' && mirrored ? 'scaleX(-1)' : undefined,
          }}
        />
      </div>
    </div>
  );
}
