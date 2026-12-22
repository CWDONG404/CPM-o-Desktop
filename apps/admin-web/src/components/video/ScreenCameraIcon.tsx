/**
 * 「屏幕 + 摄像头」图标：显示器旁边一个小摄像头（送给模型的合成画面是屏幕在左、摄像头在右侧窄栏）。
 * 语音条 / 视频小窗 / 会话舱 / 工作台 / 开始页共用。
 */
import { DesktopOutlined, VideoCameraFilled } from '@ant-design/icons';

export function ScreenCameraIcon() {
  return (
    <span role="img" aria-hidden className="anticon" style={{ position: 'relative', display: 'inline-flex' }}>
      <DesktopOutlined />
      <VideoCameraFilled style={{ position: 'absolute', right: -5, bottom: -3, fontSize: '0.62em' }} />
    </span>
  );
}
