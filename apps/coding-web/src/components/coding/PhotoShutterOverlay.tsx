/**
 * 拍照快门覆盖层（MiniCPM-o 5.5 的 take_photo，持有窗口；状态在 store/photoShutter）。照搬原管理界面的同名组件：
 * - 倒计时（delaySeconds > 0）：屏幕正中一枚半透明磨砂圆盘，小相机 + 大号数字，每跳一秒数字轻轻落定；读屏念「N 秒后拍照」；
 * - 快门：每拍成一张整窗一下白闪（~250ms 淡出）；系统开了「减弱动态效果」时换成一次很淡的明暗变化。
 * 整层 pointer-events:none（不挡任何操作）。在外壳（layout/Shell）里挂一次。
 */
import { useEffect, useState } from 'react';
import { CameraOutlined } from '@ant-design/icons';
import { usePhotoShutter } from '../../store/photoShutter';
import { useMessages } from '../../i18n/messages';

/** 闪光层的兜底卸载时刻（动画本身 250ms / 减弱动态 300ms）。 */
const FLASH_FALLBACK_MS = 600;

export function PhotoShutterOverlay() {
  const countdown = usePhotoShutter((state) => state.countdown);
  const flashNonce = usePhotoShutter((state) => state.flashNonce);
  const words = useMessages().coding.photo;
  // 闪光层只在闪的那一下挂着：nonce 变了挂上（key 换新 → 动画重放），动画放完卸掉
  const [flashing, setFlashing] = useState<number | null>(null);
  useEffect(() => {
    if (flashNonce <= 0) return;
    setFlashing(flashNonce);
    // 兜底：窗口在后台时 CSS 动画会暂停、animationend 不来——到点照样卸掉，免得回到窗口时整屏还白着
    const timer = window.setTimeout(() => setFlashing((current) => (current === flashNonce ? null : current)), FLASH_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [flashNonce]);

  return (
    <>
      {countdown !== null && countdown > 0 && (
        <div className="cpm-photo-layer" role="status" aria-live="assertive" aria-label={words.countdownLabel(countdown)}>
          <div className="cpm-photo-dial" aria-hidden>
            <CameraOutlined style={{ fontSize: 16, opacity: 0.72 }} />
            {/* key=数字：每跳一秒重挂，落定动画重放 */}
            <span key={countdown} className="cpm-photo-dial-digit">
              {countdown}
            </span>
          </div>
        </div>
      )}
      {flashing !== null && (
        <div
          key={flashing}
          className="cpm-photo-layer cpm-photo-flash"
          aria-hidden
          onAnimationEnd={() => setFlashing((current) => (current === flashing ? null : current))}
        />
      )}
    </>
  );
}
