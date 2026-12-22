/**
 * 视频输入卡（工作台左栏）：摄像头枚举/选择/开关、屏幕共享（可替代摄像头作为
 * 视频轨来源，§11.5.2）与采集预览。
 *
 * 采集/抓帧本体已提升到 store/interactionSession（工作台与全局 Dock 共用，
 * 路由切换不断视频）——本卡是薄预览消费者：<video> 经 getVideoStream() 绑流，
 * videoStreamNonce 变化即重绑；开关/设备切换全部转发 store 动作。
 *
 * 连接级视频槽语义（MiniCPM-o 5.5：init 定 mode，一条连接内不可切）：
 * - audio 模式会话中途开视频 → 预览上覆盖提示条「画面不送入模型」+「切换到视频会话」（经会话切换换一代连接，进行中置灰；
 *   工具调用开着时附一句如实说明：线上模型的工具调用路径目前不读取画面）；
 * - video 模式会话中途关视频 → store 侧持续发黑帧占住视频槽，此处标注状态。
 */
import { useEffect, useRef } from 'react';
import { Button, Card, Select, Space, Switch, Tag, Tooltip, Typography } from 'antd';
import { useMessages } from '../../i18n/messages';
import { getVideoStream, useInteractionSessionStore } from '../../store/interactionSession';
import { rotationMediaSwitchPending } from '../../store/rotation';
import { shouldHoldVideoSlot } from '../../store/videoSlot';
import { BORDER_SUBTLE, TEXT_SECONDARY } from '../../theme/tokens';

const PREVIEW_HEIGHT = 160;

export function VideoInputCard() {
  const t = useMessages().chat.videoWindow;
  const status = useInteractionSessionStore((state) => state.status);
  const mediaMode = useInteractionSessionStore((state) => state.session?.mediaMode);
  const fcEnabled = useInteractionSessionStore((state) => state.session?.fcEnabled !== false);
  const videoSource = useInteractionSessionStore((state) => state.videoSource);
  const videoStreamNonce = useInteractionSessionStore((state) => state.videoStreamNonce);
  const cameraDevices = useInteractionSessionStore((state) => state.cameraDevices);
  const cameraDeviceId = useInteractionSessionStore((state) => state.cameraDeviceId);
  const openCamera = useInteractionSessionStore((state) => state.openCamera);
  const openScreen = useInteractionSessionStore((state) => state.openScreen);
  const openScreenWithCamera = useInteractionSessionStore((state) => state.openScreenWithCamera);
  const closeVideo = useInteractionSessionStore((state) => state.closeVideo);
  const setCameraDevice = useInteractionSessionStore((state) => state.setCameraDevice);
  const switchToVideo = useInteractionSessionStore((state) => state.switchToVideo);
  const switching = useInteractionSessionStore((state) => rotationMediaSwitchPending(state.rotation));

  const videoRef = useRef<HTMLVideoElement | null>(null);

  // 预览绑流：流附着/解除（nonce 变化）即重绑 srcObject
  useEffect(() => {
    const el = videoRef.current;
    if (el === null) return;
    el.srcObject = getVideoStream();
    if (el.srcObject !== null) void el.play().catch(() => undefined);
  }, [videoStreamNonce]);

  const connected = status === 'connected';
  /** audio 模式会话里开了本地视频：帧不进模型，提示切换到视频会话（经会话切换换一代 video 连接）。 */
  const audioModeMismatch = connected && mediaMode === 'audio' && videoSource !== null;
  /** video 模式会话里本地视频已关：store 侧黑帧维持视频槽中。 */
  const holdingWithBlackFrames = shouldHoldVideoSlot(status, mediaMode, videoSource !== null);

  return (
    <Card size="small" title="视频输入">
      <Space direction="vertical" size={8} style={{ width: '100%' }}>
        <div style={{ position: 'relative' }}>
          <video
            ref={videoRef}
            muted
            playsInline
            style={{
              width: '100%',
              height: PREVIEW_HEIGHT,
              objectFit: 'contain',
              background: '#1f2937',
              borderRadius: 6,
              border: `1px solid ${BORDER_SUBTLE}`,
              display: 'block',
            }}
          />
          {audioModeMismatch && (
            <div
              role="status"
              style={{
                position: 'absolute',
                inset: 0,
                borderRadius: 6,
                background: 'rgba(31, 41, 55, 0.78)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                padding: 12,
                textAlign: 'center',
              }}
            >
              <Typography.Text style={{ color: '#fff', fontSize: 12 }}>{t.audioOnlyPanel}</Typography.Text>

              <Tooltip title={t.switchHint}>
                <Button size="small" type="primary" loading={switching} disabled={switching} onClick={() => switchToVideo()}>
                  {switching ? t.switching : t.switchToVideo}
                </Button>
              </Tooltip>
            </div>
          )}
        </div>
        {holdingWithBlackFrames && (
          <Tag color="default" style={{ fontSize: 11 }}>
            视频槽保持中（黑帧）——video 模式每 unit 必须带帧，已用 1×1 黑帧代发
          </Tag>
        )}
        {videoSource === null && (
          <Typography.Text type="secondary" style={{ fontSize: 12, color: TEXT_SECONDARY }}>
            打开摄像头、共享屏幕或「屏幕+摄像头」（合成一帧），画面按每秒 1 帧（锁在 unit 切点前）送入视频轨
          </Typography.Text>
        )}
        <Space style={{ width: '100%', justifyContent: 'space-between' }}>
          <span>
            摄像头{' '}
            <Switch
              size="small"
              checked={videoSource === 'camera'}
              onChange={(checked) => {
                if (checked) void openCamera(cameraDeviceId);
                else closeVideo();
              }}
              aria-label="摄像头开关"
            />
          </span>
          <span>
            屏幕共享{' '}
            <Switch
              size="small"
              checked={videoSource === 'screen'}
              onChange={(checked) => {
                if (checked) void openScreen();
                else closeVideo();
              }}
              aria-label="屏幕共享开关"
            />
          </span>
          <span title="屏幕在左、摄像头在右侧窄栏，合成一帧送模型（图上标注「屏幕」「摄像头」）">
            屏幕+摄像头{' '}
            <Switch
              size="small"
              checked={videoSource === 'screen_camera'}
              onChange={(checked) => {
                if (checked) void openScreenWithCamera();
                else closeVideo();
              }}
              aria-label="屏幕+摄像头开关"
            />
          </span>
        </Space>
        <Select
          size="small"
          style={{ width: '100%' }}
          placeholder="选择摄像头设备"
          value={cameraDeviceId}
          onChange={(id: string) => setCameraDevice(id)}
          options={cameraDevices.map((device, index) => ({
            value: device.deviceId,
            label: device.label !== '' ? device.label : `摄像头 ${index + 1}`,
          }))}
          notFoundContent="打开一次摄像头后可选择具体设备"
        />
      </Space>
    </Card>
  );
}
