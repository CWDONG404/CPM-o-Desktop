/**
 * 开始页的开始按钮（pages/StartPage.tsx 用；单独成模块，便于静态渲染测试——test/start-mic-button.test.tsx）：
 * - 标准档 = 原来的圆形麦克风（结构不变；颜色跟配色：主色底、主色上的字 ON_ACCENT、外圈浅色 --cpm-pal-accent-pale-rgb，陶土下逐项 = 原值）；
 * - 液态玻璃档 = 舞台 .cpm-mic-stage 里一圈环外柔光 .cpm-mic-glow + 玻璃胶囊 .cpm-mic-capsule（声波 .cpm-mic-wave + 文字 .cpm-mic-label，
 *   文字走文案包 start.mic，可访问名始终是 startTalking）。样式在 theme/glass-a2.css 第 10 节。
 */
import { AudioOutlined } from '@ant-design/icons';
import type { Messages } from '../../i18n/messages';
import { ACCENT, ACCENT_SOFT_BG, ON_ACCENT } from '../../theme/tokens';

export interface StartMicButtonProps {
  /** 液态玻璃档：玻璃胶囊（声波 + 文字）；否则标准档的圆形麦克风。 */
  glass: boolean;
  /** 正在连接（按钮禁用；胶囊上的字换成 connecting）。 */
  starting: boolean;
  words: Messages['start']['mic'];
  onStart: () => void;
  /** 胶囊的凸面透镜登记（GlassLayer.useCapsuleLens；仅 Chromium + 玻璃档生效）。 */
  capsuleRef?: (el: HTMLElement | null) => void;
}

export function StartMicButton({ glass, starting, words, onStart, capsuleRef }: StartMicButtonProps) {
  if (glass) {
    return (
      <span className="cpm-mic-stage">
        <span className="cpm-mic-glow" aria-hidden />
        <button ref={capsuleRef} type="button" aria-label={words.startTalking} className="cpm-mic-capsule cpm-lg-hl" onClick={onStart} disabled={starting}>
          <span className="cpm-mic-wave" aria-hidden />
          <span className="cpm-mic-label">{starting ? words.connecting : words.startTalking}</span>
        </button>
      </span>
    );
  }
  return (
    <button
      type="button"
      aria-label={words.startTalking}
      className="cpm-mic-orb cpm-lg-hl"
      onClick={onStart}
      disabled={starting}
      style={{ width: 88, height: 88, borderRadius: '50%', background: ACCENT, border: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: ON_ACCENT, boxShadow: `0 0 0 12px ${ACCENT_SOFT_BG}, 0 0 0 24px rgb(var(--cpm-pal-accent-pale-rgb, 253, 246, 242))`, cursor: 'pointer', fontSize: 34 }}
    >
      <AudioOutlined />
    </button>
  );
}
