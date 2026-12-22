/**
 * 「画面」按钮（摄像头图标 + 下拉；开始前的选项行、语音栏里各一个）：让 MiniCPM-o 5.5 看到用户的摄像头或屏幕。
 * 主按钮开 / 关摄像头；下拉里：共享摄像头（多个摄像头时可选哪个）、共享屏幕、屏幕 + 摄像头、关闭画面。
 *
 * MiniCPM-o 5.5 的视频槽在一条连接的 init 定死：通话前打开 → 开始通话时直接以视频模式连接（FrontDoorPage connect 的 video）；
 * 通话中在纯语音连接里打开 → 打开成功后立刻请服务端换一代视频连接（switchToVideo，同一个会话、记忆带过去），不用再点一次。
 * 视频连接里关掉画面不换连接（store 送黑帧占住视频槽），再打开直接接上。
 */
import { DesktopOutlined, DownOutlined, VideoCameraOutlined } from '@ant-design/icons';
import { Button, Dropdown, Space, Tooltip } from 'antd';
import type { MenuProps } from 'antd';
import { useInteractionSessionStore } from '../../store/interactionSession';
import { useMessages } from '../../i18n/messages';

export function VisionButton({ variant, disabled = false }: { variant: 'start' | 'voicebar'; disabled?: boolean }) {
  const t = useMessages().coding.vision;
  const videoSource = useInteractionSessionStore((state) => state.videoSource);
  const cameraDeviceId = useInteractionSessionStore((state) => state.cameraDeviceId);
  const cameraDevices = useInteractionSessionStore((state) => state.cameraDevices);
  const openCamera = useInteractionSessionStore((state) => state.openCamera);
  const openScreen = useInteractionSessionStore((state) => state.openScreen);
  const openScreenWithCamera = useInteractionSessionStore((state) => state.openScreenWithCamera);
  const closeVideo = useInteractionSessionStore((state) => state.closeVideo);
  const setCameraDevice = useInteractionSessionStore((state) => state.setCameraDevice);

  /** 打开一路画面；通话中且连接是纯语音的，打开成功后换一代视频连接（switchToVideo 自己判断状态，其余情况不动）。 */
  const open = async (action: () => Promise<void>): Promise<void> => {
    await action();
    const store = useInteractionSessionStore.getState();
    if (store.videoSource !== null) store.switchToVideo();
  };

  // 「共享摄像头」恒在第一项（设备列表要授权过一次才有，没授权前下拉里只剩屏幕两项）；多个摄像头时再列出来选哪个
  const items: MenuProps['items'] = [
    { key: 'camera', icon: <VideoCameraOutlined />, label: videoSource === 'camera' ? t.stopCamera : t.shareCamera },
    ...(cameraDevices.length > 1
      ? cameraDevices.map((device, index) => ({
          key: `camera:${device.deviceId}`,
          label: <span style={{ paddingLeft: 22 }}>{device.label !== '' ? device.label : t.cameraN(index + 1)}</span>,
        }))
      : []),
    { type: 'divider' as const },
    { key: 'screen', icon: <DesktopOutlined />, label: videoSource === 'screen' ? t.stopScreen : t.shareScreen },
    { key: 'screenCamera', icon: <DesktopOutlined />, label: videoSource === 'screen_camera' ? t.stopScreenWithCamera : t.shareScreenWithCamera },
    { type: 'divider' as const },
    { key: 'close', label: t.closeVideo, disabled: videoSource === null },
  ];

  const onMenu: MenuProps['onClick'] = ({ key }) => {
    if (key === 'close') closeVideo();
    else if (key === 'camera') void (videoSource === 'camera' ? closeVideo() : open(() => openCamera(cameraDeviceId)));
    else if (key === 'screen') void (videoSource === 'screen' ? closeVideo() : open(openScreen));
    else if (key === 'screenCamera') void (videoSource === 'screen_camera' ? closeVideo() : open(openScreenWithCamera));
    else if (key.startsWith('camera:')) {
      const deviceId = key.slice('camera:'.length);
      // 摄像头已开（单路 / 画中画）：只换设备；没开：用这个设备打开
      if (videoSource === 'camera' || videoSource === 'screen_camera') setCameraDevice(deviceId);
      else void open(() => openCamera(deviceId));
    }
  };

  const cameraOn = videoSource === 'camera';
  const active = videoSource !== null;
  const size = variant === 'start' ? 'middle' : undefined;
  return (
    <Space.Compact>
      <Tooltip title={cameraOn ? t.closeCamera : t.openCamera}>
        <Button
          aria-label={t.camera}
          aria-pressed={cameraOn}
          size={size}
          type={active ? 'primary' : 'default'}
          icon={<VideoCameraOutlined />}
          disabled={disabled}
          onClick={() => void (cameraOn ? closeVideo() : open(() => openCamera(cameraDeviceId)))}
        />
      </Tooltip>
      <Dropdown menu={{ items, onClick: onMenu }} trigger={['click']} placement={variant === 'start' ? 'bottomRight' : 'topRight'} disabled={disabled}>
        <Button aria-label={t.more} size={size} type={active ? 'primary' : 'default'} icon={<DownOutlined style={{ fontSize: 10 }} />} disabled={disabled} />
      </Dropdown>
    </Space.Compact>
  );
}
