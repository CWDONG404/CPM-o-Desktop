/**
 * 画面预览小窗（中间区右上角，本地在采集摄像头 / 屏幕时出现）：看到的就是送给 MiniCPM-o 5.5 的那一帧（屏幕 + 摄像头时是合成画面）。
 * 左上角标说清画面此刻有没有到 MiniCPM-o 5.5：通话前「接通后发给 MiniCPM-o 5.5」/ 正在换带画面的连接 / 「MiniCPM-o 5.5 看得到」/ 纯语音连接里「画面没送出」
 * （语音模型不支持视频、或换连接失败；给一个「重新接通画面」按钮）。摄像头默认镜像（镜像位存 uiLayout），屏幕不镜像。
 * 预览绑流沿用 store 的 getVideoStream() + videoStreamNonce。
 */
import { useEffect, useRef } from 'react';
import { CloseOutlined, RetweetOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';
import { getVideoStream, useInteractionSessionStore } from '../../store/interactionSession';
import { rotationMediaSwitchPending } from '../../store/rotation';
import { useUiLayout } from '../../store/uiLayout';
import { useMessages } from '../../i18n/messages';
import { visionBadge } from './visionView';

export function VideoPreview() {
  const t = useMessages().coding.vision;
  const status = useInteractionSessionStore((state) => state.status);
  const mediaMode = useInteractionSessionStore((state) => state.session?.mediaMode);
  const videoSource = useInteractionSessionStore((state) => state.videoSource);
  const videoStreamNonce = useInteractionSessionStore((state) => state.videoStreamNonce);
  const switching = useInteractionSessionStore((state) => rotationMediaSwitchPending(state.rotation));
  const closeVideo = useInteractionSessionStore((state) => state.closeVideo);
  const switchToVideo = useInteractionSessionStore((state) => state.switchToVideo);
  const mirrored = useUiLayout((state) => state.cameraMirrored);
  const setLayout = useUiLayout((state) => state.set);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (el === null) return;
    el.srcObject = getVideoStream();
    if (el.srcObject !== null) void el.play().catch(() => undefined);
  }, [videoStreamNonce, videoSource]);

  if (videoSource === null) return null;
  const badge = visionBadge({ status, mediaMode, switching });
  const sourceLabel = videoSource === 'camera' ? t.sourceCamera : videoSource === 'screen_camera' ? t.sourceScreenCamera : t.sourceScreen;

  return (
    <div className="cpm-vision-preview" role="region" aria-label={t.region}>
      <div className="cpm-vision-frame">
        <video
          ref={videoRef}
          muted
          playsInline
          style={{
            objectFit: videoSource === 'camera' ? 'cover' : 'contain',
            transform: videoSource === 'camera' && mirrored ? 'scaleX(-1)' : undefined,
          }}
        />
        <span className="cpm-vision-badge" data-badge={badge} role="status">
          {t[badge]}
        </span>
        <span className="cpm-vision-source">{sourceLabel}</span>
        {badge === 'notSent' && (
          <Button size="small" type="primary" className="cpm-vision-retry" onClick={() => switchToVideo()}>
            {t.retrySwitch}
          </Button>
        )}
      </div>
      <div className="cpm-vision-bar">
        {videoSource === 'camera' && (
          <Tooltip title={mirrored ? t.mirrorOn : t.mirrorOff}>
            <Button size="small" type={mirrored ? 'primary' : 'text'} icon={<RetweetOutlined />} aria-label={t.mirror} aria-pressed={mirrored} onClick={() => setLayout('cameraMirrored', !mirrored)} />
          </Tooltip>
        )}
        <Tooltip title={t.close}>
          <Button size="small" type="text" icon={<CloseOutlined />} aria-label={t.close} onClick={closeVideo} style={{ marginLeft: 'auto' }} />
        </Tooltip>
      </div>
    </div>
  );
}
