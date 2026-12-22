/**
 * 拍照快门覆盖层（前台 take_photo，持有窗口；状态在 store/photoShutter）：
 * - 倒计时（「我摆好姿势你就拍」，delaySeconds > 0）：屏幕正中一枚半透明磨砂圆盘，上面一个小相机、下面大号数字，
 *   每跳一秒数字轻轻落定；不写字——数字本身就是信息，读屏经 role=status + aria-label 念「N 秒后拍照」；
 * - 快门：每拍成一张（flashNonce +1）整窗一下白闪（~250ms 淡出）；系统开了「减弱动态效果」时换成一次很淡的明暗变化。
 * 整层 pointer-events:none、层级 Z_PHOTO_SHUTTER（不挡任何操作）。只挂在主界面外壳（App.MainApp）一次：
 * 桌宠是另一个入口（pet.html → src/pet/），不挂；只有持有会话的窗口会改这个 store，旁观窗口不会跟着闪。
 */
import { useEffect, useState } from 'react';
import { CameraOutlined } from '@ant-design/icons';
import { usePhotoShutter } from '../../store/photoShutter';
import { useMessages } from '../../i18n/messages';
import { Z_PHOTO_SHUTTER } from '../../theme/layers';

/** 倒计时圆盘底色：半透明黑（同放大演示层出口的暗底口径，不跟配色走）——浮在浅色 / 深色界面上白字都看得清。 */
const DIAL_BACKDROP = 'rgba(0, 0, 0, 0.42)';
const DIAL_SIZE = 148;
/** 闪光层的兜底卸载时刻（动画本身 250ms / 减弱动态 300ms）。 */
const FLASH_FALLBACK_MS = 600;

export function PhotoShutterOverlay() {
  const countdown = usePhotoShutter((state) => state.countdown);
  const flashNonce = usePhotoShutter((state) => state.flashNonce);
  const words = useMessages().photos.shutter;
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
        <div
          role="status"
          aria-live="assertive"
          aria-label={words.countdownLabel(countdown)}
          style={{ position: 'fixed', inset: 0, zIndex: Z_PHOTO_SHUTTER, pointerEvents: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
        >
          <div
            className="cpm-photo-dial"
            aria-hidden
            style={{
              width: DIAL_SIZE,
              height: DIAL_SIZE,
              borderRadius: '50%',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 2,
              color: '#fff',
              background: DIAL_BACKDROP,
              backdropFilter: 'blur(20px) saturate(1.4)',
              WebkitBackdropFilter: 'blur(20px) saturate(1.4)',
              border: '1px solid rgba(255, 255, 255, 0.22)',
              boxShadow: '0 12px 40px rgba(0, 0, 0, 0.22)',
            }}
          >
            <CameraOutlined style={{ fontSize: 16, opacity: 0.72 }} />
            {/* key=数字：每跳一秒重挂，落定动画重放 */}
            <span key={countdown} className="cpm-photo-dial-digit" style={{ fontSize: 68, lineHeight: 1, fontWeight: 600, fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.02em' }}>
              {countdown}
            </span>
          </div>
        </div>
      )}
      {flashing !== null && (
        <div
          key={flashing}
          className="cpm-photo-flash"
          aria-hidden
          onAnimationEnd={() => setFlashing((current) => (current === flashing ? null : current))}
          style={{ position: 'fixed', inset: 0, zIndex: Z_PHOTO_SHUTTER, pointerEvents: 'none', background: '#fff' }}
        />
      )}
    </>
  );
}
